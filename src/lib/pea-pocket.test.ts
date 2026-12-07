import { describe, expect, it } from "vitest";
import reference from "./__fixtures__/wealth-reference.json";
import { parseRestoration, readCompleteBackup, restoreBackup } from "./backup-restoration";
import { buildWealthSnapshot } from "./wealth-snapshot";
import { snapshot } from "./local-transaction";
import { writeRegistry } from "./financial-storage";
import { applyEtfTargets, writeEtfTargets } from "./target-change";
import { WEALTH_KEY } from "./wealth";
import { PORTFOLIO_KEY, portfolioSchema, extraTargetWeights, type Portfolio } from "./portfolio";
import { REGISTRY_KEY, saveInstrument, appendValuation, registrySchema, type FinancialRegistry } from "./financial-registry";
import { LEDGER_KEY } from "./ledger";
import { setAccountEtfTargets } from "./etf-targets";
import { peaPositions, peaPocketIssues } from "./pea-pocket";
import { wholeUnitProposal } from "./whole-unit";

function fixture() {
  const parsed = parseRestoration(JSON.stringify(reference));
  if (parsed.kind !== "complete-v2" || !parsed.backup.financialRegistry) throw new Error("Reference v2 required");
  return { ...parsed.backup, financialRegistry: parsed.backup.financialRegistry };
}
type B = ReturnType<typeof fixture>;
/** Isolated in-memory copy of the 03/12 reference; never the browser storage. */
function memoryStorage(b: B, r: FinancialRegistry) {
  const m = new Map<string, string>([[PORTFOLIO_KEY, JSON.stringify(b.portfolio)], [WEALTH_KEY, JSON.stringify(b.wealth)], [REGISTRY_KEY, JSON.stringify(r)], [LEDGER_KEY, JSON.stringify(b.ledger)]]);
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k), get length() { return m.size; }, key: (n: number) => [...m.keys()][n] ?? null, clear: () => m.clear() } as unknown as Storage;
}
const day = "2026-12-03", at = (n: number) => `2026-12-07T12:00:0${n}.000Z`;
const FIFTH = { id: "pea-5", name: "ETF fictif PEA" };
/** A fifth PEA ETF created in Gestion (3 units worth 90 €), plus a CTO ETF with its own weight. */
function world(b: B) {
  const etf = (r: FinancialRegistry, id: string, name: string, accountId: string, quantity: number, value: number) => appendValuation(saveInstrument(r, { id, legacyRef: null, accountId, name, isin: "", ticker: "", exchange: "", currency: "EUR", type: "etf", mode: "manual", active: true, classId: "etf", quantity }),
    { id: `v-${id}`, instrumentId: id, accountId, date: day, value, origin: "manual", comment: "", externalFlow: null, at: at(0), supersedes: null, quote: null }, at(0));
  return setAccountEtfTargets(etf(etf(b.financialRegistry, FIFTH.id, FIFTH.name, "pea", 3, 90), "c1", "ETF fictif CTO", "cto", 2, 100), "cto", [{ instrumentId: "c1", weight: 100 }], at(1));
}
const four = (p: Portfolio) => p.positions.map(x => x.target);
const set = (sp500: number, fifth?: number) => [{ id: "sp500", weight: sp500 }, { id: "europe", weight: 15 }, { id: "japan", weight: 5 }, { id: "emerging", weight: 10 }, ...(fifth === undefined ? [] : [{ id: FIFTH.id, weight: fifth }])];
const pocket = (b: B, p: Portfolio, r: FinancialRegistry) => peaPositions(p, r, b.ledger.events, day);

