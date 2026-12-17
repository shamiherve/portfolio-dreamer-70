import { describe, it, expect } from "vitest";
import { carriedRates, civilDate, closeInstant, guardLines, lastSession, marketOf, planSnapshots, readPending, snapshotReadiness, type GuardLine } from "./snapshot-guard";
import { snapshotsSchema, upsertSnapshot } from "./performance";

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
    expect(lines[1]).toEqual({ name: "Action US", account: "cto", exchange: "NYQ", priceDate: "2026-12-07", retrievedAt: "2026-12-07T21:40:00.000Z", fx: { currency: "USD", rateDate: "2026-12-07", rate: 1.09 } });
    expect(lines[2]).toEqual({ name: "ETF complété", account: "pea", exchange: "PAR", priceDate: "2026-12-07", retrievedAt: "2026-12-07T22:10:00.000Z" });
    expect(lines[3]).toMatchObject({ name: "ZZ9", priceDate: null, retrievedAt: null });
    const r = snapshotReadiness("2026-12-07", at("2026-12-07T23:04:00Z"), lines);
    expect(r.blockers.map(b => b.name)).toEqual(["ETF", "ZZ9"]);
  });
});

const utc = (m: Parameters<typeof closeInstant>[0], d: string) => new Date(closeInstant(m, d)).toISOString().slice(0, 16);
describe("Market hours follow IANA zones through both clock changes", () => {
  it("European change (29/03/2026 and 25/10/2026): Paris, Zurich and London closes move in UTC, not in local time", () => {
    expect(utc(euronext, "2026-03-27")).toBe("2026-03-27T17:05"); expect(utc(euronext, "2026-03-30")).toBe("2026-03-30T16:05");
    expect(utc(euronext, "2026-10-23")).toBe("2026-10-23T16:05"); expect(utc(euronext, "2026-10-26")).toBe("2026-10-26T17:05");
    expect(utc(six, "2026-03-27")).toBe("2026-03-27T17:10"); expect(utc(six, "2026-03-30")).toBe("2026-03-30T16:10");
    expect(utc(lse, "2026-03-27")).toBe("2026-03-27T17:05"); expect(utc(lse, "2026-03-30")).toBe("2026-03-30T16:05");
  });
  it("US change (08/03/2026 and 01/11/2026): the New York close moves on its own dates", () => {
    expect(utc(nyse, "2026-03-06")).toBe("2026-03-06T21:30"); expect(utc(nyse, "2026-03-09")).toBe("2026-03-09T20:30");
    expect(utc(nyse, "2026-10-30")).toBe("2026-10-30T20:30"); expect(utc(nyse, "2026-11-02")).toBe("2026-11-02T21:30");
  });
  it("transition weeks: New York closes at 21:00 in Paris instead of 22:00, and the guard follows", () => {
    const paris = (t: number) => new Intl.DateTimeFormat("fr-FR", { timeZone: "Europe/Paris", hour: "2-digit", minute: "2-digit" }).format(new Date(t));
    // closeInstant includes the 30-minute margin.
    expect(paris(closeInstant(nyse, "2026-03-06"))).toBe("22:30"); expect(paris(closeInstant(nyse, "2026-03-09"))).toBe("21:30"); expect(paris(closeInstant(nyse, "2026-03-27"))).toBe("21:30"); expect(paris(closeInstant(nyse, "2026-03-30"))).toBe("22:30");
    expect(paris(closeInstant(nyse, "2026-10-23"))).toBe("22:30"); expect(paris(closeInstant(nyse, "2026-10-26"))).toBe("21:30"); expect(paris(closeInstant(nyse, "2026-10-30"))).toBe("21:30"); expect(paris(closeInstant(nyse, "2026-11-02"))).toBe("22:30");
    // 26/10/2026, 21:40 in Paris (20:40 UTC): New York has closed although Paris is back on winter time.
    const line = (retrievedAt: string): GuardLine => ({ ...us, priceDate: "2026-10-26", retrievedAt, fx: { currency: "USD", rateDate: "2026-10-26" } });
    expect(snapshotReadiness("2026-10-26", at("2026-10-26T20:40:00Z"), [line("2026-10-26T20:35:00.000Z")]).ready).toBe(true);
    expect(snapshotReadiness("2026-10-26", at("2026-10-26T20:20:00Z"), [line("2026-10-26T20:15:00.000Z")]).ready).toBe(false);
    // 09/03/2026, 21:40 in Paris (20:40 UTC): same hour, US already on summer time.
    const march: GuardLine = { ...us, priceDate: "2026-03-09", retrievedAt: "2026-03-09T20:35:00.000Z", fx: { currency: "USD", rateDate: "2026-03-09" } };
    expect(snapshotReadiness("2026-03-09", at("2026-03-09T20:40:00Z"), [march]).ready).toBe(true);
    expect(snapshotReadiness("2026-03-06", at("2026-03-06T20:40:00Z"), [{ ...march, priceDate: "2026-03-06", retrievedAt: "2026-03-06T20:35:00.000Z", fx: { currency: "USD", rateDate: "2026-03-06" } }]).ready).toBe(false);
  });
  it("derives the civil day from the zone, never from UTC", () => {
    expect(civilDate(at("2026-12-07T23:04:00Z"), "Europe/Paris")).toBe("2026-12-08"); expect(civilDate(at("2026-12-07T23:04:00Z"), "America/New_York")).toBe("2026-12-07");
    expect(civilDate(at("2026-07-01T22:30:00Z"), "Europe/Paris")).toBe("2026-07-02"); expect(civilDate(at("2026-07-02T03:30:00Z"), "America/New_York")).toBe("2026-07-01");
    expect(civilDate(at("2026-03-29T00:30:00Z"), "Europe/Paris")).toBe("2026-03-29"); expect(civilDate(at("2026-10-25T22:30:00Z"), "Europe/Paris")).toBe("2026-10-25"); expect(civilDate(at("2026-10-25T23:30:00Z"), "Europe/Paris")).toBe("2026-10-26");
  });
});

