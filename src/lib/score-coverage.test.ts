import { describe, expect, it } from "vitest";
import reference from "./__fixtures__/wealth-reference.json";
import { parseRestoration, readCompleteBackup, restoreBackup } from "./backup-restoration";
import { buildWealthSnapshot } from "./wealth-snapshot";
import { currentTargets, applyWealthTargets, writeWealthTargets } from "./target-change";
import { saveClass, setClassActive, writeClassification } from "./classification";
import { snapshot } from "./local-transaction";
import { WEALTH_KEY, wealthSchema, dimensionScore, targetIssues, type Wealth, type TargetSet } from "./wealth";
import { PORTFOLIO_KEY } from "./portfolio";
import { REGISTRY_KEY, saveAccount, saveInstrument, appendValuation, validateRegistry, withAccountObjectives, registrySchema, type FinancialRegistry } from "./financial-registry";
import { LEDGER_KEY } from "./ledger";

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
const at = "2026-12-07T12:00:00.000Z", day = "2026-12-03";
const snap = (b: B, w: Wealth = b.wealth, r = b.financialRegistry) => buildWealthSnapshot(b.portfolio, w, r, b.ledger, day);
const linxea = (b: B) => b.financialRegistry.accounts.find(a => !a.legacyId)!.id;
const account = (r: FinancialRegistry, id: string, name: string, type: "pea" | "cto" | "other", active = true) => saveAccount(r, { id, legacyId: null, name, type, institution: "Test", currency: "EUR", openedAt: null, mode: "manual", active, targetAccountId: null });
function asset(r: FinancialRegistry, id: string, accountId: string, classId: string | null, value: number) {
  const next = saveInstrument(r, { id, legacyRef: null, accountId, name: `Fictif ${id}`, isin: "", ticker: "", exchange: "", currency: "EUR", type: "fund", mode: "manual", active: true, classId, quantity: 0 });
  return appendValuation(next, { id: `v-${id}`, instrumentId: id, accountId, date: day, value, origin: "manual", comment: "", externalFlow: null, at, supersedes: null, quote: null }, at);
}
const reference84 = (s: ReturnType<typeof snap>) => ({ score: s.scoreAnalysis.score, denominator: s.scoreAnalysis.total, accounts: s.scoreAnalysis.accountRows });
const kinds = (s: ReturnType<typeof snap>) => s.coverage.anomalies.map(x => [x.kind, x.accountName, x.value]);
const withScpi = (w: Wealth, accounts: string[]) => saveClass(w, { id: null, name: "SCPI", categoryId: "real-estate", accountIds: accounts }, at);
const scpi = (w: Wealth) => w.classes.find(c => c.name === "SCPI")!.id;

