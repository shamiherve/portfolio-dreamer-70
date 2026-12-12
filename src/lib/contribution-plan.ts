import { computeRebalance } from "./rebalance";
import { analyse, simulateContribution, unifiedLines, ETF_ACCOUNT, ETF_CLASS, type Holding, type Wealth } from "./wealth";
import type { Portfolio, Position } from "./portfolio";
import type { FinancialRegistry, FlowEvent } from "./financial-registry";
import { ALL_ACCOUNTS, allocationCells, minimalToTargets, optimizeAllAccounts, type CellSplit } from "./contribution";
import { activeEtfTargets } from "./etf-targets";
import { unit } from "./pea-pocket";

/**
 * Executable layer of the contribution simulator. The theoretical split still comes from the unchanged engines
 * (optimizeAllAccounts, simulateContribution, minimalToTargets); this module only decides what can really be bought:
 * whole units of supports that carry their own objective (ETF weights). Money aimed at a class whose supports have
 * no individual objective is left as cash, never spread by an invented objective: objectives are allocation
 * guides, never purchase obligations, and the choice of a stock, gold or fund support stays with the user.
 * Read-only: nothing is persisted.
 */
export const ALL_CLASSES = "all";
export type LeftoverReason = "none" | "whole-units" | "degrades" | "no-objective" | "no-price";
export interface PocketLine { id: string; name: string; quantity: number; price: number | null; target: number; buyable: boolean }
export interface UnitPlan { units: Map<string, number>; spent: number; exact: boolean; reason: LeftoverReason; lossBefore: number; lossAfter: number; cheapest: number | null }

const SEARCH_LIMIT = 2_000_000;
const EPS = 1e-9;

/**
 * Whole-unit purchases inside one pocket, never above the budget. Rule, in order: never worsen the pocket's current
 * squared gap to its weights; prefer combinations leaving less than the cheapest buyable unit; among those, the
 * smallest gap; then the largest amount; then a fixed order by support id. Exhaustive up to SEARCH_LIMIT
 * combinations; beyond, restricted to a window around the continuous split and reported as not exact.
 */
