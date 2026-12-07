import { describe, it, expect } from "vitest";
import reference from "./__fixtures__/wealth-reference.json";
import { parseRestoration } from "./backup-restoration";
import { emptyRegistry, type FinancialInstrument, type FinancialRegistry, type Valuation } from "./financial-registry";
import type { LedgerEvent } from "./ledger";
import { buildMoves, reconstruct, toEur, type PricePoint } from "./performance";
import { avSeries, combineWithAv } from "./av-series";
import { resolveHistoryInstruments, unpricedRegistryTrades } from "./history-instruments";

/** Isolated in-memory copy of the 03/12 reference; the 07/12 Procter & Gamble / Walmart records are added on top. */
function fixture() {
  const parsed = parseRestoration(JSON.stringify(reference));
  if (parsed.kind !== "complete-v2" || !parsed.backup.financialRegistry || !parsed.backup.ledger) throw new Error("Reference v2 required");
  return { portfolio: parsed.backup.portfolio, wealth: parsed.backup.wealth, registry: parsed.backup.financialRegistry, events: parsed.backup.ledger.events };
}
const inst = (o: Partial<FinancialInstrument> & Pick<FinancialInstrument, "id" | "name" | "isin">): FinancialInstrument => ({ legacyRef: null, accountId: "cto", ticker: "", exchange: "", currency: "USD", type: "stock", mode: "auto", active: true, classId: "stocks", quantity: 0, ...o });
const quoteVal = (id: string, instrumentId: string, symbol: string, exchange: string, extra: Partial<NonNullable<Valuation["quote"]>> = {}): Valuation => ({ id, instrumentId, accountId: "cto", date: "2026-12-07", value: 26, comment: "Cours vérifié", at: "2026-12-07T20:12:50.557Z", supersedes: null, origin: "quote", externalFlow: null, quote: { price: 100, currency: "USD", symbol, exchange, fxRate: 0.92, fxDate: "2026-12-07", ...extra } });
const buy = (base: LedgerEvent, id: string, i: FinancialInstrument, date: string, quantity: number, amount: number): LedgerEvent => ({ ...base, id, accountId: i.accountId, type: "buy", operationDate: date, settlementDate: null, timestamp: null, isin: i.isin || null, instrumentId: i.id, instrumentName: i.name, quantity, executionPrice: null, amount, fees: 1, taxes: 0, withholding: 0, currency: "EUR", fxRate: 1, splitRatio: null, transferId: null });

const PG = inst({ id: "pg", name: "Procter & Gamble", isin: "US7427181091", ticker: "PG", exchange: "NYSE", quantity: 0.159842 });
const WMT = inst({ id: "wmt", name: "Walmart", isin: "US9311421039", quantity: 0.233483 });
function withNew() {
  const f = fixture(); const base = f.events.find(e => e.accountId === "cto" && e.type === "buy")!;
  const registry: FinancialRegistry = { ...f.registry, instruments: [...f.registry.instruments, PG, WMT], valuations: [...f.registry.valuations, quoteVal("v-pg", "pg", "PG", "NYSE"), quoteVal("v-wmt", "wmt", "WMT", "NASDAQ", { provider: "yahoo", fetchedAt: "2026-12-07T20:22:20.966Z" })] };
  const events = [...f.events, buy(base, "e-pg", PG, "2026-12-07", 0.159842, 26), buy(base, "e-wmt", WMT, "2026-12-07", 0.233483, 27)];
  return { ...f, registry, events };
}

