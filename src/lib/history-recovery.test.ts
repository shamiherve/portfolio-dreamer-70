import { describe, expect, it } from "vitest";
import { historyPeriods, mergeHistory, recoverHistory, type HistoryRequest, type HistoryResult } from "./history-recovery";
import { addDays, alignSplits, dayBreakdown, finalQuantities, ledgerSplits, reconstruct, toEur, twrIndex, type Move } from "./performance";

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
    expect(partial.checks.filter(c => c.points.length).map(c => c.symbol)).toEqual(["EMBJ", "XYL", "PG"]);
    expect(partial.checks.find(c => c.key === "wmt")!.issues.join()).toContain("Erreur réseau");
    const saved = partial.checks.find(c => c.key === "emb")!.points;
    calls.length = 0; fail = false;
    await recoverHistory(items, "2026-11-01", "2026-12-17", completed, fetcher, d => published.push(d));
    expect(calls.filter(c => c.from === "2026-11-01")).toHaveLength(1);
    expect(published.at(-1)!.checks.every(c => !c.issues.length)).toBe(true);
    expect(published.at(-1)!.checks.find(c => c.key === "emb")!.points).toEqual(saved);
    expect(published.at(-1)!.checks.find(c => c.key === "wmt")!.points).toHaveLength(1);
  });
  it("conserve les taux déjà obtenus lors d'un nouvel échec BCE", async () => {
    const completed = new Map<string, HistoryResult>(); const published: HistoryResult[] = [];
    await recoverHistory(items, "2026-12-01", "2026-12-17", completed, async r => result(r), d => published.push(d));
    const before = published.at(-1)!.fx;
    for (const [key, value] of completed) completed.set(key, { ...value, at: "2026-12-16T16:00:00.000Z" });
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
  it("récupère 18 instruments en 20 requêtes, sépare USD/CHF et ne reprend que leurs échecs", async () => {
    const eighteen: HistoryRequest["items"] = ([
      ["FR0007052782", null, "EUR"], ["FR0000120271", "TTE.PA", "EUR"], ["FR0000124141", "VIE.PA", "EUR"],
      ["FR0011550193", "ETZ.PA", "EUR"], ["FR0000120073", "AI.PA", "EUR"], ["FR0011550185", null, "EUR"],
      ["US29082A1079", "EMBJ", "USD"], ["FR0013412020", null, "EUR"], ["FR0013411980", null, "EUR"],
      ["US0846707026", "BRK-B", "USD"], ["NL00150001Q9", "STLAP.PA", "EUR"], ["US5949181045", "MSFT", "USD"],
      ["US92826C8394", "V", "USD"], ["US98419M1009", "XYL", "USD"], ["IE00B4ND3602", "IGLN.L", "USD"],
      ["US9311421039", "WMT", "USD"], ["US7427181091", "PG", "USD"], ["CH0038863350", "NESN.SW", "CHF"],
    ] as [string, string | null, string][]).map(([isin, symbol, currency]) => ({ key: isin, isin, symbol, currency }));
    const completed = new Map<string, HistoryResult>(); const published: HistoryResult[] = []; const calls: HistoryRequest[] = [];
    let fail = true;
    const fetcher = async (request: HistoryRequest): Promise<HistoryResult> => {
      calls.push(request);
      if (fail && (request.items.some(i => i.key === "US7427181091") || request.currencies?.includes("CHF"))) throw new TypeError("network");
      return { ...empty(), checks: request.items.map(i => ({ ...i, exchange: "TEST", points: [{ date: request.from, close: 100 }], first: request.from, issues: [], priceConvention: "unknown" })), fx: Object.fromEntries((request.currencies ?? []).map(c => [c, [{ date: request.from, close: 1.25 }]])) };
    };
    await recoverHistory(eighteen, "2026-01-29", "2026-12-17", completed, fetcher, d => published.push(d));
    expect(calls).toHaveLength(20);
    expect(calls.every(r => r.items.length <= 1 && (r.currencies?.length ?? 0) <= 1)).toBe(true);
    const partial = published.at(-1)!;
    expect(partial.checks).toHaveLength(18);
    expect(partial.checks.filter(c => c.points.length)).toHaveLength(17);
    expect(partial.fx["USD"]).toHaveLength(1); expect(partial.fx["CHF"]).toBeUndefined();
    expect(partial.fxIssues.join()).toContain("CHF"); expect(partial.fxIssues.join()).not.toContain("USD");
    const moves: Move[] = [
      { date: "2026-01-29", account: "pea", isin: "FR0000120271", dq: 1, cash: 0, external: 0, label: "buy" },
      { date: "2026-01-29", account: "cto", isin: "US7427181091", dq: 1, cash: 0, external: 0, label: "buy" },
      { date: "2026-01-29", account: "cto", isin: "US9311421039", dq: 1, cash: 0, external: 0, label: "buy" },
    ];
    const prices = new Map(partial.checks.filter(c => c.points.length).map(c => [c.isin, toEur(c.points, c.currency ?? "EUR", partial.fx[c.currency ?? "EUR"])]));
    const breakdown = dayBreakdown(moves, prices, "2026-01-29");
    expect(breakdown.lines.find(l => l.isin === "FR0000120271")?.value).toBe(100);
    expect(breakdown.lines.find(l => l.isin === "US9311421039")?.value).toBe(80);
    expect(breakdown.lines.find(l => l.isin === "US7427181091")?.value).toBeNull();
    expect(reconstruct(moves, prices, "2026-01-29").global[0]?.value).toBeNull();
    fail = false; calls.length = 0;
    await recoverHistory(eighteen, "2026-01-29", "2026-12-17", completed, fetcher, d => published.push(d));
    expect(calls).toHaveLength(2);
    expect(calls.some(r => r.items.some(i => i.key === "US7427181091"))).toBe(true);
    expect(calls.some(r => r.currencies?.includes("CHF"))).toBe(true);
    const recovered = published.at(-1)!;
    expect(recovered.checks.every(c => c.points.length === 1 && !c.issues.length)).toBe(true);
    expect(recovered.fx["USD"]).toHaveLength(1); expect(recovered.fx["CHF"]).toHaveLength(1); expect(recovered.fxIssues).toEqual([]);
  });
  it("actualisation explicite : redemande chaque instrument et devise une seule fois, sans doublon", async () => {
    const completed = new Map<string, HistoryResult>(); const calls: HistoryRequest[] = []; const published: HistoryResult[] = [];
    const now = new Date().toISOString(); const to = now.slice(0, 10);
    const fetcher = async (r: HistoryRequest) => { calls.push(r); return { ...result(r), at: now }; };
    await recoverHistory(items, "2026-12-01", to, completed, fetcher, d => published.push(d));
    const first = published.at(-1)!; calls.length = 0; published.length = 0;
    await recoverHistory(items, "2026-12-01", to, completed, fetcher, d => published.push(d));
    expect(calls).toHaveLength(0); expect(published).toHaveLength(0);
    await recoverHistory(items, "2026-12-01", to, completed, fetcher, d => published.push(d), true);
    expect(calls).toHaveLength(5);
    expect(calls.every(r => r.items.length <= 1 && (r.currencies?.length ?? 0) <= 1)).toBe(true);
    expect(published.at(-1)!.checks.map(c => c.points)).toEqual(first.checks.map(c => c.points));
    expect(published.at(-1)!.fx).toEqual(first.fx);
  });
  it("conserve le split Embraer 1 → 4 et les deux achats Gold ETC sans modifier les mouvements", async () => {
    const embraer: Move[] = [
      { date: "2026-07-29", account: "cto", isin: "US29082A1079", dq: 1, cash: 0, external: 0, label: "buy" },
      { date: "2026-11-16", account: "cto", isin: "US29082A1079", dq: 3, cash: 0, external: 0, label: "split" },
    ];
    const gold: Move[] = [
      { date: "2026-11-16", account: "cto", isin: "IE00B4ND3602", dq: 1, cash: 0, external: 0, label: "buy" },
      { date: "2026-12-01", account: "cto", isin: "IE00B4ND3602", dq: 1, cash: 0, external: 0, label: "buy" },
    ];
    const before = JSON.stringify([...embraer, ...gold]);
    const selected = [items[0]!, { key: "gold", isin: "IE00B4ND3602", symbol: "IGLN.L", currency: "USD" }];
    const seen: HistoryResult[] = [];
    await recoverHistory(selected, "2026-07-29", "2026-12-17", new Map(), async request => ({
      ...empty(), checks: request.items.map(i => ({ ...i, exchange: "TEST", points: i.isin === "US29082A1079" ? [{ date: "2026-07-29", close: 67.66 }, { date: "2026-11-13", close: 78.73 }, { date: "2026-11-17", close: 18.9 }] : [{ date: "2026-12-01", close: 100 }], first: "2026-07-29", issues: [], splitEvents: i.isin === "US29082A1079" ? [{ date: "2026-11-16", numerator: 4, denominator: 1 }] : [], priceConvention: "unknown" })),
      fx: request.currencies?.includes("USD") ? { USD: [{ date: "2026-11-13", close: 1.1 }, { date: "2026-11-17", close: 1.1 }, { date: "2026-12-01", close: 1.1 }] } : {},
    }), d => { seen.push(d); });
    const check = seen.at(-1)!.checks.find(c => c.isin === "US29082A1079")!;
    const aligned = alignSplits(check.points, check.isin, ledgerSplits(embraer), check.splitEvents ?? [], "unknown", "2026-07-29");
    expect(aligned.available).toBe(true); expect(aligned.points).toEqual(check.points);
    expect(finalQuantities(embraer).get("cto|US29082A1079")).toBe(4);
    expect(finalQuantities(gold).get("cto|IE00B4ND3602")).toBe(2);
    expect(JSON.stringify([...embraer, ...gold])).toBe(before);
  });
});