export function searchUnits(lines: readonly PocketLine[], budget: number): UnitPlan {
  const all = [...lines].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const value = all.map(l => l.quantity * (l.price ?? 0));
  const base = value.reduce((s, v) => s + v, 0);
  const lossOf = (add: readonly number[]) => {
    const total = base + add.reduce((s, v) => s + v, 0);
    return all.reduce((s, l, i) => s + ((total > 0 ? (value[i]! + add[i]!) / total * 100 : 0) - l.target) ** 2, 0);
  };
  const zero = all.map(() => 0);
  const lossBefore = lossOf(zero);
  const none = (reason: LeftoverReason, cheapest: number | null = null): UnitPlan => ({ units: new Map(), spent: 0, exact: true, reason, lossBefore, lossAfter: lossBefore, cheapest });
  if (all.some(l => (l.target > 0 || l.quantity > 0) && !(l.price !== null && l.price > 0))) return none("no-price");
  // Buyable supports, most expensive first so that the cheapest one closes every combination.
  const idx = all.map((_, i) => i).filter(i => all[i]!.buyable && all[i]!.target > 0).sort((a, b) => all[b]!.price! - all[a]!.price! || a - b);
  if (!idx.length) return none("no-objective");
  const price = idx.map(i => all[i]!.price!);
  const n = idx.length, last = n - 1, cheapest = price[last]!;
  const safe = Number.isFinite(budget) && budget > 0 ? budget : 0;
  if (safe + EPS < cheapest) return none("whole-units", cheapest);
  const max = price.map(p => Math.floor((safe + EPS) / p));
  const continuous = computeRebalance(all.map((l, i) => ({ id: l.id, name: l.name, value: value[i]!, target: l.buyable ? l.target : 0 })), safe).lines;
  const centre = idx.map((i, k) => Math.floor(continuous[i]!.injected / price[k]!));
  const ranges = (dims: number) => {
    const size = max.slice(0, dims).reduce((s, m) => s * (m + 1), 1);
    if (size <= SEARCH_LIMIT) return { exact: true, lo: max.map(() => 0), hi: [...max] };
    const k = Math.max(1, Math.floor((Math.pow(SEARCH_LIMIT, 1 / dims) - 1) / 2));
    return { exact: false, lo: centre.map(c => Math.max(0, c - k)), hi: centre.map((c, i) => Math.min(max[i]!, c + k)) };
  };
  let best: { q: number[]; loss: number; spent: number } | null = null;
  const q = new Array<number>(n).fill(0), add = [...zero];
  const better = (loss: number, spent: number, spendFirst: boolean) => {
    if (!best) return true;
    if (spendFirst && Math.abs(spent - best.spent) > EPS) return spent > best.spent;
    if (Math.abs(loss - best.loss) > 1e-12) return loss < best.loss;
    if (Math.abs(spent - best.spent) > EPS) return spent > best.spent;
    // Fixed order by support id: the result never depends on how the supports are listed.
    const order = idx.map((i, k) => [i, k] as const).sort((a, b) => a[0] - b[0]);
    for (const [, k] of order) if (q[k] !== best.q[k]) return q[k]! > best.q[k]!;
    return false;
  };
  const consider = (spent: number, spendFirst: boolean) => {
    const loss = lossOf(add);
    if (loss > lossBefore + EPS) return; // An extra purchase that worsens the pocket is never made.
    if (better(loss, spent, spendFirst)) best = { q: [...q], loss, spent };
  };
  const walk = (k: number, remaining: number, spent: number, r: { lo: number[]; hi: number[] }, closing: boolean) => {
    const p = price[k]!, fit = Math.floor((remaining + EPS) / p);
    if (k === last && closing) { q[k] = fit; add[idx[k]!] = fit * p; consider(spent + fit * p, false); return; }
    const hi = Math.min(r.hi[k]!, fit);
    for (let u = k === last ? 0 : r.lo[k]!; u <= hi; u++) {
      q[k] = u; add[idx[k]!] = u * p;
      if (k === last) consider(spent + u * p, true); else walk(k + 1, remaining - u * p, spent + u * p, r, closing);
    }
    q[k] = 0; add[idx[k]!] = 0;
  };
  // Pass 1: combinations that cannot take one more unit (rest below the cheapest price).
  let r = ranges(last); let exact = r.exact;
  walk(0, safe, 0, r, true);
  let reason: LeftoverReason = "whole-units";
  if (!best) {
    // Pass 2: every remaining purchase would worsen the pocket; keep the largest amount that does not.
    r = ranges(n); exact = r.exact;
    walk(0, safe, 0, r, false);
    reason = "degrades";
  }
  const found = best as { q: number[]; loss: number; spent: number } | null;
  if (!found) return { ...none("degrades", cheapest), exact };
  const units = new Map<string, number>();
  idx.forEach((i, k) => { if (found.q[k]! > 0) units.set(all[i]!.id, found.q[k]!); });
  return { units, spent: found.spent, exact, reason: safe - found.spent < 0.005 ? "none" : reason, lossBefore, lossAfter: found.loss, cheapest };
}

/** Classes offered for a destination: active classes with an account × class objective or a support already held there. */
export function classChoices(portfolio: Portfolio, w: Wealth, r: FinancialRegistry, accountId: string): { id: string; name: string }[] {
  const ids = accountIds(r, accountId);
  const inAccount = (a: string) => accountId === ALL_ACCOUNTS || a === accountId;
  const held = new Set(unifiedLines(portfolio, w).filter(l => inAccount(l.accountId) && l.value > 0).map(l => l.classId));
  for (const i of r.instruments) if (!i.legacyRef && i.active && i.classId && (accountId === ALL_ACCOUNTS || ids.has(i.accountId))) held.add(i.classId);
  return w.classes.filter(c => c.active !== false && (held.has(c.id) || w.mapping.some(m => m.classId === c.id && m.target > 0 && inAccount(m.accountId)))).map(c => ({ id: c.id, name: c.name }));
}
/** An objective account and the Gestion contracts attached to it. */
const accountIds = (r: FinancialRegistry, accountId: string) => new Set([accountId, ...r.accounts.filter(a => a.targetAccountId === accountId || a.legacyId === accountId).map(a => a.id)]);