describe("Exhaustive score and objectives for every account", () => {
  it("reference data: historical score and denominator preserved, complete score covers the whole wealth without anomaly", () => {
    const b = fixture(), s = snap(b);
    expect(s.scoreAnalysis.total).toBeCloseTo(3085.72, 2);
    expect(s.scoreAnalysis.score).toBeCloseTo(84.6987, 3);
    expect(s.allocation.total).toBeCloseTo(s.total!, 6);
    expect(s.coverage).toMatchObject({ count: 0, anomalyValue: 0, reliable: true, covered: Math.round(s.total! * 100) / 100 });
    // Same formula as before, applied to every asset.
    expect(s.allocation.score).toBeCloseTo((dimensionScore(s.allocation.classRows, s.allocation.total)! + dimensionScore(s.allocation.accountRows, s.allocation.total)!) / 2, 9);
    expect(JSON.parse(JSON.stringify(wealthSchema.parse(b.wealth)))).toEqual(JSON.parse(JSON.stringify(b.wealth)));
    expect(withAccountObjectives(b.wealth, b.financialRegistry)).toBe(b.wealth);
  });

  it("classes: with objective, without objective, deactivated and missing — every asset counted once, each anomaly named", () => {
    const b = fixture(), base = snap(b), w = withScpi(b.wealth, ["av"]), av = linxea(b);
    // 1. Active class with objective: counted, no anomaly.
    const ok = snap(b, w, asset(b.financialRegistry, "a1", av, "bonds", 100));
    expect(ok.total).toBeCloseTo(base.total! + 100, 6); expect(ok.coverage.count).toBe(0);
    // 2. Class without objective: counted in total, account and score denominator; reported, never excluded.
    const r2 = asset(b.financialRegistry, "a2", av, scpi(w), 200), s2 = snap(b, w, r2);
    expect(s2.total).toBeCloseTo(base.total! + 200, 6); expect(s2.allocation.total).toBeCloseTo(base.total! + 200, 6);
    expect(s2.allocation.classRows.find(x => x.id === scpi(w))).toMatchObject({ noTarget: true, diffPp: 0 });
    expect(s2.allocation.accountRows.find(x => x.id === "av")!.value).toBeCloseTo(base.allocation.accountRows.find(x => x.id === "av")!.value + 200, 6);
    expect(kinds(s2)).toEqual([["class-no-target", "Linxea Spirit 2", 200]]);
    expect(s2.coverage).toMatchObject({ anomalyValue: 200, reliable: false }); expect(s2.coverage.covered).toBeCloseTo(base.coverage.total, 2);
    expect(s2.allocation.score).not.toBe(base.allocation.score);
    // 3. Deactivated class still holding the asset: same total, both problems listed, value counted once.
    const off = setClassActive(w, scpi(w), false, at), s3 = snap(b, off, r2);
    expect(s3.total).toBe(s2.total); expect(s3.allocation.classRows.find(x => x.id === scpi(w))!.value).toBeCloseTo(200, 6);
    expect(kinds(s3).map(k => k[0])).toEqual(["class-inactive", "class-no-target"]); expect(s3.coverage.anomalyValue).toBe(200);
    // 4. Instrument without class.
    const s4 = snap(b, w, asset(b.financialRegistry, "a4", av, null, 50));
    expect(s4.total).toBeCloseTo(base.total! + 50, 6); expect(kinds(s4)).toEqual([["unclassified", "Linxea Spirit 2", 50]]);
    expect(s4.coverage.anomalies[0]).toMatchObject({ label: "Classification manquante", subject: "Fictif a4" });
    // 9. An empty class changes nothing.
    expect(snap(b, w).allocation.score).toBe(base.allocation.score); expect(snap(b, w).coverage.count).toBe(0);
    // The historical reference is never recomputed with the new assets.
    for (const s of [s2, s3, s4]) expect(reference84(s)).toEqual(reference84(snap(b, w)));
  });

  it("accounts: additional, without objective, deactivated with assets, empty, several of the same type", () => {
    const b = fixture(), base = snap(b);
    // 8. Empty account: listed, no anomaly, no effect on total or score.
    const empty = account(b.financialRegistry, "acc-vide", "Compte vide", "other"), s8 = snap(b, b.wealth, empty);
    expect(s8.accounts.some(a => a.account.id === "acc-vide")).toBe(true);
    expect(s8.total).toBe(base.total); expect(s8.allocation.score).toBe(base.allocation.score); expect(s8.coverage.count).toBe(0);
    expect(s8.allocation.accountRows.find(x => x.id === "acc-vide")).toMatchObject({ noTarget: true, value: 0, diffPp: 0 });
    // 5, 6, 10. Two more accounts of existing types, holding assets, no objective yet.
    let r = account(account(empty, "pea-2", "PEA bis", "pea"), "cto-2", "CTO bis", "cto");
    r = asset(asset(r, "p2", "pea-2", "stocks", 300), "c2", "cto-2", "stocks", 120);
    const s = snap(b, b.wealth, r);
    expect(s.total).toBeCloseTo(base.total! + 420, 6); expect(s.allocation.total).toBeCloseTo(base.total! + 420, 6);
    expect(s.allocation.accountRows.find(x => x.id === "pea-2")).toMatchObject({ noTarget: true, target: 0, diffPp: 0 });
    expect(s.allocation.accountRows.find(x => x.id === "pea-2")!.value).toBeCloseTo(300, 6);
    expect(s.allocation.classRows.find(x => x.id === "stocks")!.value).toBeCloseTo(base.allocation.classRows.find(x => x.id === "stocks")!.value + 420, 6);
    expect(s.allocation.accountRows.reduce((t, x) => t + x.value, 0)).toBeCloseTo(s.total!, 6);
    expect(kinds(s)).toEqual([["account-no-target", "PEA bis", 300], ["account-no-target", "CTO bis", 120]]);
    expect(s.coverage).toMatchObject({ anomalyValue: 420, count: 2 }); expect(s.coverage.covered).toBeCloseTo(base.coverage.total, 2);
    expect(reference84(s)).toEqual(reference84(base));
    // 7. Deactivated account still holding assets: nothing leaves the wealth.
    const closed = registrySchema.parse({ ...r, accounts: r.accounts.map(a => a.id === "cto-2" ? { ...a, active: false } : a) }), s7 = snap(b, b.wealth, closed);
    expect(s7.total).toBe(s.total); expect(s7.allocation.score).toBe(s.allocation.score);
    expect(kinds(s7)).toEqual([["account-no-target", "PEA bis", 300], ["account-inactive", "CTO bis", 120], ["account-no-target", "CTO bis", 120]]);
    expect(s7.coverage.anomalyValue).toBe(420);
    // A deactivated account without any value is simply not listed.
    const gone = registrySchema.parse({ ...empty, accounts: empty.accounts.map(a => a.id === "acc-vide" ? { ...a, active: false } : a) });
    expect(snap(b, b.wealth, gone).accounts.some(a => a.account.id === "acc-vide")).toBe(false);
  });

  it("objectives for a new account through the existing form path: coherent accepted, incoherent refused, several classes", () => {
    const b = fixture();
    const r = asset(account(b.financialRegistry, "pea-2", "PEA bis", "pea"), "p2", "pea-2", "stocks", 300);
    const merged = withAccountObjectives(b.wealth, r);
    expect(merged.accounts.at(-1)).toEqual({ id: "pea-2", name: "PEA bis", target: 0, fractionalAllowed: true, targetDefined: false, registry: true });
    expect(currentTargets(merged).accounts.at(-1)).toEqual({ id: "pea-2", target: 0, defined: false });
    expect(targetIssues(merged)).toEqual([]);
    // 11. Two classes authorised in the same new account (classification only: no percentage moves).
    let w = saveClass(merged, { id: "stocks", name: "Actions", categoryId: "equity", accountIds: ["pea", "cto", "pea-2"] }, at);
    w = saveClass(w, { id: "etf", name: "ETF", categoryId: "equity", accountIds: ["pea", "pea-2"] }, at);
    const t = currentTargets(w);
    const set = (own: number, stocks: number, etf: number): TargetSet => ({
      accounts: t.accounts.map(a => a.id === "pea-2" ? { id: a.id, target: own } : a.id === "pea" ? { ...a, target: a.target - 5 } : a), classes: t.classes,
      mapping: t.mapping.map(m => m.accountId === "pea-2" ? { ...m, target: m.classId === "stocks" ? stocks : etf } : m.accountId === "pea" ? { ...m, target: m.classId === "etf" ? 68 : 2 } : m),
    });
    // 13. Incoherent: the account × class split differs from the account objective; nothing is corrected automatically.
    expect(() => applyWealthTargets(w, set(5, 2, 2), at)).toThrow(/PEA bis : la répartition compte × classe totalise 4\.00 % pour une cible de 5 %/);
    expect(() => applyWealthTargets(w, { ...t, accounts: t.accounts.map(a => a.id === "pea-2" ? { id: a.id, target: 5 } : a) }, at)).toThrow(/105\.00 % au lieu de 100 %/);
    // 12, 14. Coherent: 5 % = Actions 3 % + ETF 2 %.
    const next = applyWealthTargets(w, set(5, 3, 2), at);
    expect(next.accounts.find(a => a.id === "pea-2")).toEqual({ id: "pea-2", name: "PEA bis", target: 5, fractionalAllowed: true, registry: true });
    expect(next.accounts.find(a => a.id === "pea")!.target).toBe(70); expect(targetIssues(next)).toEqual([]);
    expect(next.targetHistory?.at(-1)?.before.accounts.find(a => a.id === "pea-2")).toEqual({ id: "pea-2", target: 0, defined: false });
    const before = snap(b, b.wealth, r), s = snap(b, next, r);
    expect(kinds(before)).toEqual([["account-no-target", "PEA bis", 300]]); expect(s.coverage.count).toBe(0);
    expect(s.total).toBe(before.total); expect(s.cash).toBe(before.cash);
    const row = s.allocation.accountRows.find(x => x.id === "pea-2")!;
    expect(row.noTarget).toBeUndefined(); expect(row.target).toBe(5); expect(row.diffPp).toBeCloseTo(300 / s.total! * 100 - 5, 6);
    // Attaching an account that has its own objective to another one is refused until the objective is back to 0 %.
    expect(() => validateRegistry(registrySchema.parse({ ...r, accounts: r.accounts.map(a => a.id === "pea-2" ? { ...a, targetAccountId: "pea" } : a) }), b.portfolio, next)).toThrow(/Ramenez-le d’abord à 0 %/);
    expect(() => validateRegistry(r, b.portfolio, next)).not.toThrow();
  });

  it("writes on an isolated copy, then backup and restoration keep the new account, its assets and its objectives", () => {
    const b = fixture();
    const r = asset(account(b.financialRegistry, "pea-2", "PEA bis", "pea"), "p2", "pea-2", "stocks", 300), s = memoryStorage(b, r);
    const others = [s.getItem(LEDGER_KEY), s.getItem(REGISTRY_KEY), s.getItem(PORTFOLIO_KEY)];
    // The stored record does not contain the new account yet: the protected write paths add its objective line themselves.
    writeClassification(s, w => saveClass(w, { id: "stocks", name: "Actions", categoryId: "equity", accountIds: ["pea", "cto", "pea-2"] }, at), snapshot(s), () => {});
    const stored = () => wealthSchema.parse(JSON.parse(s.getItem(WEALTH_KEY)!));
    expect(stored().accounts.find(a => a.id === "pea-2")).toMatchObject({ target: 0, targetDefined: false, registry: true });
    expect(currentTargets(stored()).accounts.slice(0, 3)).toEqual(currentTargets(b.wealth).accounts);
    const t = currentTargets(stored()), raw = s.getItem(WEALTH_KEY);
    const accounts = t.accounts.map(a => a.id === "pea-2" ? { id: a.id, target: 5 } : a.id === "pea" ? { ...a, target: 70 } : a);
    expect(() => writeWealthTargets(s, { ...t, accounts }, snapshot(s), () => {})).toThrow(/répartition/);
    expect(s.getItem(WEALTH_KEY)).toBe(raw);
    let downloaded = "";
    writeWealthTargets(s, { ...t, accounts, mapping: t.mapping.map(m => m.accountId === "pea-2" ? { ...m, target: 5 } : m.accountId === "pea" && m.classId === "stocks" ? { ...m, target: 0 } : m) }, snapshot(s), c => { downloaded = c; });
    expect(downloaded).not.toBe("");
    expect([s.getItem(LEDGER_KEY), s.getItem(REGISTRY_KEY), s.getItem(PORTFOLIO_KEY)]).toEqual(others);
    const restored = parseRestoration(readCompleteBackup(s).content);
    if (restored.kind !== "complete-v2") throw new Error("v2 expected");
    expect(restored.backup.wealth).toEqual(stored());
    // Restoration into a browser that only holds the original reference.
    const fresh = memoryStorage(b, b.financialRegistry);
    restoreBackup(fresh, restored);
    const w = wealthSchema.parse(JSON.parse(fresh.getItem(WEALTH_KEY)!)), reg = registrySchema.parse(JSON.parse(fresh.getItem(REGISTRY_KEY)!));
    expect(w.accounts.find(a => a.id === "pea-2")).toEqual({ id: "pea-2", name: "PEA bis", target: 5, fractionalAllowed: true, registry: true });
    expect(w.targetHistory).toHaveLength(1); expect(reg.accounts.some(a => a.id === "pea-2")).toBe(true);
    const after = snap(b, w, reg), base = snap(b);
    expect(after.total).toBeCloseTo(base.total! + 300, 6); expect(after.coverage.count).toBe(0);
    expect(after.allocation.accountRows.find(x => x.id === "pea-2")).toMatchObject({ target: 5 });
    expect(after.scoreAnalysis.total).toBe(base.scoreAnalysis.total);
  });
});
