import { eventSchema, eventKey, referenceKey, ledgerSchema, readLedger, instruments, LEDGER_KEY, splitCheck, type LedgerEvent, type JournalEntry } from "./ledger";
import { assertIncoming, potentialDuplicate, readCompleteBackup } from "./backup-restoration";
import { atomicLocalWrite, type LocalStorageAccess } from "./local-transaction";
import { buildMoves } from "./performance";
import { SNAPSHOTS_KEY, snapshotsSchema } from "./performance";
import { PORTFOLIO_KEY, type Portfolio } from "./portfolio";
import { WEALTH_KEY, type Wealth } from "./wealth";
import { REGISTRY_KEY, emptyRegistry, visibleAccounts, type FinancialRegistry } from "./financial-registry";
import { applyPositionChanges, positionDelta } from "./position-change";

/** Manual entries reuse the single ledger (equilibre.ledger.v1); amount = gross, fees separate, as for imports. */
export const manualTypes = ["deposit", "withdrawal", "buy", "sell", "dividend", "fee", "tax", "split", "corporate_action", "interest"] as const;
export type ManualType = typeof manualTypes[number];
export interface ManualInput { accountId: string; type: ManualType; date: string; instrumentId: string; quantity: string; price: string; gross: string; fees: string; net: string; splitRatio: string }
export const emptyInput = (): ManualInput => ({ accountId: "pea", type: "deposit", date: "", instrumentId: "", quantity: "", price: "", gross: "", fees: "0", net: "", splitRatio: "" });
export const needsInstrument = (t: ManualType) => ["buy", "sell", "dividend", "split", "corporate_action", "interest"].includes(t);
/** A tax notice arrives after the purchase: the instrument it concerns may be named, never required. */
export const optionalInstrument = (t: ManualType) => t === "tax";
export const needsQuantity = (t: ManualType) => ["buy", "sell", "split", "corporate_action"].includes(t);
export const needsPrice = (t: ManualType) => t === "buy" || t === "sell";
export const hasCash = (t: ManualType) => t !== "split" && t !== "corporate_action";
const num = (s: string) => { const t = s.trim().replace(/\s/g, "").replace(",", "."); if (!t) return null; const n = Number(t); return Number.isFinite(n) ? n : NaN; };
const r2 = (n: number) => Math.round(n * 100) / 100;
/** Signed cash effect, identical to performance.buildMoves: outflows include fees once. */
export function netCash(type: ManualType, gross: number, fees: number) {
  switch (type) {
    case "deposit": case "sell": case "dividend": return r2(gross - fees);
    case "withdrawal": case "buy": case "fee": case "tax": return r2(-gross - fees);
    default: return 0; // interest: credited to the support, never to cash
  }
}
export function isManual(e: LedgerEvent) { return e.source.origin === "manual"; }

export interface Draft { event: LedgerEvent | null; errors: string[]; warnings: string[]; cash: number; quantityDelta: number; heldBefore: number | null; heldAfter: number | null }
function accountMoves(events: LedgerEvent[], portfolio: Portfolio, accountId: string) {
  return accountId === "pea" || accountId === "cto" ? buildMoves(events, portfolio).moves.filter(m => m.account === accountId) : events.filter(e => e.accountId === accountId).map(e => ({ isin: e.isin, date: e.operationDate, dq: positionDelta(e) }));
}
export function heldAt(events: LedgerEvent[], portfolio: Portfolio, accountId: string, isin: string, date: string) {
  return Math.round(accountMoves(events, portfolio, accountId).filter(m => m.isin === isin && m.date <= date).reduce((q, m) => q + m.dq, 0) * 1e8) / 1e8;
}
function minRunning(events: LedgerEvent[], portfolio: Portfolio, accountId: string, isin: string) {
  const ms = accountMoves(events, portfolio, accountId).filter(m => m.isin === isin).sort((a, b) => a.date.localeCompare(b.date) || b.dq - a.dq);
  let q = 0, min = 0; for (const m of ms) { q += m.dq; min = Math.min(min, q); } return Math.round(min * 1e8) / 1e8;
}

