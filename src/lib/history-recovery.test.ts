import { describe, expect, it } from "vitest";
import { fxSeriesId, historyPeriods, mergeHistory, priceSeriesId, recoverHistory, type HistoryRequest, type HistoryResult } from "./history-recovery";
import { memoryHistoryStore, type HistoryStore } from "./history-cache";
import { addDays, alignSplits, dayBreakdown, finalQuantities, ledgerSplits, reconstruct, toEur, twrIndex, type Move } from "./performance";

type Item = HistoryRequest["items"][number];
const item = (isin: string, symbol: string | null, currency: string): Item => ({ key: isin, isin, symbol, currency });
const EMB = item("US29082A1079", "EMBJ", "USD");
const four = [EMB, item("US98419M1009", "XYL", "USD"), item("US7427181091", "PG", "USD"), item("US9311421039", "WMT", "USD")];
const eighteen: Item[] = ([
  ["FR0007052782", null, "EUR"], ["FR0000120271", "TTE.PA", "EUR"], ["FR0000124141", "VIE.PA", "EUR"],
  ["FR0011550193", "ETZ.PA", "EUR"], ["FR0000120073", "AI.PA", "EUR"], ["FR0011550185", null, "EUR"],
  ["US29082A1079", "EMBJ", "USD"], ["FR0013412020", null, "EUR"], ["FR0013411980", null, "EUR"],
  ["US0846707026", "BRK-B", "USD"], ["NL00150001Q9", "STLAP.PA", "EUR"], ["US5949181045", "MSFT", "USD"],
  ["US92826C8394", "V", "USD"], ["US98419M1009", "XYL", "USD"], ["IE00B4ND3602", "IGLN.L", "USD"],
  ["US9311421039", "WMT", "USD"], ["US7427181091", "PG", "USD"], ["CH0038863350", "NESN.SW", "CHF"],
] as [string, string | null, string][]).map(([a, b, c]) => item(a, b, c));
const FROM = "2026-01-29", TO = "2026-12-17"; // TO is a Thursday
const weekdays = (from: string, to: string) => { const out: string[] = []; for (let d = from; d <= to; d = addDays(d, 1)) if (![0, 6].includes(new Date(`${d}T00:00:00Z`).getUTCDay())) out.push(d); return out; };
const empty = (): HistoryResult => ({ checks: [], fx: {}, fxIssues: [], at: "2026-12-17T16:00:00.000Z" });

/** Fictitious providers only: every request is recorded; like the real server, 14 days before `from` are included. */
function provider(o: { fail?: (r: HistoryRequest) => boolean; close?: (i: Item, date: string) => number; rate?: (currency: string, date: string) => number | null; splits?: (i: Item) => { date: string; numerator: number; denominator: number }[] } = {}) {
  const calls: HistoryRequest[] = [];
  const fetcher = async (r: HistoryRequest): Promise<HistoryResult> => {
    calls.push(r);
    if (o.fail?.(r)) throw new TypeError("network");
    const dates = weekdays(addDays(r.from, -14), r.to ?? TO);
    return { ...empty(), checks: r.items.map(i => ({ ...i, symbol: i.symbol ?? `${i.isin.slice(2, 6)}.PA`, exchange: "TEST", points: dates.map(date => ({ date, close: o.close?.(i, date) ?? 100 })), first: dates[0] ?? null, issues: [], splitEvents: o.splits?.(i) ?? [], priceConvention: "unknown" as const })),
      fx: Object.fromEntries((r.currencies ?? []).map(c => [c, dates.flatMap(date => { const close = o.rate ? o.rate(c, date) : 1.1; return close === null ? [] : [{ date, close }]; })])) };
  };
  return { calls, fetcher };
}
const clock = (iso: string) => ({ now: () => new Date(iso) });
async function run(items: Item[], store: HistoryStore, p: ReturnType<typeof provider>, at: string, extra: { force?: boolean; reload?: readonly string[] | "all" } = {}, to = TO) {
  const published: HistoryResult[] = []; p.calls.length = 0;
  await recoverHistory(items, FROM, to, store, p.fetcher, d => published.push(d), { ...clock(at), ...extra });
  return { last: published.at(-1)!, published, calls: [...p.calls] };
}
const T0 = "2026-12-17T10:00:00.000Z", SOON = "2026-12-17T10:20:00.000Z", LATER = "2026-12-17T12:30:00.000Z";

