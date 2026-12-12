import { describe, expect, it } from "vitest";
import { initialPortfolio, type Portfolio } from "./portfolio";
import { analyse, initialWealth, type Wealth } from "./wealth";
import { emptyRegistry, registrySchema, type FinancialRegistry } from "./financial-registry";
import { ALL_ACCOUNTS, optimizeAllAccounts } from "./contribution";
import { ALL_CLASSES, classChoices, searchUnits, simulatePlan, targetPlan, type PlanContext, type PocketLine } from "./contribution-plan";
import { generateCompleteBackup, parseRestoration } from "./backup-restoration";
import { generateFullBackup } from "./full-backup";
import { emptyLedger } from "./ledger";

// Reference pocket of the 07/12 backup: quantities, prices and weights as saved.
const pocket = (): PocketLine[] => [
  { id: "sp500", name: "S&P 500", quantity: 33, price: 34.3014, target: 70, buyable: true },
  { id: "europe", name: "STOXX Europe 600", quantity: 10, price: 21.725, target: 15, buyable: true },
  { id: "japan", name: "Japon TOPIX", quantity: 2, price: 39.61, target: 5, buyable: true },
  { id: "emerging", name: "Émergent", quantity: 5, price: 33.99, target: 10, buyable: true },
];
const units = (lines: PocketLine[], budget: number) => { const r = searchUnits(lines, budget); return { ...r, list: ["sp500", "europe", "japan", "emerging"].map(id => r.units.get(id) ?? 0) }; };

const pf = (): Portfolio => { const p = initialPortfolio(); const ref = pocket(); p.positions = p.positions.map((x, i) => ({ ...x, quantity: ref[i]!.quantity, price: ref[i]!.price, priceDate: "2026-12-04", target: ref[i]!.target })); return p; };
const w = (): Wealth => { const x = initialWealth(); x.holdings = x.holdings.map(h => h.id === "fonds-euro" ? { ...h, value: 500, priceDate: "2026-12-02" } : { ...h, quantity: 10, price: 50, priceDate: "2026-12-04" }); return x; };
const ctx = (r: FinancialRegistry = emptyRegistry()): PlanContext => { const p = pf(); return { portfolio: p, wealth: w(), registry: r, events: [], date: "2026-12-12", pea: p.positions }; };

describe("Simulateur d’apport — achats exécutables", () => {
  it("500 € et 1 000 € sur les ETF du PEA : presque tout est investi, en parts entières, sans dépasser l’apport", () => {
    const a = units(pocket(), 500), b = units(pocket(), 1000);
    expect(a.list).toEqual([9, 5, 1, 1]); expect(a.spent).toBeCloseTo(490.94, 2);
    expect(b.list).toEqual([20, 7, 1, 3]); expect(b.spent).toBeCloseTo(979.68, 2);
    for (const r of [a, b]) { expect(r.exact).toBe(true); expect(r.reason).toBe("whole-units"); expect(r.lossAfter).toBeLessThanOrEqual(r.lossBefore); }
    expect(500 - a.spent).toBeLessThan(21.725); expect(1000 - b.spent).toBeLessThan(21.725);
  });
  it("le reste est toujours inférieur à la part la moins chère, sauf si un achat de plus dégraderait l’équilibre", () => {
    for (let budget = 0; budget <= 2000; budget += 37) {
      const r = units(pocket(), budget);
      expect(r.spent).toBeLessThanOrEqual(budget + 1e-9);
      expect(r.list.every(u => Number.isInteger(u) && u >= 0)).toBe(true);
      expect(r.lossAfter).toBeLessThanOrEqual(r.lossBefore + 1e-9);
      if (r.reason === "whole-units") expect(budget - r.spent).toBeLessThan(21.725);
      else expect(["degrades", "none"]).toContain(r.reason);
    }
    expect(units(pocket(), 300).reason).toBe("degrades");
  });
  it("résultat identique pour des entrées identiques, quel que soit l’ordre des supports", () => {
    for (const budget of [100, 500, 1000, 1500]) {
      const a = units(pocket(), budget), b = units(pocket().reverse(), budget), c = units(pocket(), budget);
      expect(b.list).toEqual(a.list); expect(c.list).toEqual(a.list); expect(b.spent).toBeCloseTo(a.spent, 9);
    }
  });
  it("au-delà de la recherche exhaustive, le résultat est signalé comme approché et respecte les mêmes règles", () => {
    const r = units(pocket(), 10000);
    expect(r.exact).toBe(false);
    expect(r.spent).toBeLessThanOrEqual(10000); expect(10000 - r.spent).toBeLessThan(21.725);
    expect(r.lossAfter).toBeLessThanOrEqual(r.lossBefore);
  });
  it("un ETF sans objectif ne reçoit rien et un cours manquant bloque les achats au lieu d’être inventé", () => {
    const noTarget = units([...pocket(), { id: "zz", name: "Sans objectif", quantity: 0, price: 5, target: 0, buyable: true }], 500);
    expect(noTarget.units.has("zz")).toBe(false);
    const noPrice = units(pocket().map(l => l.id === "japan" ? { ...l, price: null } : l), 500);
    expect(noPrice.spent).toBe(0); expect(noPrice.reason).toBe("no-price");
  });
});

