import { addDays, type CarriedRate, type PricePoint } from "./performance";

/**
 * Decides whether today's daily snapshot may be recorded. A snapshot is definitive only when every held line is valued
 * with the close of its market's latest session, retrieved after that session ended. Nothing here values anything:
 * it only reads the dates and retrieval times of the prices already used by the curve.
 */
interface Market { label: string; tz: string; close: readonly [number, number]; holidays: (year: number) => string[] }
/** Minutes after the official close before a retrieved price is trusted as the final close. */
export const CLOSE_MARGIN_MIN = 30;

const iso = (y: number, m: number, d: number) => new Date(Date.UTC(y, m - 1, d)).toISOString().slice(0, 10);
const weekday = (d: string) => new Date(`${d}T00:00:00Z`).getUTCDay();
function easter(y: number) {
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31), day = ((h + l - 7 * m + 114) % 31) + 1;
  return iso(y, month, day);
}
const nth = (y: number, m: number, wd: number, n: number) => { const first = iso(y, m, 1); return addDays(first, ((wd - weekday(first) + 7) % 7) + 7 * (n - 1)); };
const lastOf = (y: number, m: number, wd: number) => { const end = iso(y, m + 1, 0); return addDays(end, -((weekday(end) - wd + 7) % 7)); };
/** US rule: a holiday on Saturday is observed on Friday, on Sunday on Monday. */
const observed = (d: string) => weekday(d) === 6 ? addDays(d, -1) : weekday(d) === 0 ? addDays(d, 1) : d;
const euronext = (y: number) => { const e = easter(y); return [iso(y, 1, 1), addDays(e, -2), addDays(e, 1), iso(y, 5, 1), iso(y, 12, 25), iso(y, 12, 26)]; };
const MARKETS = {
  euronext: { label: "Euronext", tz: "Europe/Paris", close: [17, 35], holidays: euronext },
  xetra: { label: "XETRA", tz: "Europe/Berlin", close: [17, 35], holidays: y => [...euronext(y), iso(y, 12, 24), iso(y, 12, 31)] },
  six: { label: "SIX Swiss Exchange", tz: "Europe/Zurich", close: [17, 40], holidays: y => { const e = easter(y); return [...euronext(y), iso(y, 1, 2), addDays(e, 39), addDays(e, 50), iso(y, 8, 1), iso(y, 12, 24), iso(y, 12, 31)]; } },
  lse: { label: "Bourse de Londres", tz: "Europe/London", close: [16, 35], holidays: y => {
    const e = easter(y); const newYear = iso(y, 1, 1); const xmas: string[] = [];
    for (let d = iso(y, 12, 25); xmas.length < 2; d = addDays(d, 1)) if (weekday(d) !== 0 && weekday(d) !== 6) xmas.push(d);
    return [weekday(newYear) === 6 ? addDays(newYear, 2) : weekday(newYear) === 0 ? addDays(newYear, 1) : newYear, addDays(e, -2), addDays(e, 1), nth(y, 5, 1, 1), lastOf(y, 5, 1), lastOf(y, 8, 1), ...xmas];
  } },
  us: { label: "Bourse américaine", tz: "America/New_York", close: [16, 0], holidays: y => {
    const newYear = iso(y, 1, 1);
    return [weekday(newYear) === 0 ? addDays(newYear, 1) : newYear, nth(y, 1, 1, 3), nth(y, 2, 1, 3), addDays(easter(y), -2), lastOf(y, 5, 1), observed(iso(y, 6, 19)), observed(iso(y, 7, 4)), nth(y, 9, 1, 1), nth(y, 11, 4, 4), observed(iso(y, 12, 25))];
  } },
  ecb: { label: "BCE", tz: "Europe/Berlin", close: [16, 0], holidays: euronext },
} satisfies Record<string, Market>;
/** Exchange codes as returned by the history provider. An unknown venue is never assumed closed or open. */
const BY_EXCHANGE: Record<string, keyof typeof MARKETS> = { PAR: "euronext", AMS: "euronext", BRU: "euronext", LIS: "euronext", GER: "xetra", EBS: "six", LSE: "lse", NMS: "us", NGM: "us", NCM: "us", NYQ: "us", ASE: "us", PCX: "us", BTS: "us" };
export function marketOf(exchange: string | null | undefined): Market | null { const k = exchange ? BY_EXCHANGE[exchange.toUpperCase()] : undefined; return k ? MARKETS[k] : null; }