describe("Catch-up of a day opened too early", () => {
  // Prices as the curve holds them: the 07/12 and 08/12 closes of each line, with their retrieval times.
  const linesFor = (retrieved: Record<string, string | null>) => (date: string): GuardLine[] => [
    { ...etf, priceDate: retrieved[`par:${date}`] === undefined ? null : date, retrievedAt: retrieved[`par:${date}`] ?? null },
    { ...us, priceDate: retrieved[`us:${date}`] === undefined ? null : date, retrievedAt: retrieved[`us:${date}`] ?? null, fx: { currency: "USD", rateDate: date } },
  ];
  const range = { firstDate: "2026-01-29", lastDate: "2026-12-08" };
  it("remembers the day when the US session is still open, records nothing", () => {
    const now = at("2026-12-07T18:00:00Z");
    const plan = planSnapshots({ today: civilDate(now, "Europe/Paris"), now, pending: [], recorded: [], ...range, lastDate: "2026-12-07", linesFor: linesFor({ "par:2026-12-07": "2026-12-07T17:30:00.000Z", "us:2026-12-07": "2026-12-07T17:55:00.000Z" }) });
    expect(plan.record).toEqual([]); expect(plan.pending).toEqual(["2026-12-07"]); expect(plan.blocked[0]?.accounts).toEqual({ pea: true, cto: false });
  });
  it("records the day before at the next opening with that day's final closes, and keeps the new day pending", () => {
    const now = at("2026-12-08T08:00:00Z"); const asked: string[] = [];
    const lines = linesFor({ "par:2026-12-07": "2026-12-07T17:30:00.000Z", "us:2026-12-07": "2026-12-08T07:59:00.000Z" });
    const plan = planSnapshots({ today: civilDate(now, "Europe/Paris"), now, pending: ["2026-12-07"], recorded: [], ...range, linesFor: d => { asked.push(d); return lines(d); } });
    expect(plan.record).toEqual(["2026-12-07"]); expect(plan.pending).toEqual(["2026-12-08"]);
    // Each date is judged with its own prices: the 07/12 never receives the 08/12 lines.
    expect(asked).toEqual(["2026-12-07", "2026-12-08"]);
    expect(lines("2026-12-07").every(l => l.priceDate === "2026-12-07")).toBe(true);
  });
  it("does not catch up while the caught-up day's own close is missing or was only seen intraday", () => {
    const now = at("2026-12-08T08:00:00Z");
    const carried = planSnapshots({ today: "2026-12-08", now, pending: ["2026-12-07"], recorded: [], ...range, linesFor: () => [{ ...etf, priceDate: "2026-12-04", retrievedAt: "2026-12-04T22:00:00.000Z" }] });
    expect(carried.record).toEqual([]); expect(carried.blocked.map(b => b.date)).toEqual(["2026-12-07", "2026-12-08"]);
    const intraday = planSnapshots({ today: "2026-12-08", now, pending: ["2026-12-07"], recorded: [], ...range, linesFor: linesFor({ "par:2026-12-07": "2026-12-07T17:30:00.000Z", "us:2026-12-07": "2026-12-07T17:55:00.000Z" }) });
    expect(intraday.record).toEqual([]); expect(intraday.blocked[0]?.blockers[0]?.reason).toMatch(/relevé avant la clôture/);
  });
  it("never proposes a date that already has a snapshot, a day never opened, a future day or an expired reminder", () => {
    const now = at("2026-12-08T22:00:00Z"); const ok = linesFor({ "par:2026-12-07": "2026-12-07T17:30:00.000Z", "us:2026-12-07": "2026-12-07T22:00:00.000Z", "par:2026-12-08": "2026-12-08T17:30:00.000Z", "us:2026-12-08": "2026-12-08T21:40:00.000Z", "par:2026-12-03": "2026-12-03T18:00:00.000Z", "us:2026-12-03": "2026-12-03T22:00:00.000Z", "par:2026-11-20": "2026-11-20T18:00:00.000Z", "us:2026-11-20": "2026-11-20T22:00:00.000Z" });
    const plan = planSnapshots({ today: "2026-12-08", now, pending: ["2026-11-20", "2026-12-07", "2026-12-09"], recorded: ["2026-12-07"], ...range, linesFor: ok });
    expect(plan.record).toEqual(["2026-12-08"]); expect(plan.pending).toEqual([]);
    // 03/12 was never opened (not in the reminder): it is not created afterwards.
    expect(planSnapshots({ today: "2026-12-08", now, pending: [], recorded: ["2026-12-08"], ...range, linesFor: ok }).record).toEqual([]);
  });
  it("identifies the session of the caught-up day without a UTC shift: 00:30 in Paris belongs to the new day", () => {
    const now = at("2026-12-07T23:30:00Z"); // 08/12 00:30 in Paris, 07/12 18:30 in New York (after its close)
    const today = civilDate(now, "Europe/Paris"); expect(today).toBe("2026-12-08");
    const plan = planSnapshots({ today, now, pending: ["2026-12-07"], recorded: [], ...range, linesFor: linesFor({ "par:2026-12-07": "2026-12-07T17:30:00.000Z", "us:2026-12-07": "2026-12-07T23:29:00.000Z", "par:2026-12-08": "2026-12-07T23:29:00.000Z", "us:2026-12-08": "2026-12-07T23:29:00.000Z" }) });
    expect(plan.record).toEqual(["2026-12-07"]); expect(plan.blocked.map(b => b.date)).toEqual(["2026-12-08"]);
    expect(plan.blocked[0]?.blockers.every(b => /séance du 08\/12\/2026 non terminée/.test(b.reason))).toBe(true);
  });
  it("reads the reminder defensively", () => {
    expect(readPending(null)).toEqual([]); expect(readPending("{oops")).toEqual([]); expect(readPending('["2026-12-07","x",3,"2026-12-07","2026-12-05"]')).toEqual(["2026-12-05", "2026-12-07"]);
  });
});

