import type { HistoryCheck } from "./history-prices.functions";
import type { PricePoint } from "./performance";
import { HISTORY_CACHE_VERSION, type CachedHistory, type CachedObservation, type HistoryStore } from "./history-cache";

/** A rate that is simply not published yet (week-end, holiday, today's fixing) is `pending`, never an error. */
export interface FxStatus { currency: string; lastDate: string | null; checkedAt: string | null; pending: boolean }
export interface HistoryResult { checks: HistoryCheck[]; fx: Record<string, PricePoint[]>; fxIssues: string[]; at: string; fxStatus?: FxStatus[]; notes?: string[]; progress?: { done: number; total: number } }
/** `reload` rebuilds the stored history from the providers: listed instrument keys, or everything with "all". */
export interface RecoveryOptions { force?: boolean; reload?: readonly string[] | "all"; now?: () => Date }
export interface HistoryRequest { items: { key: string; isin: string; symbol: string | null; currency: string }[]; from: string; to?: string; includeFx?: boolean; currencies?: string[] }

/** Existing observations win: a retry only fills missing dates, never rewrites a valid close/rate. */
function mergePoints(before: PricePoint[], after: PricePoint[]) {
  return [...new Map([...after, ...before].map(p => [p.date, p])).values()].sort((a, b) => a.date.localeCompare(b.date));
}
export function mergeHistory(before: HistoryResult | null, after: HistoryResult): HistoryResult {
  const checks = new Map((before?.checks ?? []).map(c => [c.key, c]));
  for (const c of after.checks) {
    const old = checks.get(c.key);
    // Never merge different listings/currencies, even after a successful provider response.
    if (old?.points.length && ((c.symbol && old.symbol !== c.symbol) || (c.currency && old.currency !== c.currency))) {
      checks.set(c.key, { ...old, issues: [...c.issues, "Cotation différente : observations précédentes conservées, aucune fusion."] }); continue;
    }
    const points = mergePoints(old?.points ?? [], c.points);
    const splitEvents = [...new Map([...(c.splitEvents ?? []), ...(old?.splitEvents ?? [])].map(s => [s.date, s])).values()].sort((a, b) => a.date.localeCompare(b.date));
    checks.set(c.key, { ...old, ...c, symbol: c.symbol ?? old?.symbol ?? null, currency: c.currency ?? old?.currency ?? null, exchange: c.exchange ?? old?.exchange ?? null, points, first: points[0]?.date ?? null, splitEvents, providerSplits: [...new Set([...(old?.providerSplits ?? []), ...(c.providerSplits ?? [])])].sort() });
  }
  const fx = { ...before?.fx };
  for (const [currency, points] of Object.entries(after.fx)) fx[currency] = mergePoints(fx[currency] ?? [], points);
  return { checks: [...checks.values()], fx, fxIssues: after.fxIssues, at: after.at };
}

/** Fixed month boundaries give stable cache keys. The server adds the existing 14-day lookback. */
export function historyPeriods(from: string, to: string) {
  const periods: { from: string; to: string }[] = [];
  for (let start = from; start <= to;) {
    const next = new Date(Date.UTC(+start.slice(0, 4), +start.slice(5, 7), 1)).toISOString().slice(0, 10);
    const end = new Date(Date.parse(`${next}T00:00:00Z`) - 864e5).toISOString().slice(0, 10);
    periods.push({ from: start, to: end < to ? end : to }); start = next;
  }
  return periods;
}

type Item = HistoryRequest["items"][number];
type Fetcher = (request: HistoryRequest) => Promise<HistoryResult>;
const FRESH_MS = 3600e3;
/** Relative gap above which a stored close and the provider's close for the same day are treated as a split/correction. */
const CORRECTION = 1e-4;
/** A changed listing or currency is another series: observations of two listings are never merged. */
export const priceSeriesId = (i: Item) => `px|${i.isin}|${i.symbol ?? "auto"}|${i.currency}`;
export const fxSeriesId = (currency: string) => `fx|${currency}`;