/** Unchanged theoretical engines, restricted to the destination the user chose; a chosen cell receives everything. */
export function theoreticalSplit(portfolio: Portfolio, w: Wealth, amount: number, accountId: string, classId: string): { split: CellSplit[]; unallocated: number; unmapped: { name: string; value: number }[] } {
  const safe = Number.isFinite(amount) && amount > 0 ? amount : 0;
  if (accountId === ALL_ACCOUNTS && classId === ALL_CLASSES) { const o = optimizeAllAccounts(portfolio, w, safe); return { split: o.split, unallocated: o.unallocated, unmapped: o.unmapped }; }
  if (classId === ALL_CLASSES) { const s = simulateContribution(portfolio, w, safe, accountId); return { split: s.split.map(x => ({ accountId, classId: x.classId, value: x.value })), unallocated: s.unallocated, unmapped: [] }; }
  if (accountId !== ALL_ACCOUNTS) return { split: [{ accountId, classId, value: safe }], unallocated: 0, unmapped: [] };
  const cells = allocationCells(portfolio, w).cells.filter(c => c.classId === classId);
  if (!cells.length) return { split: [], unallocated: safe, unmapped: [] };
  const lines = computeRebalance(cells.map(c => ({ id: c.accountId, name: c.accountId, value: c.value, target: c.target })), safe).lines;
  return { split: cells.map((c, i) => ({ accountId: c.accountId, classId, value: lines[i]!.injected })), unallocated: 0, unmapped: [] };
}

export interface PlanContext { portfolio: Portfolio; wealth: Wealth; registry: FinancialRegistry; events: readonly FlowEvent[]; date: string; pea: Position[] }
export interface Purchase { id: string; name: string; units: number; price: number; amount: number }
export interface PlanCell { accountId: string; classId: string; theoretical: number; invested: number; leftover: number; kept: number; remainder: number; reason: LeftoverReason; exact: boolean; cheapest: number | null; purchases: Purchase[]; withoutObjective: string[] }

/** Pockets of supports with their own objective inside one account × class cell. */
function pockets(c: PlanContext, accountId: string, classId: string): { lines: PocketLine[]; withoutObjective: string[] } [] {
  const out: { lines: PocketLine[]; withoutObjective: string[] }[] = [];
  if (accountId === ETF_ACCOUNT && classId === ETF_CLASS) {
    const without = c.registry.instruments.filter(i => !i.legacyRef && i.active && i.type === "etf" && i.accountId === ETF_ACCOUNT && !c.pea.some(p => p.id === i.id)).map(i => i.name);
    out.push({ lines: c.pea.map(p => ({ id: p.id, name: p.name, quantity: p.quantity, price: p.price, target: p.target, buyable: true })), withoutObjective: without });
    return out;
  }
  for (const id of [...accountIds(c.registry, accountId)].sort()) {
    const own = c.registry.instruments.filter(i => !i.legacyRef && i.active && i.accountId === id);
    const set = activeEtfTargets(c.registry, id);
    const weighted = own.filter(i => i.type === "etf" && set?.weights.some(x => x.instrumentId === i.id && x.weight > 0));
    const without = own.filter(i => i.classId === classId && !weighted.includes(i)).map(i => i.name);
    const lines = weighted.map(i => ({ id: i.id, name: i.name, quantity: i.quantity, price: unit(c.registry, i, c.events, c.date).price, target: set!.weights.find(x => x.instrumentId === i.id)!.weight, buyable: i.classId === classId }));
    if (lines.some(l => l.buyable) || without.length) out.push({ lines: lines.some(l => l.buyable) ? lines : [], withoutObjective: without });
  }
  return out;
}

const simHoldings = (cells: { accountId: string; classId: string; value: number }[]): Holding[] => cells.filter(s => s.value > 1e-9).map(s => ({ id: `sim-${s.accountId}-${s.classId}`, name: "Apport simulé", isin: "", ticker: "", exchange: "", accountId: s.accountId, classId: s.classId, kind: "value", currency: "EUR", quantity: 0, price: null, fxRate: 1, fractional: false, value: s.value, priceDate: null }));

