import { z } from "zod";
import { realDate } from "./ledger";
import { holdingValue, type Wealth } from "./wealth";
import type { Portfolio } from "./portfolio";
import { quoteProblem, type MarketResult, type FxSnapshot } from "./market";

export const REGISTRY_KEY = "equilibre.financial-registry.v1";
const date = z.string().refine(realDate, "Date invalide.");
const currency = z.string().regex(/^[A-Z]{3}$/, "Devise : trois lettres majuscules.");
export const accountTypes = { pea: "PEA", cto: "CTO", assurance: "Assurance-vie", per: "PER", cash: "Compte espèces", other: "Autre compte financier" } as const;
export const instrumentTypes = { stock: "Action", etf: "ETF", etc: "ETC", euro: "Fonds euros", unit: "Unité de compte", fund: "Fonds", bond: "Obligation", other: "Autre support financier" } as const;
export const financialAccountSchema = z.object({
  id: z.string().min(1).max(80), legacyId: z.string().nullable(), name: z.string().trim().min(1).max(200),
  type: z.enum(["pea", "cto", "assurance", "per", "cash", "other"]), institution: z.string().trim().max(200), currency,
  openedAt: date.nullable(), mode: z.enum(["auto", "manual"]), active: z.boolean(),
  targetAccountId: z.string().nullable(),
}).strict();
export const financialInstrumentSchema = z.object({
  id: z.string().min(1).max(80), legacyRef: z.string().nullable(), accountId: z.string().min(1), name: z.string().trim().min(1).max(200),
  isin: z.string().regex(/^$|^[A-Z]{2}[A-Z0-9]{9}\d$/, "ISIN invalide."), ticker: z.string().max(20), exchange: z.string().max(60), currency,
  type: z.enum(["stock", "etf", "etc", "euro", "unit", "fund", "bond", "other"]), mode: z.enum(["auto", "manual"]), active: z.boolean(),
  classId: z.string().nullable(), quantity: z.number().finite().nonnegative(),
}).strict();
export const valuationSchema = z.object({
  id: z.string().min(1), instrumentId: z.string().min(1), accountId: z.string().min(1), date,
  value: z.number().finite().nonnegative(), comment: z.string().max(2000), at: z.string().datetime(), supersedes: z.string().nullable(),
  origin: z.enum(["manual", "quote"]), externalFlow: z.number().finite().nullable(),
  quote: z.object({ price: z.number().positive(), currency, symbol: z.string(), exchange: z.string(), fxRate: z.number().positive(), fxDate: date,
    // Optional: absent on valuations saved before the provider was recorded; never back-filled.
    provider: z.enum(["yahoo", "euronext"]).optional(), fetchedAt: z.string().datetime().optional(), marketAt: z.string().datetime().optional() }).strict().nullable(),
}).strict();
/** Append-only trace of account/instrument changes made in Gestion (before/after copies). Optional for older backups. */
export const registryJournalSchema = z.object({
  id: z.string().min(1), at: z.string().datetime(), kind: z.enum(["account", "instrument"]), itemId: z.string().min(1),
  action: z.enum(["creation", "modification", "activation", "desactivation", "suppression"]),
  before: z.record(z.string(), z.unknown()).nullable(), after: z.record(z.string(), z.unknown()).nullable(),
}).strict();
export type RegistryJournalEntry = z.infer<typeof registryJournalSchema>;
/**
 * ETF weights of one account, append-only: the latest entry of an account is its active set. An ETF absent from the set
 * has no objective; an empty set means the account has no ETF objectives. The PEA keeps its own set in the ETF portfolio.
 */