describe("instruments du registre dans les courbes historiques", () => {
  it("Procter & Gamble et Walmart sont retrouvés depuis le registre avec symbole et devise", () => {
    const f = withNew(); const list = resolveHistoryInstruments(buildMoves(f.events, f.portfolio).moves, f.portfolio, f.wealth, f.registry);
    expect(list.find(i => i.isin === PG.isin)).toEqual({ key: PG.isin, isin: PG.isin, symbol: "PG", currency: "USD", name: "Procter & Gamble", account: "cto" });
    // Walmart's sheet has no ticker or venue: the listing confirmed by its automatic valuation is used.
    expect(list.find(i => i.isin === WMT.isin)).toMatchObject({ symbol: "WMT", currency: "USD", account: "cto" });
    expect(list.filter(i => i.isin === PG.isin || i.isin === WMT.isin)).toHaveLength(2);
  });
  it("les instruments déjà traités gardent exactement la même résolution", () => {
    const f = fixture(); const n = withNew();
    const before = resolveHistoryInstruments(buildMoves(f.events, f.portfolio).moves, f.portfolio, f.wealth, emptyRegistry());
    const after = resolveHistoryInstruments(buildMoves(n.events, n.portfolio).moves, n.portfolio, n.wealth, n.registry);
    expect(before.length).toBeGreaterThan(5);
    expect(after.filter(i => i.isin !== PG.isin && i.isin !== WMT.isin)).toEqual(before);
  });
  it("un instrument fictif supplémentaire est pris en charge sans code spécifique", () => {
    const f = withNew(); const base = f.events.find(e => e.accountId === "cto" && e.type === "buy")!;
    const swiss = inst({ id: "x1", name: "Titre suisse test", isin: "CH0038863350", ticker: "NESN", exchange: "SIX", currency: "CHF" });
    const paris = inst({ id: "x2", name: "Titre Paris test", isin: "FR0000121014", accountId: "pea", currency: "EUR" });
    const bare = inst({ id: "x3", name: "Titre sans cotation", isin: "US0378331005" });
    const registry = { ...f.registry, instruments: [...f.registry.instruments, swiss, paris, bare], valuations: [...f.registry.valuations, { ...quoteVal("v-x2", "x2", "MC", "Euronext Paris", { currency: "EUR", provider: "euronext" }), accountId: "pea" }] };
    const events = [...f.events, buy(base, "e1", swiss, "2026-12-01", 1, 90), buy(base, "e2", paris, "2026-12-01", 1, 600), buy(base, "e3", bare, "2026-12-01", 1, 200)];
    const list = resolveHistoryInstruments(buildMoves(events, f.portfolio).moves, f.portfolio, f.wealth, registry);
    expect(list.find(i => i.isin === swiss.isin)).toMatchObject({ symbol: "NESN.SW", currency: "CHF", account: "cto", name: "Titre suisse test" });
    // Euronext feed record: no chart symbol stored, the ISIN's single Paris listing is looked up by the provider.
    expect(list.find(i => i.isin === paris.isin)).toMatchObject({ symbol: null, currency: "EUR", account: "pea" });
    // No ticker, venue or confirmed quote: nothing is guessed, the provider reports the anomaly.
    expect(list.find(i => i.isin === bare.isin)).toMatchObject({ symbol: null, currency: "USD" });
  });
  it("valeur intégrée une seule fois au CTO, à partir de la date de détention, sans toucher aux journées antérieures ni au PEA", () => {
    const f = fixture(); const n = withNew();
    const old = buildMoves(f.events, f.portfolio).moves, next = buildMoves(n.events, n.portfolio).moves;
    const isins = [...new Set(next.flatMap(m => m.isin ? [m.isin] : []))];
    const days = ["2026-12-04", "2026-12-07", "2026-12-08"];
    const flat = new Map<string, PricePoint[]>(isins.map(i => [i, [{ date: "2024-09-01", close: 10 }, ...days.map(date => ({ date, close: 10 }))]]));
    const usd: PricePoint[] = days.map(date => ({ date, close: 1.25 }));
    flat.set(PG.isin, toEur([{ date: "2026-12-07", close: 175 }, { date: "2026-12-08", close: 180 }], "USD", usd));
    flat.set(WMT.isin, toEur([{ date: "2026-12-07", close: 125 }, { date: "2026-12-08", close: 125 }], "USD", usd));
    const carry = (m: Map<string, PricePoint[]>) => new Map([...m].map(([k, v]) => [k, k === PG.isin || k === WMT.isin ? v : days.map(date => ({ date, close: 10 }))]));
    const a = reconstruct(old, carry(flat), "2026-12-08"), b = reconstruct(next, carry(flat), "2026-12-08");
    const at = (s: typeof a, k: "pea" | "cto" | "global", d: string) => s[k].find(p => p.date === d)!;
    expect(at(b, "cto", "2026-12-04")).toEqual(at(a, "cto", "2026-12-04"));
    expect(b.pea).toEqual(a.pea);
    const added = (d: string, pg: number) => Math.round((0.159842 * pg / 1.25 + 0.233483 * 125 / 1.25 - 27 - 28) * 100) / 100;
    for (const [d, pg] of [["2026-12-07", 175], ["2026-12-08", 180]] as const) {
      expect(at(b, "cto", d).value! - at(a, "cto", d).value!).toBeCloseTo(added(d, pg), 1);
      expect(at(b, "global", d).value).toBeCloseTo(at(b, "pea", d).value! + at(b, "cto", d).value!, 2);
    }
    const dates = b.global.map(p => p.date);
    const all = combineWithAv(b.global, avSeries(dates, n.registry, n.events)), allOld = combineWithAv(a.global, avSeries(dates, f.registry, f.events));
    expect(all.at(-1)!.value! - allOld.at(-1)!.value!).toBeCloseTo(added("2026-12-08", 180), 1);
    // The AV series never receives CTO instruments.
    expect(avSeries(dates, n.registry, n.events)).toEqual(avSeries(dates, f.registry, f.events));
  });
  it("cours historique indisponible : journée signalée incomplète, jamais valorisée au cours actuel", () => {
    const n = withNew(); const moves = buildMoves(n.events, n.portfolio).moves;
    const isins = [...new Set(moves.flatMap(m => m.isin ? [m.isin] : []))];
    const prices = new Map<string, PricePoint[]>(isins.filter(i => i !== WMT.isin).map(i => [i, [{ date: "2026-12-04", close: 10 }, { date: "2026-12-07", close: 10 }]]));
    const s = reconstruct(moves, prices, "2026-12-07", new Map([[WMT.isin, "Walmart"]]));
    expect(s.cto.find(p => p.date === "2026-12-04")!.value).not.toBeNull();
    expect(s.cto.at(-1)).toMatchObject({ value: null, missing: ["Walmart"] });
    expect(s.global.at(-1)!.value).toBeNull();
  });
  it("un achat PEA/CTO sur une fiche sans ISIN est signalé", () => {
    const f = fixture(); const base = f.events.find(e => e.accountId === "cto" && e.type === "buy")!;
    const noIsin = inst({ id: "x4", name: "Support sans ISIN", isin: "" });
    const issues = unpricedRegistryTrades([...f.events, buy(base, "e4", noIsin, "2026-12-01", 1, 50)], { ...f.registry, instruments: [...f.registry.instruments, noIsin] });
    expect(issues).toHaveLength(1); expect(issues[0]).toContain("Support sans ISIN");
    expect(unpricedRegistryTrades(f.events, f.registry)).toEqual([]);
  });
});