describe("Traceability of an ECB rate carried over a bank holiday", () => {
  // Easter Monday 06/04/2026: New York trades, the ECB publishes nothing; the last published rate is the one of 02/04.
  const easter: GuardLine = { name: "Embraer", account: "cto", exchange: "NYQ", priceDate: "2026-04-06", retrievedAt: "2026-04-06T21:00:00.000Z", fx: { currency: "USD", rateDate: "2026-04-02", rate: 1.0832 } };
  const sameDay: GuardLine = { ...easter, name: "Procter", priceDate: "2026-12-07", retrievedAt: "2026-12-07T21:40:00.000Z", fx: { currency: "USD", rateDate: "2026-12-07", rate: 1.07 } };
  it("reports the rate really used, its publication date and the explicit mention, only when no rate exists for the close date", () => {
    expect(carriedRates([easter, { ...easter, name: "Autre titre USD" }])).toEqual([{ currency: "USD", rate: 1.0832, rateDate: "2026-04-02", closeDate: "2026-04-06", basis: "dernier taux publié" }]);
    expect(carriedRates([sameDay, { ...sameDay, fx: undefined } as unknown as GuardLine])).toEqual([]);
  });
  it("reads rate and date from the series used by the valuation, without changing readiness", () => {
    const [line] = guardLines([{ account: "cto", isin: "US1" }], [{ key: "k", isin: "US1", name: "Embraer", currency: "USD" }], [{ key: "k", exchange: "NYQ", tail: [{ date: "2026-04-06", retrievedAt: "2026-04-06T21:00:00.000Z" }] }], new Map([["US1", [{ date: "2026-04-06", close: 50 }]]]), [], { USD: [{ date: "2026-04-01", close: 1.08 }, { date: "2026-04-02", close: 1.0832 }] }, "2026-04-06");
    expect(line?.fx).toEqual({ currency: "USD", rateDate: "2026-04-02", rate: 1.0832 });
    expect(snapshotReadiness("2026-04-06", at("2026-04-07T08:00:00Z"), [line!]).ready).toBe(true);
  });
  it("attaches the mention to the recorded date in the plan and stores it with the snapshot; older snapshots stay valid and unchanged", () => {
    const plan = planSnapshots({ today: "2026-04-06", now: at("2026-04-06T21:00:00Z"), pending: [], recorded: [], firstDate: "2026-01-01", lastDate: "2026-04-06", linesFor: () => [easter] });
    expect(plan.record).toEqual(["2026-04-06"]); expect(plan.rates["2026-04-06"]).toEqual([{ currency: "USD", rate: 1.0832, rateDate: "2026-04-02", closeDate: "2026-04-06", basis: "dernier taux publié" }]);
    expect(planSnapshots({ today: "2026-12-07", now: at("2026-12-07T22:00:00Z"), pending: [], recorded: [], firstDate: "2026-01-01", lastDate: "2026-12-07", linesFor: () => [sameDay] }).rates).toEqual({});
    const old = { date: "2026-04-02", at: "2026-04-02T21:00:00.000Z", total: 3, pea: 1, cto: 2, perfPea: 0, perfCto: 0, perfGlobal: 0 };
    const before = snapshotsSchema.parse({ version: 1, enabledAt: "2026-01-01T00:00:00.000Z", backupAt: "2026-01-01T00:00:00.000Z", items: [old] });
    const after = upsertSnapshot(before, { ...old, date: "2026-04-06", fx: plan.rates["2026-04-06"]! });
    expect(after.items[0]).toEqual(old); expect("fx" in after.items[0]!).toBe(false);
    expect(after.items[1]?.fx?.[0]).toMatchObject({ rate: 1.0832, rateDate: "2026-04-02", basis: "dernier taux publié" });
    expect(snapshotsSchema.parse(JSON.parse(JSON.stringify(after)))).toEqual(after);
  });
});
