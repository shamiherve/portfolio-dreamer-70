import { useEffect, useMemo, useRef, useState } from "react";
import { CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { AlertTriangle, ChevronDown, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { fetchHistory, type HistoryCheck } from "@/lib/history-prices.functions";
import { recoverHistory, type HistoryResult } from "@/lib/history-recovery";
import { indexedDbHistoryStore, type HistoryStore } from "@/lib/history-cache";
import { DATA_KEYS } from "@/lib/local-transaction";
import { notifyLocalData, subscribeLocalData } from "@/lib/local-data-events";
import { readLedger } from "@/lib/ledger";
import { readCompleteBackup } from "@/lib/backup-restoration";
import { downloadJson } from "@/components/portfolio/target-editor";
import { eur } from "@/lib/rebalance";
import type { Portfolio } from "@/lib/portfolio";
import type { Wealth } from "@/lib/wealth";
import { periodGain, mwrDetail, totalGain, signedEur, signedPct, tone } from "@/lib/performance-display";
import { costBasis, gainLines, gainTotals } from "@/lib/cost-basis";
import { GainDetail, GainSummary } from "@/components/wealth/gain-detail";
import { resolveHistoryInstruments, unpricedRegistryTrades } from "@/lib/history-instruments";
import { assertWritesAllowed, isQuotaError, QUOTA_MESSAGE, writeItem } from "@/lib/storage-quota";
import { BENCHMARKS, BENCHMARK_CACHE_HOURS, BENCHMARK_KEY, compareToBenchmarks, registryWindow, type BenchmarkId } from "@/lib/benchmarks";
import { useFinancialRegistry } from "@/lib/use-financial-registry";
import { buildAccountHistory } from "@/lib/wealth-snapshot";
import { curveSplit } from "@/lib/curve-split";
import { civilDate, guardLines, planSnapshots, readPending, SNAPSHOT_PENDING_KEY, SNAPSHOT_ZONE } from "@/lib/snapshot-guard";
import { avSeries, combineWithAv } from "@/lib/av-series";
import { alignSplits, ledgerSplits, buildMoves, finalQuantities, dayBreakdown, PERIODS, reconstruct, SNAPSHOTS_KEY, snapshotsSchema, toEur, TWR_METHOD, upsertSnapshot, windowPerformance, windowStart, type PeriodId, type PricePoint, type Snapshots } from "@/lib/performance";

type Key = "global" | "pea" | "cto" | "av" | "all";
// Display order and labels only; every series keeps its existing calculation.
const SERIES: { id: Key; label: string; color: string }[] = [
  { id: "all", label: "Global (PEA + CTO + AV)", color: "var(--chart-5)" },
  { id: "global", label: "PEA + CTO", color: "var(--chart-1)" },
  { id: "pea", label: "PEA", color: "var(--chart-4)" },
  { id: "cto", label: "CTO", color: "var(--chart-3)" },
  // Added series (display only): existing PEA/CTO/Global stay computed exactly as before.
  { id: "av", label: "Assurance-vie", color: "var(--chart-2)" },
];
const ORIGINAL: Key[] = ["global", "pea", "cto"];
const today = () => new Date().toISOString().slice(0, 10);
const fr = (d: string | null) => d ? new Date(`${d}T00:00:00Z`).toLocaleDateString("fr-FR", { timeZone: "UTC" }) : "—";
const pct = (n: number | null) => n === null ? "—" : `${n >= 0 ? "+" : ""}${(n * 100).toFixed(2)} %`;

export function WealthEvolution({ portfolio, wealth }: { portfolio: Portfolio; wealth: Wealth }) {
  const [shown, setShown] = useState<Key[]>(["global"]);
  const [expandedDetails, setExpandedDetails] = useState<Partial<Record<Key, boolean>>>({});
  const shownTouched = useRef(false);
  const [mode, setMode] = useState<"value" | "perf">("value");
  const [period, setPeriod] = useState<PeriodId>("all");
  const [data, setData] = useState<HistoryResult | null>(null);
  // Public closes and rates kept in the browser (IndexedDB); never a source for positions, ledger or backups.
  const historyStore = useRef<HistoryStore | null>(null);
  const historySource = useRef("");
  const historyRun = useRef(0);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [ledgerError, setLedgerError] = useState<string | null>(null);
  const [events, setEvents] = useState<ReturnType<typeof readLedger>["events"] | null>(null);
  const [snaps, setSnaps] = useState<Snapshots | null>(null);
  // Comparison settings and index history live in their own key only.
  const [compare, setCompare] = useState(false);
  const [benchShown, setBenchShown] = useState<BenchmarkId[]>(["world"]);
  const [bench, setBench] = useState<{ from: string; at: string; checks: HistoryCheck[] } | null>(null);
  const [target, setTarget] = useState<string>("global");
  const [byAccount, setByAccount] = useState<Record<string, BenchmarkId>>({});
  const { registry, ready: registryReady } = useFinancialRegistry(); // read only: never written from this chart
  const [benchLoading, setBenchLoading] = useState(false);
  const [benchErr, setBenchErr] = useState<string | null>(null);
  useEffect(() => {
    try { const raw = localStorage.getItem(BENCHMARK_KEY); if (raw) { const v = JSON.parse(raw); if (typeof v.compare === "boolean") setCompare(v.compare); if (Array.isArray(v.shown)) setBenchShown(v.shown.filter((x: string) => BENCHMARKS.some(b => b.id === x))); if (v.cache?.checks) setBench(v.cache); if (v.byAccount && typeof v.byAccount === "object") setByAccount(Object.fromEntries(Object.entries(v.byAccount).filter(([, b]) => BENCHMARKS.some(x => x.id === b))) as Record<string, BenchmarkId>); } } catch { /* ignored: comparison cache only */ }
  }, []);
  function saveBench(next: { compare?: boolean; shown?: BenchmarkId[]; cache?: typeof bench; byAccount?: Record<string, BenchmarkId> }) {
    try { const prev = JSON.parse(localStorage.getItem(BENCHMARK_KEY) ?? "{}"); localStorage.setItem(BENCHMARK_KEY, JSON.stringify({ version: 1, ...prev, ...next })); } catch { /* comparison preferences only */ }
  }

  useEffect(() => {
    let ledgerRaw: string | null | undefined, snapshotsRaw: string | null | undefined;
    const read = () => {
      try { const raw = localStorage.getItem("equilibre.ledger.v1"); if (raw !== ledgerRaw) { setEvents(readLedger(localStorage).events); ledgerRaw = raw; } setLedgerError(null); } catch { setLedgerError("Grand livre illisible : aucune reconstitution possible."); setEvents([]); }
      try { const raw = localStorage.getItem(SNAPSHOTS_KEY); if (raw !== snapshotsRaw) { setSnaps(raw ? snapshotsSchema.parse(JSON.parse(raw)) : null); snapshotsRaw = raw; } } catch { setErr("Instantanés locaux illisibles : ils n’ont pas été modifiés."); }
    };
    read(); return subscribeLocalData(DATA_KEYS, read);
  }, []);

  const { moves, issues } = useMemo(() => events ? buildMoves(events, portfolio) : { moves: [], issues: [] }, [events, portfolio]);
  // Listings come from ETF/older holdings as before, then from the registry sheet for any other instrument held on PEA/CTO.
  const instruments = useMemo(() => resolveHistoryInstruments(moves, portfolio, wealth, registry), [moves, portfolio, wealth, registry]);
  const registryIssues = useMemo(() => unpricedRegistryTrades(events ?? [], registry), [events, registry]);

  async function load(force = false, reload?: string | "all") {
    const firstMove = moves[0];
    if (!firstMove) return;
    setLoading(true); setErr(null);
    const run = ++historyRun.current;
    if (historySource.current !== requestKey) { historySource.current = requestKey; setData(null); }
    const store = historyStore.current ??= indexedDbHistoryStore();
    try { await recoverHistory(instruments.map(({ key, isin, symbol, currency }) => ({ key, isin, symbol, currency })), firstMove.date, today(), store, request => fetchHistory({ data: request }), next => { if (run === historyRun.current) setData(next); }, { force, ...(reload ? { reload: reload === "all" ? "all" as const : [reload] } : {}) }); }
    catch (e) { if (run === historyRun.current) setErr(e instanceof Error ? e.message : "Cours historiques indisponibles"); }
    finally { if (run === historyRun.current) setLoading(false); }
  }
  const requestKey = JSON.stringify([moves[0]?.date, instruments.map(i => [i.key, i.symbol, i.currency])]);
  useEffect(() => { if (events && registryReady && moves.length) void load(); return () => { historyRun.current++; }; }, [requestKey, registryReady]); // eslint-disable-line react-hooks/exhaustive-deps

  const splits = useMemo(() => ledgerSplits(moves), [moves]);
  const firstHeld = useMemo(() => { const q = new Map<string, number>(); const f = new Map<string, string>(); for (const m of moves) { if (!m.isin || !m.dq) continue; const k = `${m.account}|${m.isin}`; const v = (q.get(k) ?? 0) + m.dq; q.set(k, v); if (v > 1e-9 && !f.has(m.isin)) f.set(m.isin, m.date); } return f; }, [moves]);
  const { prices, native, priceIssues } = useMemo(() => {
    const map = new Map<string, PricePoint[]>();
    // Closes in the listing currency, kept beside the EUR ones to separate the instrument's own move from the exchange rate.
    const native = new Map<string, PricePoint[]>();
    const priceIssues: string[] = [];
    if (!data) return { prices: map, native, priceIssues };
    for (const c of data.checks) {
      const inst = instruments.find(i => i.key === c.key);
      if (!inst || !c.points.length) continue;
      const aligned = alignSplits(c.points, inst.isin, splits, c.splitEvents ?? c.providerSplits ?? [], c.priceConvention ?? "unknown", firstHeld.get(inst.isin) ?? null);
      if (!aligned.available) { map.set(inst.isin, []); priceIssues.push(`${inst.name} : ${aligned.reason}`); continue; }
      native.set(inst.isin, aligned.points);
      let pts = toEur(aligned.points, inst.currency, data.fx[inst.currency]);
      // Euronext closes already recorded in the browser complete days Yahoo lacks; never override Yahoo.
      if (inst.currency === "EUR") {
        const extra = (portfolio.quoteHistory ?? []).filter(q => q.isin === inst.isin).map(q => ({ date: q.tradeTimestamp.slice(0, 10), close: q.price })).filter(q => !pts.some(p => p.date === q.date));
        pts = [...pts, ...extra].sort((a, b) => a.date.localeCompare(b.date));
      }
      map.set(inst.isin, pts);
    }
    return { prices: map, native, priceIssues };
  }, [data, instruments, portfolio.quoteHistory, splits, firstHeld]);
  const names = useMemo(() => new Map(instruments.map(i => [i.isin, i.name])), [instruments]);
  const series = useMemo(() => data ? reconstruct(moves, prices, today(), names, splits) : null, [data, moves, prices, names, splits]);
  const av = useMemo(() => series ? avSeries(series.global.map(p => p.date), registry, events ?? []) : null, [series, registry, events]);
  const ext = useMemo(() => series && av ? { ...series, av, all: combineWithAv(series.global, av) } : null, [series, av]);
  // Read-only cost basis from the ledger, valued on the curve's own last day: same quantities and closes as the curve.
  const gains = useMemo(() => {
    const lastDate = series?.global.at(-1)?.date;
    if (!series || !events || !data || !lastDate) return null;
    const costs = costBasis(events, portfolio, names); const day = dayBreakdown(moves, prices, lastDate, splits);
    const currencies = new Map(instruments.map(i => [i.isin, i.currency]));
    const account = (id: "pea" | "cto") => { const lines = gainLines(costs[id], day.lines, currencies, native, data.fx); const gain = totalGain(series[id]); return { id, label: id.toUpperCase(), costs: costs[id], lines, gain, totals: gainTotals([costs[id]], lines, gain) }; };
    const pea = account("pea"), cto = account("cto");
    return { date: lastDate, pea, cto, global: gainTotals([costs.pea, costs.cto], [...pea.lines, ...cto.lines], totalGain(series.global)) };
  }, [series, events, data, portfolio, names, moves, prices, native, splits, instruments]);
  const hasAv = Boolean(av?.some(p => p.opened));
  const visibleSeries = SERIES.filter(s => hasAv || ORIGINAL.includes(s.id));
  // Default view: Global (PEA + CTO + AV) as soon as the contract has data, otherwise PEA + CTO.
  useEffect(() => { if (!shownTouched.current) setShown(hasAv ? ["all"] : ["global"]); }, [hasAv]);
  const start = series ? windowStart(period, series.global) : null;
  const perf = useMemo(() => ext && start ? { global: windowPerformance(ext.global, start), pea: windowPerformance(ext.pea, start), cto: windowPerformance(ext.cto, start), av: windowPerformance(ext.av, start), all: windowPerformance(ext.all, start) } : null, [ext, start]);
  const allPerf = useMemo(() => series ? { global: windowPerformance(series.global, series.global[0]!.date), pea: windowPerformance(series.pea, series.pea[0]!.date), cto: windowPerformance(series.cto, series.cto[0]!.date) } : null, [series]);

  const firstDate = moves[0]?.date ?? null;
  async function loadBench(force = false) {
    if (!firstDate) return;
    if (!force && bench && bench.from <= firstDate && Date.now() - Date.parse(bench.at) < BENCHMARK_CACHE_HOURS * 3600e3) return;
    setBenchLoading(true); setBenchErr(null);
    try {
      // Same engine, stored observations and protections as the history: only the indices, only what they miss.
      const store = historyStore.current ??= indexedDbHistoryStore(); const seen: { from: string; at: string; checks: HistoryCheck[] }[] = [];
      await recoverHistory(BENCHMARKS.map(b => ({ key: b.id, isin: b.isin, symbol: b.symbol, currency: "EUR" })), firstDate, today(), store, request => fetchHistory({ data: request }), next => { const cache = { from: firstDate, at: next.at, checks: next.checks }; seen.push(cache); setBench(cache); }, { force });
      const cache = seen.at(-1); if (cache) saveBench({ cache });
    } catch (e) { setBenchErr(e instanceof Error ? e.message : "Données indisponibles"); } finally { setBenchLoading(false); }
  }
  useEffect(() => { if (compare) void loadBench(); }, [compare, firstDate]); // eslint-disable-line react-hooks/exhaustive-deps
  // Comparison targets: consolidated portfolio, PEA, CTO, then every account created in Gestion (none invented).
  const targets = useMemo(() => [{ id: "global", label: "PEA + CTO" }, { id: "pea", label: "PEA" }, { id: "cto", label: "CTO" }, ...registry.accounts.filter(a => !a.legacyId).map(a => ({ id: `reg:${a.id}`, label: a.name }))], [registry.accounts]);
  const activeTarget = targets.some(t => t.id === target) ? target : "global";
  const targetIds: BenchmarkId[] = activeTarget === "global" ? benchShown : [byAccount[activeTarget] ?? "world"];
  const comparison = useMemo(() => {
    if (!compare || !series || !start || !perf) return null;
    const hist: Partial<Record<BenchmarkId, PricePoint[]>> = {};
    for (const c of bench?.checks ?? []) if (c.points.length) hist[c.key as BenchmarkId] = c.points;
    if (activeTarget === "global" || activeTarget === "pea" || activeTarget === "cto") {
      const k = activeTarget as "global" | "pea" | "cto";
      if (k !== "global" && !series[k].some(p => p.date >= start && p.value !== null && p.value !== 0)) return { unavailable: true as const };
      return compareToBenchmarks(series[k], perf[k], start, hist, targetIds);
    }
    const w = registryWindow(buildAccountHistory(registry, activeTarget.slice(4), events ?? []), start);
    if (!w || w.points.length < 2) return { unavailable: true as const };
    return compareToBenchmarks(w.points, w.perf, w.baseDate, hist, targetIds, w.baseDate);
  }, [compare, series, start, perf, bench, activeTarget, targetIds.join(), registry, events]); // eslint-disable-line react-hooks/exhaustive-deps
  const cmp = comparison && "rows" in comparison ? comparison : null;
  const targetLabel = targets.find(t => t.id === activeTarget)?.label ?? "Global";

  // A snapshot is definitive: every held line must rest on a final close of its own market, retrieved after that session ended.
  // A day opened too early is remembered and recorded at a later opening with the closes of that very day.
  const [guardTick, setGuardTick] = useState(0);
  const [caught, setCaught] = useState<string[]>([]);
  const snapDay = civilDate(new Date(), SNAPSHOT_ZONE);
  const plan = useMemo(() => {
    if (!series || !data || !snaps || !series.global.length) return null;
    let pending: string[] = []; try { pending = readPending(localStorage.getItem(SNAPSHOT_PENDING_KEY)); } catch { /* reminder only */ }
    const linesFor = (date: string) => {
      const held = [...finalQuantities(moves.filter(m => m.date <= date))].flatMap(([k, q]) => { const [account, isin] = k.split("|") as ["pea" | "cto", string]; return Math.abs(q) > 1e-9 ? [{ account, isin }] : []; });
      return guardLines(held, instruments, data.checks, prices, portfolio.quoteHistory ?? [], data.fx, date);
    };
    const now = new Date();
    return planSnapshots({ today: civilDate(now, SNAPSHOT_ZONE), now, pending, recorded: snaps.items.map(i => i.date), firstDate: series.global[0]!.date, lastDate: series.global.at(-1)!.date, linesFor });
  }, [series, data, snaps, moves, instruments, prices, portfolio.quoteHistory, guardTick]); // eslint-disable-line react-hooks/exhaustive-deps
  // Only once enabled, only complete and definitive values of the recorded date itself; a recorded day is never rewritten.
  useEffect(() => {
    if (loading || !snaps || !series || !allPerf || !plan) return;
    try {
      if (JSON.stringify(readPending(localStorage.getItem(SNAPSHOT_PENDING_KEY))) !== JSON.stringify(plan.pending)) localStorage.setItem(SNAPSHOT_PENDING_KEY, JSON.stringify(plan.pending));
      if (!plan.record.length) return;
      // Re-read at the write boundary: a date recorded meanwhile (another tab) is left untouched.
      const raw = localStorage.getItem(SNAPSHOTS_KEY); let next = raw ? snapshotsSchema.parse(JSON.parse(raw)) : snaps; const added: string[] = [];
      for (const date of plan.record) {
        const i = series.global.findIndex(x => x.date === date); const g = series.global[i], p = series.pea[i], c = series.cto[i];
        if (!g || !p || !c || g.value === null || p.value === null || c.value === null || next.items.some(x => x.date === date)) continue;
        next = upsertSnapshot(next, { date, at: new Date().toISOString(), total: g.value, pea: p.value, cto: c.value, perfGlobal: allPerf.global[i] ?? null, perfPea: allPerf.pea[i] ?? null, perfCto: allPerf.cto[i] ?? null, perfMethod: TWR_METHOD, ...(plan.rates[date]?.length ? { fx: plan.rates[date] } : {}) });
        added.push(date);
      }
      if (!added.length) return;
      assertWritesAllowed(); writeItem(localStorage, SNAPSHOTS_KEY, JSON.stringify(next)); notifyLocalData([SNAPSHOTS_KEY]);
      setCaught(added.filter(d => d !== snapDay));
    } catch (e) { setErr(isQuotaError(e) ? `Instantané non enregistré. ${QUOTA_MESSAGE}` : "Instantané non enregistré."); }
  }, [loading, snaps, series, allPerf, plan]); // eslint-disable-line react-hooks/exhaustive-deps

  function enableSnapshots() {
    try {
      const b = readCompleteBackup(localStorage); downloadJson(b.content, b.filename);
      const now = new Date().toISOString();
      const s = snapshotsSchema.parse({ version: 1, enabledAt: now, backupAt: now, items: [] });
      if (localStorage.getItem(SNAPSHOTS_KEY) !== null) return;
      assertWritesAllowed(); writeItem(localStorage, SNAPSHOTS_KEY, JSON.stringify(s)); notifyLocalData([SNAPSHOTS_KEY]);
    } catch (e) { setErr(e instanceof Error ? `Sauvegarde impossible : ${e.message}` : "Sauvegarde impossible : instantanés non activés."); }
  }

  const rows = useMemo(() => {
    if (!series || !start || !perf) return [];
    const snapBy = new Map((snaps?.items ?? []).map(s => [s.date, s]));
    return series.global.flatMap((g, i) => g.date < start ? [] : [{
      date: g.date,
      global: mode === "value" ? g.value : perf.global[i] === null ? null : perf.global[i]! * 100,
      pea: mode === "value" ? series.pea[i]!.value : perf.pea[i] === null ? null : perf.pea[i]! * 100,
      cto: mode === "value" ? series.cto[i]!.value : perf.cto[i] === null ? null : perf.cto[i]! * 100,
      av: !ext || !ext.av[i]!.opened ? null : mode === "value" ? ext.av[i]!.value : perf.av[i] === null ? null : perf.av[i]! * 100,
      all: !ext ? null : mode === "value" ? ext.all[i]!.value : perf.all[i] === null ? null : perf.all[i]! * 100,
      snapGlobal: mode === "value" ? snapBy.get(g.date)?.total ?? null : null,
      snapPea: mode === "value" ? snapBy.get(g.date)?.pea ?? null : null,
      snapCto: mode === "value" ? snapBy.get(g.date)?.cto ?? null : null,
      carried: g.carried.length > 0,
    }]);
  }, [series, ext, start, perf, mode, snaps]);

  const incomplete = series ? series.global.filter(p => p.value === null && (!start || p.date >= start)) : [];
  const missingNames = [...new Set(incomplete.flatMap(p => p.missing))];
  const qtyIssues = useMemo(() => {
    const q = finalQuantities(moves); const out: string[] = [];
    for (const [k, v] of q) {
      const [acc, isin] = k.split("|") as [string, string];
      const saved = acc === "pea" ? portfolio.positions.find(p => p.isin === isin)?.quantity ?? wealth.holdings.find(h => h.isin === isin && h.accountId === acc)?.quantity : wealth.holdings.find(h => h.isin === isin && h.accountId === acc)?.quantity;
      const current = saved ?? registry.instruments.find(i => !i.legacyRef && i.isin === isin && i.accountId === acc)?.quantity;
      if (current !== undefined && Math.abs(current - v) > 1e-6) out.push(`${names.get(isin) ?? isin} (${acc.toUpperCase()}) : ${v} reconstitué(s) contre ${current} enregistré(s).`);
    }
    return out;
  }, [moves, portfolio.positions, wealth.holdings, registry.instruments, names]);

  const toggle = (k: Key) => { shownTouched.current = true; setShown(s => s.includes(k) ? (s.length > 1 ? s.filter(x => x !== k) : s) : [...s, k]); };
  const last = series?.global.at(-1);
  const lastFresh = series ? [...series.global].reverse().find(p => p.value !== null && p.carried.length === 0) : undefined;
  const summary = (k: Key) => {
    if (!ext || !perf) return null;
    // Total, invested and cash all come from the same last curve point; never completed with current prices.
    const pts = k === "av" ? ext.av.filter(p => p.opened) : ext[k]; const i0 = pts.findIndex(p => p.date >= (start ?? ""));
    return { value: pts.at(-1)?.value ?? null, perf: perf[k].at(-1) ?? null, startValue: i0 >= 0 ? pts[i0]!.value : null, gain: start ? periodGain(pts, start) : null, mwr: start ? mwrDetail(pts, start) : null, total: totalGain(pts), split: curveSplit(pts.at(-1)),
      // Components exist for PEA and CTO (ledger cost basis); the life-insurance contract only has its total gain.
      totals: !gains ? null : k === "pea" ? gains.pea.totals : k === "cto" ? gains.cto.totals : k === "av" ? null : gains.global,
      avGain: k === "all" ? totalGain(ext.av.filter(p => p.opened)) : null };
  };

  return <section className="space-y-4 rounded-lg border border-border bg-surface p-4" aria-labelledby="evolution-title">
    <div className="flex flex-wrap items-end justify-between gap-3">
      <div><h2 id="evolution-title" className="text-lg font-semibold">Évolution du patrimoine</h2>
        <p className="text-xs text-muted-foreground">PEA et CTO reconstitués à partir du grand livre, des transactions ETF et des cours de clôture historiques. Assurance-vie : valorisations saisies, affectations, intérêts et liquidités du contrat, sans cours quotidien ni valeur avant son ouverture. Lecture seule.</p></div>
      <Button size="sm" variant="ghost" onClick={() => void load(true)} disabled={loading || !moves.length}><RefreshCw className={loading ? "animate-spin" : ""} />Actualiser l’historique</Button>
    </div>

    <div className="flex flex-wrap gap-4">
      <div role="group" aria-label="Enveloppes" className="flex flex-wrap gap-1">{visibleSeries.map(s => <Button key={s.id} size="sm" variant={shown.includes(s.id) ? "default" : "outline"} aria-pressed={shown.includes(s.id)} onClick={() => toggle(s.id)}><span className="size-2 rounded-full" style={{ background: s.color }} />{s.label}</Button>)}</div>
      <div role="group" aria-label="Mode" className="flex gap-1">{([["value", "Valeur (€)"], ["perf", "Performance (%)"]] as const).map(([id, l]) => <Button key={id} size="sm" variant={mode === id ? "default" : "outline"} aria-pressed={mode === id} onClick={() => setMode(id)}>{l}</Button>)}</div>
      <Button size="sm" variant={compare ? "default" : "outline"} aria-pressed={compare} onClick={() => { setCompare(!compare); saveBench({ compare: !compare }); }}>Comparer aux indices</Button>
      <div role="group" aria-label="Période" className="flex flex-wrap gap-1">{PERIODS.map(p => <Button key={p.id} size="sm" variant={period === p.id ? "default" : "outline"} aria-pressed={period === p.id} onClick={() => setPeriod(p.id)}>{p.label}</Button>)}</div>
    </div>

    {ledgerError && <p role="alert" className="text-sm text-destructive">{ledgerError}</p>}
    {err && <p role="alert" className="text-sm text-destructive">{err}</p>}
    {events && !moves.length && <p className="text-sm text-muted-foreground">Aucun mouvement PEA ou CTO dans le grand livre de ce navigateur : rien à reconstituer.</p>}
    {loading && <p role="status" className="text-sm text-muted-foreground">{data ? "Actualisation de l’historique en cours…" : "Récupération des cours historiques…"}{data?.progress ? ` ${data.progress.done} / ${data.progress.total} instruments et devises vérifiés.` : ""}</p>}
    {data?.notes?.map(n => <p key={n} role="status" className="text-sm text-warning">{n}</p>)}

    {series && <>
      <div className="grid items-start gap-3 text-sm md:grid-cols-2 xl:grid-cols-3">{visibleSeries.filter(s => shown.includes(s.id)).map(s => { const x = summary(s.id); const expanded = expandedDetails[s.id] === true; return <div key={s.id} data-testid={`performance-card-${s.id}`} className="min-w-0 space-y-2 rounded-md border border-border p-3">
        <div className="flex flex-wrap items-baseline justify-between gap-2"><p className="text-xs text-muted-foreground">{s.label}</p>
          <p className="text-lg font-semibold tabular-nums">{x?.value === null || x?.value === undefined ? "Valorisation indisponible" : eur(x.value)}</p></div>
        {x?.split && <p className="text-xs text-muted-foreground">Investi : {x.split.invested === null ? "indisponible" : eur(x.split.invested)} · Liquidités non investies : {x.split.cash === null ? "indisponible" : eur(x.split.cash)}</p>}
        <Indicator label="Performance des placements" method="TWR" pct={x?.perf ?? null} amount={x?.gain ?? null} accent="border-l-primary" />
        <Indicator label="Rendement de mon argent" method="MWR (TRI)" pct={x?.mwr?.value ?? null} amount={x?.gain ?? null} accent="border-l-info" note={!x?.mwr ? undefined : x.mwr.reason && x.mwr.value === null ? x.mwr.reason : x.mwr.from && x.mwr.to ? `Cumulé du ${fr(x.mwr.from)} au ${fr(x.mwr.to)} (${x.mwr.days} jour${x.mwr.days > 1 ? "s" : ""})${x.mwr.annualized === null ? "" : ` · ${signedPct(x.mwr.annualized)} par an`}` : undefined} />
        <button type="button" aria-expanded={expanded} aria-controls={`performance-details-${s.id}`} onClick={() => setExpandedDetails(current => ({ ...current, [s.id]: !current[s.id] }))} className="flex min-h-9 items-center gap-1.5 rounded-sm text-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
          {expanded ? "Masquer les détails" : "Voir les détails"}
          <ChevronDown aria-hidden="true" className={`size-3.5 shrink-0 transition-transform duration-200 motion-reduce:transition-none ${expanded ? "rotate-180" : ""}`} />
        </button>
        <div id={`performance-details-${s.id}`} aria-hidden={!expanded} inert={!expanded} className={`grid transition-[grid-template-rows,visibility] duration-200 ease-in-out motion-reduce:transition-none ${expanded ? "visible grid-rows-[1fr]" : "invisible grid-rows-[0fr]"}`}>
          <div className="min-h-0 overflow-hidden">
            <GainSummary total={x?.total ?? null} totals={x?.totals ?? null} {...(s.id === "all" ? { extra: { label: "Assurance-vie (gain total)", value: x?.avGain ?? null } } : {})} {...(s.id === "av" ? { note: "Détail par support non disponible : contrat suivi par valorisations saisies." } : {})} />
          </div>
        </div>
      </div>; })}</div>
      <p className="text-xs text-muted-foreground">TWR : performance des placements, versements neutralisés (courbe) ; l’heure d’un versement n’étant pas enregistrée, un versement est compté investi dès le début de sa journée et un retrait à la fin de sa journée. MWR (TRI) : rendement de votre argent, pondéré par les dates et montants des versements, cumulé sur la durée réelle de chaque compte dans la période (un compte ouvert plus tard part de son propre premier versement) ; sans versement ni retrait dans la période, c’est la simple variation de la période. Gain ou perte de la période = valeur finale − valeur de début − versements nets. Gain total depuis l’origine = valeur finale − versements nets depuis le premier mouvement = plus-value latente + plus-value réalisée + dividendes − frais et taxes isolés. Une valeur inconnue reste « Indisponible ».</p>

      <p className="text-xs text-muted-foreground">Début : {fr(start)} · Dernière donnée : {fr(last?.date ?? null)} · Dernière clôture non reportée : {fr(lastFresh?.date ?? null)} · Cours récupérés le {data ? new Date(data.at).toLocaleString("fr-FR") : "—"}</p>
      {data?.fxStatus?.filter(x => x.pending && x.lastDate).map(x => <p key={x.currency} className="text-xs text-muted-foreground">Taux BCE {x.currency} : dernier taux publié le {fr(x.lastDate)} ; aucun taux plus récent publié à ce jour (week-end, jour férié ou publication à venir) — ce n’est pas une erreur.</p>)}

      {compare && <div className="space-y-2">
        <div role="group" aria-label="Comparer" className="flex flex-wrap gap-1">{targets.map(t => <Button key={t.id} size="sm" variant={activeTarget === t.id ? "default" : "outline"} aria-pressed={activeTarget === t.id} onClick={() => setTarget(t.id)}>{t.label}</Button>)}</div>
        <div role="group" aria-label="Indices" className="flex flex-wrap gap-1">{BENCHMARKS.map(b => { const on = targetIds.includes(b.id); return <Button key={b.id} size="sm" variant={on ? "secondary" : "outline"} aria-pressed={on} onClick={() => { if (activeTarget === "global") { const n = on ? benchShown.filter(x => x !== b.id) : [...benchShown, b.id]; setBenchShown(n); saveBench({ shown: n }); } else { const n = { ...byAccount, [activeTarget]: b.id }; setByAccount(n); saveBench({ byAccount: n }); } }}><span className="size-2 rounded-full" style={{ background: b.color }} />{b.label}</Button>; })}
          <Button size="sm" variant="ghost" onClick={() => void loadBench(true)} disabled={benchLoading}><RefreshCw className={benchLoading ? "animate-spin" : ""} />Actualiser les indices</Button></div>
        {benchErr && <p role="alert" className="text-sm text-destructive">Indices : {benchErr}</p>}
        {activeTarget !== "global" && <p className="text-xs text-muted-foreground">Indice de référence de ce compte : un seul, choisi indépendamment des autres comptes.</p>}
        {comparison && !cmp && <p role="status" className="rounded-md border border-border p-3 text-sm">{targetLabel} : comparaison pas encore disponible — historique insuffisant sur la période.</p>}
        {cmp && <div className="overflow-x-auto"><table className="w-full text-left text-sm"><thead className="text-xs text-muted-foreground"><tr><th className="p-1">Base 100 au {fr(cmp.rows[0]?.date ?? start)}</th><th className="p-1 text-right">Performance</th><th className="p-1 text-right">Écart portefeuille</th><th className="p-1">État</th></tr></thead>
          <tbody>{cmp.summary.map(x => { const b = BENCHMARKS.find(y => y.id === x.id); const chk = bench?.checks.find(c => c.key === x.id); return <tr key={x.id} className="border-t border-border"><td className="p-1">{b ? b.label : `${targetLabel} (TWR)`}</td><td className="p-1 text-right tabular-nums">{x.perf === null ? "Données indisponibles" : pct(x.perf)}</td><td className="p-1 text-right tabular-nums">{b ? (x.gapPts === null ? "—" : `${x.gapPts >= 0 ? "+" : ""}${x.gapPts.toFixed(2)} pts`) : "—"}</td><td className="p-1 text-xs">{chk?.issues.length ? chk.issues.join(" ") : x.complete ? "Complet" : "Historique incomplet sur la période"}</td></tr>; })}</tbody></table>
          <p className="text-xs text-muted-foreground">Période : du {fr(cmp.rows[0]?.date ?? start)} au {fr(cmp.summary[0]?.lastDate ?? null)} (dernière date commune au compte et aux indices affichés). Indices récupérés le {bench ? new Date(bench.at).toLocaleString("fr-FR") : "—"}.</p></div>}
      </div>}

      <div className="h-72 w-full">
        <ResponsiveContainer><LineChart data={cmp ? cmp.rows : compare ? [] : rows} margin={{ left: 8, right: 8 }}>
          <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" />
          <XAxis dataKey="date" tickFormatter={d => fr(d).slice(0, 5)} fontSize={11} stroke="var(--muted-foreground)" minTickGap={24} />
          <YAxis fontSize={11} stroke="var(--muted-foreground)" width={64} {...(cmp ? { domain: ["auto", "auto"] as [string, string] } : {})} tickFormatter={v => cmp ? Number(v).toFixed(0) : mode === "value" ? `${Math.round(v)} €` : `${Number(v).toFixed(1)} %`} />
          <Tooltip contentStyle={{ background: "var(--popover)", border: "1px solid var(--border)", color: "var(--popover-foreground)" }} labelFormatter={(d, p) => `${fr(String(d))}${p?.[0]?.payload?.carried ? " · cours reporté" : ""}`} formatter={(v, n) => [v === null || v === undefined ? "—" : cmp ? Number(v).toFixed(2) : mode === "value" ? eur(Number(v)) : `${Number(v).toFixed(2)} %`, String(n)]} />
          {cmp && <Line dataKey="portfolio" name={`${targetLabel} (TWR, base 100)`} stroke="var(--chart-1)" strokeWidth={3} dot={false} connectNulls={false} isAnimationActive={false} />}
          {cmp && BENCHMARKS.filter(b => targetIds.includes(b.id)).map(b => <Line key={b.id} dataKey={b.id} name={`${b.label} (base 100)`} stroke={b.color} strokeWidth={1.5} strokeDasharray="5 3" dot={false} connectNulls={false} isAnimationActive={false} />)}
          {!compare && visibleSeries.filter(s => shown.includes(s.id)).map(s => <Line key={s.id} type="linear" dataKey={s.id} name={`${s.label} — reconstitué`} stroke={s.color} strokeWidth={2} dot={false} connectNulls={false} isAnimationActive={false} />)}
          {!compare && mode === "value" && SERIES.filter(s => shown.includes(s.id) && ORIGINAL.includes(s.id)).map(s => { const k = s.id === "global" ? "snapGlobal" : s.id === "pea" ? "snapPea" : "snapCto"; return <Line key={k} dataKey={k} name={`${s.label} — instantané enregistré`} stroke={s.color} strokeWidth={0} dot={{ r: 4, fill: s.color }} isAnimationActive={false} legendType="circle" />; })}
        </LineChart></ResponsiveContainer>
      </div>
      {cmp && <p className="text-xs text-muted-foreground">Comparaison en euros, base 100 au début de la période. Trait épais : compte ou portefeuille sélectionné (TWR existant, calculé séparément pour chaque compte et sur PEA + CTO cumulés pour Global, jamais par moyenne ; versements et retraits neutralisés, transferts internes compensés au niveau global). Comptes créés dans Gestion : performance de leurs valorisations datées, indisponible si un flux externe n’est pas documenté. Pointillés : ETF capitalisants cotés en euros représentant chaque indice (dividendes réinvestis, frais de gestion de l’ETF déduits) — {BENCHMARKS.map(b => `${b.label} : ${b.product}, ${b.symbol}, ${b.place}`).join(" ; ")}. Une date manquante reste vide, jamais interpolée. Les indices ne sont jamais intégrés à la valeur du patrimoine ni aux allocations.</p>}
      <p className="text-xs text-muted-foreground">Trait plein : valeurs reconstituées. Points : instantanés réellement enregistrés à l’ouverture de l’application. Les trous correspondent à des jours sans cours suffisants, jamais interpolés. Week-ends et jours fériés : dernière clôture connue, signalée « cours reporté ».</p>
      <p className="text-xs text-muted-foreground">Méthode : valeur = quantités × clôtures converties en euros (taux BCE) + espèces nettes. Performance pondérée par le temps : versements et retraits neutralisés (versement compté au début de sa journée, retrait à la fin, l’ordre réel dans la journée étant inconnu) ; dividendes, frais et taxes inclus. Les performances enregistrées dans les instantanés antérieurs à cette règle utilisaient un versement compté en fin de journée : elles sont conservées telles quelles. Global calculé sur PEA + CTO cumulés, jamais par moyenne. Solde initial : débute au premier mouvement documenté ({fr(moves[0]?.date ?? null)}) ; avant cette date, aucune donnée.</p>
    </>}

    {(missingNames.length > 0 || issues.length > 0 || registryIssues.length > 0 || priceIssues.length > 0 || qtyIssues.length > 0 || data?.checks.some(c => c.issues.length) || (data?.fxIssues.length ?? 0) > 0) && <div role="alert" className="space-y-1 rounded-md border border-warning/50 bg-warning/10 p-3 text-sm">
      <p className="flex items-center gap-2 font-medium"><AlertTriangle className="size-4" />Données insuffisantes ou à vérifier</p>
      {missingNames.length > 0 && <p>{incomplete.length} jour(s) incomplet(s) sur la période, du {fr(incomplete[0]!.date)} au {fr(incomplete.at(-1)!.date)} — cours ou taux historiques manquants : {missingNames.join(", ")}.</p>}
      {data?.fxIssues.map(i => <p key={i}>{i}</p>)}
      {issues.map(i => <p key={i}>{i}</p>)}
      {registryIssues.map(i => <p key={i}>{i}</p>)}
      {priceIssues.map(i => <p key={i}>{i}</p>)}
      {data?.checks.filter(c => c.issues.length).map(c => <p key={c.key}>{names.get(c.isin) ?? c.isin} : {c.issues.join(" ")}</p>)}
      {qtyIssues.length > 0 && <p>Quantités reconstituées différentes des positions enregistrées (aucune correction appliquée) : {qtyIssues.join(" ; ")}</p>}
    </div>}

    {series && last && (() => { const b = dayBreakdown(moves, prices, last.date, splits); return <details className="text-sm"><summary className="cursor-pointer font-medium">Détail du calcul au {fr(last.date)}</summary>
      <div className="mt-2 overflow-x-auto"><table className="w-full text-left text-xs"><thead className="text-muted-foreground"><tr><th className="p-1">Compte</th><th className="p-1">Instrument</th><th className="p-1 text-right">Quantité reconstituée</th><th className="p-1 text-right">Clôture (€)</th><th className="p-1">Date du cours</th><th className="p-1 text-right">Valeur</th></tr></thead>
        <tbody>{(["pea", "cto"] as const).flatMap(a => [...b.lines.filter(l => l.account === a).map(l => <tr key={`${a}${l.isin}`} className="border-t border-border"><td className="p-1">{a.toUpperCase()}</td><td className="p-1">{names.get(l.isin) ?? l.isin}</td><td className="p-1 text-right tabular-nums">{l.quantity}</td><td className="p-1 text-right tabular-nums">{l.close === null ? "manquant" : l.close.toFixed(2)}</td><td className="p-1">{fr(l.priceDate)}</td><td className="p-1 text-right tabular-nums">{l.value === null ? "—" : eur(l.value)}</td></tr>),
          <tr key={`${a}cash`} className="border-t border-border"><td className="p-1">{a.toUpperCase()}</td><td className="p-1">Espèces nettes reconstituées</td><td /><td /><td /><td className="p-1 text-right tabular-nums">{eur(b.cash[a])}</td></tr>,
          (() => { const ls = b.lines.filter(l => l.account === a); const miss = ls.filter(l => l.value === null); const sum = Math.round((b.cash[a] + ls.reduce((t, l) => t + (l.value ?? 0), 0)) * 100) / 100; const pt = series[a].at(-1)?.value ?? null;
            return <tr key={`${a}total`} className="border-t border-border font-semibold"><td className="p-1">{a.toUpperCase()}</td><td className="p-1" colSpan={4}>{miss.length ? `Valeur partielle, incomplète — cours manquant : ${miss.map(l => names.get(l.isin) ?? l.isin).join(", ")}. Le dernier point de la courbe reste vide.` : `Total = dernier point de la courbe (${pt === null ? "—" : eur(pt)})`}</td><td className="p-1 text-right tabular-nums">{miss.length ? `${eur(sum)} (partiel)` : eur(sum)}</td></tr>; })()])}</tbody></table></div>
      <p className="mt-1 text-xs text-muted-foreground">Une ligne absente ici n’est pas dans le grand livre ni dans les transactions ETF de ce navigateur ; des espèces très négatives signalent des achats sans le versement correspondant.</p>
    </details>; })()}

    {gains && <GainDetail accounts={[gains.pea, gains.cto]} date={gains.date} />}

    {data && <details className="text-sm"><summary className="cursor-pointer font-medium">Vérification des instruments ({data.checks.length})</summary>
      <div className="mt-2 overflow-x-auto"><table className="w-full text-left text-xs"><thead className="text-muted-foreground"><tr><th className="p-1">Instrument</th><th className="p-1">ISIN</th><th className="p-1">Ticker</th><th className="p-1">Place</th><th className="p-1">Devise</th><th className="p-1">Historique depuis</th><th className="p-1">Points</th><th className="p-1">État</th><th className="p-1">Historique enregistré</th></tr></thead>
        <tbody>{data.checks.map(c => { const i = instruments.find(x => x.key === c.key); return <tr key={c.key} className="border-t border-border"><td className="p-1">{i?.name}</td><td className="p-1 font-mono">{c.isin}</td><td className="p-1 font-mono">{c.symbol ?? "—"}</td><td className="p-1">{c.exchange ?? "—"}</td><td className="p-1">{c.currency ?? "—"}</td><td className="p-1">{fr(c.first)}</td><td className="p-1 tabular-nums">{c.points.length}</td><td className={`p-1 ${c.issues.length ? "text-warning" : ""}`}>{c.issues.length ? c.issues.join(" ") : "OK"}</td><td className="p-1"><Button size="sm" variant="ghost" disabled={loading} onClick={() => void load(false, c.key)} aria-label={`Recharger l’historique de ${i?.name ?? c.isin}`}>Recharger</Button></td></tr>; })}</tbody></table></div>
      <p className="mt-2 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">Les cours et taux déjà obtenus sont conservés dans ce navigateur, séparément de vos données financières et hors sauvegardes.<Button size="sm" variant="ghost" disabled={loading} onClick={() => void load(true, "all")}>Reconstruire tout l’historique enregistré</Button></p>
    </details>}

    <div className="flex flex-wrap items-center gap-3 border-t border-border pt-3 text-sm">
      {snaps ? <p className="text-muted-foreground">Instantanés quotidiens actifs depuis le {new Date(snaps.enabledAt).toLocaleDateString("fr-FR")} · {snaps.items.length} enregistré(s), un par jour d’ouverture de l’application, jamais quand elle est fermée, et seulement quand tous les cours du jour sont des clôtures définitives ; un jour ouvert trop tôt est rattrapé à une ouverture suivante. Un instantané enregistré n’est jamais modifié.</p>
        : <><Button size="sm" variant="outline" onClick={enableSnapshots}>Sauvegarder puis activer les instantanés quotidiens</Button><span className="text-xs text-muted-foreground">Télécharge d’abord une sauvegarde complète ; seuls les instantanés sont ensuite enregistrés, dans un emplacement séparé.</span></>}
    </div>
    {snaps && snaps.items.length > 0 && <details className="text-sm"><summary className="cursor-pointer font-medium">Détail des instantanés enregistrés ({snaps.items.length})</summary>
      <div className="mt-2 overflow-x-auto"><table className="w-full min-w-[720px] text-left text-xs"><thead className="text-muted-foreground"><tr><th className="p-1">Date</th><th className="p-1">Enregistré le</th><th className="p-1 text-right">PEA</th><th className="p-1 text-right">CTO</th><th className="p-1 text-right">Total</th><th className="p-1">Taux BCE repris</th></tr></thead>
        <tbody>{[...snaps.items].reverse().map(s => <tr key={s.date} className="border-t border-border align-top"><td className="p-1">{fr(s.date)}</td><td className="p-1">{new Date(s.at).toLocaleString("fr-FR", { timeZone: "Europe/Paris" })}</td><td className="p-1 text-right tabular-nums">{eur(s.pea)}</td><td className="p-1 text-right tabular-nums">{eur(s.cto)}</td><td className="p-1 text-right tabular-nums">{eur(s.total)}</td>
          <td className="p-1">{s.fx?.length ? s.fx.map(f => <span key={`${f.currency}${f.closeDate}`} className="block">{f.currency} : 1 € = {f.rate.toLocaleString("fr-FR", { maximumFractionDigits: 6 })} {f.currency}, publié le {fr(f.rateDate)} — dernier taux publié (aucun taux BCE à la date de clôture du {fr(f.closeDate)})</span>) : "—"}</td></tr>)}</tbody></table></div>
      <p className="mt-1 text-xs text-muted-foreground">« Taux BCE repris » : taux réellement utilisé quand la BCE n’en publie aucun à la date de clôture, avec sa date de publication. « — » : aucune reprise enregistrée ; cette mention n’existe que pour les instantanés enregistrés depuis sa mise en place, les précédents restent inchangés.</p>
    </details>}
    {caught.length > 0 && <p role="status" className="text-sm text-muted-foreground">Instantané{caught.length > 1 ? "s" : ""} du {caught.map(fr).join(", ")} rattrapé{caught.length > 1 ? "s" : ""} avec les clôtures définitives de {caught.length > 1 ? "chaque date" : "cette date"}, sans toucher aux instantanés existants.</p>}
    {snaps && series && plan && plan.blocked.length > 0 && <div role="status" aria-label="Instantanés en attente" className="space-y-2 rounded-md border border-border p-3 text-sm">
      {plan.blocked.map(b => <div key={b.date} className="space-y-1">
        <p className="font-medium">Instantané du {fr(b.date)} non enregistré : il attend des cours de clôture définitifs{b.date === snapDay ? "" : " de cette date"}.</p>
        <ul className="list-disc space-y-0.5 pl-5">{b.blockers.map(x => <li key={`${x.account}${x.name}`}>{x.account.toUpperCase()} · {x.name} : {x.reason}</li>)}</ul>
        {(["pea", "cto"] as const).filter(a => b.accounts[a]).map(a => <p key={a} className="text-xs text-muted-foreground">{a.toUpperCase()} : tous ses cours sont des clôtures définitives.</p>)}
      </div>)}
      <p className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">Aucune valeur n’est estimée ni reprise d’une autre séance. Un jour en attente est rattrapé à une prochaine ouverture, avec les clôtures de ce jour-là ; les instantanés déjà enregistrés ne sont jamais modifiés.
        <Button size="sm" variant="outline" disabled={loading} onClick={() => { setGuardTick(t => t + 1); void load(true); }}><RefreshCw className={loading ? "animate-spin" : ""} />Réessayer l’instantané</Button></p>
    </div>}
  </section>;
}

function Indicator({ label, method, pct, amount, accent, note }: { label: string; method: string; pct: number | null; amount: number | null; accent: string; note?: string | undefined }) {
  return <div className={`rounded-sm border-l-4 ${accent} bg-muted/40 px-2 py-1.5`}>
    <p className="text-xs"><span className="font-medium">{label}</span> <span className="text-muted-foreground">· {method}</span></p>
    <p className="flex flex-wrap items-baseline gap-x-3 tabular-nums">
      <span className={`text-base font-semibold ${tone(pct, 4)}`}>{pct === null ? "Indisponible" : signedPct(pct)}</span>
      <span className={tone(amount)}>{amount === null ? "Gain indisponible" : signedEur(amount)}</span>
    </p>
    {note && <p className="text-[11px] text-muted-foreground">{note}</p>}
  </div>;
}
