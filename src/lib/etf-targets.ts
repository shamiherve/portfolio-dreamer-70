import { registrySchema, type EtfTargetSet, type FinancialInstrument, type FinancialRegistry } from "./financial-registry";
import { ETF_ACCOUNT } from "./wealth";

/**
 * ETF weights per account, independent from one another and from the account, category and class objectives.
 * Display and control only: nothing here enters a total, a score or the buy-only engine. The PEA pocket keeps its
 * own protected weights in the ETF portfolio; no set is ever copied from one account to another.
 */
export const accountEtfs = (r: FinancialRegistry, accountId: string): FinancialInstrument[] => r.instruments.filter(i => !i.legacyRef && i.type === "etf" && i.accountId === accountId);
export const activeEtfTargets = (r: FinancialRegistry, accountId: string): EtfTargetSet | null => [...(r.etfTargets ?? [])].reverse().find(t => t.accountId === accountId) ?? null;
export const etfTargetHistory = (r: FinancialRegistry, accountId: string) => (r.etfTargets ?? []).filter(t => t.accountId === accountId);

/** Appends a new set for one account. Omitted ETFs have no objective; an empty list removes every ETF objective of the account. */
export function setAccountEtfTargets(r: FinancialRegistry, accountId: string, weights: { instrumentId: string; weight: number }[], at: string): FinancialRegistry {
  if (accountId === ETF_ACCOUNT) throw new Error("Les pondérations du PEA se modifient dans leur propre formulaire.");
  const etfs = accountEtfs(r, accountId);
  for (const x of weights) {
    const i = etfs.find(e => e.id === x.instrumentId);
    if (!i) throw new Error("ETF inconnu dans ce compte.");
    if (!i.active) throw new Error(`${i.name} est désactivé : il ne peut pas recevoir d’objectif.`);
    if (!Number.isFinite(x.weight) || x.weight < 0 || x.weight > 100) throw new Error("Chaque pondération doit être un nombre entre 0 et 100.");
  }
  const total = weights.reduce((s, x) => s + x.weight, 0);
  if (weights.length && Math.abs(total - 100) >= 0.01) throw new Error(`Les pondérations de ce compte totalisent ${total.toFixed(2)} % au lieu de 100 %.`);
  const current = activeEtfTargets(r, accountId)?.weights ?? [];
  const key = (ws: { instrumentId: string; weight: number }[]) => JSON.stringify([...ws].sort((a, b) => a.instrumentId.localeCompare(b.instrumentId)).map(x => [x.instrumentId, x.weight]));
  if (key(current) === key(weights)) throw new Error("Aucune pondération modifiée.");
  return registrySchema.parse({ ...r, etfTargets: [...(r.etfTargets ?? []), { id: `etf-targets:${accountId}:${at}`, accountId, at, weights: weights.map(x => ({ instrumentId: x.instrumentId, weight: x.weight })) }] });
}

export interface EtfPocketRow { instrument: FinancialInstrument; value: number | null; actual: number | null; target: number | null; diffPp: number | null }
/** Current pocket of one account against its own weights. Problems are reported, never corrected. */
export function etfPocket(r: FinancialRegistry, accountId: string, values: ReadonlyMap<string, number | null>) {
  const set = activeEtfTargets(r, accountId), weight = (id: string) => set?.weights.find(x => x.instrumentId === id)?.weight ?? null;
  const listed = r.instruments.filter(i => !i.legacyRef && i.accountId === accountId && (i.type === "etf" ? i.active || weight(i.id) !== null : weight(i.id) !== null));
  const total = listed.reduce((s, i) => s + (i.active ? values.get(i.id) ?? 0 : 0), 0);
  const rows: EtfPocketRow[] = listed.map(i => {
    const value = i.active ? values.get(i.id) ?? null : null, target = weight(i.id);
    const actual = value === null || total <= 0 ? null : value / total * 100;
    return { instrument: i, value, actual, target, diffPp: actual === null || target === null ? null : actual - target };
  });
  const defined = rows.some(x => x.target !== null), issues: string[] = [];
  for (const x of rows) {
    if (x.target !== null && !x.instrument.active) issues.push(`${x.instrument.name} est désactivé mais conserve un objectif de ${x.target} % : modifiez les pondérations de ce compte.`);
    else if (x.target !== null && x.instrument.type !== "etf") issues.push(`${x.instrument.name} n’est plus un ETF mais conserve un objectif de ${x.target} % : modifiez les pondérations de ce compte.`);
    else if (x.target === null && defined) issues.push(`${x.instrument.name} n’a pas d’objectif ETF : il reste compté dans le patrimoine et le score.`);
  }
  return { rows, total, defined, issues, set };
}