const isSession = (m: Market, d: string) => weekday(d) !== 0 && weekday(d) !== 6 && !m.holidays(+d.slice(0, 4)).includes(d);
/** Latest trading day on or before `date`: week-ends and the market's own holidays are skipped, never reported. */
export function lastSession(m: Market, date: string) { let d = date; while (!isSession(m, d)) d = addDays(d, -1); return d; }
/** Instant (ms) from which a price retrieved for `day` is the final close: local close time in the market's zone + margin. */
export function closeInstant(m: Market, day: string) {
  const wall = Date.parse(`${day}T${String(m.close[0]).padStart(2, "0")}:${String(m.close[1]).padStart(2, "0")}:00Z`);
  const fmt = new Intl.DateTimeFormat("en-CA", { timeZone: m.tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const local = (t: number) => { const p = Object.fromEntries(fmt.formatToParts(new Date(t)).map(x => [x.type, x.value])); return Date.parse(`${p["year"]}-${p["month"]}-${p["day"]}T${p["hour"]}:${p["minute"]}:${p["second"]}Z`); };
  let t = wall - (local(wall) - wall); t = wall - (local(t) - t);
  return t + CLOSE_MARGIN_MIN * 60000;
}

export type GuardAccount = "pea" | "cto";
export interface GuardLine { name: string; account: GuardAccount; exchange: string | null; priceDate: string | null; retrievedAt: string | null; fx?: { currency: string; rateDate: string | null; rate?: number | null } }
export interface GuardBlocker { name: string; account: GuardAccount; reason: string }
const fr = (d: string) => `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)}`;
const hm = (m: Market) => `${String(m.close[0]).padStart(2, "0")}:${String(m.close[1]).padStart(2, "0")}`;

function lineIssue(l: GuardLine, date: string, now: number): string | null {
  const m = marketOf(l.exchange);
  if (!m) return l.priceDate ? `place de cotation ${l.exchange ?? "inconnue"} non reconnue : clôture non vérifiable.` : "cours manquant.";
  const expected = lastSession(m, date);
  if (now < closeInstant(m, expected)) return `séance du ${fr(expected)} non terminée (${m.label}, clôture à ${hm(m)} heure locale, puis ${CLOSE_MARGIN_MIN} min) : cours provisoire.`;
  if (!l.priceDate) return "cours manquant.";
  if (l.priceDate < expected) return `clôture du ${fr(expected)} non disponible : dernier cours connu du ${fr(l.priceDate)}, repris d’une séance précédente.`;
  if (!l.retrievedAt) return `date de relevé du cours du ${fr(l.priceDate)} inconnue : clôture non confirmée.`;
  if (Date.parse(l.retrievedAt) < closeInstant(m, l.priceDate)) return `cours du ${fr(l.priceDate)} relevé avant la clôture (${m.label}) : provisoire.`;
  if (l.fx) {
    if (!l.fx.rateDate) return `taux BCE ${l.fx.currency} manquant.`;
    const rate = lastSession(MARKETS.ecb, l.priceDate);
    if (l.fx.rateDate < rate) return now < closeInstant(MARKETS.ecb, rate) ? `taux BCE ${l.fx.currency} du ${fr(rate)} pas encore publié.` : `taux BCE ${l.fx.currency} du ${fr(rate)} non disponible : dernier taux du ${fr(l.fx.rateDate)}.`;
  }
  return null;
}
/** Every held line must rest on a final close of its own market; an account without blocker is reported ready. */
export function snapshotReadiness(date: string, now: Date, lines: readonly GuardLine[]) {
  const blockers: GuardBlocker[] = lines.flatMap(l => { const reason = lineIssue(l, date, now.getTime()); return reason ? [{ name: l.name, account: l.account, reason }] : []; });
  const accounts = { pea: !blockers.some(b => b.account === "pea"), cto: !blockers.some(b => b.account === "cto") };
  return { ready: blockers.length === 0, blockers, accounts };
}

interface CheckView { key: string; exchange: string | null; tail?: { date: string; retrievedAt: string }[] | undefined }
/** Reads, for each held line, the date and retrieval time of the price the curve uses on `date`. No price is changed. */
export function guardLines(held: readonly { account: GuardAccount; isin: string }[], instruments: readonly { key: string; isin: string; name: string; currency: string }[], checks: readonly CheckView[], prices: ReadonlyMap<string, PricePoint[]>, quoteHistory: readonly { isin: string; tradeTimestamp: string; updateTimestamp: string }[], fx: Readonly<Record<string, PricePoint[]>>, date: string): GuardLine[] {
  return held.map(h => {
    const inst = instruments.find(i => i.isin === h.isin); const check = inst ? checks.find(c => c.key === inst.key) : undefined;
    const priceDate = [...(prices.get(h.isin) ?? [])].reverse().find(p => p.date <= date)?.date ?? null;
    const fromProvider = priceDate ? check?.tail?.find(t => t.date === priceDate) : undefined;
    // A day completed by the recorded Euronext close carries the feed's publication time.
    const fromFeed = priceDate && !fromProvider ? quoteHistory.find(q => q.isin === h.isin && q.tradeTimestamp.slice(0, 10) === priceDate) : undefined;
    const currency = inst?.currency ?? "EUR";
    const rate = priceDate ? [...(fx[currency] ?? [])].reverse().find(p => p.date <= priceDate) : undefined;
    return { name: inst?.name ?? h.isin, account: h.account, exchange: fromFeed ? "PAR" : check?.exchange ?? null, priceDate, retrievedAt: fromProvider?.retrievedAt ?? fromFeed?.updateTimestamp ?? null,
      ...(currency !== "EUR" ? { fx: { currency, rateDate: rate?.date ?? null, rate: rate?.close ?? null } } : {}) };
  });
}

/** Civil date of an instant in an IANA zone (never derived from UTC or from the device's zone). */
export function civilDate(now: Date, tz: string) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now).map(x => [x.type, x.value]));
  return `${p["year"]}-${p["month"]}-${p["day"]}`;
}
/** The user's day: a snapshot is labelled with the civil date in Paris, each market's session being resolved in its own zone. */
export const SNAPSHOT_ZONE = "Europe/Paris";
/** Days opened but not yet recordable; browser-only reminder, never financial data nor part of a backup. */
export const SNAPSHOT_PENDING_KEY = "equilibre.snapshot-pending.v1";
export const PENDING_DAYS = 10;
export function readPending(raw: string | null): string[] {
  try { const v: unknown = JSON.parse(raw ?? "[]"); return Array.isArray(v) ? [...new Set(v.filter((d): d is string => typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d)))].sort() : []; } catch { return []; }
}
/** Rates the valuation really used although the ECB published none on the close date: traced, never changed. */
export function carriedRates(lines: readonly GuardLine[]): CarriedRate[] {
  const out = new Map<string, CarriedRate>();
  for (const l of lines) if (l.fx && l.priceDate && l.fx.rateDate && l.fx.rateDate < l.priceDate && typeof l.fx.rate === "number")
    out.set(`${l.fx.currency}|${l.priceDate}`, { currency: l.fx.currency, rate: l.fx.rate, rateDate: l.fx.rateDate, closeDate: l.priceDate, basis: "dernier taux publié" });
  return [...out.values()].sort((a, b) => a.currency.localeCompare(b.currency) || a.closeDate.localeCompare(b.closeDate));
}
export interface SnapshotPlan { rates: Record<string, CarriedRate[]>; record: string[]; blocked: { date: string; blockers: GuardBlocker[]; accounts: Record<GuardAccount, boolean> }[]; pending: string[] }
/**
 * Today plus the days opened earlier without a recordable snapshot. Each date is judged with the prices of that very date
 * (`linesFor(date)`), so a catch-up never uses a later close; a recorded date is never a candidate again.
 */
export function planSnapshots(o: { today: string; now: Date; pending: readonly string[]; recorded: readonly string[]; firstDate: string; lastDate: string; linesFor: (date: string) => GuardLine[] }): SnapshotPlan {
  const oldest = addDays(o.today, -PENDING_DAYS);
  const dates = [...new Set([...o.pending, o.today])].filter(d => d >= oldest && d <= o.today && d >= o.firstDate && d <= o.lastDate && !o.recorded.includes(d)).sort();
  const plan: SnapshotPlan = { record: [], blocked: [], pending: [], rates: {} };
  for (const date of dates) {
    const lines = o.linesFor(date); const r = snapshotReadiness(date, o.now, lines);
    if (r.ready) { plan.record.push(date); const carried = carriedRates(lines); if (carried.length) plan.rates[date] = carried; } else { plan.blocked.push({ date, blockers: r.blockers, accounts: r.accounts }); plan.pending.push(date); }
  }
  return plan;
}
