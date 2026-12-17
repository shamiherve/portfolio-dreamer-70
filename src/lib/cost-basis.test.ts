import { describe, expect, it } from "vitest";
import { costBasis, gainLines, gainTotals } from "./cost-basis";
import { eventSchema, type LedgerEvent } from "./ledger";
import { initialPortfolio } from "./portfolio";
import { buildMoves, dayBreakdown, reconstruct, type PricePoint } from "./performance";
import { totalGain } from "./performance-display";

let n = 0;
const ev = (accountId: "pea" | "cto", type: LedgerEvent["type"], date: string, o: Partial<LedgerEvent> = {}): LedgerEvent => eventSchema.parse({
  id: `e${++n}`, accountId, type, operationDate: date, settlementDate: null, timestamp: null, isin: null, instrumentId: null, instrumentName: "", quantity: null, executionPrice: null, amount: 0, fees: 0, taxes: 0, withholding: 0, currency: "EUR", fxRate: 1, splitRatio: null, transferId: null,
  source: { broker: "manual", file: "", sheet: "", row: 1, reference: "", importedAt: "2026-01-01T00:00:00.000Z" }, ...o,
});
const A = "FR0000120271", B = "US29082A1079";
const P = initialPortfolio();
const line = (events: LedgerEvent[], isin = A, account: "pea" | "cto" = "pea") => costBasis(events, P)[account].lines.find(l => l.isin === isin)!;
const valued = (events: LedgerEvent[], prices: Map<string, PricePoint[]>, date: string, account: "pea" | "cto", currencies = new Map<string, string>(), native = new Map<string, PricePoint[]>(), fx: Record<string, PricePoint[]> = {}) => {
  const { moves } = buildMoves(events, P); const costs = costBasis(events, P)[account];
  const lines = gainLines(costs, dayBreakdown(moves, prices, date).lines, currencies, native, fx);
  return { costs, lines, totals: gainTotals([costs], lines, totalGain(reconstruct(moves, prices, date)[account])) };
};