describe("Simulateur d’apport — destination et score", () => {
  it("compte et classe imposés : tout l’apport vise cette seule destination, le score ne compte que les achats", () => {
    const c = ctx(), r = simulatePlan(c, 500, "pea", "etf");
    expect(r.cells).toHaveLength(1); expect(r.cells[0]).toMatchObject({ accountId: "pea", classId: "etf", theoretical: 500 });
    expect(r.invested).toBeCloseTo(490.94, 2); expect(r.leftover).toBeCloseTo(9.06, 2);
    expect(r.after.total).toBeCloseTo(r.before.total + r.invested, 6);
    expect(r.after.score!).toBeLessThan(r.theoreticalAfter.score!);
    expect(r.after.score!).toBeGreaterThan(r.before.score!);
    // Same score as the unchanged analysis fed with the executed amount only.
    const check = analyse(c.portfolio, { ...c.wealth, holdings: [...c.wealth.holdings, { ...c.wealth.holdings[0]!, id: "x", accountId: "pea", classId: "etf", kind: "value", value: r.invested, quantity: 0, price: null, fxRate: 1, currency: "EUR" }] });
    expect(r.after.score!).toBeCloseTo(check.score!, 9);
  });
  it("classe sans objectif par titre : rien n’est investi, le montant reste en liquidités et le score ne bouge pas", () => {
    const r = simulatePlan(ctx(), 500, "cto", "stocks");
    expect(r.cells).toHaveLength(1); expect(r.cells[0]!.accountId).toBe("cto"); expect(r.cells[0]!.classId).toBe("stocks");
    expect(r.invested).toBe(0); expect(r.leftover).toBe(500); expect(r.cells[0]!.reason).toBe("no-objective");
    expect(r.after.score!).toBeCloseTo(r.before.score!, 9);
  });
  it("compte seul et optimisation globale : la répartition théorique reste celle des moteurs existants", () => {
    const c = ctx();
    const one = simulatePlan(c, 1000, "cto", ALL_CLASSES);
    expect(one.cells.every(x => x.accountId === "cto")).toBe(true);
    expect(one.cells.reduce((s, x) => s + x.theoretical, 0)).toBeCloseTo(1000);
    const all = simulatePlan(c, 1000, ALL_ACCOUNTS, ALL_CLASSES), ref = optimizeAllAccounts(c.portfolio, c.wealth, 1000);
    expect(all.cells.map(x => [x.accountId, x.classId, x.theoretical])).toEqual(ref.split.filter(s => s.value > 0.005).map(s => [s.accountId, s.classId, s.value]));
    expect(all.theoreticalAfter.score!).toBeCloseTo(ref.after.score!, 9);
    expect(all.invested + all.leftover).toBeCloseTo(1000);
  });
  it("une classe choisie sur tous les comptes ne sort jamais de cette classe", () => {
    const r = simulatePlan(ctx(), 800, ALL_ACCOUNTS, "stocks");
    expect(r.cells.length).toBeGreaterThan(1);
    expect(r.cells.every(x => x.classId === "stocks")).toBe(true);
    expect(r.cells.reduce((s, x) => s + x.theoretical, 0)).toBeCloseTo(800);
  });
  it("la liste des classes vient de la configuration et du compte choisi", () => {
    const c = ctx();
    expect(classChoices(c.portfolio, c.wealth, c.registry, "pea").map(x => x.id)).toEqual(["etf", "stocks"]);
    expect(classChoices(c.portfolio, c.wealth, c.registry, "av").map(x => x.id)).toEqual(["bonds"]);
    const custom = { ...c.wealth, classes: [...c.wealth.classes, { id: "crypto", name: "Crypto", parent: null, target: 0, targetDefined: false }], holdings: [...c.wealth.holdings, { ...c.wealth.holdings[0]!, id: "btc", accountId: "cto", classId: "crypto", kind: "value" as const, value: 50, quantity: 0, price: null, fxRate: 1, currency: "EUR" }] };
    expect(classChoices(c.portfolio, custom, c.registry, "cto").map(x => x.id)).toContain("crypto");
    expect(classChoices(c.portfolio, { ...custom, classes: custom.classes.map(x => x.id === "crypto" ? { ...x, active: false } : x) }, c.registry, "cto").map(x => x.id)).not.toContain("crypto");
  });
  it("ETF d’un autre compte : seuls ceux qui ont une pondération sont achetés, les autres sont signalés", () => {
    const base = { accountId: "cto", type: "etf" as const, classId: "etf", active: true };
    const tpl = (id: string, name: string, quantity: number) => ({ id, name, isin: "", ticker: "", exchange: "", currency: "EUR", quantity, legacyRef: null, mode: "manual" as const, ...base });
    const val = (id: string, value: number) => ({ id: `v-${id}`, instrumentId: id, accountId: "cto", date: "2026-12-05", value, comment: "", at: "2026-12-05T10:00:00.000Z", supersedes: null, externalFlow: null, origin: "manual" as const, quote: null });
    const r: FinancialRegistry = registrySchema.parse({ version: 1, accounts: [], instruments: [tpl("a", "ETF A", 2), tpl("b", "ETF B", 1), tpl("c", "ETF sans objectif", 1)],
      valuations: [val("a", 60), val("b", 40), val("c", 10)], etfTargets: [{ id: "t1", accountId: "cto", at: "2026-12-02T10:00:00.000Z", weights: [{ instrumentId: "a", weight: 60 }, { instrumentId: "b", weight: 40 }] }] });
    const out = simulatePlan(ctx(r), 300, "cto", "etf");
    expect(out.cells[0]!.withoutObjective).toEqual(["ETF sans objectif"]);
    expect(out.cells[0]!.purchases.map(p => [p.id, p.units])).toEqual([["a", 6], ["b", 3]]); // 30 € et 40 € la part, 60 / 40 %
    expect(out.invested).toBe(300);
  });
  it("atteindre mes cibles : montant de la destination choisie, exécution en parts entières, rien d’inventé", () => {
    const c = ctx(), before = analyse(c.portfolio, c.wealth);
    const t = targetPlan(c, "pea", "etf");
    if (!t.possible) throw new Error("expected possible");
    const etf = before.lines.filter(l => l.accountId === "pea" && l.classId === "etf").reduce((s, l) => s + l.value, 0);
    expect((etf + t.need) / (before.total + t.need) * 100).toBeCloseTo(70, 6);
    expect(t.invested).toBeLessThanOrEqual(t.need); expect(t.need - t.invested).toBeLessThan(21.725);
    const none = targetPlan(c, "av", "etf");
    expect(none.possible).toBe(false);
    const global = targetPlan(c, ALL_ACCOUNTS, ALL_CLASSES);
    if (global.possible) { expect(global.invested).toBeLessThanOrEqual(global.need + 1e-9); expect(global.after.score!).toBeLessThanOrEqual(global.theoreticalAfter.score! + 1e-9); }
  });
  it("aucune simulation ne modifie les données, et la sauvegarde complète reste identique et restaurable", () => {
    const c = ctx(), p0 = JSON.stringify(c.portfolio), w0 = JSON.stringify(c.wealth), r0 = JSON.stringify(c.registry);
    const backup = () => generateCompleteBackup(generateFullBackup({ portfolio: c.portfolio, wealth: c.wealth, simulations: [], theme: "light" }, "2026-12-12T10:00:00.000Z").backup, emptyLedger(), { financialRegistry: c.registry });
    const before = backup().content;
    simulatePlan(c, 500, "pea", "etf"); simulatePlan(c, 1000, ALL_ACCOUNTS, ALL_CLASSES); simulatePlan(c, 700, "cto", ALL_CLASSES); targetPlan(c, ALL_ACCOUNTS, ALL_CLASSES); targetPlan(c, "pea", "etf");
    expect(JSON.stringify(c.portfolio)).toBe(p0); expect(JSON.stringify(c.wealth)).toBe(w0); expect(JSON.stringify(c.registry)).toBe(r0);
    expect(backup().content).toBe(before);
    expect(parseRestoration(before).kind).toBe("complete-v2");
  });
});