export const etfTargetSchema = z.object({
  id: z.string().min(1), accountId: z.string().min(1), at: z.string().datetime(),
  weights: z.array(z.object({ instrumentId: z.string().min(1), weight: z.number().finite().min(0).max(100) }).strict()),
}).strict();
export type EtfTargetSet = z.infer<typeof etfTargetSchema>;
export const registrySchema = z.object({ version: z.literal(1), accounts: z.array(financialAccountSchema), instruments: z.array(financialInstrumentSchema), valuations: z.array(valuationSchema), journal: z.array(registryJournalSchema).optional(), etfTargets: z.array(etfTargetSchema).optional() }).strict().superRefine((r, ctx) => {
  const issue = (message: string) => ctx.addIssue({ code: "custom", message });
  if (new Set((r.etfTargets ?? []).map(t => t.id)).size !== (r.etfTargets ?? []).length) issue("Pondérations ETF : identifiants dupliqués.");
  for (const t of r.etfTargets ?? []) {
    if (new Set(t.weights.map(x => x.instrumentId)).size !== t.weights.length) issue("Pondérations ETF : instrument répété.");
    if (t.weights.some(x => !r.instruments.some(i => i.id === x.instrumentId && i.accountId === t.accountId && !i.legacyRef))) issue("Pondérations ETF : instrument inconnu ou d’un autre compte.");
    if (t.weights.length && Math.abs(t.weights.reduce((s, x) => s + x.weight, 0) - 100) >= 0.01) issue("Pondérations ETF : le total d’un compte doit être 100 %.");
  }
  for (const items of [r.accounts, r.instruments, r.valuations]) if (new Set(items.map(x => x.id)).size !== items.length) issue("Identifiants dupliqués.");
  const activeValues = r.valuations.filter(v => !r.valuations.some(x => x.supersedes === v.id));
  if (new Set(activeValues.map(v => `${v.instrumentId}|${v.date}`)).size !== activeValues.length) issue("Plusieurs valorisations actives du même instrument à la même date.");
  for (const v of r.valuations) {
    const i = r.instruments.find(x => x.id === v.instrumentId);
    if (!i || i.legacyRef || i.accountId !== v.accountId) issue("Valorisation : instrument/compte incohérent ou position existante protégée.");
    if (v.supersedes) {
      const old = r.valuations.find(x => x.id === v.supersedes);
      if (!old || old.instrumentId !== v.instrumentId || old.accountId !== v.accountId || old.at > v.at || old.id === v.id) issue("Révision de valorisation incohérente.");
      if (r.valuations.filter(x => x.supersedes === v.supersedes).length !== 1) issue("Valorisation déjà corrigée.");
      const visited = new Set([v.id]); let cursor: string | null = v.supersedes;
      while (cursor) { if (visited.has(cursor)) { issue("Cycle de corrections de valorisation."); break; } visited.add(cursor); cursor = r.valuations.find(x => x.id === cursor)?.supersedes ?? null; }
    }
    if (v.origin === "quote" && !v.quote) issue("Source du cours manquante.");
  }
});
export type FinancialRegistry = z.infer<typeof registrySchema>;
export type FinancialAccount = z.infer<typeof financialAccountSchema>;
export type FinancialInstrument = z.infer<typeof financialInstrumentSchema>;
export type Valuation = z.infer<typeof valuationSchema>;
export const emptyRegistry = (): FinancialRegistry => ({ version: 1, accounts: [], instruments: [], valuations: [] });
export function readRegistry(storage: Pick<Storage, "getItem">) {
  const raw = storage.getItem(REGISTRY_KEY);
  return raw === null ? emptyRegistry() : registrySchema.parse(JSON.parse(raw));
}

