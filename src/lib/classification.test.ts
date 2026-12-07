import { describe, expect, it } from "vitest";
import reference from "./__fixtures__/wealth-reference.json";
import { parseRestoration, readCompleteBackup } from "./backup-restoration";
import { buildWealthSnapshot } from "./wealth-snapshot";
import { currentTargets, applyWealthTargets, writeWealthTargets } from "./target-change";
import { saveCategory, saveClass, setCategoryActive, setClassActive, writeClassification, assertClassificationOnly } from "./classification";
import { snapshot } from "./local-transaction";
import { WEALTH_KEY, wealthSchema, categoriesOf, classCategory, analyse, targetIssues, type Wealth } from "./wealth";
import { PORTFOLIO_KEY } from "./portfolio";
import { REGISTRY_KEY, saveInstrument, appendValuation } from "./financial-registry";
import { LEDGER_KEY } from "./ledger";

function fixture() {
  const parsed = parseRestoration(JSON.stringify(reference));
  if (parsed.kind !== "complete-v2" || !parsed.backup.financialRegistry) throw new Error("Reference v2 required");
  return { ...parsed.backup, financialRegistry: parsed.backup.financialRegistry };
}
type B = ReturnType<typeof fixture>;
/** Isolated in-memory copy of the 03/12 reference; never the browser storage. */
function memoryStorage(b: B) {
  const m = new Map<string, string>([[PORTFOLIO_KEY, JSON.stringify(b.portfolio)], [WEALTH_KEY, JSON.stringify(b.wealth)], [REGISTRY_KEY, JSON.stringify(b.financialRegistry)], [LEDGER_KEY, JSON.stringify(b.ledger)]]);
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k), get length() { return m.size; }, key: (n: number) => [...m.keys()][n] ?? null, clear: () => m.clear() } as unknown as Storage;
}
const at = "2026-12-07T12:00:00.000Z", day = "2026-12-03";
const snap = (b: B, w: Wealth = b.wealth, r = b.financialRegistry) => buildWealthSnapshot(b.portfolio, w, r, b.ledger, day);
const figures = (s: ReturnType<typeof snap>) => ({ total: s.total, invested: s.invested, cash: s.cash, score: s.scoreAnalysis.score, denominator: s.scoreAnalysis.total, classes: s.scoreAnalysis.classRows.filter(r => !r.noTarget).map(({ name: _n, ...r }) => r), accounts: s.scoreAnalysis.accountRows });
const withScpi = (w: Wealth) => saveClass(saveCategory(w, { id: null, name: "Capital-investissement" }, at), { id: null, name: "SCPI", categoryId: "real-estate", accountIds: ["cto"] }, at);
const scpiId = (w: Wealth) => w.classes.find(c => c.name === "SCPI")!.id;
function withInstrument(b: B, w: Wealth) {
  const account = b.financialRegistry.accounts.find(a => !a.legacyId) ?? null;
  const i = { id: "test-scpi", legacyRef: null, accountId: account?.id ?? "cto", name: "SCPI fictive", isin: "", ticker: "", exchange: "", currency: "EUR", type: "fund" as const, mode: "manual" as const, active: true, classId: scpiId(w), quantity: 0 };
  const r = appendValuation(saveInstrument(b.financialRegistry, i), { id: "v-test-scpi", instrumentId: i.id, accountId: i.accountId, date: day, value: 200, origin: "manual", comment: "", externalFlow: null, at, supersedes: null, quote: null } as never, at);
  return { r, i };
}

