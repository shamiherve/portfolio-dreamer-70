import type { DayPoint } from "./performance";

/** Display-only summaries built from the existing reconstructed series; never alters valuation or TWR. */
const DAY = 864e5;
const t = (d: string) => Date.parse(`${d}T00:00:00Z`);

/**
 * Where a window really starts for ONE series. An account opened after the requested start (or on that very day) starts
 * at its own first movement with nothing invested before it; otherwise the window starts from the value of the start day.
 * Using the start of another account stretched the duration and inflated cumulated returns.
 */
export interface WindowBase { date: string; value: number; flowsFrom: number }
export function windowBase(points: readonly DayPoint[], start: string): WindowBase | null {
  const opening = points.findIndex(p => p.flow !== 0 || (p.value !== null && p.value !== 0));
  if (opening < 0) return null;
  if (start <= points[opening]!.date) return { date: points[opening]!.date, value: 0, flowsFrom: opening };
  const i0 = points.findIndex(p => p.date >= start);
  if (i0 < 0) return null;
  const v0 = points[i0]!.value;
  return v0 === null ? null : { date: points[i0]!.date, value: v0, flowsFrom: i0 + 1 };
}

/** Gain over the window: end value − start value − external flows of the window. Null when either value is unknown. */
export function periodGain(points: DayPoint[], start: string): number | null {
  const base = windowBase(points, start); const end = points.at(-1);
  if (!base || !end || end.value === null) return null;
  return end.value - base.value - points.slice(base.flowsFrom).reduce((s, p) => s + p.flow, 0);
}

/** Total gain since the first documented movement: final value − all net external flows. */
export function totalGain(points: DayPoint[]): number | null {
  const end = points.at(-1); if (!end || end.value === null) return null;
  return end.value - points.reduce((s, p) => s + p.flow, 0);
}

export interface MwrResult {
  /** Return cumulated over the real duration of the window; null with a reason when it cannot be established. */
  value: number | null; reason: string | null;
  from: string | null; to: string | null; days: number;
  /** Yearly rate, only for a window of at least one year: annualising a shorter one would extrapolate. */
  annualized: number | null;
  /** Number of dated external flows inside the window. */
  flows: number;
}
const none = (reason: string, from: string | null = null, to: string | null = null, days = 0, flows = 0): MwrResult => ({ value: null, reason, from, to, days, annualized: null, flows });

/**
 * Money-weighted return over the window. Start value counts as a deposit on the start day, end value as a withdrawal.
 * Without any external flow inside the window it is the plain period return. With flows, the growth factor of the WHOLE
 * window is solved directly (no yearly rate, hence no artificial ceiling on short windows); when the flows admit no
 * factor or several, nothing is returned rather than an arbitrary one.
 */
export function mwrDetail(points: DayPoint[], start: string): MwrResult {
  const base = windowBase(points, start); const end = points.at(-1);
  if (!base || !end) return none("Aucun mouvement sur la période.");
  if (end.value === null) return none("Valeur finale inconnue.", base.date, end.date);
  const t0 = t(base.date); const span = t(end.date) - t0; const days = Math.round(span / DAY);
  const flows = points.slice(base.flowsFrom).filter(p => p.flow !== 0);
  if (span <= 0) return none("Période d’une durée nulle.", base.date, end.date, days, flows.length);
  const done = (value: number): MwrResult => ({ value, reason: null, from: base.date, to: end.date, days, annualized: days >= 365 ? (1 + value) ** (365 / days) - 1 : null, flows: flows.length });
  if (!flows.length) return base.value > 0 ? done(end.value / base.value - 1) : none("Aucun capital investi au début de la période.", base.date, end.date, days, 0);
  const cf: [number, number][] = [...(base.value ? [[0, -base.value] as [number, number]] : []), ...flows.map(p => [(t(p.date) - t0) / span, -p.flow] as [number, number]), [1, end.value]];
  if (!cf.some(([, v]) => v < 0)) return none("Aucun capital investi sur la période.", base.date, end.date, days, flows.length);
  // x = ln(growth factor of the window); every flow is discounted by its share of the window.
  const f = (x: number) => cf.reduce((s, [share, v]) => s + v * Math.exp(-x * share), 0);
  const LIMIT = Math.log(1e6), STEPS = 4000; const roots: [number, number][] = [];
  let x0 = -LIMIT, f0 = f(x0);
  for (let i = 1; i <= STEPS; i++) {
    const x1 = -LIMIT + (2 * LIMIT * i) / STEPS; const f1 = f(x1);
    if (!Number.isFinite(f0) || !Number.isFinite(f1)) return none("Rendement non calculable avec ces flux.", base.date, end.date, days, flows.length);
    if (f0 === 0 || f0 * f1 < 0) roots.push([x0, x1]);
    x0 = x1; f0 = f1;
  }
  if (!roots.length) return none("Aucun taux de rendement ne correspond à ces flux.", base.date, end.date, days, flows.length);
  if (roots.length > 1) return none("Plusieurs taux de rendement correspondent à ces flux : aucun n’est retenu.", base.date, end.date, days, flows.length);
  let [lo, hi] = roots[0]!; const flo = f(lo);
  for (let i = 0; i < 100; i++) { const mid = (lo + hi) / 2; if (f(mid) * flo > 0) lo = mid; else hi = mid; }
  return done(Math.exp((lo + hi) / 2) - 1);
}
export function periodMwr(points: DayPoint[], start: string): number | null { return mwrDetail(points, start).value; }

const MINUS = "\u2212";
export const signedEur = (v: number) => { const r = Math.round(v * 100) / 100; const s = new Intl.NumberFormat("fr-FR", { style: "currency", currency: "EUR" }).format(Math.abs(r)); return r > 0 ? `+${s}` : r < 0 ? `${MINUS}${s}` : s; };
export const signedPct = (v: number) => { const r = Math.round(v * 10000) / 100; const s = `${new Intl.NumberFormat("fr-FR", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(Math.abs(r))} %`; return r > 0 ? `+${s}` : r < 0 ? `${MINUS}${s}` : s; };
/** Semantic tone for a signed value rounded to display precision. */
export const tone = (v: number | null, digits = 2) => v === null || Math.round(v * 10 ** digits) === 0 ? "text-muted-foreground" : v > 0 ? "text-success" : "text-destructive";