/** Existing positions are read through references, never copied into this registry. The unowned insurance target stays a target. */
export function visibleAccounts(r: FinancialRegistry, w: Wealth): FinancialAccount[] {
  const existing = w.accounts.filter(a => a.id === "pea" || a.id === "cto" || w.holdings.some(h => h.accountId === a.id && holdingValue(h) > 0));
  return [...existing.map(a => r.accounts.find(x => x.legacyId === a.id) ?? { id: a.id, legacyId: a.id, name: a.name, type: a.id === "pea" ? "pea" as const : a.id === "cto" ? "cto" as const : "other" as const, institution: "", currency: "EUR", openedAt: null, mode: "auto" as const, active: true, targetAccountId: a.id }), ...r.accounts.filter(a => !a.legacyId)];
}
export function visibleInstruments(r: FinancialRegistry, p: Portfolio, w: Wealth): FinancialInstrument[] {
  const existing: FinancialInstrument[] = [
    ...p.positions.map(x => ({ id: `etf:${x.id}`, legacyRef: `etf:${x.id}`, accountId: "pea", name: x.name, isin: x.isin, ticker: "", exchange: "Euronext", currency: "EUR", type: "etf" as const, mode: "auto" as const, active: true, classId: "etf", quantity: x.quantity })),
    ...w.holdings.filter(h => h.accountId === "pea" || h.accountId === "cto" || holdingValue(h) > 0).map(h => ({ id: `w:${h.id}`, legacyRef: `w:${h.id}`, accountId: h.accountId, name: h.name, isin: h.isin, ticker: h.ticker, exchange: h.exchange, currency: h.currency, type: h.isin === "IE00B4ND3602" ? "etc" as const : h.kind === "value" ? "fund" as const : "stock" as const, mode: h.kind === "value" || h.market?.priceMode === "manual" ? "manual" as const : "auto" as const, active: true, classId: h.classId, quantity: h.quantity })),
  ];
  return [...existing.map(i => { const override = r.instruments.find(x => x.legacyRef === i.id); return override ? { ...i, name: override.name, active: override.active } : i; }), ...r.instruments.filter(i => !i.legacyRef)];
}
export function validateRegistry(raw: unknown, p: Portfolio, w: Wealth, allowStaleLegacy = false): FinancialRegistry {
  const r = registrySchema.parse(raw);
  const accounts = visibleAccounts(r, w);
  for (const a of r.accounts.filter(x => !x.legacyId)) if (accounts.some(x => x.id !== a.id && x.name.trim().toLocaleLowerCase("fr") === a.name.trim().toLocaleLowerCase("fr") && x.type === a.type && x.institution.trim().toLocaleLowerCase("fr") === a.institution.trim().toLocaleLowerCase("fr") && x.currency === a.currency)) throw new Error("Compte potentiellement déjà présent : même nom, type, établissement et devise. Vérifiez sa fiche existante.");
  if (r.accounts.some(a => a.legacyId && !w.accounts.some(x => x.id === a.legacyId))) throw new Error("Référence de compte existant inconnue.");
  if (new Set(r.accounts.flatMap(a => a.legacyId ? [a.legacyId] : [])).size !== r.accounts.filter(a => a.legacyId).length) throw new Error("Compte existant dupliqué.");
  if (r.accounts.some(a => !a.legacyId && w.accounts.some(x => x.id === a.id && !x.registry))) throw new Error("Identifiant de compte déjà réservé.");
  for (const x of w.accounts.filter(x => x.registry)) { const a = r.accounts.find(y => y.id === x.id && !y.legacyId); if (a?.targetAccountId && x.target !== 0) throw new Error(`${a.name} : un objectif propre de ${x.target} % est défini. Ramenez-le d’abord à 0 % dans « Modifier les objectifs » avant de le rattacher à un autre compte.`); }
  if (r.accounts.some(a => a.legacyId && a.id !== a.legacyId)) throw new Error("Identifiant du compte existant protégé.");
  for (const a of r.accounts) if (a.targetAccountId && !w.accounts.some(x => x.id === a.targetAccountId && !x.registry)) throw new Error("Rattachement cible inconnu.");
  const original = visibleInstruments(emptyRegistry(), p, w);
  for (const i of r.instruments) {
    if (!accounts.some(a => a.id === i.accountId)) throw new Error("Instrument : compte inconnu.");
    if (i.classId && !w.classes.some(c => c.id === i.classId)) throw new Error("Classe inconnue.");
    if (i.legacyRef) {
      const old = original.find(x => x.id === i.legacyRef);
      // Legacy snapshots may retain older quantities/listings. They are references, never numerical sources.
      const protectedFields = allowStaleLegacy ? ["id", "accountId", "isin"] : ["id", "accountId", "isin", "ticker", "exchange", "currency", "type", "quantity", "mode", "classId"];
      if (!old || protectedFields.some(k => old[k as keyof FinancialInstrument] !== i[k as keyof FinancialInstrument])) throw new Error("Identité, quantité et cotation existantes protégées.");
    } else if (original.some(x => x.id === i.id || (i.isin && x.accountId === i.accountId && x.isin === i.isin))) throw new Error("Instrument déjà présent : utilisez sa ligne existante.");
    if (r.instruments.some(x => x.id !== i.id && x.accountId === i.accountId && i.isin && x.isin === i.isin)) throw new Error("ISIN déjà présent dans ce compte.");
  }
  return r;
}
export function effectiveValuations(r: FinancialRegistry) {
  const replaced = new Set(r.valuations.flatMap(v => v.supersedes ? [v.supersedes] : []));
  return r.valuations.filter(v => !replaced.has(v.id)).sort((a, b) => a.date.localeCompare(b.date) || a.at.localeCompare(b.at));
}
export function latestValuation(r: FinancialRegistry, id: string, date: string) { return effectiveValuations(r).filter(v => v.instrumentId === id && v.date <= date).at(-1) ?? null; }
/** Minimal ledger view used for direct contributions; avoids a circular import with ledger.ts. */
export type FlowEvent = { accountId: string; type: string; operationDate: string; amount: number; fees: number; taxes: number; withholding: number; currency: string; instrumentId: string | null; isin: string | null };
/**
 * Uninvested cash held inside a manual registry contract (e.g. an insurance contract): an external deposit is NOT
 * an investment; only a distinct buy/sell on a support moves money between this cash and that support.
 * Mirrors ledger cashSummary; null when the account has non-EUR movements (no conversion invented).
 */
