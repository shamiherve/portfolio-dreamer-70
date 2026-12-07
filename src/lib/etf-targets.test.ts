import { describe, expect, it } from "vitest";
import reference from "./__fixtures__/wealth-reference.json";
import { parseRestoration, readCompleteBackup, restoreBackup } from "./backup-restoration";
import { buildWealthSnapshot } from "./wealth-snapshot";
import { snapshot } from "./local-transaction";
import { writeRegistry } from "./financial-storage";
import { WEALTH_KEY } from "./wealth";
import { PORTFOLIO_KEY } from "./portfolio";
import { REGISTRY_KEY, saveAccount, saveInstrument, appendValuation, deletionBlockers, registrySchema, type FinancialRegistry } from "./financial-registry";
import { LEDGER_KEY } from "./ledger";
import { accountEtfs, activeEtfTargets, etfPocket, etfTargetHistory, setAccountEtfTargets } from "./etf-targets";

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
const snap = (b: B, r: FinancialRegistry) => buildWealthSnapshot(b.portfolio, b.wealth, r, b.ledger, day);
const values = (b: B, r: FinancialRegistry) => new Map(snap(b, r).supports.map(l => [l.instrument.id, l.value]));
const linxea = (b: B) => b.financialRegistry.accounts.find(a => !a.legacyId)!.id;
function etf(r: FinancialRegistry, id: string, accountId: string, value: number) {
  const next = saveInstrument(r, { id, legacyRef: null, accountId, name: `ETF fictif ${id}`, isin: "", ticker: "", exchange: "", currency: "EUR", type: "etf", mode: "manual", active: true, classId: "etf", quantity: 0 });
  return appendValuation(next, { id: `v-${id}`, instrumentId: id, accountId, date: day, value, origin: "manual", comment: "", externalFlow: null, at: at(0), supersedes: null, quote: null }, at(0));
}
const peaWeights = (b: B) => b.portfolio.positions.map(p => [p.name, p.target]);
/** CTO: one ETF; assurance-vie: two ETF; new account: one ETF; plus one CTO ETF left without objective. */
function world(b: B) {
  let r = saveAccount(b.financialRegistry, { id: "per-1", legacyId: null, name: "PER fictif", type: "per", institution: "Test", currency: "EUR", openedAt: null, mode: "manual", active: true, targetAccountId: null });
  r = etf(etf(etf(etf(etf(r, "c1", "cto", 100), "c2", "cto", 60), "a1", linxea(b), 120), "a2", linxea(b), 80), "n1", "per-1", 40);
  return r;
}