describe("fusion en mémoire (inchangée)", () => {
  it("borne les périodes par mois sans jour omis, y compris février bissextile", () => {
    expect(historyPeriods("2024-01-29", "2024-03-02")).toEqual([{ from: "2024-01-29", to: "2024-01-31" }, { from: "2024-02-01", to: "2024-02-29" }, { from: "2024-03-01", to: "2024-03-02" }]);
  });
  it("ne fusionne jamais des cotations ou devises différentes", () => {
    const old: HistoryResult = { ...empty(), checks: [{ ...EMB, exchange: "T", points: [{ date: "2026-11-17", close: 110 }], first: "2026-11-17", issues: [] }] };
    const next = structuredClone(old); next.checks[0]!.symbol = "ERJ"; next.checks[0]!.points[0]!.close = 999;
    const merged = mergeHistory(old, next);
    expect(merged.checks[0]!.points).toEqual(old.checks[0]!.points); expect(merged.checks[0]!.symbol).toBe("EMBJ");
    expect(merged.checks[0]!.issues.join()).toContain("aucune fusion");
  });
});

describe("conservation locale et actualisation différentielle", () => {
  it("première ouverture : 18 instruments et 2 devises en 20 demandes, taux lancés dès le début, provenance conservée", async () => {
    const store = memoryHistoryStore(); const p = provider();
    const { last, calls } = await run(eighteen, store, p, T0);
    expect(calls).toHaveLength(20);
    expect(calls.every(r => r.items.length <= 1 && (r.currencies?.length ?? 0) <= 1 && r.from === FROM)).toBe(true);
    expect(calls.slice(0, 5).filter(r => r.currencies).map(r => r.currencies![0]).sort()).toEqual(["CHF", "USD"]);
    expect(last.checks).toHaveLength(18); expect(last.checks.every(c => c.points.length && !c.issues.length)).toBe(true);
    expect(Object.keys(last.fx).sort()).toEqual(["CHF", "USD"]); expect(last.progress).toEqual({ done: 20, total: 20 });
    const kept = await store.read(priceSeriesId(EMB));
    expect(kept!.series).toMatchObject({ kind: "price", isin: EMB.isin, symbol: "EMBJ", currency: "USD", provider: "yahoo", coveredFrom: FROM, coveredTo: TO, stale: false });
    expect(kept!.observations[0]).toMatchObject({ seriesId: priceSeriesId(EMB), currency: "USD", provider: "yahoo", retrievedAt: T0, provisional: false });
    expect(kept!.observations.at(-1)).toMatchObject({ date: TO, provisional: true });
    expect((await store.read(fxSeriesId("USD")))!.observations[0]).toMatchObject({ provider: "ecb", currency: "USD", provisional: false });
  });
  it("deuxième ouverture : tout vient de la conservation locale, aucune demande", async () => {
    const store = memoryHistoryStore(); const p = provider();
    const first = await run(eighteen, store, p, T0);
    const second = await run(eighteen, store, p, SOON);
    expect(second.calls).toHaveLength(0);
    expect(second.published[0]!.checks.map(c => c.points)).toEqual(first.last.checks.map(c => c.points));
    expect(second.last.fx).toEqual(first.last.fx);
  });
  it("actualisation forcée ou après une heure : une demande ciblée par série, limitée aux jours manquants, sans réécrire un cours définitif", async () => {
    const store = memoryHistoryStore(); let bump = 0;
    const p = provider({ close: (_, d) => 100 + (d === TO ? bump : 0) });
    await run(four, store, p, T0);
    bump = 5;
    const forced = await run(four, store, p, SOON, { force: true });
    expect(forced.calls).toHaveLength(5);
    expect(forced.calls.filter(r => r.items.length).every(r => r.from === "2026-12-16")).toBe(true); // last final close
    expect(forced.calls.find(r => r.currencies)!.from).toBe(TO); // the rate of the day is already final
    const emb = forced.last.checks.find(c => c.key === EMB.key)!;
    expect(emb.points.at(-1)).toEqual({ date: TO, close: 105 }); // same-day value was provisional
    expect(new Set(emb.points.map(p => p.date)).size).toBe(emb.points.length);
    expect((await store.read(priceSeriesId(EMB)))!.observations.find(o => o.date === "2026-12-16")!.retrievedAt).toBe(T0);
    expect((await run(four, store, p, "2026-12-17T11:45:00.000Z")).calls).toHaveLength(5); // more than one hour after the forced check
  });
  it("BCE indisponible : les taux enregistrés restent affichés, datés, et les cours sont récupérés", async () => {
    const store = memoryHistoryStore(); let down = false;
    const p = provider({ fail: r => down && Boolean(r.currencies) });
    const first = await run(four, store, p, T0);
    down = true;
    const second = await run(four, store, p, LATER);
    expect(second.last.fx).toEqual(first.last.fx);
    expect(second.last.fxIssues.join(" ")).toContain("Taux BCE USD : erreur réseau");
    expect(second.last.fxIssues.join(" ")).toContain("ce ne sont pas des données du jour");
    expect(second.last.checks.every(c => !c.issues.length && c.points.length)).toBe(true);
    // An empty answer never replaces stored rates either.
    const hollow = provider({ rate: () => null });
    expect((await run(four, store, hollow, "2026-12-17T15:00:00.000Z")).last.fx).toEqual(first.last.fx);
  });
  it("Yahoo en échec sur un titre : les autres fonctionnent et seul l'échec est repris", async () => {
    const store = memoryHistoryStore(); let down = true;
    const p = provider({ fail: r => down && r.items.some(i => i.key === "US7427181091") });
    const first = await run(eighteen, store, p, T0);
    expect(first.last.checks.filter(c => c.points.length)).toHaveLength(17);
    expect(first.last.checks.find(c => c.key === "US7427181091")!.issues.join()).toContain("Erreur réseau");
    const moves: Move[] = [["pea", "FR0000120271"], ["cto", "US7427181091"], ["cto", "US9311421039"]].map(([account, isin]) => ({ date: FROM, account: account as "pea" | "cto", isin: isin!, dq: 1, cash: 0, external: 0, label: "buy" }));
    const prices = new Map(first.last.checks.filter(c => c.points.length).map(c => [c.isin, toEur(c.points, c.currency ?? "EUR", first.last.fx[c.currency ?? "EUR"])]));
    const lines = dayBreakdown(moves, prices, FROM).lines;
    expect(lines.find(l => l.isin === "FR0000120271")?.value).toBe(100);
    expect(lines.find(l => l.isin === "US7427181091")?.value).toBeNull();
    expect(reconstruct(moves, prices, FROM).global[0]?.value).toBeNull(); // the global total is never declared complete
    down = false;
    const retry = await run(eighteen, store, p, SOON);
    expect(retry.calls).toHaveLength(1); expect(retry.calls[0]!.items[0]!.key).toBe("US7427181091");
    expect(retry.last.checks.every(c => c.points.length && !c.issues.length)).toBe(true);
  });
  it("nouveau titre et nouvelle devise : seuls leurs historiques sont demandés, les autres ne sont pas touchés", async () => {
    const store = memoryHistoryStore(); const p = provider();
    await run(four, store, p, T0);
    const added = await run([...four, item("CH0038863350", "NESN.SW", "CHF")], store, p, SOON);
    expect(added.calls.map(r => r.items[0]?.key ?? `fx:${r.currencies![0]}`).sort()).toEqual(["CH0038863350", "fx:CHF"]);
    expect(added.calls.every(r => r.from === FROM)).toBe(true);
    expect((await store.read(fxSeriesId("USD")))!.series.checkedAt).toBe(T0);
    expect(added.last.fx["CHF"]!.length).toBeGreaterThan(200); expect(added.last.checks).toHaveLength(5);
  });
  it("split ou correction chez le fournisseur : seul l'instrument concerné est invalidé puis rechargé en entier", async () => {
    const store = memoryHistoryStore(); let adjusted = false;
    const p = provider({ close: (i, d) => i.key === EMB.key && adjusted && d < "2026-12-10" ? 25 : 100, splits: i => i.key === EMB.key && adjusted ? [{ date: "2026-12-10", numerator: 4, denominator: 1 }] : [] });
    await run(four, store, p, T0);
    adjusted = true;
    const next = await run(four, store, p, LATER);
    expect(next.calls.filter(r => r.items[0]?.key === EMB.key).map(r => r.from)).toEqual(["2026-12-16", FROM]);
    expect(next.calls).toHaveLength(6);
    const emb = await store.read(priceSeriesId(EMB));
    expect(emb!.observations.find(o => o.date === "2026-12-01")!.close).toBe(25);
    expect(emb!.series).toMatchObject({ stale: false, splitEvents: [{ date: "2026-12-10", numerator: 4, denominator: 1 }] });
    expect(emb!.series.invalidatedAt).toBe(LATER); expect(emb!.series.invalidReason).toContain("split ou correction");
    const other = await store.read(priceSeriesId(four[1]!));
    expect(other!.series.invalidatedAt).toBeNull(); expect(other!.observations[0]!.retrievedAt).toBe(T0);
  });
  it("rechargement en échec après une correction détectée : l'ancien historique reste, signalé, et sera redemandé en entier", async () => {
    const store = memoryHistoryStore(); let adjusted = false, block = false;
    const p = provider({ close: (i, d) => i.key === EMB.key && adjusted && d < "2026-12-10" ? 25 : 100, fail: r => block && r.from === FROM && r.items[0]?.key === EMB.key });
    await run([EMB], store, p, T0);
    adjusted = true; block = true;
    const failed = await run([EMB], store, p, LATER);
    expect(failed.last.checks[0]!.points.find(x => x.date === "2026-12-01")!.close).toBe(100);
    expect(failed.last.checks[0]!.issues.join(" ")).toContain("à recharger");
    block = false;
    const again = await run([EMB], store, p, "2026-12-17T12:40:00.000Z");
    expect(again.calls.map(r => r.from)).toEqual([FROM]);
    expect(again.last.checks[0]!.points.find(x => x.date === "2026-12-01")!.close).toBe(25);
    expect(again.last.checks[0]!.issues).toEqual([]);
  });
  it("rechargement demandé pour un instrument : lui seul, sur toute la période", async () => {
    const store = memoryHistoryStore(); const p = provider();
    await run(four, store, p, T0);
    const one = await run(four, store, p, SOON, { reload: [EMB.key] });
    expect(one.calls).toHaveLength(1); expect(one.calls[0]).toMatchObject({ from: FROM, items: [EMB] });
    expect((await run(four, store, p, "2026-12-17T10:30:00.000Z", { force: true, reload: "all" })).calls.every(r => r.from === FROM)).toBe(true);
  });
  it("taux du jour pas encore publié : signalé en attente, jamais comme une erreur ni comme un taux inventé", async () => {
    const store = memoryHistoryStore(); const p = provider({ rate: (_, d) => d === TO ? null : 1.1 });
    const { last } = await run(four, store, p, T0);
    expect(last.fxIssues).toEqual([]);
    expect(last.fxStatus).toEqual([{ currency: "USD", lastDate: "2026-12-16", checkedAt: T0, pending: true }]);
    expect(last.fx["USD"]!.some(x => x.date === TO)).toBe(false);
  });
  it("une cotation différente n'est jamais fusionnée avec l'historique enregistré", async () => {
    const store = memoryHistoryStore(); const auto = item("FR0011550185", null, "EUR");
    await run([auto], store, provider(), T0);
    const moved = provider(); const original = moved.fetcher;
    const swapped = { calls: moved.calls, fetcher: async (r: HistoryRequest) => { const x = await original(r); x.checks[0]!.symbol = "OTHER.PA"; return x; } };
    const next = await run([auto], store, swapped, LATER);
    expect(next.last.checks[0]!.symbol).toBe("0011.PA"); expect(next.last.checks[0]!.issues.join()).toContain("aucune fusion");
  });
  it("conservation locale en panne (lecture ou écriture) : la courbe reste alimentée et le problème est signalé", async () => {
    const broken: HistoryStore = { read: async () => { throw new Error("read"); }, write: async () => { throw new DOMException("quota", "QuotaExceededError"); }, problems: () => ["Espace de stockage du navigateur insuffisant"] };
    const { last } = await run(four, broken, provider(), T0);
    expect(last.checks.every(c => c.points.length && !c.issues.length)).toBe(true);
    expect(last.fx["USD"]!.length).toBeGreaterThan(200); expect(last.notes).toEqual(["Espace de stockage du navigateur insuffisant"]);
  });
});