describe("Simulateur d’apport — le choix des titres reste à l’utilisateur", () => {
  it("seuls les ETF sont achetés ; actions, or et fonds euros restent en liquidités, et les quatre montants se recoupent", () => {
    for (const [account, cls] of [[ALL_ACCOUNTS, ALL_CLASSES], ["cto", ALL_CLASSES], ["av", ALL_CLASSES], ["pea", ALL_CLASSES]] as const) {
      const c = ctx(), r = simulatePlan(c, 1000, account, cls);
      for (const x of r.cells) {
        expect(x.invested + x.kept + x.remainder).toBeCloseTo(x.theoretical, 6);
        if (x.classId !== "etf") { expect(x.purchases).toEqual([]); expect(x.invested).toBe(0); expect(x.kept).toBeCloseTo(x.theoretical, 6); expect(x.remainder).toBe(0); }
        else expect(x.kept).toBe(0);
      }
      expect(r.invested + r.kept + r.remainder + r.unallocated).toBeCloseTo(1000, 6);
      // Score: executed purchases only — cash kept or left over never moves it.
      const bought = r.cells.filter(x => x.invested > 0).map(x => ({ accountId: x.accountId, classId: x.classId, value: x.invested }));
      const expected = analyse(c.portfolio, { ...c.wealth, holdings: [...c.wealth.holdings, ...bought.map((b, i) => ({ ...c.wealth.holdings[0]!, id: `t${i}`, accountId: b.accountId, classId: b.classId, kind: "value" as const, quantity: 0, price: null, value: b.value }))] });
      expect(r.after.score).toBeCloseTo(expected.score!, 9);
      if (r.invested === 0) expect(r.after.score).toBeCloseTo(r.before.score!, 9);
    }
  });
});
