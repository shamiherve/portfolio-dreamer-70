import { describe, expect, it } from "vitest";
import { curveSplit } from "./curve-split";
import { reconstruct, type Move } from "./performance";
import { combineWithAv, type AvPoint } from "./av-series";

const cents = (n: number) => Math.round(n * 100);

describe("investi / liquidités du dernier point de courbe", () => {
  it("investi + liquidités = total affiché, au centime", () => {
    expect(curveSplit({ value: 1926.57, cash: 14.4 })).toEqual({ invested: 1912.17, cash: 14.4 });
    const s = curveSplit({ value: 698.37, cash: 2.3400000000000003 });
    expect(cents(s.invested!) + cents(s.cash!)).toBe(cents(698.37));
  });
  it("donnée manquante : indisponible, jamais complétée", () => {
    expect(curveSplit(undefined)).toEqual({ invested: null, cash: null });
    expect(curveSplit({ value: null, cash: 14.4 })).toEqual({ invested: null, cash: null });
  });
  it("concorde sur une courbe reconstituée PEA, CTO, PEA + CTO et Global avec AV", () => {
    const moves: Move[] = [
      { date: "2026-01-05", account: "pea", isin: null, dq: 0, cash: 1000, external: 1000, label: "deposit" },
      { date: "2026-01-05", account: "pea", isin: "A", dq: 3, cash: -985.6, external: 0, label: "buy" },
      { date: "2026-01-06", account: "cto", isin: null, dq: 0, cash: 500, external: 500, label: "deposit" },
      { date: "2026-01-06", account: "cto", isin: "B", dq: 7, cash: -497.66, external: 0, label: "buy" },
    ];
    const prices = new Map([["A", [{ date: "2026-01-05", close: 330.11 }, { date: "2026-01-07", close: 637.39 }]], ["B", [{ date: "2026-01-06", close: 71.2 }, { date: "2026-01-07", close: 99.43 }]]]);
    const series = reconstruct(moves, prices, "2026-01-07");
    const av: AvPoint[] = series.global.map(g => ({ date: g.date, value: 500.05, invested: 480.02, cash: 20.03, flow: 0, missing: [], carried: [], opened: true }));
    const all = combineWithAv(series.global, av);
    for (const pts of [series.pea, series.cto, series.global, av, all]) {
      const last = pts.at(-1)!; const s = curveSplit(last);
      expect(last.value).not.toBeNull();
      expect(cents(s.invested!) + cents(s.cash!)).toBe(cents(last.value!));
    }
    // No double counting: Global = PEA + CTO + AV on both lines.
    const [p, c, a, g] = [series.pea, series.cto, av, all].map(x => curveSplit(x.at(-1)));
    expect(cents(g!.cash!)).toBe(cents(p!.cash!) + cents(c!.cash!) + cents(a!.cash!));
    expect(cents(g!.invested!)).toBe(cents(p!.invested!) + cents(c!.invested!) + cents(a!.invested!));
  });
});