export function contractCash(r: FinancialRegistry, accountId: string, events: readonly FlowEvent[], date: string): number | null {
  const a = r.accounts.find(x => x.id === accountId);
  if (!a || a.legacyId) return null;
  const own = events.filter(e => e.accountId === accountId && e.operationDate <= date);
  if (own.some(e => e.currency !== "EUR")) return null;
  const v = own.reduce((s, e) => {
    const costs = e.fees + e.taxes + e.withholding;
    if (e.type === "deposit" || e.type === "sell" || e.type === "dividend" || e.type === "transfer_in") return s + e.amount - costs;
    if (e.type === "withdrawal" || e.type === "buy" || e.type === "fee" || e.type === "tax" || e.type === "transfer_out") return s - e.amount - costs;
    return s - costs;
  }, 0);
  return Math.round(v * 100) / 100;
}
/** Signed contribution of one cash event; mirrors cashSummary (fees and taxes always reduce). */
export function flowAmount(e: FlowEvent) {
  const costs = e.fees + e.taxes + e.withholding;
  if (e.type === "deposit") return e.amount - costs;
  if (e.type === "withdrawal" || e.type === "fee" || e.type === "tax") return -e.amount - costs;
  return 0;
}
/**
 * Value of a support at a date: latest manual valuation plus distinct allocations (buy +, sell −, by amount) and interest (+)
 * recorded on this support strictly after it. Account deposits are never attributed to a support.
 * A negative result is reported as unavailable, never clamped.
 */