describe("règles financières inchangées", () => {
  it("142 journées USD sans taux restent incomplètes ; les autres titres et le PEA restent calculables", () => {
    const points = Array.from({ length: 142 }, (_, i) => ({ date: addDays("2026-07-29", i), close: 110 }));
    const move = (account: "pea" | "cto", isin: string): Move => ({ date: "2026-07-29", account, isin, dq: 1, cash: 0, external: 0, label: "buy" });
    const moves = [move("pea", "EUR"), move("cto", "USD"), move("cto", "OTHER")];
    const prices = new Map([["EUR", points], ["OTHER", points], ["USD", toEur(points, "USD", [])]]);
    const missing = reconstruct(moves, prices, points.at(-1)!.date);
    expect(missing.global.filter(p => p.value === null)).toHaveLength(142);
    expect(missing.pea.every(p => p.value === 110)).toBe(true);
    expect(twrIndex(missing.global).every(p => p === null)).toBe(true);
    prices.set("USD", toEur(points, "USD", points.map(p => ({ date: p.date, close: 1.1 }))));
    const complete = reconstruct(moves, prices, points.at(-1)!.date);
    expect(complete.global.every(p => p.value === 320)).toBe(true);
    expect(complete.pea).toEqual(missing.pea);
    prices.set("USD", toEur(points, "USD", [{ date: points.at(-1)!.date, close: 1.1 }]));
    expect(reconstruct(moves, prices, points.at(-1)!.date).global.filter(p => p.value === null)).toHaveLength(141);
  });
  it("split Embraer 1 → 4 et deux achats Gold ETC : cours conservés tels quels, mouvements jamais modifiés", async () => {
    const embraer: Move[] = [{ date: "2026-07-29", account: "cto", isin: EMB.isin, dq: 1, cash: 0, external: 0, label: "buy" }, { date: "2026-11-16", account: "cto", isin: EMB.isin, dq: 3, cash: 0, external: 0, label: "split" }];
    const gold: Move[] = [{ date: "2026-11-16", account: "cto", isin: "IE00B4ND3602", dq: 1, cash: 0, external: 0, label: "buy" }, { date: "2026-12-01", account: "cto", isin: "IE00B4ND3602", dq: 1, cash: 0, external: 0, label: "buy" }];
    const before = JSON.stringify([...embraer, ...gold]);
    const store = memoryHistoryStore();
    const p = provider({ close: (_, d) => d < "2026-11-16" ? 78.73 : 18.9, splits: () => [{ date: "2026-11-16", numerator: 4, denominator: 1 }] });
    const first = await run([EMB], store, p, T0);
    const reopened = await run([EMB], store, p, SOON);
    for (const check of [first.last.checks[0]!, reopened.last.checks[0]!]) {
      const aligned = alignSplits(check.points, check.isin, ledgerSplits(embraer), check.splitEvents ?? [], "unknown", "2026-07-29");
      expect(aligned.available).toBe(true); expect(aligned.points).toEqual(check.points);
    }
    expect(finalQuantities(embraer).get(`cto|${EMB.isin}`)).toBe(4);
    expect(finalQuantities(gold).get("cto|IE00B4ND3602")).toBe(2);
    expect(JSON.stringify([...embraer, ...gold])).toBe(before);
  });
});
