import { describe, expect, it } from "vitest";
import { historyPeriods, mergeHistory, recoverHistory, type HistoryRequest, type HistoryResult } from "./history-recovery";
import { addDays, dayBreakdown, reconstruct, toEur, twrIndex, type Move } from "./performance";

const items = [
  { key: "emb", isin: "US29082A1079", symbol: "EMBJ", currency: "USD" },
  { key: "xyl", isin: "US98419M1009", symbol: "XYL", currency: "USD" },
  { key: "pg", isin: "US7427181091", symbol: "PG", currency: "USD" },
  { key: "wmt", isin: "US9311421039", symbol: "WMT", currency: "USD" },
];
const empty = (): HistoryResult => ({ checks: [], fx: {}, fxIssues: [], at: "2026-12-17T16:00:00.000Z" });
const result = (request: HistoryRequest): HistoryResult => ({ ...empty(), checks: request.items.map(i => ({ ...i, exchange: "TEST", points: [{ date: request.from, close: 110 }], first: request.from, issues: [], priceConvention: "unknown" })), fx: request.currencies?.length ? { USD: [{ date: request.from, close: 1.1 }] } : {} });

describe("lots historiques isolés", () => {
  it("borne les périodes par mois sans jour omis, y compris février bissextile", () => {
    expect(historyPeriods("2024-01-29", "2024-03-02")).toEqual([{ from: "2024-01-29", to: "2024-01-31" }, { from: "2024-02-01", to: "2024-02-29" }, { from: "2024-03-01", to: "2024-03-02" }]);
  });
  it("préserve les cours/taux valides, déduplique dates et splits", () => {
    const request = { items: [items[0]!], from: "2026-11-17", currencies: ["USD"] };
    const old = result(request); old.checks[0]!.splitEvents = [{ date: "2026-11-16", numerator: 4, denominator: 1 }];
    const next = structuredClone(old); next.checks[0]!.points[0]!.close = 999; next.fx["USD"]![0]!.close = 9;
    next.checks[0]!.points.push({ date: "2026-11-18", close: 111 });
    const before = JSON.stringify(old);
    const merged = mergeHistory(old, next);
    expect(merged.checks[0]!.points).toEqual([{ date: "2026-11-17", close: 110 }, { date: "2026-11-18", close: 111 }]);
    expect(merged.fx["USD"]).toEqual(old.fx["USD"]);
    expect(merged.checks[0]!.splitEvents).toHaveLength(1);
    expect(JSON.stringify(old)).toBe(before);
    expect(mergeHistory(merged, next)).toEqual(merged);
  });
  it("ne fusionne jamais des cotations ou devises différentes", () => {
    const old = result({ items: [items[0]!], from: "2026-11-17" });
    const next = structuredClone(old); next.checks[0]!.symbol = "ERJ"; next.checks[0]!.points[0]!.close = 999;
    const merged = mergeHistory(old, next);
    expect(merged.checks[0]!.points).toEqual(old.checks[0]!.points);
    expect(merged.checks[0]!.symbol).toBe("EMBJ");
    expect(merged.checks[0]!.issues.join()).toContain("aucune fusion");
  });
  it("traite les quatre instruments, isole une erreur et reprend seulement les lots échoués/actuels", async () => {
    const completed = new Map<string, HistoryResult>(); let fail = true;
    const calls: HistoryRequest[] = []; const published: HistoryResult[] = [];
    const fetcher = async (request: HistoryRequest) => { calls.push(request); if (fail && request.from === "2026-11-01" && request.items.some(i => i.key === "wmt")) throw new TypeError("network"); return result(request); };
    await recoverHistory(items, "2026-11-01", "2026-12-17", completed, fetcher, d => published.push(d));
    const partial = published.at(-1)!;
    expect(partial.checks.filter(c => c.points.length).map(c => c.symbol)).toEqual(["EMBJ", "XYL", "PG", "WMT"]);
    expect(partial.checks.find(c => c.key === "wmt")!.issues.join()).toContain("Erreur réseau");
    const saved = partial.checks.find(c => c.key === "emb")!.points;
    calls.length = 0; fail = false;
    await recoverHistory(items, "2026-11-01", "2026-12-17", completed, fetcher, d => published.push(d));
    expect(calls.filter(c => c.from === "2026-11-01")).toHaveLength(1);
    expect(published.at(-1)!.checks.every(c => !c.issues.length)).toBe(true);
    expect(published.at(-1)!.checks.find(c => c.key === "emb")!.points).toEqual(saved);
    expect(published.at(-1)!.checks.find(c => c.key === "wmt")!.points).toHaveLength(2);
  });
  it("conserve les taux déjà obtenus lors d'un nouvel échec BCE", async () => {
    const completed = new Map<string, HistoryResult>(); const published: HistoryResult[] = [];
    await recoverHistory(items, "2026-12-01", "2026-12-17", completed, async r => result(r), d => published.push(d));
    const before = published.at(-1)!.fx;
    await recoverHistory(items, "2026-12-01", "2026-12-17", completed, async r => { if (r.currencies) throw new TypeError("network"); return result(r); }, d => published.push(d));
    expect(published.at(-1)!.fx).toEqual(before);
    expect(published.at(-1)!.fxIssues.join()).toContain("Taux BCE USD : erreur réseau");
  });
  it("142 journées USD sans taux restent incomplètes ; les autres titres et le PEA restent calculables", () => {
    const points = Array.from({ length: 142 }, (_, i) => ({ date: addDays("2026-07-29", i), close: 110 }));
    const move = (account: "pea" | "cto", isin: string): Move => ({ date: "2026-07-29", account, isin, dq: 1, cash: 0, external: 0, label: "buy" });
    const moves = [move("pea", "EUR"), move("cto", "USD"), move("cto", "OTHER")];
    const prices = new Map([["EUR", points], ["OTHER", points], ["USD", toEur(points, "USD", [])]]);
    const missing = reconstruct(moves, prices, points.at(-1)!.date);
    expect(missing.global.filter(p => p.value === null)).toHaveLength(142);
    expect(missing.pea.every(p => p.value === 110)).toBe(true);
    expect(twrIndex(missing.global).every(p => p === null)).toBe(true);
    expect(dayBreakdown(moves, prices, points.at(-1)!.date).lines.find(l => l.isin === "OTHER")!.value).toBe(110);
    prices.set("USD", toEur(points, "USD", points.map(p => ({ date: p.date, close: 1.1 }))));
    const complete = reconstruct(moves, prices, points.at(-1)!.date);
    expect(complete.global.every(p => p.value === 320)).toBe(true);
    expect(complete.pea).toEqual(missing.pea);
    expect(twrIndex(complete.global).at(-1)).toBe(1);
    // A partial recovery cannot manufacture the still-missing observations or returns.
    prices.set("USD", toEur(points, "USD", [{ date: points.at(-1)!.date, close: 1.1 }]));
    expect(reconstruct(moves, prices, points.at(-1)!.date).global.filter(p => p.value === null)).toHaveLength(141);
  });
});