export function supportValue(r: FinancialRegistry, i: FinancialInstrument, events: readonly FlowEvent[], date: string) {
  const valuation = latestValuation(r, i.id, date);
  const flows = events.filter(e => e.instrumentId === i.id && e.accountId === i.accountId && (e.type === "buy" || e.type === "sell" || e.type === "interest") && e.currency === "EUR" && e.operationDate <= date && (!valuation || e.operationDate > valuation.date));
  const flow = Math.round(flows.reduce((s, e) => s + (e.type === "sell" ? -e.amount : e.amount), 0) * 100) / 100;
  const direct = flows.length > 0;
  if (!valuation && !flows.length) return { valuation, flow: 0, flows, direct, value: null as number | null };
  const value = Math.round(((valuation?.value ?? 0) + flow) * 100) / 100;
  return { valuation, flow, flows, direct, value: value < 0 ? null : value };
}
/** Only explicit, active new accounts/supports with real dated valuations or documented contributions enter the additional actual total. Never the frozen allocation engine. */
export function registryLines(r: FinancialRegistry, w: Wealth, date: string, events: readonly FlowEvent[] = [], opts: { inactiveAccounts?: boolean } = {}) {
  const accounts = visibleAccounts(r, w);
  // Deactivating an account never removes its assets from the real wealth; the reference scope keeps its own rule.
  return r.instruments.filter(i => !i.legacyRef && i.active && accounts.some(a => a.id === i.accountId && (a.active || opts.inactiveAccounts === true))).map(i => ({ instrument: i, ...supportValue(r, i, events, date) }));
}
export function registryTotal(r: FinancialRegistry, w: Wealth, date: string, events: readonly FlowEvent[] = []) { return Math.round(registryLines(r, w, date, events).reduce((s, x) => s + (x.value ?? 0), 0) * 100) / 100; }
/** Real accounts linked to each existing target envelope (e.g. AV), and the envelope's own legacy holdings, for display only. */
export function envelopeLinks(r: FinancialRegistry, w: Wealth, date: string, events: readonly FlowEvent[] = []) {
  const lines = registryLines(r, w, date, events);
  return w.accounts.map(env => {
    const linked = r.accounts.filter(a => !a.legacyId && a.targetAccountId === env.id).map(a => { const invested = Math.round(lines.filter(l => l.instrument.accountId === a.id).reduce((s, l) => s + (l.value ?? 0), 0) * 100) / 100; const cash = contractCash(r, a.id, events, date); return { account: a, invested, cash, value: Math.round((invested + (cash ?? 0)) * 100) / 100 }; });
    const legacyValue = Math.round(w.holdings.filter(h => h.accountId === env.id).reduce((s, h) => s + holdingValue(h), 0) * 100) / 100;
    const linkedValue = linked.reduce((s, x) => s + x.value, 0);
    return { envelope: env, linked, legacyValue, linkedValue, overlap: linkedValue > 0 && legacyValue > 0 };
  }).filter(x => x.linked.length > 0);
}
/** Lists every element still referencing an account/instrument. Deletion is allowed only when empty; never cascades. */
export function deletionBlockers(r: FinancialRegistry, kind: "account" | "instrument", id: string, events: readonly FlowEvent[]) {
  const out: string[] = [];
  const fmt = (es: readonly FlowEvent[]) => `${es.length} opération(s) du grand livre (${[...new Set(es.map(e => e.operationDate))].sort().slice(0, 5).join(", ")}${es.length > 5 ? "…" : ""})`;
  if (kind === "account") {
    const a = r.accounts.find(x => x.id === id);
    if (!a) return ["Compte introuvable dans le registre."];
    if (a.legacyId) return ["Compte existant (PEA, CTO ou enveloppe) : il ne peut pas être supprimé ici ; désactivez-le."];
    const inst = r.instruments.filter(i => i.accountId === id);
    if (inst.length) out.push(`Instrument(s) rattaché(s) : ${inst.map(i => i.name).join(", ")}. Supprimez-les ou déplacez-les d’abord.`);
    const vals = r.valuations.filter(v => v.accountId === id);
    if (vals.length) out.push(`${vals.length} valorisation(s) enregistrée(s).`);
    const es = events.filter(e => e.accountId === id);
    if (es.length) out.push(`${fmt(es)}. Supprimez-les d’abord dans Historique si elles sont erronées.`);
  } else {
    const i = r.instruments.find(x => x.id === id);
    if (!i) return ["Instrument introuvable dans le registre."];
    if (i.legacyRef) return ["Position existante : elle ne peut pas être supprimée ici ; désactivez-la."];
    const vals = r.valuations.filter(v => v.instrumentId === id);
    if (vals.length) out.push(`${vals.length} valorisation(s) enregistrée(s), historique conservé.`);
    if ((r.etfTargets ?? []).some(t => t.weights.some(x => x.instrumentId === id))) out.push("Pondération ETF enregistrée dans l’historique du compte.");
    const es = events.filter(e => e.instrumentId === id || (i.isin && e.accountId === i.accountId && e.isin === i.isin));
    if (es.length) out.push(`${fmt(es)}. Supprimez-les d’abord dans Historique si elles sont erronées.`);
  }
  return out;
}
export function deleteAccount(r: FinancialRegistry, id: string, events: readonly FlowEvent[]) {
  const b = deletionBlockers(r, "account", id, events); if (b.length) throw new Error(`Suppression impossible : ${b.join(" ")}`);
  return registrySchema.parse({ ...r, accounts: r.accounts.filter(a => a.id !== id) });
}
export function deleteInstrument(r: FinancialRegistry, id: string, events: readonly FlowEvent[]) {
  const b = deletionBlockers(r, "instrument", id, events); if (b.length) throw new Error(`Suppression impossible : ${b.join(" ")}`);
  return registrySchema.parse({ ...r, instruments: r.instruments.filter(i => i.id !== id) });
}
export function saveAccount(r: FinancialRegistry, account: FinancialAccount) {
  return registrySchema.parse({ ...r, accounts: [...r.accounts.filter(x => x.id !== account.id), financialAccountSchema.parse(account)] });
}
export function saveInstrument(r: FinancialRegistry, i: FinancialInstrument) {
  const before = r.instruments.find(x => x.id === i.id);
  if (before && before.accountId !== i.accountId && r.valuations.some(v => v.instrumentId === i.id)) throw new Error("Compte associé protégé : des valorisations existent.");
  return registrySchema.parse({ ...r, instruments: [...r.instruments.filter(x => x.id !== i.id), financialInstrumentSchema.parse(i)] });
}
export function appendValuation(r: FinancialRegistry, v: Valuation, now: string) {
  const i = r.instruments.find(x => x.id === v.instrumentId);
  if (!i || i.legacyRef || !i.active) throw new Error("Instrument absent, inactif ou existant protégé.");
  if (v.date > now.slice(0, 10)) throw new Error("Date future refusée.");
  if (r.valuations.some(x => x.id === v.id)) throw new Error("Identifiant déjà enregistré.");
  if (!v.supersedes && effectiveValuations(r).some(x => x.instrumentId === v.instrumentId && x.date === v.date)) throw new Error("Une valorisation existe à cette date : choisissez Modifier (l’ancienne sera conservée).");
  if (v.supersedes && !effectiveValuations(r).some(x => x.id === v.supersedes)) throw new Error("Valorisation déjà corrigée.");
  return registrySchema.parse({ ...r, valuations: [...r.valuations, valuationSchema.parse(v)] });
}
/**
 * Automatic quote valuation: at most one per instrument and day. A new one replaces only the automatic valuation of
 * that same day (it inherits what that one corrected); a manual entry of the day stays the value of the day (refused),
 * and other days are never touched. Lines recorded before this rule are left as they are.
 */
