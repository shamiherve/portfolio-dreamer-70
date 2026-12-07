import { readCompleteBackup } from "./backup-restoration";
import { atomicLocalWrite, snapshot, type LocalStorageAccess } from "./local-transaction";
import { WEALTH_KEY, wealthSchema, targetIssues, type Wealth, type TargetSet } from "./wealth";
import { PORTFOLIO_KEY, portfolioSchema, applyTargets, extraTargetWeights, type Portfolio } from "./portfolio";
import { peaExtraEtfs } from "./pea-pocket";
import { readRegistry, withAccountObjectives } from "./financial-registry";

/**
 * The only path allowed to change targets (frozen elsewhere by business-guards): explicit user form, totals checked,
 * complete backup downloaded first, append-only history, nothing else in the record may change.
 * Score denominators come from valuations, never from targets, so they are unaffected.
 */
export const currentTargets = (w: Wealth): TargetSet => ({ accounts: w.accounts.map(a => a.targetDefined === false ? { id: a.id, target: a.target, defined: false } : { id: a.id, target: a.target }), classes: w.classes.map(c => c.targetDefined === false ? { id: c.id, target: c.target, defined: false } : { id: c.id, target: c.target }), mapping: w.mapping.map(m => ({ ...m })) });
const stable = (v: unknown): string => JSON.stringify(v, (_k, x) => x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b))) : x);
const ids = (t: TargetSet) => JSON.stringify([t.accounts.map(a => a.id), t.classes.map(c => c.id), t.mapping.map(m => `${m.accountId}|${m.classId}`)]);

export function applyWealthTargets(w: Wealth, next: TargetSet, at: string): Wealth {
  const before = currentTargets(w);
  if (ids(before) !== ids(next)) throw new Error("Comptes, classes et répartitions doivent rester les mêmes : seuls les pourcentages changent.");
  if (JSON.stringify(before) === JSON.stringify(next)) throw new Error("Aucun objectif modifié.");
  const result = wealthSchema.parse({
    ...w,
    accounts: w.accounts.map(a => { const n = next.accounts.find(x => x.id === a.id)!; const { targetDefined: _was, ...rest } = a; return n.defined === false ? { ...rest, target: 0, targetDefined: false } : { ...rest, target: n.target }; }),
    // An empty objective keeps the class explicitly undefined (0 in totals); a typed value defines it.
    classes: w.classes.map(c => { const n = next.classes.find(x => x.id === c.id)!; const { targetDefined: _was, ...rest } = c; return n.defined === false ? { ...rest, target: 0, targetDefined: false } : { ...rest, target: n.target }; }),
    mapping: next.mapping.map(m => ({ ...m })),
    targetHistory: [...(w.targetHistory ?? []), { id: `targets:${at}`, at, before, after: next }],
    updatedAt: at,
  });
  const issues = targetIssues(result);
  if (issues.length) throw new Error(issues.join(" "));
  return result;
}
export function writeWealthTargets(storage: LocalStorageAccess, next: TargetSet, expected: Record<string, string | null>, download: (content: string, name: string) => void) {
  if (JSON.stringify(snapshot(storage)) !== JSON.stringify(expected)) throw new Error("Les données ont changé : rechargez avant d’enregistrer.");
  const safety = readCompleteBackup(storage);
  const raw = storage.getItem(WEALTH_KEY);
  if (raw === null) throw new Error("Objectifs patrimoniaux absents de ce navigateur : rien à modifier.");
  // Accounts created in Gestion receive their objective line here, the first time objectives are saved.
  const before = withAccountObjectives(wealthSchema.parse(JSON.parse(raw)), readRegistry(storage));
  const result = applyWealthTargets(before, next, new Date().toISOString());
  const strip = (w: Wealth) => stable({ ...w, accounts: w.accounts.map(a => { const { targetDefined: _d, ...rest } = a; return { ...rest, target: 0 }; }), classes: w.classes.map(c => { const { targetDefined: _d, ...rest } = c; return { ...rest, target: 0 }; }), mapping: [], targetHistory: [], updatedAt: null });
  if (strip(before) !== strip(result)) throw new Error("Seuls les objectifs peuvent changer : refusé.");
  download(safety.content, safety.filename);
  atomicLocalWrite(storage, { [WEALTH_KEY]: JSON.stringify(result) }, safety.content, expected);
  return result;
}
/** ETF weights reuse the existing versioned target history (portfolio.targets) through applyTargets. */
/**
 * `extras` are the other active PEA ETF (created in Gestion): one with a weight joins the same dated version, one
 * left out has no objective. The four reference ETF always carry a weight; the whole version must total 100 %.
 */
export function applyEtfTargets(p: Portfolio, weights: { id: string; weight: number }[], at: string, extras: { id: string; name: string }[] = []): Portfolio {
  const unknown = weights.find(w => !p.positions.some(pos => pos.id === w.id) && !extras.some(e => e.id === w.id));
  if (unknown) throw new Error("ETF inconnu ou inactif dans le PEA : pondération refusée.");
  const added = extras.flatMap(e => { const w = weights.find(x => x.id === e.id); return w ? [{ id: e.id, name: e.name, weight: w.weight }] : []; });
  const current = extraTargetWeights(p);
  const same = p.positions.every(pos => weights.find(w => w.id === pos.id)?.weight === pos.target) && current.length === added.length && current.every(c => added.some(a => a.id === c.id && a.weight === c.weight));
  if (same) throw new Error("Aucune pondération modifiée.");
  return applyTargets(p, { id: `manual:${at}`, date: at.slice(0, 10), source: "Modification manuelle dans Equilibre", validatedAt: at, weights: [...p.positions.map(pos => ({ id: pos.id, name: pos.name, weight: weights.find(w => w.id === pos.id)?.weight ?? NaN })), ...added] });
}
export function writeEtfTargets(storage: LocalStorageAccess, weights: { id: string; weight: number }[], expected: Record<string, string | null>, download: (content: string, name: string) => void) {
  if (JSON.stringify(snapshot(storage)) !== JSON.stringify(expected)) throw new Error("Les données ont changé : rechargez avant d’enregistrer.");
  const safety = readCompleteBackup(storage);
  const raw = storage.getItem(PORTFOLIO_KEY);
  if (raw === null) throw new Error("Portefeuille ETF absent de ce navigateur : rien à modifier.");
  const before = portfolioSchema.parse(JSON.parse(raw));
  const result = applyEtfTargets(before, weights, new Date().toISOString(), peaExtraEtfs(readRegistry(storage)).filter(i => i.active).map(i => ({ id: i.id, name: i.name })));
  const strip = (p: Portfolio) => stable({ ...p, positions: p.positions.map(x => ({ ...x, target: 0 })), targets: [], activeTargetId: null, updatedAt: null });
  if (strip(before) !== strip(result)) throw new Error("Seules les pondérations peuvent changer : refusé.");
  if (before.targets.some((t, k) => JSON.stringify(result.targets[k]) !== JSON.stringify(t))) throw new Error("Historique des pondérations altéré : refusé.");
  download(safety.content, safety.filename);
  atomicLocalWrite(storage, { [PORTFOLIO_KEY]: JSON.stringify(result) }, safety.content, expected);
  return result;
}
