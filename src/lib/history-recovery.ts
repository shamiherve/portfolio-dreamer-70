import type { HistoryCheck } from "./history-prices.functions";
import type { PricePoint } from "./performance";

export interface HistoryResult { checks: HistoryCheck[]; fx: Record<string, PricePoint[]>; fxIssues: string[]; at: string }
export interface HistoryRequest { items: { key: string; isin: string; symbol: string | null; currency: string }[]; from: string; to?: string; includeFx?: boolean; currencies?: string[] }

/** Existing observations win: a retry only fills missing dates, never rewrites a valid close/rate. */
function mergePoints(before: PricePoint[], after: PricePoint[]) {
  return [...new Map([...after, ...before].map(p => [p.date, p])).values()].sort((a, b) => a.date.localeCompare(b.date));
}
export function mergeHistory(before: HistoryResult | null, after: HistoryResult): HistoryResult {
  const checks = new Map((before?.checks ?? []).map(c => [c.key, c]));
  for (const c of after.checks) {
    const old = checks.get(c.key);
    // Never merge different listings/currencies, even after a successful provider response.
    if (old?.points.length && ((c.symbol && old.symbol !== c.symbol) || (c.currency && old.currency !== c.currency))) {
      checks.set(c.key, { ...old, issues: [...c.issues, "Cotation différente : observations précédentes conservées, aucune fusion."] }); continue;
    }
    const points = mergePoints(old?.points ?? [], c.points);
    const splitEvents = [...new Map([...(c.splitEvents ?? []), ...(old?.splitEvents ?? [])].map(s => [s.date, s])).values()].sort((a, b) => a.date.localeCompare(b.date));
    checks.set(c.key, { ...old, ...c, symbol: c.symbol ?? old?.symbol ?? null, currency: c.currency ?? old?.currency ?? null, exchange: c.exchange ?? old?.exchange ?? null, points, first: points[0]?.date ?? null, splitEvents, providerSplits: [...new Set([...(old?.providerSplits ?? []), ...(c.providerSplits ?? [])])].sort() });
  }
  const fx = { ...before?.fx };
  for (const [currency, points] of Object.entries(after.fx)) fx[currency] = mergePoints(fx[currency] ?? [], points);
  return { checks: [...checks.values()], fx, fxIssues: after.fxIssues, at: after.at };
}

/** Fixed month boundaries give stable cache keys. The server adds the existing 14-day lookback. */
export function historyPeriods(from: string, to: string) {
  const periods: { from: string; to: string }[] = [];
  for (let start = from; start <= to;) {
    const next = new Date(Date.UTC(+start.slice(0, 4), +start.slice(5, 7), 1)).toISOString().slice(0, 10);
    const end = new Date(Date.parse(`${next}T00:00:00Z`) - 864e5).toISOString().slice(0, 10);
    periods.push({ from: start, to: end < to ? end : to }); start = next;
  }
  return periods;
}

/** One bounded request per instrument and currency: no monthly fan-out or shared FX failure. Memory only. */
export async function recoverHistory(items: HistoryRequest["items"], from: string, to: string, completed: Map<string, HistoryResult>, fetcher: (request: HistoryRequest) => Promise<HistoryResult>, publish: (data: HistoryResult) => void, force = false) {
  const tasks: { key: string; request: HistoryRequest }[] = [];
  for (const instrument of items) {
    const request: HistoryRequest = { from, to, items: [instrument], includeFx: false };
    tasks.push({ key: JSON.stringify(request), request });
  }
  for (const currency of [...new Set(items.map(i => i.currency).filter(c => c !== "EUR"))]) {
    const request: HistoryRequest = { from, to, items: [], currencies: [currency] };
    tasks.push({ key: JSON.stringify(request), request });
  }
  let index = 0;
  await Promise.all(Array.from({ length: Math.min(3, tasks.length) }, async () => {
    while (index < tasks.length) {
      const task = tasks[index++]!;
      const old = completed.get(task.key);
      const complete = old && !old.fxIssues.length && old.checks.every(c => !c.issues.length && c.points.length);
      // A same-day success is already current; a failed instrument/currency retries alone. An explicit refresh (force) asks again, still one request each.
      if (!force && complete && old.at.slice(0, 10) === to) continue;
      let result: HistoryResult;
      try { result = await fetcher(task.request); }
      catch { result = { checks: task.request.items.map(i => ({ ...i, exchange: null, currency: null, points: [], first: null, issues: [`Erreur réseau du ${task.request.from} au ${task.request.to} ; période à reprendre.`] })), fx: {}, fxIssues: (task.request.currencies ?? []).map(c => `Taux BCE ${c} : erreur réseau du ${task.request.from} au ${task.request.to} ; période à reprendre.`), at: new Date().toISOString() }; }
      completed.set(task.key, mergeHistory(old ?? null, result));
      let combined: HistoryResult | null = null;
      const fxIssues: string[] = [], issues = new Map<string, string[]>();
      for (const t of tasks) {
        const r = completed.get(t.key); if (!r) continue;
        combined = mergeHistory(combined, r); fxIssues.push(...r.fxIssues);
        for (const c of r.checks) issues.set(c.key, [...(issues.get(c.key) ?? []), ...c.issues.map(x => `${t.request.from}–${t.request.to} : ${x}`)]);
      }
      if (combined) publish({ ...combined, fxIssues: [...new Set(fxIssues)], checks: combined.checks.map(c => ({ ...c, issues: [...new Set(issues.get(c.key) ?? [])] })) });
    }
  }));
}