describe("PEA pocket with ETF added in Gestion", () => {
  it("a new PEA ETF changes nothing until the user gives it a weight", () => {
    const b = fixture(), r = world(b);
    expect(four(b.portfolio)).toEqual([70, 15, 5, 10]); expect(extraTargetWeights(b.portfolio)).toEqual([]);
    expect(pocket(b, b.portfolio, r)).toBe(b.portfolio.positions);
    expect(peaPocketIssues(b.portfolio, r)).toEqual(["ETF fictif PEA n’a pas d’objectif ETF : il reste compté dans le patrimoine et le score."]);
    expect(() => applyEtfTargets(b.portfolio, set(70), at(2), [FIFTH])).toThrow(/Aucune pondération modifiée/);
  });

  it("fifth ETF at 10 %, S&P 500 from 70 to 60 %: accepted only at 100 %, history appended", () => {
    const b = fixture(), r = world(b), versions = b.portfolio.targets.length;
    expect(() => applyEtfTargets(b.portfolio, set(70, 10), at(2), [FIFTH])).toThrow(/100 %/);
    expect(() => applyEtfTargets(b.portfolio, set(60), at(2), [FIFTH])).toThrow(/100 %/);
    expect(() => applyEtfTargets(b.portfolio, set(60, 10), at(2), [])).toThrow(/inconnu ou inactif/);
    const p = applyEtfTargets(b.portfolio, set(60, 10), at(2), [FIFTH]);
    expect(four(p)).toEqual([60, 15, 5, 10]); expect(extraTargetWeights(p)).toEqual([{ id: FIFTH.id, name: FIFTH.name, weight: 10 }]);
    expect(p.targets).toHaveLength(versions + 1); expect(p.targets.slice(0, versions)).toEqual(b.portfolio.targets);
    expect(portfolioSchema.parse(p)).toEqual(p);
    expect(peaPocketIssues(p, r)).toEqual([]);
    // Positions, quantities, prices and transactions are untouched.
    expect(p.positions.map(({ target: _t, ...x }) => x)).toEqual(b.portfolio.positions.map(({ target: _t, ...x }) => x)); expect(p.transactions).toEqual(b.portfolio.transactions);
    // Weights can then be moved freely between all five.
    const moved = applyEtfTargets(p, [{ id: "sp500", weight: 50 }, { id: "europe", weight: 20 }, { id: "japan", weight: 5 }, { id: "emerging", weight: 5 }, { id: FIFTH.id, weight: 20 }], at(3), [FIFTH]);
    expect([...four(moved), extraTargetWeights(moved)[0]?.weight]).toEqual([50, 20, 5, 5, 20]);
  });

  it("the unchanged engine plans the five ETF: purchases only, whole units", () => {
    const b = fixture(), r = world(b), p = applyEtfTargets(b.portfolio, set(60, 10), at(2), [FIFTH]);
    const five = pocket(b, p, r);
    expect(five).toHaveLength(5); expect(five.slice(0, 4)).toEqual(p.positions);
    expect(five[4]).toEqual({ id: FIFTH.id, name: FIFTH.name, isin: "", quantity: 3, price: 30, priceDate: day, target: 10 });
    expect(five.reduce((s, x) => s + x.target, 0)).toBe(100);
    const plan = wholeUnitProposal(five, 600, "budget");
    expect(plan.valid).toBe(true); expect(plan.units).toHaveLength(5);
    expect(plan.units.every(u => Number.isInteger(u) && u >= 0)).toBe(true);
    expect(plan.spent).toBeLessThanOrEqual(600); expect(plan.lines[4]).toMatchObject({ target: 10 });
    expect(plan.projectedScore!).toBeGreaterThanOrEqual(plan.currentScore!);
    // The reference plan for the four ETF alone is the one computed before this change.
    expect(wholeUnitProposal(pocket(b, b.portfolio, r), 600, "budget")).toEqual(wholeUnitProposal(b.portfolio.positions, 600, "budget"));
  });

  it("removing the objective keeps the instrument and every past version; a deactivated weighted ETF is reported", () => {
    const b = fixture(), r = world(b), p = applyEtfTargets(b.portfolio, set(60, 10), at(2), [FIFTH]);
    const off = registrySchema.parse({ ...r, instruments: r.instruments.map(i => i.id === FIFTH.id ? { ...i, active: false } : i) });
    expect(peaPocketIssues(p, off)[0]).toMatch(/désactivé ou n’est plus un ETF du PEA mais conserve un objectif de 10 %/);
    expect(wholeUnitProposal(pocket(b, p, off), 600, "budget").valid).toBe(false);
    const back = applyEtfTargets(p, set(70), at(3), [FIFTH]);
    expect(four(back)).toEqual([70, 15, 5, 10]); expect(extraTargetWeights(back)).toEqual([]);
    expect(back.targets.slice(0, p.targets.length)).toEqual(p.targets);
    expect(r.instruments.some(i => i.id === FIFTH.id)).toBe(true);
    expect(pocket(b, back, r)).toBe(back.positions);
  });

  it("protected write on an isolated copy: other accounts, wealth, score and operations unchanged; backup and restoration", () => {
    const b = fixture(), r = world(b), s = memoryStorage(b, r);
    const others = [s.getItem(LEDGER_KEY), s.getItem(WEALTH_KEY), s.getItem(REGISTRY_KEY)];
    const snap = () => buildWealthSnapshot(portfolioSchema.parse(JSON.parse(s.getItem(PORTFOLIO_KEY)!)), b.wealth, r, b.ledger, day), before = snap();
    let downloaded = "";
    expect(() => writeEtfTargets(s, set(70, 10), snapshot(s), () => {})).toThrow(/100 %/);
    expect(() => writeEtfTargets(s, [...set(60), { id: "c1", weight: 10 }], snapshot(s), () => {})).toThrow(/inconnu ou inactif/);
    expect(s.getItem(PORTFOLIO_KEY)).toBe(JSON.stringify(b.portfolio));
    writeEtfTargets(s, set(60, 10), snapshot(s), c => { downloaded = c; });
    expect(downloaded).not.toBe(""); expect([s.getItem(LEDGER_KEY), s.getItem(WEALTH_KEY), s.getItem(REGISTRY_KEY)]).toEqual(others);
    const after = snap();
    for (const k of ["total", "cash", "invested"] as const) expect(after[k]).toBe(before[k]);
    expect(after.allocation.score).toBe(before.allocation.score); expect(after.scoreAnalysis.score).toBe(before.scoreAnalysis.score); expect(after.scoreAnalysis.total).toBe(before.scoreAnalysis.total); expect(after.coverage).toEqual(before.coverage);
    // A weighted PEA ETF cannot be deleted from Gestion: its weight history would lose its instrument.
    expect(() => writeRegistry(s, x => ({ ...x, instruments: x.instruments.filter(i => i.id !== FIFTH.id), valuations: x.valuations.filter(v => v.instrumentId !== FIFTH.id) }), snapshot(s), () => {})).toThrow();
    const restored = parseRestoration(readCompleteBackup(s).content);
    if (restored.kind !== "complete-v2") throw new Error("v2 expected");
    const fresh = memoryStorage(b, b.financialRegistry);
    restoreBackup(fresh, restored);
    const p = portfolioSchema.parse(JSON.parse(fresh.getItem(PORTFOLIO_KEY)!)), reg = registrySchema.parse(JSON.parse(fresh.getItem(REGISTRY_KEY)!));
    expect(four(p)).toEqual([60, 15, 5, 10]); expect(extraTargetWeights(p)).toEqual([{ id: FIFTH.id, name: FIFTH.name, weight: 10 }]);
    expect(reg.etfTargets?.at(-1)?.weights).toEqual([{ instrumentId: "c1", weight: 100 }]);
  });
});