/** Turns a theoretical split into purchases that can really be made; scores are computed on those purchases only. */
export function executeSplit(c: PlanContext, split: CellSplit[], amount: number) {
  const before = analyse(c.portfolio, c.wealth);
  const cells: PlanCell[] = split.filter(s => s.value > 0.005).map(s => {
    let left = s.value, reason: LeftoverReason = "no-objective", exact = true, cheapest: number | null = null;
    const purchases: Purchase[] = [], withoutObjective: string[] = [];
    for (const p of pockets(c, s.accountId, s.classId)) {
      withoutObjective.push(...p.withoutObjective);
      if (!p.lines.length) continue;
      const plan = searchUnits(p.lines, left);
      for (const l of p.lines) { const u = plan.units.get(l.id) ?? 0; if (u > 0) purchases.push({ id: l.id, name: l.name, units: u, price: l.price!, amount: u * l.price! }); }
      left -= plan.spent; reason = plan.reason; exact = exact && plan.exact; cheapest = plan.cheapest;
    }
    const invested = s.value - left, leftover = Math.max(0, left), why: LeftoverReason = left < 0.005 ? "none" : reason;
    // « kept »: no support was chosen, the user decides; « remainder »: what the ETF whole-unit purchases could not place.
    const kept = why === "no-objective" ? leftover : 0, remainder = why === "none" || why === "no-objective" ? 0 : leftover;
    return { accountId: s.accountId, classId: s.classId, theoretical: s.value, invested, leftover, kept, remainder, reason: why, exact, cheapest, purchases, withoutObjective };
  });
  const invested = cells.reduce((t, x) => t + x.invested, 0);
  const safe = Number.isFinite(amount) && amount > 0 ? amount : 0;
  const after = analyse(c.portfolio, { ...c.wealth, holdings: [...c.wealth.holdings, ...simHoldings(cells.map(x => ({ accountId: x.accountId, classId: x.classId, value: x.invested })))] });
  const theoreticalAfter = analyse(c.portfolio, { ...c.wealth, holdings: [...c.wealth.holdings, ...simHoldings(split)] });
  const kept = cells.reduce((t, x) => t + x.kept, 0), remainder = cells.reduce((t, x) => t + x.remainder, 0);
  return { amount: safe, before, after, theoreticalAfter, cells, invested, kept, remainder, leftover: Math.max(0, safe - invested), exact: cells.every(x => x.exact) };
}

/** « Simuler un apport »: theoretical destination, then executable purchases. */
export function simulatePlan(c: PlanContext, amount: number, accountId: string, classId: string) {
  const t = theoreticalSplit(c.portfolio, c.wealth, amount, accountId, classId);
  return { ...executeSplit(c, t.split, amount), unallocated: t.unallocated, unmapped: t.unmapped };
}

/**
 * « Atteindre mes cibles ». Without a destination: the unchanged minimal injection for every objective. With one:
 * the amount that brings that account, class or account × class cell to its own objective, everything else unchanged.
 */
export function targetPlan(c: PlanContext, accountId: string, classId: string) {
  const before = analyse(c.portfolio, c.wealth);
  const fail = (problem: string, unmapped: { name: string; value: number }[] = []) => ({ possible: false as const, problem, unmapped, before });
  let need: number; let split: CellSplit[]; let unmapped: { name: string; value: number }[] = [];
  if (accountId === ALL_ACCOUNTS && classId === ALL_CLASSES) {
    const m = minimalToTargets(c.portfolio, c.wealth, c.pea);
    if (!m.possible) return fail("Les cibles exactes ne sont pas atteignables par une stratégie sans vente.", m.unmapped);
    need = m.theoretical; split = m.split;
  } else {
    const lines = unifiedLines(c.portfolio, c.wealth);
    const cellValue = lines.filter(l => (accountId === ALL_ACCOUNTS || l.accountId === accountId) && (classId === ALL_CLASSES || l.classId === classId)).reduce((s, l) => s + l.value, 0);
    const objective = accountId === ALL_ACCOUNTS ? (() => { const x = before.classRows.find(r => r.id === classId); return x && !x.noTarget ? x.target : null; })()
      : classId === ALL_CLASSES ? (() => { const x = before.accountRows.find(r => r.id === accountId); return x && !x.noTarget ? x.target : null; })()
      : c.wealth.mapping.find(m => m.accountId === accountId && m.classId === classId)?.target ?? null;
    if (objective === null || objective <= 0) return fail("Aucun objectif n’est défini pour cette destination : aucun montant ne peut être calculé.");
    if (objective >= 100) return fail("Un objectif de 100 % ne peut pas être atteint par des achats seuls.");
    need = Math.max(0, (objective / 100 * before.total - cellValue) / (1 - objective / 100));
    const t = theoreticalSplit(c.portfolio, c.wealth, need, accountId, classId);
    if (t.unallocated > 0) return fail("Aucune combinaison compte × classe cible pour cette destination.");
    split = t.split; unmapped = t.unmapped;
  }
  return { possible: true as const, need, unmapped, ...executeSplit(c, split, need) };
}