describe("ETF weights per account", () => {
  it("installation: the four PEA weights and older records are untouched", () => {
    const b = fixture();
    expect(peaWeights(b)).toEqual([["BNP Paribas Easy S&P 500", 70], ["BNP Paribas Easy STOXX Europe 600", 15], ["Amundi PEA Japon TOPIX", 5], ["Amundi PEA Émergent ESG Transition", 10]]);
    expect(b.financialRegistry.etfTargets).toBeUndefined();
    expect(JSON.parse(JSON.stringify(registrySchema.parse(b.financialRegistry)))).toEqual(JSON.parse(JSON.stringify(b.financialRegistry)));
    expect(() => setAccountEtfTargets(b.financialRegistry, "pea", [], at(1))).toThrow(/PEA/);
  });

  it("independent sets per account, 100 % checked for each account separately", () => {
    const b = fixture(), r0 = world(b);
    expect(accountEtfs(r0, "cto").map(i => i.id)).toEqual(["c1", "c2"]);
    // Nothing is inherited from the PEA: every new ETF starts without objective.
    for (const id of ["cto", linxea(b), "per-1"]) { const p = etfPocket(r0, id, values(b, r0)); expect(p.defined).toBe(false); expect(p.rows.every(x => x.target === null)).toBe(true); expect(p.issues).toEqual([]); }
    expect(() => setAccountEtfTargets(r0, "cto", [{ instrumentId: "c1", weight: 90 }], at(1))).toThrow(/90\.00 % au lieu de 100 %/);
    expect(() => setAccountEtfTargets(r0, "cto", [{ instrumentId: "a1", weight: 100 }], at(1))).toThrow(/inconnu dans ce compte/);
    let r = setAccountEtfTargets(r0, "cto", [{ instrumentId: "c1", weight: 100 }], at(1));
    r = setAccountEtfTargets(r, linxea(b), [{ instrumentId: "a1", weight: 30 }, { instrumentId: "a2", weight: 70 }], at(2));
    r = setAccountEtfTargets(r, "per-1", [{ instrumentId: "n1", weight: 100 }], at(3));
    expect(activeEtfTargets(r, "cto")?.weights).toEqual([{ instrumentId: "c1", weight: 100 }]);
    expect(activeEtfTargets(r, linxea(b))?.weights.map(x => x.weight)).toEqual([30, 70]);
    expect(() => setAccountEtfTargets(r, linxea(b), [{ instrumentId: "a1", weight: 30 }, { instrumentId: "a2", weight: 60 }], at(4))).toThrow(/90\.00 %/);
    expect(() => setAccountEtfTargets(r, "cto", [{ instrumentId: "c1", weight: 100 }], at(4))).toThrow(/Aucune pondération modifiée/);
    // Changing one account leaves the others and the PEA untouched.
    const changed = setAccountEtfTargets(r, "cto", [{ instrumentId: "c1", weight: 60 }, { instrumentId: "c2", weight: 40 }], at(4));
    expect(activeEtfTargets(changed, linxea(b))).toEqual(activeEtfTargets(r, linxea(b))); expect(activeEtfTargets(changed, "per-1")).toEqual(activeEtfTargets(r, "per-1"));
    expect(peaWeights(b)).toEqual(peaWeights(fixture()));
    // Pocket of the assurance-vie: weights measured inside the account only.
    const av = etfPocket(r, linxea(b), values(b, r));
    expect(av.total).toBeCloseTo(200, 6); expect(av.rows.map(x => [x.instrument.id, x.actual, x.target, x.diffPp])).toEqual([["a1", 60, 30, 30], ["a2", 40, 70, -30]]);
    // An ETF without objective stays listed and is reported, never given a weight.
    const cto = etfPocket(r, "cto", values(b, r));
    expect(cto.rows.find(x => x.instrument.id === "c2")).toMatchObject({ target: null, diffPp: null, value: 60 });
    expect(cto.issues).toEqual(["ETF fictif c2 n’a pas d’objectif ETF : il reste compté dans le patrimoine et le score."]);
  });

  it("no effect on wealth, score, objectives or double counting", () => {
    const b = fixture(), r0 = world(b), base = snap(b, b.financialRegistry), before = snap(b, r0);
    expect(before.total).toBeCloseTo(base.total! + 400, 6);
    expect(before.allocation.classRows.find(x => x.id === "etf")!.value).toBeCloseTo(base.allocation.classRows.find(x => x.id === "etf")!.value + 400, 6);
    let r = setAccountEtfTargets(r0, "cto", [{ instrumentId: "c1", weight: 100 }], at(1));
    r = setAccountEtfTargets(r, linxea(b), [{ instrumentId: "a1", weight: 30 }, { instrumentId: "a2", weight: 70 }], at(2));
    const after = snap(b, r);
    for (const k of ["total", "cash", "invested"] as const) expect(after[k]).toBe(before[k]);
    expect(after.allocation.score).toBe(before.allocation.score); expect(after.allocation.classRows).toEqual(before.allocation.classRows); expect(after.allocation.accountRows).toEqual(before.allocation.accountRows);
    expect(after.coverage).toEqual(before.coverage);
    expect(after.scoreAnalysis.score).toBe(before.scoreAnalysis.score); expect(after.scoreAnalysis.total).toBe(before.scoreAnalysis.total);
    expect({ ...r, etfTargets: undefined }).toEqual({ ...r0, etfTargets: undefined });
  });

  it("removing an objective, deactivating an ETF: instrument and history kept, problem reported", () => {
    const b = fixture(), r0 = world(b);
    let r = setAccountEtfTargets(r0, "cto", [{ instrumentId: "c1", weight: 60 }, { instrumentId: "c2", weight: 40 }], at(1));
    // Objective of c2 removed: the instrument stays, the remaining set must still total 100 %.
    expect(() => setAccountEtfTargets(r, "cto", [{ instrumentId: "c1", weight: 60 }], at(2))).toThrow(/60\.00 %/);
    r = setAccountEtfTargets(r, "cto", [{ instrumentId: "c1", weight: 100 }], at(2));
    expect(r.instruments.some(i => i.id === "c2")).toBe(true); expect(etfTargetHistory(r, "cto")).toHaveLength(2);
    expect(etfTargetHistory(r, "cto")[0]?.weights).toEqual([{ instrumentId: "c1", weight: 60 }, { instrumentId: "c2", weight: 40 }]);
    // Deactivated ETF that still carries an objective: reported, never corrected, history intact, deletion refused.
    const off = registrySchema.parse({ ...r, instruments: r.instruments.map(i => i.id === "c1" ? { ...i, active: false } : i) });
    const pocket = etfPocket(off, "cto", values(b, off));
    expect(pocket.issues[0]).toMatch(/ETF fictif c1 est désactivé mais conserve un objectif de 100 %/);
    expect(activeEtfTargets(off, "cto")?.weights).toEqual([{ instrumentId: "c1", weight: 100 }]);
    expect(() => setAccountEtfTargets(off, "cto", [{ instrumentId: "c1", weight: 50 }, { instrumentId: "c2", weight: 50 }], at(3))).toThrow(/désactivé/);
    expect(deletionBlockers(off, "instrument", "c1", []).join(" ")).toMatch(/Pondération ETF/);
    // All objectives of the account removed: the account stays usable, history grows.
    const cleared = setAccountEtfTargets(off, "cto", [], at(3));
    expect(etfPocket(cleared, "cto", values(b, cleared))).toMatchObject({ defined: false, issues: [] }); expect(etfTargetHistory(cleared, "cto")).toHaveLength(3);
  });

  it("protected write on an isolated copy, then backup and restoration", () => {
    const b = fixture(), r0 = world(b), s = memoryStorage(b, r0);
    const others = [s.getItem(LEDGER_KEY), s.getItem(WEALTH_KEY), s.getItem(PORTFOLIO_KEY)];
    let downloaded = "";
    expect(() => writeRegistry(s, r => setAccountEtfTargets(r, "cto", [{ instrumentId: "c1", weight: 80 }], at(1)), snapshot(s), () => {})).toThrow(/80\.00 %/);
    expect(s.getItem(REGISTRY_KEY)).toBe(JSON.stringify(r0));
    writeRegistry(s, r => setAccountEtfTargets(r, "cto", [{ instrumentId: "c1", weight: 100 }], at(1)), snapshot(s), c => { downloaded = c; });
    writeRegistry(s, r => setAccountEtfTargets(r, "per-1", [{ instrumentId: "n1", weight: 100 }], at(2)), snapshot(s), () => {});
    expect(downloaded).not.toBe(""); expect([s.getItem(LEDGER_KEY), s.getItem(WEALTH_KEY), s.getItem(PORTFOLIO_KEY)]).toEqual(others);
    // The history cannot be rewritten through the protected write.
    expect(() => writeRegistry(s, r => ({ ...r, etfTargets: r.etfTargets!.slice(1) }), snapshot(s), () => {})).toThrow(/historique des pondérations ETF/);
    const restored = parseRestoration(readCompleteBackup(s).content);
    if (restored.kind !== "complete-v2") throw new Error("v2 expected");
    const fresh = memoryStorage(b, b.financialRegistry);
    restoreBackup(fresh, restored);
    const reg = registrySchema.parse(JSON.parse(fresh.getItem(REGISTRY_KEY)!));
    expect(reg.etfTargets).toEqual(registrySchema.parse(JSON.parse(s.getItem(REGISTRY_KEY)!)).etfTargets);
    expect(activeEtfTargets(reg, "cto")?.weights).toEqual([{ instrumentId: "c1", weight: 100 }]); expect(activeEtfTargets(reg, "per-1")?.weights).toEqual([{ instrumentId: "n1", weight: 100 }]);
    expect(JSON.parse(fresh.getItem(PORTFOLIO_KEY)!).positions.map((p: { target: number }) => p.target)).toEqual([70, 15, 5, 10]);
  });
});
