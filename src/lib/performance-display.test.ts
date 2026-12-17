import { describe, expect, it } from "vitest";
import { periodGain, periodMwr, mwrDetail, totalGain, signedEur, signedPct, tone } from "./performance-display";
import type { DayPoint } from "./performance";
const p = (date: string, value: number | null, flow = 0): DayPoint => ({ date, value, flow, missing: [], carried: [], cash: 0 });
const pts = [p("2026-01-01", 100, 100), p("2026-07-02", 110), p("2026-07-02".replace("02", "03"), 210, 100), p("2027-01-01", 200)];
describe("performance display", () => {
  it("gain = end − start − later flows", () => expect(periodGain(pts, "2026-01-01")).toBeCloseTo(0));
  it("total gain = end − all deposits", () => expect(totalGain(pts)).toBeCloseTo(0));
  it("MWR with a single deposit equals simple return", () => expect(periodMwr([p("2026-01-01", 100, 100), p("2027-01-01", 110)], "2026-01-01")).toBeCloseTo(0.1, 4));
  it("unknown end value is unavailable", () => { expect(periodGain([p("2026-01-01", 100, 100), p("2026-02-01", null)], "2026-01-01")).toBeNull(); expect(periodMwr([p("2026-01-01", 100, 100), p("2026-02-01", null)], "2026-01-01")).toBeNull(); });
  it("explicit signs and French format", () => { expect(signedEur(-24.4)).toMatch(/^−24,40\s€$/); expect(signedEur(10.85)).toMatch(/^\+10,85\s€$/); expect(signedPct(0.0639)).toMatch(/^\+6,39\s%$/); expect(signedEur(0)).toMatch(/^0,00\s€$/); });
  it("colour by sign", () => { expect(tone(1)).toBe("text-success"); expect(tone(-1)).toBe("text-destructive"); expect(tone(0.001)).toBe("text-muted-foreground"); expect(tone(null)).toBe("text-muted-foreground"); });
});
const days = (from: string, n: number) => Array.from({ length: n }, (_, i) => new Date(Date.parse(`${from}T00:00:00Z`) + i * 864e5).toISOString().slice(0, 10));
describe("MWR par compte", () => {
  // Compte ouvert 181 jours après le début du patrimoine : 100 € versés, 103 € 100 jours plus tard.
  const late = days("2026-01-01", 282).map((d, i) => p(d, i < 181 ? 0 : i === 281 ? 103 : 100, i === 181 ? 100 : 0));
  it("un compte créé plus tard démarre à son propre premier versement, pas à celui d’un autre compte", () => {
    const m = mwrDetail(late, "2026-01-01");
    expect(m.from).toBe(late[181]!.date); expect(m.days).toBe(100); expect(m.value).toBeCloseTo(0.03, 6); expect(m.annualized).toBeNull();
    expect(periodGain(late, "2026-01-01")).toBeCloseTo(3, 10);
  });
  it("sans flux dans la période : simple variation, même sur un jour", () => {
    const m = mwrDetail(late, late[280]!.date);
    expect(m.flows).toBe(0); expect(m.days).toBe(1); expect(m.value).toBeCloseTo(0.03, 10);
  });
  it("période courte avec versement : résultat cumulé, sans plafond d’annualisation", () => {
    const m = mwrDetail([p("2026-01-01", 100, 100), p("2026-01-02", 100), p("2026-01-03", 210, 100), p("2026-01-04", 220.5)], "2026-01-02");
    // 100 € sur deux jours et 100 € sur un jour : 100·G + 100·√G = 220,5
    const g = 1 + m.value!; expect(100 * g + 100 * Math.sqrt(g)).toBeCloseTo(220.5, 6); expect(m.days).toBe(2);
  });
  it("fenêtre commençant après l’ouverture : valeur de début comptée comme un versement", () => expect(periodMwr([p("2026-01-01", 100, 100), p("2026-06-01", 200), p("2026-12-01", 220)], "2026-06-01")).toBeCloseTo(0.1, 10));
  it("annualisé seulement à partir d’un an", () => {
    const m = mwrDetail([p("2026-01-01", 100, 100), p("2028-01-01", 121)], "2026-01-01");
    expect(m.value).toBeCloseTo(0.21, 6); expect(m.annualized).toBeCloseTo(0.1, 3);
  });
  it("plusieurs solutions : aucun taux retenu", () => {
    const m = mwrDetail([p("2026-01-01", 100, 100), p("2026-07-02", 0, -230), p("2027-01-01", 0, 132)], "2026-01-01");
    expect(m.value).toBeNull(); expect(m.reason).toMatch(/Plusieurs/);
  });
  it("aucune solution : indisponible, jamais une valeur arbitraire", () => {
    const m = mwrDetail([p("2026-01-01", 100, 100), p("2026-07-01", 0, 50)], "2026-01-01");
    expect(m.value).toBeNull(); expect(m.reason).toMatch(/Aucun taux/);
  });
});