export function buildDraft(input: ManualInput, ctx: { portfolio: Portfolio; wealth: Wealth; registry?: FinancialRegistry; events: LedgerEvent[]; id: string; now: string; replacing?: string }): Draft {
  const errors: string[] = [], warnings: string[] = [];
  const others = ctx.events.filter(e => e.id !== ctx.replacing);
  const t = input.type;
  if (!input.date) errors.push("Date de l’opération obligatoire.");
  else if (input.date > ctx.now.slice(0, 10)) errors.push("Date future refusée.");
  const account = visibleAccounts(ctx.registry ?? emptyRegistry(), ctx.wealth).find(a => a.id === input.accountId);
  if (!account?.active || account.currency !== "EUR") errors.push("Compte actif en EUR obligatoire ; aucune conversion de mouvement inventée.");
  const attached = optionalInstrument(t) && input.instrumentId !== "";
  const inst = needsInstrument(t) || attached ? instruments(ctx.portfolio, ctx.wealth, ctx.registry).find(i => i.id === input.instrumentId && i.accountId === input.accountId) : undefined;
  if (needsInstrument(t) && !inst) errors.push("Instrument obligatoire, choisi dans le référentiel du compte.");
  if (attached && !inst) errors.push("Instrument concerné introuvable dans ce compte : choisissez-le dans la liste ou laissez la taxe non affectée.");
  // Allocation of contract cash to an ISIN-less manual support (e.g. euro fund): a distinct buy/sell by amount only, no units.
  const amountOnly = Boolean(inst && !inst.isin && (t === "buy" || t === "sell") && ctx.registry?.instruments.some(x => x.id === inst.id && !x.legacyRef && x.mode === "manual"));
  if (amountOnly && (input.accountId === "pea" || input.accountId === "cto")) errors.push("PEA/CTO : achat ou vente de titres avec ISIN et quantité requis ; l’affectation par montant seul est réservée aux supports des nouveaux comptes.");
  const manualSupport = Boolean(inst && !inst.isin && ctx.registry?.instruments.some(x => x.id === inst.id && !x.legacyRef && x.mode === "manual"));
  if (t === "interest" && (input.accountId === "pea" || input.accountId === "cto")) errors.push("Intérêts / revalorisation réservés aux supports manuels des nouveaux comptes (ex. fonds euros) ; sur PEA/CTO, utilisez Dividende.");
  else if (t === "interest" && inst && !manualSupport) errors.push("Intérêts / revalorisation : choisissez un support à valorisation manuelle, sans ISIN.");
  if (inst && !inst.isin && !amountOnly && t !== "interest") errors.push("Instrument sans ISIN : enregistrement impossible.");
  const quantity = num(input.quantity), price = num(input.price), grossIn = num(input.gross), feesIn = num(input.fees) ?? 0, netIn = num(input.net), ratio = num(input.splitRatio);
  if (t === "interest" && feesIn) errors.push("Intérêts / revalorisation : saisissez le montant net crédité, sans frais.");
  if (needsQuantity(t) && t !== "corporate_action" && !amountOnly && (quantity === null || Number.isNaN(quantity) || quantity <= 0)) errors.push("Quantité strictement positive obligatoire.");
  if (needsPrice(t) && price !== null && (Number.isNaN(price) || price <= 0)) errors.push("Prix d’exécution invalide (laissez vide s’il est inconnu).");
  if (t === "split" && (ratio === null || Number.isNaN(ratio) || ratio <= 0 || ratio === 1)) errors.push("Ratio de split obligatoire (ex. 4 pour 1 → 4).");
  const gross = hasCash(t) ? grossIn : 0, fees = hasCash(t) ? feesIn : 0;
  if (hasCash(t) && (gross === null || Number.isNaN(gross) || gross <= 0)) errors.push("Montant brut strictement positif obligatoire.");
  if (Number.isNaN(fees) || fees < 0) errors.push("Frais invalides : montant positif ou nul.");
  if ((t === "fee" || t === "tax") && fees > 0) errors.push("Pour une ligne de frais ou de taxe, saisissez le montant en brut et 0 en frais : ils ne seraient sinon comptés deux fois.");
  const cash = gross !== null && !Number.isNaN(gross) && !Number.isNaN(fees) ? netCash(t, gross, fees) : 0;
  if (hasCash(t)) {
    if (netIn === null || Number.isNaN(netIn)) errors.push("Montant net obligatoire, pour contrôle de cohérence.");
    else if (t === "interest") { if (gross && Math.abs(netIn - gross) > 0.005) errors.push("Intérêts : montant net = montant brut."); }
    else if (Math.abs(Math.abs(netIn) - Math.abs(cash)) > 0.005) errors.push(`Incohérence : brut ${gross} ${["deposit", "sell", "dividend"].includes(t) ? "−" : "+"} frais ${fees} = ${Math.abs(cash).toFixed(2)} €, pas ${Math.abs(netIn).toFixed(2)} €.`);
  }
  if (needsPrice(t) && price && quantity && gross && Math.abs(price * quantity - gross) > 0.02) warnings.push(`Prix × quantité = ${(price * quantity).toFixed(2)} € diffère du brut ${gross.toFixed(2)} € : vérifiez le prix.`);
  if (needsPrice(t) && price === null && !amountOnly) warnings.push("Prix d’exécution non renseigné : conservé comme indisponible, jamais calculé.");
  const isin = inst?.isin || null;
  const held = isin && input.date ? heldAt(others, ctx.portfolio, input.accountId, isin, input.date) : null;
  let dq = t === "buy" ? (quantity ?? 0) : t === "sell" ? -(quantity ?? 0) : 0;
  let splitDelta: number | null = null;
  if (t === "split" && held !== null && ratio) { splitDelta = Math.round(held * (ratio - 1) * 1e8) / 1e8; dq = splitDelta; if (held <= 0) errors.push("Aucune quantité reconstituée détenue à cette date : split impossible."); if (quantity && Math.abs(quantity - splitDelta) > 1e-6) errors.push(`Variation saisie ${quantity} ≠ ${splitDelta} attendue (${held} × (${ratio} − 1)).`); }
  if (t === "corporate_action") warnings.push("Opération sur titres conservée telle quelle : elle n’est pas interprétée dans les quantités ni dans les espèces.");
  if (errors.length) return { event: null, errors, warnings, cash, quantityDelta: dq, heldBefore: held, heldAfter: held === null ? null : held + dq };
  const original = ctx.events.find(e => e.id === ctx.replacing);
  const raw = {
    id: ctx.id, accountId: input.accountId, type: t, operationDate: input.date, settlementDate: null, timestamp: null,
    isin, instrumentId: inst?.id ?? null, instrumentName: inst?.name ?? "",
    quantity: t === "split" ? splitDelta : amountOnly ? null : needsQuantity(t) ? (quantity ?? 0) : null, executionPrice: needsPrice(t) && !amountOnly ? price : null,
    amount: hasCash(t) ? r2(gross ?? 0) : 0, fees: r2(fees), taxes: 0, withholding: 0, currency: "EUR", fxRate: 1,
    splitRatio: t === "split" ? ratio : null, transferId: null,
    source: { broker: "manual", file: "saisie-manuelle", sheet: "Saisie manuelle", row: 1, reference: `manual:${ctx.id}`, importedAt: original?.source.importedAt ?? ctx.now, origin: "manual" },
  };
  const parsed = eventSchema.safeParse(raw);
  if (!parsed.success) return { event: null, errors: parsed.error.issues.map(i => i.message), warnings, cash, quantityDelta: dq, heldBefore: held, heldAfter: null };
  const event = parsed.data;
  const dup = potentialDuplicate(event, others);
  if (dup) errors.push(`Doublon potentiel : opération ${isManual(dup) ? "saisie" : "importée"} identique le ${dup.operationDate}. Enregistrement bloqué.`);
  if (isin && minRunning([...others, event], ctx.portfolio, input.accountId, isin) < -1e-9) errors.push(t === "sell" ? `Vente impossible : ${held ?? 0} part(s) reconstituée(s) détenue(s) au ${input.date}.` : "Cette opération rendrait une quantité négative à une date ultérieure.");
  if (t === "sell" && held !== null && quantity && quantity > held + 1e-9 && !errors.some(e => e.startsWith("Vente"))) errors.push(`Vente supérieure aux ${held} part(s) détenue(s).`);
  return { event: errors.length ? null : event, errors, warnings, cash, quantityDelta: dq, heldBefore: held, heldAfter: held === null ? null : Math.round((held + dq) * 1e8) / 1e8 };
}

