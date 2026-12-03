import { describe, it, expect } from "vitest";
import reference from "./__fixtures__/wealth-reference.json";
import { parseRestoration, readCompleteBackup } from "./backup-restoration";
import { buildWealthSnapshot } from "./wealth-snapshot";
import { LEDGER_KEY } from "./ledger";
import { snapshot } from "./local-transaction";
import { PORTFOLIO_KEY, portfolioSchema } from "./portfolio";
import { WEALTH_KEY, wealthSchema, analyse } from "./wealth";
import { REGISTRY_KEY, readRegistry, lastChange, saveAccount, registrySchema } from "./financial-registry";
import { writeRegistry } from "./financial-storage";
import { assertWealthChange } from "./business-guards";
import { applyWealthTargets, currentTargets, writeWealthTargets, applyEtfTargets, writeEtfTargets } from "./target-change";
import { avSeries, combineWithAv } from "./av-series";
import type { DayPoint } from "./performance";

function fixture() {
  const parsed = parseRestoration(JSON.stringify(reference));
  if (parsed.kind !== "complete-v2" || !parsed.backup.financialRegistry) throw new Error("Reference v2 required");
  return { ...parsed.backup, financialRegistry: parsed.backup.financialRegistry };
}
type B = ReturnType<typeof fixture>;
/** Isolated in-memory copy of the 03/12 reference with its saved prices; never the browser storage. */
function memoryStorage(b: B) {
  const m = new Map<string, string>([[PORTFOLIO_KEY, JSON.stringify(b.portfolio)], [WEALTH_KEY, JSON.stringify(b.wealth)], [REGISTRY_KEY, JSON.stringify(b.financialRegistry)], [LEDGER_KEY, JSON.stringify(b.ledger)]]);
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k), get length() { return m.size; }, key: (n: number) => [...m.keys()][n] ?? null, clear: () => m.clear() } as unknown as Storage;
}
const noDownload = () => {};
const snap = (b: B) => buildWealthSnapshot(b.portfolio, b.wealth, b.financialRegistry, b.ledger, "2026-12-03");
const at = "2026-12-03T12:00:00.000Z";
const shifted = (b: B) => { const t = currentTargets(b.wealth); return { ...t,
  accounts: t.accounts.map(a => ({ ...a, target: a.id === "pea" ? 70 : a.id === "cto" ? 20 : a.target })),
  classes: t.classes.map(c => ({ ...c, target: c.id === "etf" ? 65 : c.id === "stocks" ? 20 : c.target })),
  mapping: t.mapping.map(m => ({ ...m, target: m.accountId === "pea" && m.classId === "etf" ? 65 : m.accountId === "cto" && m.classId === "stocks" ? 15 : m.target })) }; };

describe("Editable targets", () => {
  it("installs with current targets strictly unchanged", () => {
    const b = fixture();
    expect(b.wealth.accounts.map(a => a.target)).toEqual([75, 15, 10]);
    expect(b.wealth.classes.map(c => c.target)).toEqual([70, 15, 10, 5]);
    expect(b.wealth.targetHistory).toBeUndefined();
    expect(b.portfolio.positions.map(p => p.target)).toEqual(fixture().portfolio.positions.map(p => p.target));
  });
  it("applies an explicit change with history; score denominator stays 3 085,72 €", () => {
    const b = fixture(), before = snap(b);
    const w = applyWealthTargets(b.wealth, shifted(b), at);
    expect(w.accounts.map(a => a.target)).toEqual([70, 20, 10]);
    expect(w.targetHistory).toHaveLength(1); expect(w.targetHistory![0]!.before).toEqual(currentTargets(b.wealth));
    const after = buildWealthSnapshot(b.portfolio, w, b.financialRegistry, b.ledger, "2026-12-03");
    expect(after.scoreAnalysis.total).toBeCloseTo(3085.72175236, 6);
    expect(after.scoreAnalysis.total).toBe(before.scoreAnalysis.total);
    expect(after.scoreAnalysis.accountRows.find(r => r.id === "pea")!.target).toBe(70);
    expect(before.scoreAnalysis.score).toBeCloseTo(84.698665267, 8);
  });
  it("refuses totals other than 100 % and structural changes", () => {
    const b = fixture(), t = currentTargets(b.wealth);
    expect(() => applyWealthTargets(b.wealth, { ...t, accounts: t.accounts.map(a => a.id === "pea" ? { ...a, target: 80 } : a) }, at)).toThrow(/100 %/);
    expect(() => applyWealthTargets(b.wealth, { ...t, accounts: t.accounts.slice(1) }, at)).toThrow(/mêmes/);
    expect(() => applyWealthTargets(b.wealth, t, at)).toThrow(/Aucun/);
  });
  it("writes only targets on an isolated copy; ordinary writes stay frozen", () => {
    const b = fixture(), s = memoryStorage(b);
    const ledger = s.getItem(LEDGER_KEY), registry = s.getItem(REGISTRY_KEY), portfolio = s.getItem(PORTFOLIO_KEY);
    writeWealthTargets(s, shifted(b), snapshot(s), noDownload);
    const w = wealthSchema.parse(JSON.parse(s.getItem(WEALTH_KEY)!));
    expect(w.holdings).toEqual(b.wealth.holdings); expect(w.targetHistory).toHaveLength(1);
    expect([s.getItem(LEDGER_KEY), s.getItem(REGISTRY_KEY), s.getItem(PORTFOLIO_KEY)]).toEqual([ledger, registry, portfolio]);
    expect(() => assertWealthChange(w, { ...w, accounts: w.accounts.map(a => ({ ...a, target: 0 })) }, [])).toThrow(/figées/);
    expect(readCompleteBackup(s).backup.wealth.targetHistory).toHaveLength(1);
  });
  it("ETF weights: 100 % required, new dated version appended to history", () => {
    const b = fixture(), s = memoryStorage(b), n = b.portfolio.positions.length;
    const even = b.portfolio.positions.map((p, i) => ({ id: p.id, weight: i === 0 ? 100 - 10 * (n - 1) : 10 }));
    expect(() => applyEtfTargets(b.portfolio, even.map(w => ({ ...w, weight: 10 })), at)).toThrow();
    writeEtfTargets(s, even, snapshot(s), noDownload);
    const p = portfolioSchema.parse(JSON.parse(s.getItem(PORTFOLIO_KEY)!));
    expect(p.targets.slice(0, b.portfolio.targets.length)).toEqual(b.portfolio.targets);
    expect(p.targets).toHaveLength(b.portfolio.targets.length + 1);
    expect(p.positions.map(x => x.quantity)).toEqual(b.portfolio.positions.map(x => x.quantity));
    expect(analyse(p, b.wealth).total).toBeCloseTo(analyse(b.portfolio, b.wealth).total, 6);
  });
});