export function recordQuoteValuation(r: FinancialRegistry, v: Valuation, now: string) {
  if (v.origin !== "quote") throw new Error("Seule une valorisation automatique issue d’un cours peut remplacer celle du jour.");
  const old = latestValuation(r, v.instrumentId, v.date);
  if (old?.date !== v.date) return appendValuation(r, { ...v, supersedes: null }, now);
  if (old.origin !== "quote") throw new Error("Une valorisation manuelle existe déjà à cette date : elle reste la valeur du jour, aucun cours n’est enregistré.");
  return appendValuation({ ...r, valuations: r.valuations.filter(x => x.id !== old.id) }, { ...v, supersedes: old.supersedes }, now);
}
/** Write-boundary check: a valuation may disappear only as the automatic one of a day replaced by a newer automatic one of that day. */
export function replacedByQuote(before: FinancialRegistry, next: FinancialRegistry, removed: Valuation) {
  if (removed.origin !== "quote" || before.valuations.some(x => x.supersedes === removed.id)) return false;
  const successors = next.valuations.filter(n => !before.valuations.some(x => x.id === n.id) && n.origin === "quote" && n.instrumentId === removed.instrumentId && n.accountId === removed.accountId && n.date === removed.date);
  return successors.length === 1 && successors[0]?.supersedes === removed.supersedes && !next.valuations.some(x => x.supersedes === successors[0]?.id);
}
/** Returns observed dates only. Unknown external flows break performance, rather than inventing investment returns. */
export function registryHistory(r: FinancialRegistry, accountId: string) {
  const vs = effectiveValuations(r).filter(v => v.accountId === accountId);
  const dates = [...new Set(vs.map(v => v.date))].sort();
  let previous: number | null = null, index: number | null = 1;
  return dates.map(d => {
    const ids = [...new Set(vs.filter(v => v.date <= d).map(v => v.instrumentId))];
    const value = ids.reduce((s, id) => s + (vs.filter(v => v.instrumentId === id && v.date <= d).at(-1)?.value ?? 0), 0);
    const current = vs.filter(v => v.date === d);
    const flow = current.every(v => v.externalFlow !== null) ? current.reduce((s, v) => s + (v.externalFlow ?? 0), 0) : null;
    if (previous !== null) index = index === null || flow === null || previous <= 0 ? null : index * (value - flow) / previous;
    previous = value;
    return { date: d, value, performance: index === null ? null : (index - 1) * 100, flow };
  });
}
const PROVIDER_LABEL = { yahoo: "Yahoo Finance", euronext: "Euronext" } as const;
/** Display label of a valuation source; an unrecorded provider is reported as such, never guessed. */
export function valuationSourceLabel(v: Pick<Valuation, "origin" | "quote"> | null | undefined): string {
  if (!v) return "Aucune valorisation";
  if (v.origin !== "quote") return "Valorisation manuelle";
  return v.quote?.provider ? `Cours automatique — ${PROVIDER_LABEL[v.quote.provider]}` : "Automatique — fournisseur non enregistré";
}
/** Validated automatic quote → dated total valuation of the newly entered quantity; no legacy state is reachable. */
export function valuationFromQuote(i: FinancialInstrument, result: MarketResult, fx: FxSnapshot | null, now: string, id: string): Valuation {
  const q = result.quote, identity = result.resolution.verified;
  if (i.legacyRef || i.mode !== "auto" || !q || result.error || !identity || !["verified", "corrected"].includes(result.resolution.status)) throw new Error(result.error ?? (result.resolution.issues.join(" ") || "Cours non vérifié : saisie manuelle disponible."));
  if (identity.isin !== i.isin || identity.currency !== i.currency) throw new Error("Identité ou devise différente : cours non appliqué.");
  const problem = quoteProblem(q, i.currency, { price: null, currency: i.currency }, new Date(now));
  if (problem) throw new Error(problem.reject ?? problem.review);
  const rate = q.currency === "EUR" ? 1 : fx?.rates[q.currency];
  if (!rate || rate <= 0) throw new Error("Taux BCE indisponible : dernier montant conservé.");
  const provider = q.source?.provider ?? (result.resolution.provider === "yahoo" || result.resolution.provider === "euronext" ? result.resolution.provider : undefined);
  return valuationSchema.parse({ id, instrumentId: i.id, accountId: i.accountId, date: q.timestamp.slice(0, 10), value: Math.round(i.quantity * q.price / rate * 100) / 100,
    at: now, comment: "Cours vérifié", supersedes: null, origin: "quote", externalFlow: null,
    quote: { price: q.price, currency: q.currency, symbol: result.resolution.symbol ?? "", exchange: identity.exchange, fxRate: 1 / rate, fxDate: fx?.date ?? q.timestamp.slice(0, 10), ...(provider ? { provider } : {}), fetchedAt: now, ...(z.string().datetime().safeParse(q.timestamp).success ? { marketAt: q.timestamp } : {}) } });
}export const UNINVESTED_CLASS = "uninvested";
/**
 * Real allocation view: adds, in memory, each active registry support of an account linked to an envelope
 * (e.g. Linxea Spirit 2 → AV) in its own class, and the contract's uninvested cash under UNINVESTED_CLASS, which
 * is not a target class (counted in the envelope and the total, never in a class row). Targets, mapping and engines
 * are unchanged. Skipped when the envelope also has its own valued holdings (possible double counting). Never persisted.
 */