/** Journal line keeping the exact previous and new versions; nature derived from the change. */
export function journalEntry(removed: LedgerEvent | undefined, add: LedgerEvent | undefined, at: string): JournalEntry {
  const action = removed && add ? "modification" : removed ? "suppression" : "creation";
  return { id: `journal:${at}:${(add ?? removed)!.id}`, at, action, eventId: (add ?? removed)!.id, before: removed ? structuredClone(removed) : null, after: add ? structuredClone(add) : null };
}
/** Field-level differences between two versions of an operation, for display. */
export function journalChanges(j: JournalEntry) {
  if (!j.before || !j.after) return [];
  const fields: [keyof LedgerEvent, string][] = [["accountId", "Compte"], ["type", "Type"], ["operationDate", "Date"], ["instrumentName", "Instrument"], ["quantity", "Quantité"], ["executionPrice", "Prix"], ["amount", "Montant brut"], ["fees", "Frais"], ["splitRatio", "Ratio"]];
  return fields.filter(([k]) => JSON.stringify(j.before![k]) !== JSON.stringify(j.after![k])).map(([k, label]) => ({ label, before: j.before![k], after: j.after![k] }));
}
/** Adds, replaces or deletes one manual event in the existing ledger; imported events are never touched. Returns the pruned stale snapshot count, and the count kept on purpose for a tax. */
export function writeManualChange(storage: LocalStorageAccess, change: { add?: LedgerEvent; remove?: string }, expected: Record<string, string | null>) {
  const safety = readCompleteBackup(storage);
  const before = readLedger(storage);
  const removed = change.remove ? before.events.find(e => e.id === change.remove) : undefined;
  if (change.remove && !removed) throw new Error("Opération introuvable : relisez les données.");
  if (removed && !isManual(removed)) throw new Error("Seules les opérations saisies manuellement peuvent être modifiées ou supprimées ; les opérations importées sont protégées.");
  if (change.add && !isManual(change.add)) throw new Error("Provenance manuelle requise.");
  const others = before.events.filter(e => e.id !== change.remove);
  const add = change.add ? eventSchema.parse(change.add) : undefined;
  if (add) {
    if (others.some(e => e.id === add.id)) throw new Error("Identifiant déjà utilisé.");
    const accounts = visibleAccounts(safety.backup.financialRegistry ?? emptyRegistry(), safety.backup.wealth);
    if (!accounts.some(a => a.id === add.accountId && a.active && a.currency === "EUR")) throw new Error("Compte absent ou inactif : opération refusée.");
    const known = instruments(safety.backup.portfolio, safety.backup.wealth, safety.backup.financialRegistry);
    if (add.type === "tax" && (add.isin || add.instrumentId) && !known.some(k => k.accountId === add.accountId && k.id === add.instrumentId && !!k.isin && k.isin === add.isin)) throw new Error("Taxe : instrument concerné absent de ce compte ; écriture refusée.");
    assertIncoming(add, others, known, safety.backup.portfolio);
    if (add.isin && minRunning([...others, add], safety.backup.portfolio, add.accountId, add.isin) < -1e-9) throw new Error("Quantité historique négative : opération refusée.");
  }
  const state = applyPositionChanges(safety.backup.portfolio, safety.backup.wealth, safety.backup.financialRegistry ?? emptyRegistry(), removed, add);
  if (state.applied && add) add.source.positionApplied = true;
  const at = new Date().toISOString();
  const entry = journalEntry(removed, add, at);
  const next = ledgerSchema.parse({ ...before, events: add ? [...others, add] : others, updatedAt: at, journal: [...(before.journal ?? []), entry] });
  if ((before.journal ?? []).some((j, k) => JSON.stringify(next.journal?.[k]) !== JSON.stringify(j))) throw new Error("Le journal des corrections serait modifié : refusé.");
  for (const e of [removed, add]) if (e?.isin && minRunning(next.events, safety.backup.portfolio, e.accountId, e.isin) < -1e-9) throw new Error("Cette correction rendrait une quantité historique négative.");
  const keys = next.events.map(eventKey), refs = next.events.flatMap(e => referenceKey(e) ?? []);
  if (new Set(keys).size !== keys.length || new Set(refs).size !== refs.length) throw new Error("Doublons dans le grand livre : enregistrement refusé.");
  if (before.events.filter(e => !isManual(e)).some(e => !next.events.some(n => JSON.stringify(n) === JSON.stringify(e)))) throw new Error("Une opération importée serait modifiée : refusé.");
  if (next.events.some(e => e.type === "split" && e.isin === "US29082A1079") && splitCheck(next.events).issues.length && !splitCheck(before.events).issues.length) throw new Error("Split Embraer incohérent : refusé.");
  const from = [removed?.operationDate, change.add?.operationDate].filter((d): d is string => !!d).sort()[0];
  const values: Record<string, string | null> = { [LEDGER_KEY]: JSON.stringify(next) };
  if (JSON.stringify(state.p) !== JSON.stringify(safety.backup.portfolio)) values[PORTFOLIO_KEY] = JSON.stringify(state.p);
  if (JSON.stringify(state.w) !== JSON.stringify(safety.backup.wealth)) values[WEALTH_KEY] = JSON.stringify(state.w);
  if (JSON.stringify(state.r) !== JSON.stringify(safety.backup.financialRegistry ?? emptyRegistry())) values[REGISTRY_KEY] = JSON.stringify(state.r);
  const snaps = safety.backup.snapshots;
  // User decision (17/12/2026): an entry that is and stays a tax never removes a recorded snapshot; every other change keeps the rule.
  const taxOnly = [removed, add].every(e => !e || e.type === "tax");
  const stale = snaps && from ? snaps.items.filter(i => i.date >= from).length : 0;
  const kept = snaps && from && !taxOnly ? snaps.items.filter(i => i.date < from) : snaps?.items;
  const pruned = snaps && kept ? snaps.items.length - kept.length : 0;
  if (pruned) values[SNAPSHOTS_KEY] = JSON.stringify({ ...snaps, items: kept });
  atomicLocalWrite(storage, values, safety.content, expected);
  return { safety, pruned, preserved: taxOnly ? stale : 0 };
}
/** Recorded daily snapshots on/after a changed date no longer match the ledger: drop them (today's is re-recorded on next visit). */
export function pruneSnapshots(storage: LocalStorageAccess, from: string) {
  const raw = storage.getItem(SNAPSHOTS_KEY); if (!raw) return 0;
  const s = snapshotsSchema.parse(JSON.parse(raw));
  const kept = s.items.filter(i => i.date < from);
  if (kept.length !== s.items.length) storage.setItem(SNAPSHOTS_KEY, JSON.stringify({ ...s, items: kept }));
  return s.items.length - kept.length;
}
