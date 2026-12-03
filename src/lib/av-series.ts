import type { DayPoint } from "./performance";
import type { FlowEvent } from "./financial-registry";
import { contractCash, supportValue, effectiveValuations, type FinancialRegistry } from "./financial-registry";

/**
 * Additional, display-only series for life-insurance contracts (registry accounts of type "assurance" or linked to the AV
 * envelope), built on the same support/cash rules as the shared wealth snapshot. Existing PEA/CTO/Global series are never
 * modified: the combined series is a new array. Days before a contract's first movement or valuation count as 0 in sums
 * and are flagged `before` so the AV line itself is not drawn before opening.
 */
export interface AvPoint extends DayPoint { invested: number | null; opened: boolean }
const cents = (n: number) => Math.round(n * 100) / 100;
const EXTERNAL_IN = ["deposit", "transfer_in"], EXTERNAL_OUT = ["withdrawal", "transfer_out"];

export function avAccounts(r: FinancialRegistry) {
  return r.accounts.filter(a => !a.legacyId && (a.type === "assurance" || a.targetAccountId === "av"));
}
export function avSeries(dates: readonly string[], r: FinancialRegistry, events: readonly FlowEvent[]): AvPoint[] {
  const accounts = avAccounts(r);
  const firsts = accounts.map(a => {
    const ds = [...events.filter(e => e.accountId === a.id).map(e => e.operationDate), ...effectiveValuations(r).filter(v => v.accountId === a.id).map(v => v.date)].sort();
    return { a, first: ds[0] ?? null };
  });
  return dates.map(date => {
    let value: number | null = 0, invested: number | null = 0, cash = 0, flow = 0, opened = false; const missing: string[] = [];
    for (const { a, first } of firsts) {
      if (!first || date < first) continue;
      opened = true;
      const supports = r.instruments.filter(i => !i.legacyRef && i.accountId === a.id).map(i => supportValue(r, i, events, date));
      const c = contractCash(r, a.id, events, date);
      const bad = c === null || supports.some(s => s.value === null && (s.valuation || s.flows.length));
      flow += events.filter(e => e.accountId === a.id && e.operationDate === date).reduce((s, e) => s + (EXTERNAL_IN.includes(e.type) ? e.amount : EXTERNAL_OUT.includes(e.type) ? -e.amount : 0), 0);
      if (bad) { missing.push(a.name); value = null; invested = null; continue; }
      const inv = supports.reduce((s, x) => s + (x.value ?? 0), 0);
      cash += c!; if (invested !== null) invested += inv; if (value !== null) value += inv + c!;
    }
    return { date, value: value === null ? null : cents(value), invested: invested === null ? null : cents(invested), cash: cents(cash), flow: cents(flow), missing, carried: [], opened };
  });
}
/** New combined series PEA + CTO + AV; null whenever either side is unknown. */
export function combineWithAv(global: readonly DayPoint[], av: readonly AvPoint[]): DayPoint[] {
  return global.map((g, i) => {
    const a = av[i]!;
    return { date: g.date, value: g.value === null || a.value === null ? null : cents(g.value + a.value), flow: cents(g.flow + a.flow), missing: [...g.missing, ...a.missing], carried: g.carried, cash: cents(g.cash + a.cash) };
  });
}