describe("Account/instrument journal", () => {
  it("records a modification with before/after and a last-change date", () => {
    const b = fixture(), s = memoryStorage(b), a = b.financialRegistry.accounts.find(x => !x.legacyId)!;
    writeRegistry(s, r => saveAccount(r, { ...a, institution: "Linxea (test)" }), snapshot(s), noDownload);
    const r = readRegistry(s);
    expect(r.journal).toHaveLength(1);
    expect(r.journal![0]).toMatchObject({ kind: "account", action: "modification", itemId: a.id });
    expect(r.journal![0]!.before!["institution"]).toBe(a.institution); expect(r.journal![0]!.after!["institution"]).toBe("Linxea (test)");
    expect(lastChange(r, "account", a.id)).toBe(r.journal![0]!.at);
    writeRegistry(s, x => saveAccount(x, { ...x.accounts.find(y => y.id === a.id)!, active: false }), snapshot(s), noDownload);
    expect(readRegistry(s).journal!.map(j => j.action)).toEqual(["modification", "desactivation"]);
  });
  it("still reads registries saved without journal", () => {
    expect(registrySchema.parse(fixture().financialRegistry).journal).toBeUndefined();
  });
});

describe("AV and Global PEA + CTO + AV series", () => {
  const dates = ["2026-11-30", "2026-12-01", "2026-12-02", "2026-12-03"];
  const global: DayPoint[] = dates.map(d => ({ date: d, value: 2585.72, flow: d === "2026-12-01" ? 64 : 0, missing: [], carried: [], cash: 14.74 }));
  it("shows nothing before the 02/12 opening and counts the 500 € once", () => {
    const b = fixture(), av = avSeries(dates, b.financialRegistry, b.ledger.events);
    expect(av.map(p => p.opened)).toEqual([false, false, true, true]);
    expect(av[2]).toMatchObject({ value: 500, invested: 500, cash: 0, flow: 500 });
    expect(av[3]).toMatchObject({ value: 500, flow: 0 });
    const all = combineWithAv(global, av);
    expect(all[3]!.value).toBeCloseTo(3085.72, 2); expect(all[2]!.flow).toBe(500);
  });
  it("leaves the existing global series untouched", () => {
    const b = fixture(), copy = structuredClone(global);
    combineWithAv(global, avSeries(dates, b.financialRegistry, b.ledger.events));
    expect(global).toEqual(copy);
  });
  it("is unavailable rather than invented when a support value is unknown", () => {
    const b = fixture(), a = b.financialRegistry.accounts.find(x => !x.legacyId)!;
    const events = [...b.ledger.events, { ...b.ledger.events.find(e => e.accountId === a.id && e.type === "buy")!, id: "x", type: "sell" as const, amount: 900, operationDate: "2026-12-03", source: { ...b.ledger.events[0]!.source, reference: "x" } }];
    const av = avSeries(dates, b.financialRegistry, events);
    expect(av[3]!.value).toBeNull(); expect(combineWithAv(global, av)[3]!.value).toBeNull();
  });
});