describe("prix de revient et plus-values", () => {
  it("coût moyen pondéré, frais d’achat inclus, sur des achats successifs", () => {
    const l = line([ev("pea", "buy", "2026-01-05", { isin: A, quantity: 2, executionPrice: 50, amount: 100, fees: 1 }), ev("pea", "buy", "2026-02-05", { isin: A, quantity: 1, executionPrice: 62, amount: 62, fees: 0.5 })]);
    expect(l.quantity).toBe(3); expect(l.cost).toBeCloseTo(163.5, 10); expect(l.tradeCosts).toBeCloseTo(1.5, 10);
  });
  it("vente partielle : plus-value réalisée sur le coût des quantités vendues, frais de vente déduits", () => {
    const l = line([ev("pea", "buy", "2026-01-05", { isin: A, quantity: 4, executionPrice: 25, amount: 100, fees: 4 }), ev("pea", "sell", "2026-03-05", { isin: A, quantity: 1, executionPrice: 40, amount: 40, fees: 1 })]);
    expect(l.realized).toBeCloseTo(40 - 1 - 26, 10); expect(l.quantity).toBe(3); expect(l.cost).toBeCloseTo(78, 10);
  });
  it("division Embraer 1 → 4 : quantité multipliée, coût inchangé, prix de revient divisé", () => {
    const l = line([ev("cto", "buy", "2026-07-29", { isin: B, quantity: 1, executionPrice: 59, amount: 59, fees: 1 }), ev("cto", "split", "2026-11-16", { isin: B, quantity: 3, splitRatio: 4 })], B, "cto");
    expect(l.quantity).toBe(4); expect(l.cost).toBe(60); expect(l.cost! / l.quantity).toBe(15); expect(l.realized).toBe(0);
  });
  it("dividende : aucune quantité modifiée, compté une seule fois ; réinvesti = dividende puis achat distinct", () => {
    const events = [ev("pea", "deposit", "2026-01-05", { amount: 100 }), ev("pea", "buy", "2026-01-05", { isin: A, quantity: 1, executionPrice: 100, amount: 100 }), ev("pea", "dividend", "2026-04-02", { isin: A, quantity: 1, executionPrice: 0, amount: 5 }), ev("pea", "buy", "2026-04-03", { isin: A, quantity: 0.05, executionPrice: 100, amount: 5 })];
    const prices = new Map([[A, [{ date: "2026-01-05", close: 100 }, { date: "2026-04-02", close: 100 }, { date: "2026-04-03", close: 100 }]]]);
    const before = valued(events.slice(0, 3), prices, "2026-04-02", "pea"), after = valued(events, prices, "2026-04-03", "pea");
    expect(before.lines[0]!.quantity).toBe(1); expect(before.totals.dividends).toBe(5);
    expect(after.lines[0]!.quantity).toBe(1.05); expect(after.lines[0]!.cost).toBeCloseTo(105, 10);
    for (const x of [before, after]) { expect(x.totals.dividends).toBe(5); expect(x.totals.latent).toBeCloseTo(0, 10); expect(x.totals.residual).toBeCloseTo(0, 10); }
  });
  it("réconciliation : latente + réalisée + dividendes − taxes isolées = valeur finale − versements", () => {
    const events = [ev("pea", "deposit", "2026-01-05", { amount: 300 }), ev("pea", "buy", "2026-01-05", { isin: A, quantity: 2, executionPrice: 100, amount: 200, fees: 1 }), ev("pea", "tax", "2026-01-05", { isin: A, quantity: 2, executionPrice: 0, amount: 0.8 }),
      ev("pea", "sell", "2026-02-05", { isin: A, quantity: 1, executionPrice: 120, amount: 120, fees: 0.5 }), ev("pea", "dividend", "2026-03-05", { isin: A, quantity: 1, executionPrice: 0, amount: 3 })];
    const x = valued(events, new Map([[A, [{ date: "2026-03-05", close: 110 }]]]), "2026-03-05", "pea");
    expect(x.totals.latent).toBeCloseTo(110 - 100.5, 10); expect(x.totals.realized).toBeCloseTo(120 - 0.5 - 100.5, 10);
    expect(x.totals.separateCosts).toBeCloseTo(0.8, 10); expect(x.totals.tradeCosts).toBeCloseTo(1.5, 10); expect(x.totals.residual).toBeCloseTo(0, 8);
    // taxe isolée jamais ajoutée au prix de revient : comptée une seule fois
    expect(x.lines[0]!.cost).toBeCloseTo(100.5, 10); expect(x.lines[0]!.separateCosts).toBeCloseTo(0.8, 10);
  });
  it("données insuffisantes : vente sans achat correspondant → prix de revient et réalisée indisponibles, jamais inventés", () => {
    const l = line([ev("pea", "sell", "2026-03-05", { isin: A, quantity: 1, executionPrice: 40, amount: 40 })]);
    expect(l.cost).toBeNull(); expect(l.realized).toBeNull(); expect(l.notes.join()).toMatch(/non établis/);
    const t = gainTotals([costBasis([ev("pea", "sell", "2026-03-05", { isin: A, quantity: 1, executionPrice: 40, amount: 40 })], P).pea], gainLines(costBasis([ev("pea", "sell", "2026-03-05", { isin: A, quantity: 1, executionPrice: 40, amount: 40 })], P).pea, [], new Map(), new Map(), {}), 12);
    expect(t.realized).toBeNull(); expect(t.residual).toBeNull();
  });
  it("ordre gratuit : aucun frais créé", () => {
    const l = line([ev("pea", "buy", "2026-01-05", { isin: A, quantity: 9, executionPrice: 33.46, amount: 301.14 })]);
    expect(l.tradeCosts).toBe(0); expect(l.tradesWithoutCosts).toBe(1); expect(l.cost).toBeCloseTo(301.14, 10);
  });
  it("devise : performance en devise, effet du cours et effet de change s’additionnent à la plus-value en euros", () => {
    // 100 € achetés quand 1 € = 1,10 USD (110 USD) ; le titre ne bouge pas en USD ; 1 € = 1,00 USD ensuite → 110 €
    const events = [ev("cto", "deposit", "2026-01-05", { amount: 100 }), ev("cto", "buy", "2026-01-05", { isin: B, quantity: 1, executionPrice: 100, amount: 100 })];
    const native = new Map([[B, [{ date: "2026-01-05", close: 110 }, { date: "2026-02-05", close: 110 }]]]); const fx = { USD: [{ date: "2026-01-05", close: 1.1 }, { date: "2026-02-05", close: 1 }] };
    const prices = new Map([[B, [{ date: "2026-01-05", close: 100 }, { date: "2026-02-05", close: 110 }]]]);
    const x = valued(events, prices, "2026-02-05", "cto", new Map([[B, "USD"]]), native, fx); const f = x.lines[0]!.fx!;
    expect(f.localReturn).toBeCloseTo(0, 10); expect(f.priceEffect).toBeCloseTo(0, 10); expect(f.fxEffect).toBeCloseTo(10, 10);
    expect(f.priceEffect + f.fxEffect).toBeCloseTo(x.lines[0]!.latent!, 10); expect(f.carriedRate).toBe(false);
    // taux du jour d’achat absent (au-delà du report autorisé) : effet de change indisponible, jamais remplacé par le taux actuel
    const y = valued(events, prices, "2026-02-05", "cto", new Map([[B, "USD"]]), native, { USD: [{ date: "2026-02-05", close: 1 }] });
    expect(y.lines[0]!.fx).toBeNull(); expect(y.lines[0]!.fxReason).toMatch(/jour d’achat/); expect(y.lines[0]!.latent).toBeCloseTo(10, 10); expect(y.totals.fxEffect).toBeNull();
    // taux repris d’un jour férié bancaire : signalé
    const z = valued(events, prices, "2026-02-05", "cto", new Map([[B, "USD"]]), native, { USD: [{ date: "2026-01-02", close: 1.1 }, { date: "2026-02-05", close: 1 }] });
    expect(z.lines[0]!.fx!.carriedRate).toBe(true);
  });
  it("achat et vente le même jour sans heure : ordre signalé comme inconnu", () => {
    const l = line([ev("pea", "buy", "2026-01-05", { isin: A, quantity: 1, executionPrice: 10, amount: 10 }), ev("pea", "sell", "2026-01-05", { isin: A, quantity: 1, executionPrice: 11, amount: 11 })]);
    expect(l.realized).toBeCloseTo(1, 10); expect(l.notes.join()).toMatch(/ordre réel inconnu/);
  });
});
