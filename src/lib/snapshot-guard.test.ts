import { describe, it, expect } from "vitest";
import { closeInstant, guardLines, lastSession, marketOf, snapshotReadiness, type GuardLine } from "./snapshot-guard";

const at = (s: string) => new Date(s);
const etf: GuardLine = { name: "ETF S&P 500", account: "pea", exchange: "PAR", priceDate: "2026-12-07", retrievedAt: "2026-12-07T17:30:00.000Z" };
const us: GuardLine = { name: "Embraer", account: "cto", exchange: "NYQ", priceDate: "2026-12-07", retrievedAt: "2026-12-07T21:40:00.000Z", fx: { currency: "USD", rateDate: "2026-12-07" } };
const swiss: GuardLine = { name: "Nestle", account: "cto", exchange: "EBS", priceDate: "2026-12-07", retrievedAt: "2026-12-07T17:15:00.000Z", fx: { currency: "CHF", rateDate: "2026-12-07" } };
const euronext = marketOf("PAR")!, nyse = marketOf("NYQ")!, lse = marketOf("LSE")!, six = marketOf("EBS")!;

describe("Snapshot guard: only final closes of each market's own session", () => {
  it("accepts a PEA ETF valued with the day's final Paris close", () => {
    const r = snapshotReadiness("2026-12-07", at("2026-12-07T18:00:00Z"), [etf]);
    expect(r).toEqual({ ready: true, blockers: [], accounts: { pea: true, cto: true } });
  });
  it("blocks a US share before the US close and accepts it after, without blocking the PEA", () => {
    const before = snapshotReadiness("2026-12-07", at("2026-12-07T20:00:00Z"), [etf, { ...us, retrievedAt: "2026-12-07T19:55:00.000Z" }]);
    expect(before.ready).toBe(false); expect(before.accounts).toEqual({ pea: true, cto: false });
    expect(before.blockers).toHaveLength(1); expect(before.blockers[0]?.name).toBe("Embraer"); expect(before.blockers[0]?.reason).toMatch(/séance du 07\/12\/2026 non terminée/);
    expect(snapshotReadiness("2026-12-07", at("2026-12-07T21:45:00Z"), [etf, us]).ready).toBe(true);
  });
  it("blocks a provisional price retrieved before the close, even once the session has ended", () => {
    const r = snapshotReadiness("2026-12-07", at("2026-12-07T21:45:00Z"), [etf, { ...us, retrievedAt: "2026-12-07T20:00:00.000Z" }]);
    expect(r.ready).toBe(false); expect(r.blockers[0]?.reason).toMatch(/relevé avant la clôture.*provisoire/);
  });
  it("handles a Swiss share in CHF: final close and published rate required", () => {
    expect(snapshotReadiness("2026-12-07", at("2026-12-07T17:30:00Z"), [swiss]).ready).toBe(true);
    expect(snapshotReadiness("2026-12-07", at("2026-12-07T16:45:00Z"), [swiss]).blockers[0]?.reason).toMatch(/non terminée/);
    const rate = snapshotReadiness("2026-12-07", at("2026-12-07T17:30:00Z"), [{ ...swiss, fx: { currency: "CHF", rateDate: "2026-12-04" } }]);
    expect(rate.blockers[0]?.reason).toMatch(/taux BCE CHF du 07\/12\/2026 non disponible : dernier taux du 04\/12\/2026/);
    expect(snapshotReadiness("2026-12-07", at("2026-12-07T17:30:00Z"), [{ ...swiss, fx: { currency: "CHF", rateDate: null } }]).blockers[0]?.reason).toMatch(/taux BCE CHF manquant/);
  });
  it("blocks a missing price and never invents one", () => {
    const r = snapshotReadiness("2026-12-07", at("2026-12-07T22:00:00Z"), [{ ...etf, priceDate: null, retrievedAt: null }]);
    expect(r.ready).toBe(false); expect(r.blockers[0]?.reason).toBe("cours manquant.");
  });
  it("blocks the 07/12 case: Paris prices carried from 04/12 while the CTO is final", () => {
    const stale = { ...etf, priceDate: "2026-12-04", retrievedAt: "2026-12-04T22:00:00.000Z" };
    const r = snapshotReadiness("2026-12-07", at("2026-12-07T23:04:00Z"), [stale, us]);
    expect(r.ready).toBe(false); expect(r.accounts).toEqual({ pea: false, cto: true });
    expect(r.blockers[0]?.reason).toMatch(/clôture du 07\/12\/2026 non disponible : dernier cours connu du 04\/12\/2026, repris d’une séance précédente/);
  });
  it("does not treat week-ends as anomalies: Friday's final closes are the expected ones", () => {
    const friday = [{ ...etf, priceDate: "2026-12-04", retrievedAt: "2026-12-04T22:00:00.000Z" }, { ...us, priceDate: "2026-12-04", retrievedAt: "2026-12-04T22:00:00.000Z", fx: { currency: "USD", rateDate: "2026-12-04" } }];
    expect(snapshotReadiness("2026-12-06", at("2026-12-06T18:49:00Z"), friday).ready).toBe(true);
    expect(snapshotReadiness("2026-12-05", at("2026-12-05T09:00:00Z"), friday).ready).toBe(true);
  });
  it("does not treat market holidays as anomalies, each market with its own calendar", () => {
    expect(lastSession(euronext, "2026-04-03")).toBe("2026-04-02"); expect(lastSession(euronext, "2026-04-06")).toBe("2026-04-02");
    expect(lastSession(nyse, "2026-04-06")).toBe("2026-04-06"); expect(lastSession(nyse, "2026-11-26")).toBe("2026-11-25"); expect(lastSession(nyse, "2027-06-18")).toBe("2027-06-17");
    expect(lastSession(lse, "2026-12-28")).toBe("2026-12-24"); expect(lastSession(six, "2026-05-14")).toBe("2026-05-13"); expect(lastSession(euronext, "2026-05-14")).toBe("2026-05-14");
    expect(lastSession(euronext, "2026-12-25")).toBe("2026-12-24"); expect(lastSession(nyse, "2026-12-25")).toBe("2026-12-24");
    // Easter Monday: Paris closed (Thursday's close is expected), New York open (its own close of the day is required).
    const paris = { ...etf, priceDate: "2026-04-02", retrievedAt: "2026-04-02T18:00:00.000Z" };
    const ny = { ...us, priceDate: "2026-04-06", retrievedAt: "2026-04-06T20:40:00.000Z", fx: { currency: "USD", rateDate: "2026-04-02" } };
    expect(snapshotReadiness("2026-04-06", at("2026-04-06T20:45:00Z"), [paris, ny]).ready).toBe(true);
    expect(snapshotReadiness("2026-04-06", at("2026-04-06T20:45:00Z"), [paris, { ...ny, priceDate: "2026-04-02" }]).accounts).toEqual({ pea: true, cto: false });
  });
  it("uses each market's local close with daylight saving time", () => {
    expect(new Date(closeInstant(nyse, "2026-12-07")).toISOString()).toBe("2026-12-07T21:30:00.000Z");
    expect(new Date(closeInstant(nyse, "2026-07-01")).toISOString()).toBe("2026-07-01T20:30:00.000Z");
    expect(new Date(closeInstant(euronext, "2026-12-07")).toISOString()).toBe("2026-12-07T17:05:00.000Z");
    expect(new Date(closeInstant(euronext, "2026-07-01")).toISOString()).toBe("2026-07-01T16:05:00.000Z");
    expect(new Date(closeInstant(lse, "2026-12-07")).toISOString()).toBe("2026-12-07T17:05:00.000Z");
  });
  it("blocks an unknown venue or an unknown retrieval time instead of assuming a final close", () => {
    expect(snapshotReadiness("2026-12-07", at("2026-12-07T22:00:00Z"), [{ ...etf, exchange: "XXX" }]).blockers[0]?.reason).toMatch(/non reconnue/);
    expect(snapshotReadiness("2026-12-07", at("2026-12-07T22:00:00Z"), [{ ...etf, retrievedAt: null }]).blockers[0]?.reason).toMatch(/date de relevé.*inconnue/);
  });
  it("reads the real date and retrieval time of the price used by the curve", () => {
    const instruments = [{ key: "FR1", isin: "FR1", name: "ETF", currency: "EUR" }, { key: "US1", isin: "US1", name: "Action US", currency: "USD" }, { key: "FR2", isin: "FR2", name: "ETF complété", currency: "EUR" }];
    const checks = [{ key: "FR1", exchange: "PAR", tail: [{ date: "2026-12-04", retrievedAt: "2026-12-04T22:00:00.000Z" }] }, { key: "US1", exchange: "NYQ", tail: [{ date: "2026-12-07", retrievedAt: "2026-12-07T21:40:00.000Z" }] }, { key: "FR2", exchange: "PAR", tail: [{ date: "2026-12-04", retrievedAt: "2026-12-04T22:00:00.000Z" }] }];
    const prices = new Map([["FR1", [{ date: "2026-12-04", close: 30 }]], ["US1", [{ date: "2026-12-04", close: 10 }, { date: "2026-12-07", close: 11 }]], ["FR2", [{ date: "2026-12-04", close: 20 }, { date: "2026-12-07", close: 21 }]]]);
    const feed = [{ isin: "FR2", tradeTimestamp: "2026-12-07T16:35:10.000Z", updateTimestamp: "2026-12-07T22:10:00.000Z" }];
    const lines = guardLines([{ account: "pea", isin: "FR1" }, { account: "cto", isin: "US1" }, { account: "pea", isin: "FR2" }, { account: "cto", isin: "ZZ9" }], instruments, checks, prices, feed, { USD: [{ date: "2026-12-04", close: 1.08 }, { date: "2026-12-07", close: 1.09 }] }, "2026-12-07");
    expect(lines[0]).toEqual({ name: "ETF", account: "pea", exchange: "PAR", priceDate: "2026-12-04", retrievedAt: "2026-12-04T22:00:00.000Z" });
    expect(lines[1]).toEqual({ name: "Action US", account: "cto", exchange: "NYQ", priceDate: "2026-12-07", retrievedAt: "2026-12-07T21:40:00.000Z", fx: { currency: "USD", rateDate: "2026-12-07" } });
    expect(lines[2]).toEqual({ name: "ETF complété", account: "pea", exchange: "PAR", priceDate: "2026-12-07", retrievedAt: "2026-12-07T22:10:00.000Z" });
    expect(lines[3]).toMatchObject({ name: "ZZ9", priceDate: null, retrievedAt: null });
    const r = snapshotReadiness("2026-12-07", at("2026-12-07T23:04:00Z"), lines);
    expect(r.blockers.map(b => b.name)).toEqual(["ETF", "ZZ9"]);
  });
});