describe("Dynamic classification", () => {
  it("initial classification: five categories, existing classes and objectives untouched", () => {
    const b = fixture();
    expect(categoriesOf(b.wealth).map(g => g.name)).toEqual(["Actions", "Fonds & obligations", "Métaux précieux", "Immobilier & actifs non cotés", "Actifs alternatifs"]);
    expect(b.wealth.classes.map(c => [c.id, classCategory(c)])).toEqual([["etf", "equity"], ["stocks", "equity"], ["bonds", "fixed-income"], ["gold", "metals"]]);
    expect(b.wealth.categories).toBeUndefined();
    expect(JSON.parse(JSON.stringify(wealthSchema.parse(b.wealth)))).toEqual(JSON.parse(JSON.stringify(b.wealth)));
    expect(analyse(b.portfolio, b.wealth).parents.map(p => [p.id, p.target])).toEqual([["equity", 85], ["fixed-income", 10], ["metals", 5]]);
  });
  it("new category and class: no objective invented, totals, score and denominator identical", () => {
    const b = fixture(), before = figures(snap(b)), targets = currentTargets(b.wealth);
    const w = withScpi(b.wealth), id = scpiId(w);
    expect(w.classes.find(c => c.id === id)).toMatchObject({ parent: "real-estate", target: 0, targetDefined: false, active: true });
    expect(w.mapping.filter(m => m.classId === id)).toEqual([{ accountId: "cto", classId: id, target: 0 }]);
    expect(currentTargets(w).classes.filter(c => c.id !== id)).toEqual(targets.classes);
    expect(targetIssues(w)).toEqual(targetIssues(b.wealth));
    expect(figures(snap(b, w))).toEqual(before);
    const row = snap(b, w).allocation.classRows.find(r => r.id === id);
    expect(row).toMatchObject({ noTarget: true, diffPp: 0, status: "balanced" });
    expect(() => assertClassificationOnly(b.wealth, w)).not.toThrow();
    expect(() => saveClass(w, { id: null, name: "scpi", categoryId: "real-estate", accountIds: [] }, at)).toThrow(/déjà/);
  });
  it("instrument in a class without objective: visible in the allocation, absent from the score, cash unchanged", () => {
    const b = fixture(), w = withScpi(b.wealth), base = snap(b, w), { r } = withInstrument(b, w), s = snap(b, w, r);
    const row = s.allocation.classRows.find(x => x.id === scpiId(w))!;
    expect(row.value).toBeCloseTo(200, 2); expect(row.noTarget).toBe(true);
    expect(s.lines.some(l => l.id === "test-scpi" && l.classId === scpiId(w))).toBe(true);
    expect(s.cash).toBe(base.cash);
    expect(s.scoreAnalysis.score).toBe(base.scoreAnalysis.score); expect(s.scoreAnalysis.total).toBe(base.scoreAnalysis.total);
  });
  it("objective set through the existing path: totals checked, history appended, rename is financially neutral", () => {
    const b = fixture(), w = withScpi(b.wealth), id = scpiId(w), t = currentTargets(w);
    const set = (cls: number, map: number) => ({ accounts: t.accounts, classes: t.classes.map(c => c.id === id ? { id, target: cls } : c.id === "stocks" ? { ...c, target: c.target - cls } : c), mapping: t.mapping.map(m => m.classId === id ? { ...m, target: map } : m.accountId === "cto" && m.classId === "stocks" ? { ...m, target: m.target - map } : m) });
    expect(() => applyWealthTargets(w, { ...t, classes: t.classes.map(c => c.id === id ? { id, target: 5 } : c) }, at)).toThrow(/100 %/);
    expect(() => applyWealthTargets(w, set(5, 3), at)).toThrow(/répartition/);
    const next = applyWealthTargets(w, set(5, 5), at);
    expect(next.classes.find(c => c.id === id)).toMatchObject({ target: 5 }); expect(next.classes.find(c => c.id === id)?.targetDefined).toBeUndefined();
    expect(next.targetHistory).toHaveLength(1); expect(next.targetHistory?.[0]?.before.classes.find(c => c.id === id)).toEqual({ id, target: 0, defined: false });
    const renamed = saveClass(next, { id, name: "SCPI de rendement", categoryId: "real-estate", accountIds: ["cto"] }, at);
    expect(currentTargets(renamed)).toEqual(currentTargets(next)); expect(renamed.holdings).toEqual(next.holdings);
    expect(figures(snap(b, renamed))).toEqual(figures(snap(b, next)));
    expect(() => saveClass(renamed, { id, name: "SCPI de rendement", categoryId: "real-estate", accountIds: [] }, at)).toThrow(/0 %/);
    expect(() => setClassActive(renamed, id, false, at)).toThrow(/0 %/);
  });
  it("a class in several accounts with different objectives; deactivation keeps everything", () => {
    const b = fixture();
    let w = saveClass(withScpi(b.wealth), { id: null, name: "Private equity", categoryId: "alternatives", accountIds: ["cto", "av"] }, at);
    const pe = w.classes.find(c => c.name === "Private equity")!.id, t = currentTargets(w);
    w = applyWealthTargets(w, { accounts: t.accounts, classes: t.classes.map(c => c.id === pe ? { id: pe, target: 3 } : c.id === "stocks" ? { ...c, target: c.target - 2 } : c.id === "bonds" ? { ...c, target: c.target - 1 } : c),
      mapping: t.mapping.map(m => m.classId === pe ? { ...m, target: m.accountId === "cto" ? 2 : 1 } : m.accountId === "cto" && m.classId === "stocks" ? { ...m, target: m.target - 2 } : m.accountId === "av" && m.classId === "bonds" ? { ...m, target: m.target - 1 } : m) }, at);
    expect(w.mapping.filter(m => m.classId === pe).map(m => [m.accountId, m.target])).toEqual([["cto", 2], ["av", 1]]);
    expect(targetIssues(w)).toEqual([]);
    const { r } = withInstrument(b, w), id = scpiId(w), off = setClassActive(w, id, false, at);
    expect(off.classes.find(c => c.id === id)?.active).toBe(false);
    expect(snap(b, off, r).allocation.classRows.find(x => x.id === id)?.value).toBeCloseTo(200, 2);
    expect(snap(b, off, r).total).toBe(snap(b, w, r).total);
    expect(off.classificationHistory?.length).toBeGreaterThan(w.classificationHistory?.length ?? 0);
    expect(() => setCategoryActive(off, "alternatives", false, at)).toThrow(/encore utilisée/);
    expect(() => setClassActive(off, "etf", false, at)).toThrow(/ETF/);
    expect(setCategoryActive(off, "real-estate", false, at).categories?.find(g => g.id === "real-estate")?.active).toBe(false);
  });
  it("writes on an isolated copy, then backup and restore keep every attachment", () => {
    const b = fixture(), s = memoryStorage(b);
    const others = [s.getItem(LEDGER_KEY), s.getItem(REGISTRY_KEY), s.getItem(PORTFOLIO_KEY)];
    writeClassification(s, w => withScpi(w), snapshot(s), () => {});
    const w = wealthSchema.parse(JSON.parse(s.getItem(WEALTH_KEY)!)), id = scpiId(w), t = currentTargets(w);
    writeWealthTargets(s, { accounts: t.accounts, classes: t.classes.map(c => c.id === id ? { id, target: 5 } : c.id === "stocks" ? { ...c, target: c.target - 5 } : c), mapping: t.mapping.map(m => m.classId === id ? { ...m, target: 5 } : m.accountId === "cto" && m.classId === "stocks" ? { ...m, target: m.target - 5 } : m) }, snapshot(s), () => {});
    expect([s.getItem(LEDGER_KEY), s.getItem(REGISTRY_KEY), s.getItem(PORTFOLIO_KEY)]).toEqual(others);
    const saved = readCompleteBackup(s), restored = parseRestoration(saved.content);
    if (restored.kind !== "complete-v2") throw new Error("v2 expected");
    expect(restored.backup.wealth).toEqual(wealthSchema.parse(JSON.parse(s.getItem(WEALTH_KEY)!)));
    expect(restored.backup.wealth.categories?.map(g => g.name)).toContain("Capital-investissement");
    expect(restored.backup.wealth.classes.find(c => c.id === id)).toMatchObject({ parent: "real-estate", target: 5 });
    expect(restored.backup.wealth.classificationHistory).toHaveLength(2); expect(restored.backup.wealth.targetHistory).toHaveLength(1);
    expect(() => writeClassification(s, w2 => ({ ...w2, classes: w2.classes.map(c => c.id === "etf" ? { ...c, target: 60 } : c) }), snapshot(s), () => {})).toThrow(/protégés/);
  });
});
