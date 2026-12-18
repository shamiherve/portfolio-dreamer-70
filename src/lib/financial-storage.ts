import { readCompleteBackup } from "./backup-restoration";
import { atomicLocalWrite, snapshot, type LocalStorageAccess } from "./local-transaction";
import { registryChanges, validateRegistry, readRegistry, visibleInstruments, emptyRegistry, deletionBlockers, replacedByQuote, REGISTRY_KEY, type FinancialRegistry } from "./financial-registry";
import { assertNoNewIdentityIssues } from "./business-guards";

/** Recheck current browser references, download verified complete backup, then journal only the independent registry. */
export function writeRegistry(storage: LocalStorageAccess, update: (r: FinancialRegistry) => FinancialRegistry, expected: Record<string, string | null>, download: (content: string, name: string) => void) {
  const safety = readCompleteBackup(storage);
  const before = readRegistry(storage);
  const updated = update(before);
  const at = new Date().toISOString();
  const next = validateRegistry({ ...updated, journal: [...(before.journal ?? []), ...registryChanges(before, updated, at)] }, safety.backup.portfolio, safety.backup.wealth, true);
  if ((before.journal ?? []).some((j, k) => JSON.stringify(next.journal?.[k]) !== JSON.stringify(j))) throw new Error("Le journal des modifications serait altéré : refusé.");
  if ((before.etfTargets ?? []).some((t, k) => JSON.stringify(next.etfTargets?.[k]) !== JSON.stringify(t))) throw new Error("L’historique des pondérations ETF serait altéré : refusé.");
  const p = safety.backup.portfolio, w = safety.backup.wealth;
  assertNoNewIdentityIssues({ p, w, r: before }, { p, w, r: next });
  for (const i of next.instruments.filter(x => x.legacyRef)) {
    if (before.instruments.some(old => JSON.stringify(old) === JSON.stringify(i))) continue;
    const original = visibleInstruments(emptyRegistry(), p, w).find(x => x.id === i.legacyRef);
    if (!original || ["id", "accountId", "isin", "ticker", "exchange", "currency", "type", "quantity", "mode", "classId"].some(k => original[k as keyof typeof original] !== i[k as keyof typeof i])) throw new Error("Identité, quantité et cotation existantes protégées.");
  }
  if (before.valuations.some(v => !next.valuations.some(n => JSON.stringify(n) === JSON.stringify(v)) && !replacedByQuote(before, next, v))) throw new Error("Les valorisations précédentes ne peuvent pas être supprimées ou écrasées.");
  // Deletion is explicit and never cascades: each removed item must be free of instruments, valuations and ledger events, rechecked here against current data.
  const events = safety.backup.ledger.events;
  for (const a of before.accounts.filter(a => !next.accounts.some(n => n.id === a.id))) { const b = deletionBlockers(before, "account", a.id, events); if (b.length) throw new Error(`Suppression de « ${a.name} » impossible : ${b.join(" ")}`); }
  for (const i of before.instruments.filter(i => !next.instruments.some(n => n.id === i.id))) { const b = deletionBlockers(before, "instrument", i.id, events); if (b.length) throw new Error(`Suppression de « ${i.name} » impossible : ${b.join(" ")}`); }
  for (const i of before.instruments.filter(i => !next.instruments.some(n => n.id === i.id))) if (safety.backup.portfolio.targets.some(t => t.weights.some(x => x.id === i.id))) throw new Error(`Suppression de « ${i.name} » impossible : une pondération ETF du PEA est enregistrée dans l’historique. Désactivez-le à la place.`);
  for (const i of before.instruments) if (next.instruments.find(n => n.id === i.id)?.accountId !== i.accountId && before.valuations.some(v => v.instrumentId === i.id)) throw new Error("Compte associé protégé : des valorisations existent.");
  const incoming = next.valuations.filter(v => !before.valuations.some(old => old.id === v.id));
  for (const old of before.instruments) if (safety.backup.ledger.events.some(e => e.instrumentId === old.id)) {
    const i = next.instruments.find(x => x.id === old.id);
    if (!i || i.isin !== old.isin || i.accountId !== old.accountId) throw new Error("Instrument référencé par les opérations : identité et compte protégés.");
  }
  if (incoming.some(v => !next.accounts.some(a => a.id === v.accountId && a.active) && !["pea", "cto"].includes(v.accountId))) throw new Error("Compte inactif : valorisation refusée.");
  if (JSON.stringify(snapshot(storage)) !== JSON.stringify(expected)) throw new Error("Les données ont changé : rechargez avant d’enregistrer.");
  download(safety.content, safety.filename);
  atomicLocalWrite(storage, { [REGISTRY_KEY]: JSON.stringify(next) }, safety.content, expected);
  return next;
}