/** What to ask the provider: nothing (fresh), only the days after the last final observation, or the whole period. */
function plan(c: CachedHistory | null, from: string, now: Date, force: boolean, reload: boolean) {
  if (!c || reload || c.series.stale) return { from, replace: true, differential: false };
  if (c.series.coveredFrom > from) return { from, replace: false, differential: false };
  if (!force && now.getTime() - Date.parse(c.series.checkedAt) < FRESH_MS) return null;
  const last = c.observations.filter(o => !o.provisional).at(-1)?.date;
  return { from: last && last > from ? last : from, replace: false, differential: true };
}
/** Final observations are never rewritten; only missing dates and provisional (same-day) values are filled. */
function mergeObservations(base: readonly CachedObservation[], fetched: readonly PricePoint[], make: (p: PricePoint) => CachedObservation) {
  const byDate = new Map(base.map(o => [o.date, o]));
  for (const p of fetched) { const old = byDate.get(p.date); if (!old || old.provisional) byDate.set(p.date, make(p)); }
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
}
function priceView(item: Item, c: CachedHistory | null, issues: string[]): HistoryCheck {
  if (!c) return { ...item, exchange: null, currency: null, points: [], first: null, issues };
  const points = c.observations.map(o => ({ date: o.date, close: o.close }));
  return { key: item.key, isin: item.isin, symbol: c.series.symbol, exchange: c.series.exchange, currency: c.series.currency, points, first: points[0]?.date ?? null, issues, splitEvents: c.series.splitEvents, providerSplits: c.series.splitEvents.map(s => s.date), priceConvention: "unknown", tail: c.observations.slice(-10).map(o => ({ date: o.date, retrievedAt: o.retrievedAt })) };
}
const fr = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
/** Stored data shown after a failed refresh is dated, never presented as today's. */
const aged = (c: CachedHistory | null, issues: string[], what: string) => issues.length && c?.observations.length ? [...issues, `Dernières données enregistrées affichées : ${what} jusqu’au ${fr(c.observations.at(-1)!.date)}, vérifiées le ${fr(c.series.checkedAt)} — ce ne sont pas des données du jour.`] : issues;
const save = async (store: HistoryStore, entry: CachedHistory) => { try { await store.write(entry); } catch { /* the valid in-memory result is still returned */ } return entry; };
const load = async (store: HistoryStore, id: string) => { try { return await store.read(id); } catch { return null; } };

async function refreshPrice(item: Item, from: string, to: string, store: HistoryStore, fetcher: Fetcher, o: Required<Pick<RecoveryOptions, "now">> & RecoveryOptions): Promise<{ check: HistoryCheck; checkedAt: string | null }> {
  const id = priceSeriesId(item); const now = o.now(); const at = now.toISOString(); const today = at.slice(0, 10);
  let cached = await load(store, id);
  const out = (c: CachedHistory | null, issues: string[] = []) => ({ check: priceView(item, c, aged(c, issues, "cours")), checkedAt: c?.series.checkedAt ?? null });
  let step = plan(cached, from, now, o.force === true, o.reload === "all" || o.reload?.includes(item.key) === true);
  if (!step) return out(cached);
  const ask = async (start: string) => {
    try { const r = await fetcher({ from: start, to, items: [item], includeFx: false }); const c = r.checks[0]; return !c ? { issues: ["Réponse fournisseur vide ; période à reprendre."] } : c.issues.length || !c.points.length || !c.currency ? { issues: c.issues.length ? c.issues : ["Aucun cours historique disponible."] } : { check: c, currency: c.currency }; }
    catch { return { issues: [`Erreur réseau du ${start} au ${to} ; période à reprendre.`] }; }
  };
  let got = await ask(step.from);
  // An error or an empty answer never replaces what is already stored.
  if (!got.check) return out(cached, got.issues);
  if (cached && !step.replace) {
    if (got.check.symbol !== cached.series.symbol || got.currency !== cached.series.currency) return out(cached, ["Cotation différente : observations précédentes conservées, aucune fusion."]);
    const finals = new Map(cached.observations.filter(x => !x.provisional).map(x => [x.date, x.close]));
    if (step.differential && got.check.points.some(p => { const old = finals.get(p.date); return old !== undefined && Math.abs(p.close - old) / old > CORRECTION; })) {
      // Targeted invalidation: this instrument only is reloaded in full; the stored series stays until the reload succeeds.
      cached = await save(store, { ...cached, series: { ...cached.series, stale: true, invalidatedAt: at, invalidReason: "Cours enregistrés différents de ceux du fournisseur (split ou correction)." } });
      step = { from, replace: true, differential: false };
      got = await ask(from);
      if (!got.check) return out(cached, ["Split ou correction détecté chez le fournisseur : historique de cet instrument à recharger.", ...got.issues]);
    }
  }
  const { check, currency } = got;
  const base = step.replace ? [] : cached?.observations ?? [];
  const observations = mergeObservations(base, check.points, p => ({ seriesId: id, date: p.date, close: p.close, currency, provider: "yahoo", retrievedAt: at, provisional: p.date >= today }));
  const splitEvents = [...new Map([...(step.replace ? [] : cached?.series.splitEvents ?? []), ...(check.splitEvents ?? [])].map(s => [s.date, s])).values()].sort((a, b) => a.date.localeCompare(b.date));
  const next: CachedHistory = { observations, series: {
    version: HISTORY_CACHE_VERSION, id, kind: "price", isin: item.isin, symbol: check.symbol, exchange: check.exchange, currency, provider: "yahoo",
    coveredFrom: cached && !step.replace && cached.series.coveredFrom < step.from ? cached.series.coveredFrom : step.from, coveredTo: to, checkedAt: at, splitEvents,
    stale: false, invalidatedAt: cached?.series.invalidatedAt ?? null, invalidReason: cached?.series.invalidatedAt ? cached.series.invalidReason : null,
  } };
  return out(await save(store, next));
}