export function withLinkedSupports(r: FinancialRegistry, w: Wealth, date: string, events: readonly FlowEvent[] = []): Wealth {
  const overlapping = new Set(envelopeLinks(r, w, date, events).filter(e => e.overlap).map(e => e.envelope.id));
  const envOf = (accountId: string) => { const env = r.accounts.find(a => a.id === accountId)?.targetAccountId; return env && !overlapping.has(env) && w.accounts.some(a => a.id === env) ? env : null; };
  const base = { isin: "", ticker: "", exchange: "", kind: "value" as const, currency: "EUR", quantity: 0, price: null, fxRate: 1, fractional: false };
  const supports = registryLines(r, w, date, events).flatMap(l => {
    const env = envOf(l.instrument.accountId), cls = l.instrument.classId;
    // A class without a defined objective stays outside the score scope until the user sets one.
    if (!env || !cls || !w.classes.some(c => c.id === cls && c.targetDefined !== false) || !l.value) return [];
    return [{ ...base, id: `reg:${l.instrument.id}`, name: l.instrument.name, isin: l.instrument.isin, ticker: l.instrument.ticker, exchange: l.instrument.exchange, accountId: env, classId: cls, value: l.value, priceDate: l.valuation?.date ?? l.flows.reduce<string | null>((m, e) => !m || e.operationDate > m ? e.operationDate : m, null) }];
  });
  const cash = visibleAccounts(r, w).filter(a => !a.legacyId && a.active).flatMap(a => {
    const env = envOf(a.id), value = contractCash(r, a.id, events, date);
    if (!env || !value || value <= 0) return [];
    const last = events.filter(e => e.accountId === a.id && e.operationDate <= date).reduce<string | null>((m, e) => !m || e.operationDate > m ? e.operationDate : m, null);
    return [{ ...base, id: `cash:${a.id}`, name: `Liquidités non investies — ${a.name}`, accountId: env, classId: UNINVESTED_CLASS, value, priceDate: last }];
  });
  const extra = [...supports, ...cash];
  return extra.length ? { ...w, holdings: [...w.holdings, ...extra] } : w;
}

