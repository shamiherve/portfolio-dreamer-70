import type { DayPoint } from "./performance";

/**
 * Display-only split of ONE curve point: total, invested and cash all come from that same point, so
 * invested + cash always equals the displayed total. Never completed with current prices or the wealth snapshot:
 * when the point has no value (or no point exists) the amounts are unavailable.
 */
export interface CurveSplit { invested: number | null; cash: number | null }
const cents = (n: number) => Math.round(n * 100) / 100;

export function curveSplit(point: Pick<DayPoint, "value" | "cash"> | undefined): CurveSplit {
  if (!point || point.value === null || !Number.isFinite(point.cash)) return { invested: null, cash: null };
  const cash = cents(point.cash);
  return { invested: cents(point.value - cash), cash };
}