async function refreshFx(currency: string, from: string, to: string, store: HistoryStore, fetcher: Fetcher, o: Required<Pick<RecoveryOptions, "now">> & RecoveryOptions) {
  const id = fxSeriesId(currency); const now = o.now(); const at = now.toISOString();
  const cached = await load(store, id);
  const out = (c: CachedHistory | null, issues: string[] = []) => {
    const points = (c?.observations ?? []).map(x => ({ date: x.date, close: x.close })); const lastDate = points.at(-1)?.date ?? null;
    issues = aged(c, issues, "taux");
    return { points, issues, status: { currency, lastDate, checkedAt: c?.series.checkedAt ?? null, pending: Boolean(c && !issues.length && (!lastDate || lastDate < to)) } satisfies FxStatus };
  };
  const step = plan(cached, from, now, o.force === true, o.reload === "all");
  if (!step) return out(cached);
  let points: PricePoint[] | undefined; let issues: string[] = [];
  try { const r = await fetcher({ from: step.from, to, items: [], currencies: [currency] }); points = r.fxIssues.length ? undefined : r.fx[currency]; issues = r.fxIssues; }
  catch { issues = [`Taux BCE ${currency} : erreur réseau du ${step.from} au ${to} ; période à reprendre.`]; }
  if (!points?.length) return out(cached, issues.length ? issues : [`Taux BCE ${currency} indisponibles.`]);
  // Published rates are final: an existing rate is never rewritten, even by a full reload.
  const observations = mergeObservations(cached?.observations ?? [], points, p => ({ seriesId: id, date: p.date, close: p.close, currency, provider: "ecb", retrievedAt: at, provisional: false }));
  return out(await save(store, { observations, series: {
    version: HISTORY_CACHE_VERSION, id, kind: "fx", isin: null, symbol: null, exchange: null, currency, provider: "ecb",
    coveredFrom: cached && cached.series.coveredFrom < step.from ? cached.series.coveredFrom : step.from, coveredTo: to, checkedAt: at, splitEvents: [], stale: false, invalidatedAt: null, invalidReason: null,
  } }));
}

/**
 * Stored observations are published first, then each instrument and each currency asks only for what it misses:
 * one bounded request each, at most three instruments at a time, currencies started at once alongside them.
 * `force` ignores the one-hour freshness; `reload` replaces the stored history of the listed instruments only.
 */
export async function recoverHistory(items: HistoryRequest["items"], from: string, to: string, store: HistoryStore, fetcher: Fetcher, publish: (data: HistoryResult) => void, options: RecoveryOptions = {}) {
  const o = { ...options, now: options.now ?? (() => new Date()) };
  const currencies = [...new Set(items.map(i => i.currency).filter(c => c !== "EUR"))];
  const checks = new Map<string, HistoryCheck>(); const fx: Record<string, PricePoint[]> = {};
  const fxIssues = new Map<string, string[]>(); const status = new Map<string, FxStatus>(); let latest = ""; let finished = 0;
  const total = items.length + currencies.length; const notes = new Set<string>();
  const seen = (at: string | null) => { if (at && at > latest) latest = at; };
  const emit = () => publish({ checks: items.flatMap(i => checks.get(i.key) ?? []), fx: { ...fx }, fxIssues: currencies.flatMap(c => fxIssues.get(c) ?? []), at: latest || o.now().toISOString(), fxStatus: currencies.flatMap(c => status.get(c) ?? []), notes: [...notes, ...store.problems()], progress: { done: finished, total } });
  await Promise.all([
    ...items.map(async i => { const c = await load(store, priceSeriesId(i)); if (c) { checks.set(i.key, priceView(i, c, [])); seen(c.series.checkedAt); if (c.series.stale && c.series.invalidReason) notes.add(`${i.isin} : ${c.series.invalidReason}`); } }),
    ...currencies.map(async c => { const e = await load(store, fxSeriesId(c)); if (e) { fx[c] = e.observations.map(x => ({ date: x.date, close: x.close })); seen(e.series.checkedAt); } }),
  ]);
  if (checks.size || Object.keys(fx).length) emit();
  let index = 0;
  await Promise.all([
    ...currencies.map(async c => { const r = await refreshFx(c, from, to, store, fetcher, o); if (r.points.length) fx[c] = r.points; fxIssues.set(c, r.issues); status.set(c, r.status); seen(r.status.checkedAt); finished++; emit(); }),
    ...Array.from({ length: Math.min(3, items.length) }, async () => {
      while (index < items.length) { const item = items[index++]!; const r = await refreshPrice(item, from, to, store, fetcher, o); checks.set(item.key, r.check); seen(r.checkedAt); finished++; emit(); }
    }),
  ]);
  emit();
}