/**
 * Objective slots, in memory: every account created in Gestion that is not attached to another account's objective
 * gets its own line (objective undefined until the user sets it). Persisted only by the objectives form or the
 * classification write, never at hydration; the registry stays the source of the account name.
 */
export function withAccountObjectives(w: Wealth, r: FinancialRegistry): Wealth {
  const own = r.accounts.filter(a => !a.legacyId && !a.targetAccountId);
  const named = w.accounts.map(x => { const a = x.registry ? r.accounts.find(y => y.id === x.id) : undefined; return a && a.name !== x.name ? { ...x, name: a.name } : x; });
  const added = own.filter(a => !w.accounts.some(x => x.id === a.id)).map(a => ({ id: a.id, name: a.name, target: 0, fractionalAllowed: true, targetDefined: false, registry: true as const }));
  return added.length || named.some((x, k) => x !== w.accounts[k]) ? { ...w, accounts: [...named, ...added] } : w;
}

/** Journal lines for every account/instrument that differs between two registry versions. */
export function registryChanges(before: FinancialRegistry, next: FinancialRegistry, at: string): RegistryJournalEntry[] {
  const out: RegistryJournalEntry[] = [];
  const diff = <T extends { id: string; active: boolean }>(kind: "account" | "instrument", a: T[], b: T[]) => {
    for (const n of b) {
      const o = a.find(x => x.id === n.id);
      if (o && JSON.stringify(o) === JSON.stringify(n)) continue;
      const action = !o ? "creation" : o.active !== n.active && JSON.stringify({ ...o, active: n.active }) === JSON.stringify(n) ? (n.active ? "activation" : "desactivation") : "modification";
      out.push({ id: `${at}:${kind}:${n.id}`, at, kind, itemId: n.id, action, before: o ? { ...o } : null, after: { ...n } });
    }
    for (const o of a) if (!b.some(x => x.id === o.id)) out.push({ id: `${at}:${kind}:${o.id}`, at, kind, itemId: o.id, action: "suppression", before: { ...o }, after: null });
  };
  diff("account", before.accounts, next.accounts); diff("instrument", before.instruments, next.instruments);
  return out;
}
/** Last change date of an account or instrument, from the journal (null when changed before the journal existed). */
export function lastChange(r: FinancialRegistry, kind: "account" | "instrument", id: string) {
  return [...(r.journal ?? [])].reverse().find(j => j.kind === kind && j.itemId === id)?.at ?? null;
}
