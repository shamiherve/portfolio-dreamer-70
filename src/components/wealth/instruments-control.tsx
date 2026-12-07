import { useMemo, useState } from "react";
import { Check, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { usePortfolio } from "@/lib/use-portfolio";
import { useWealth } from "@/lib/use-wealth";
import { useMarket } from "@/lib/use-market";
import { acceptPending, marketOf, setMarketOption } from "@/lib/market-merge";
import { kindLabel, quoteKind } from "@/lib/market";
import { holdingValue, categoriesOf, classCategory, classHasTarget, type Holding } from "@/lib/wealth";
import { eur } from "@/lib/rebalance";
import { field } from "./shared";
import { QuoteStatusPanel } from "./quote-status";
import { useFinancialRegistry } from "@/lib/use-financial-registry";
import { visibleAccounts, latestValuation, valuationSourceLabel } from "@/lib/financial-registry";
import { controlSheet, CONTROL_STATUS, type Identity } from "@/lib/instrument-control";
import { identityIssues } from "@/lib/business-guards";
import { Link } from "@tanstack/react-router";
import { useLocalRecord } from "@/lib/use-local-record";
import { LEDGER_KEY, emptyLedger, ledgerSchema } from "@/lib/ledger";
import { buildWealthSnapshot } from "@/lib/wealth-snapshot";
import { AccountValues } from "./account-values";

const ts = (s: string | null | undefined) => s ? new Date(s).toLocaleString("fr-FR", { timeZone: "Europe/Paris" }) : "—";
const META = { verified: "Vérifié", corrected: "Corrigé automatiquement", manual: "Vérification manuelle requise", none: "Aucune donnée de marché" } as const;
const QS = { ok: "À jour", stale: "Cours ancien", review: "Variation à confirmer", error: "Erreur — dernier cours conservé", manual: "Cours manuel", auto: "Cours automatique", none: "—" } as const;
const PROV = { yahoo: "Yahoo Finance", manual: "Saisie manuelle", none: "Aucune", euronext: "Euronext" } as const;
const ident = (o: Identity) => `${o.name} · ${o.isin || "ISIN —"} · ${o.ticker || "ticker —"} · ${o.exchange || "place —"} · ${o.currency}`;
const day = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString("fr-FR", { timeZone: "UTC" });
const SHEET_TONE = { verified: "text-success", review: "text-warning", manual: "text-warning", unavailable: "text-muted-foreground" } as const;
const tone = (s: string) => s === "verified" || s === "ok" || s === "auto" ? "text-success" : s === "corrected" || s === "stale" || s === "review" || s === "manual" ? "text-warning" : s === "error" ? "text-destructive" : "text-muted-foreground";

interface Row { id: string; name: string; isin: string; ticker: string; exchange: string; account: string; currency: string; price: number | null; value: number | null; provider: string; updated: string | null; meta: keyof typeof META; quote: keyof typeof QS; h?: Holding }

export function InstrumentsControl() {
  const { portfolio, hydrated } = usePortfolio();
  const { wealth, hydrated: wh, error, commit } = useWealth();
  const { registry, ready: rr, error: re } = useFinancialRegistry();
  const ledger = useLocalRecord(LEDGER_KEY, emptyLedger, raw => ledgerSchema.parse(raw), "Grand livre illisible.");
  const market = useMarket(wealth, wh && !error, commit);
  const snapshot = useMemo(() => buildWealthSnapshot(portfolio, wealth, registry, ledger.value, new Date().toISOString().slice(0, 10)), [portfolio, wealth, registry, ledger.value]);
  const [filters, setFilters] = useState({ account: "", exchange: "", provider: "", status: "" });
  const [sort, setSort] = useState<keyof Row>("name");
  const [symbolDraft, setSymbolDraft] = useState<Record<string, string>>({});
  const accName = (id: string) => visibleAccounts(registry, wealth).find(a => a.id === id)?.name ?? wealth.accounts.find(a => a.id === id)?.name ?? id;
  const rows: Row[] = useMemo(() => [
    ...portfolio.positions.map(p => ({ id: `etf:${p.id}`, name: p.name, isin: p.isin, ticker: "", exchange: "Euronext Paris", account: accName("pea"), currency: "EUR", price: p.price, value: snapshot.lines.find(l => l.id === `etf:${p.id}`)?.value ?? (p.quantity > 0 && p.price === null ? null : 0), provider: p.priceSource === "euronext" ? PROV.euronext : PROV.manual, updated: p.quoteUpdatedAt ?? p.priceDate, meta: "verified" as const, quote: (p.priceSource === "euronext" ? "ok" : "manual") as Row["quote"] })),
    // Same rule as Gestion: an envelope placeholder (outside PEA/CTO) with no value is a target slot, not a held instrument.
    ...wealth.holdings.filter(h => h.accountId === "pea" || h.accountId === "cto" || holdingValue(h) > 0).map(h => { const m = marketOf(h); const line = snapshot.lines.find(l => l.id === `w:${h.id}`); return { id: h.id, name: h.name, isin: h.isin, ticker: h.ticker, exchange: h.exchange, account: accName(h.accountId), currency: h.currency, price: h.kind === "value" ? null : h.price, value: line?.value ?? null, provider: h.kind === "value" ? PROV.manual : m.priceMode === "manual" ? PROV.manual : PROV[m.provider], updated: m.quote?.timestamp ?? h.priceDate, meta: m.status, quote: m.quoteStatus, h }; }),
    ...registry.instruments.filter(i => !i.legacyRef).map(i => { const v = latestValuation(registry, i.id, new Date().toISOString().slice(0, 10)); const line = snapshot.lines.find(l => l.id === i.id); return { id: i.id, name: i.name, isin: i.isin, ticker: v?.quote?.symbol ?? i.ticker, exchange: v?.quote?.exchange ?? i.exchange, account: accName(i.accountId), currency: i.currency, price: v?.quote?.price ?? null, value: line?.value ?? null, provider: v ? valuationSourceLabel(v) : line?.date ? "Valorisation manuelle" : PROV.none, updated: v?.origin === "quote" ? v.quote?.fetchedAt ?? v.at : line?.date ?? null, meta: (v?.origin === "quote" ? "verified" : "manual") as Row["meta"], quote: (v?.origin === "quote" ? "auto" : v || line?.date ? "manual" : "none") as Row["quote"] }; }),
  ], [portfolio, wealth, registry, ledger.value, snapshot]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!hydrated || !wh || !rr || !ledger.ready) return <p className="p-8">Chargement des données locales…</p>;
  const shown = rows.filter(r => (!filters.account || r.account === filters.account) && (!filters.exchange || r.exchange === filters.exchange) && (!filters.provider || r.provider === filters.provider) && (!filters.status || META[r.meta] === filters.status || QS[r.quote] === filters.status))
    .sort((a, b) => String(a[sort] ?? "").localeCompare(String(b[sort] ?? ""), "fr", { numeric: true }));
  const opts = (k: keyof Row) => [...new Set(rows.map(r => String(r[k])).filter(Boolean))];
  const save = (f: Parameters<typeof commit>[0]) => { try { commit(f); } catch { /* read-only */ } };
  const head: [keyof Row, string][] = [["name", "Instrument"], ["isin", "ISIN"], ["ticker", "Ticker"], ["exchange", "Place"], ["account", "Compte"], ["currency", "Devise"], ["price", "Dernier cours"], ["value", "Valeur €"], ["provider", "Source"], ["updated", "Mise à jour"], ["quote", "Statut cours"]];
  return <main className="mx-auto max-w-7xl space-y-6 px-4 py-8 sm:px-6">
    <header><p className="text-xs uppercase tracking-wide text-muted-foreground">Données de marché</p><h1 className="text-2xl font-semibold">Contrôle des instruments</h1>
      <p className="mt-1 max-w-3xl text-sm text-muted-foreground">L’ISIN est l’identifiant principal. Une correction n’est appliquée que si la cotation est certaine ; sinon la ligne est signalée et aucun cours n’est appliqué. Les quantités et l’historique ne sont jamais modifiés.</p></header>
    {(error || re) && <p role="alert" className="text-sm text-destructive">{error ?? re}</p>}
    {identityIssues(portfolio, wealth, registry).map(i => <p role="alert" className="text-sm text-warning" key={i}>Identité dupliquée à vérifier : {i}. Aucune fusion appliquée.</p>)}
    <QuoteStatusPanel portfolio={portfolio} wealth={wealth} onRefresh={() => void market.refresh()} busy={market.busy !== null} message={market.message} />
    {!(error || re || ledger.error) && <AccountValues snapshot={snapshot} />}

    <section className="space-y-3"><h2 className="text-lg font-semibold">Instruments et cours</h2>
      <div className="grid gap-2 sm:grid-cols-4">
        {([["account", "Compte", opts("account")], ["exchange", "Place", opts("exchange")], ["provider", "Source", opts("provider")], ["status", "Statut", [...Object.values(META), ...Object.values(QS).filter(x => x !== "—")]]] as const).map(([k, l, o]) =>
          <label key={k} className="text-xs text-muted-foreground">{l}<select aria-label={`Filtrer par ${l}`} className={field} value={filters[k]} onChange={e => setFilters(f => ({ ...f, [k]: e.target.value }))}><option value="">Tous</option>{o.map(x => <option key={x}>{x}</option>)}</select></label>)}
      </div>
      <div className="overflow-x-auto"><table className="w-full min-w-[1100px] text-sm">
        <thead className="text-left text-xs text-muted-foreground"><tr className="border-b border-border">{head.map(([k, l]) => <th key={k} className={`px-2 py-2 font-medium ${k === "price" || k === "value" ? "num" : ""}`}><button className="hover:underline" onClick={() => setSort(k)}>{l}{sort === k ? " ↓" : ""}</button></th>)}<th /></tr></thead>
        <tbody>{shown.map(r => <tr key={r.id} className="border-b border-border/60">
          <td className="px-2 py-2">{r.name}</td><td className="px-2 py-2 font-mono text-xs">{r.isin || "—"}</td><td className="px-2 py-2 font-mono text-xs">{r.ticker || "—"}</td>
          <td className="px-2 py-2">{r.exchange || "—"}</td><td className="px-2 py-2">{r.account}</td><td className="px-2 py-2">{r.h?.kind === "value" ? "EUR" : r.currency}</td>
          <td className="num px-2 py-2 font-mono">{r.price !== null ? `${r.price.toLocaleString("fr-FR", { maximumFractionDigits: 4 })} ${r.currency}` : "—"}</td>
          <td className="num px-2 py-2 font-mono">{r.value === null ? "Non renseignée / indisponible" : eur(r.value)}</td><td className="px-2 py-2">{r.provider}</td><td className="px-2 py-2 text-xs">{ts(r.updated)}</td>
          <td className={`px-2 py-2 text-xs ${tone(r.quote)}`}>{QS[r.quote]}</td>
          <td className="px-2 py-2">{r.h && r.h.kind === "quantity" && <Button size="icon" variant="ghost" aria-label={`Actualiser ${r.name}`} disabled={market.busy !== null} onClick={() => void market.refresh([r.id])}><RefreshCw className={market.busy === r.h.id ? "animate-spin" : ""} /></Button>}</td>
        </tr>)}</tbody>
      </table></div>
      <p className="text-xs text-muted-foreground">Valeur en euros = quantité × cours en devise locale × taux de change vers l’euro (BCE ; 1 pour l’euro). Les ETF restent gérés par le flux Euronext du Portefeuille ETF.</p>
    </section>

    <section className="space-y-3"><h2 className="text-lg font-semibold">Rapport de contrôle</h2>
      {wealth.holdings.map(h => { const m = marketOf(h); const v = m.verified; const k = m.quote ? quoteKind(m.quote.timestamp, new Date()) : null; return <article key={h.id} className="space-y-2 rounded-lg border border-border bg-surface p-4 text-sm" aria-label={`Contrôle ${h.name}`}>
        <div className="flex flex-wrap items-center justify-between gap-2"><h3 className="font-medium">{h.name}</h3><span className={`text-xs font-medium ${tone(m.status)}`}>{META[m.status]}</span></div>
        <div className="grid gap-3 md:grid-cols-2">
          <div><p className="text-xs text-muted-foreground">Données saisies à l’origine</p><p className="font-mono text-xs">{m.original.name} · {m.original.isin || "ISIN —"} · {m.original.ticker || "ticker —"} · {m.original.exchange || "place —"} · {m.original.currency}</p></div>
          <div><p className="text-xs text-muted-foreground">Données vérifiées</p><p className="font-mono text-xs">{v ? `${v.name} · ${v.isin || "ISIN —"} · ${v.ticker} · ${v.exchange} · ${v.currency}` : "—"}</p></div>
          <div><p className="text-xs text-muted-foreground">Source et symbole</p><p>{h.kind === "value" ? "Valorisation manuelle (fonds en euros)" : `${PROV[m.provider]}${m.symbol ? ` · ${m.symbol}` : ""}`}</p></div>
          <div><p className="text-xs text-muted-foreground">Dernière cotation valide</p><p>{m.quote ? `${m.quote.price.toLocaleString("fr-FR", { maximumFractionDigits: 4 })} ${m.quote.currency} · ${ts(m.quote.timestamp)} (${k ? kindLabel[k] : "—"}) · récupéré ${ts(m.quote.retrievedAt)}` : "—"}{m.quote?.source && ` · ${PROV[m.quote.source.provider]} · ${m.quote.source.symbol} · ${m.quote.source.exchange}${m.quote.source.fallback ? " (secours)" : ""}`}{m.fx && m.fx.source === "BCE" && ` · taux ${m.fx.rate.toFixed(6)} €/${m.quote?.currency} du ${new Date(m.fx.date).toLocaleDateString("fr-FR")}`}</p></div>
        </div>
        {m.audit.length > 0 && <div><p className="text-xs text-muted-foreground">Corrections</p><ul className="list-disc pl-5 text-xs">{m.audit.map((c, i) => <li key={i}>{ts(c.at)} — {c.field} : « {c.from || "vide"} » → « {c.to} » ({c.reason})</li>)}</ul></div>}
        {m.issues.length > 0 && <ul className="list-disc pl-5 text-xs text-warning">{m.issues.map(i => <li key={i}>{i}</li>)}</ul>}
        {m.lastError && <p className="text-xs text-destructive">{m.lastError}</p>}
        {m.pending && <div className="flex flex-wrap items-center gap-2 rounded-md bg-warning/10 p-2 text-xs"><span>Nouveau cours en attente : {m.pending.price} {m.pending.currency}{m.pending.source && ` · ${m.pending.source.symbol} · ${m.pending.source.exchange}`} — {m.pending.reason}</span><Button size="sm" variant="outline" onClick={() => save(w => acceptPending(w, h.id, new Date().toISOString()))}><Check />Accepter ce cours</Button></div>}
        {h.kind === "quantity" && <div className="flex flex-wrap items-end gap-2">
          <label className="text-xs text-muted-foreground">Symbole fournisseur (Yahoo)<input aria-label={`Symbole ${h.name}`} className={`${field} w-40 font-mono`} placeholder={m.symbol ?? "ex. PPFB.DE"} value={symbolDraft[h.id] ?? m.userSymbol ?? ""} onChange={e => setSymbolDraft(s => ({ ...s, [h.id]: e.target.value.trim() }))} list={`cand-${h.id}`} /></label>
          <datalist id={`cand-${h.id}`}>{m.candidates.map(c => <option key={c.symbol} value={c.symbol}>{c.exchange} {c.name}</option>)}</datalist>
          <Button size="sm" variant="outline" onClick={() => { const s = symbolDraft[h.id]?.toUpperCase() || null; save(w => setMarketOption(w, h.id, { userSymbol: s })); void market.refresh([h.id], { [h.id]: s }); }}>Confirmer le symbole</Button>
          <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={m.priceMode === "manual"} onChange={e => save(w => setMarketOption(w, h.id, { priceMode: e.target.checked ? "manual" : "auto" }))} />Cours manuel (les cours automatiques sont affichés mais jamais appliqués)</label>
        </div>}
      </article>; })}
      {registry.instruments.filter(i => !i.legacyRef).map(i => { const c = controlSheet(registry, i, new Date().toISOString().slice(0, 10)); const item = "text-xs text-muted-foreground"; return <article key={i.id} className="space-y-2 rounded-lg border border-border bg-surface p-4 text-sm" aria-label={`Contrôle ${c.name}`}>
        <div className="flex flex-wrap items-center justify-between gap-2"><h3 className="font-medium">{c.name}{!c.active && <span className="ml-2 text-xs font-normal text-muted-foreground">(désactivé)</span>}</h3><span className={`text-xs font-medium ${SHEET_TONE[c.status]}`}>{CONTROL_STATUS[c.status]}</span></div>
        <p className="text-xs text-muted-foreground">{c.statusNote}</p>
        <p className="text-xs">Classement : {(() => { const cls = wealth.classes.find(k => k.id === i.classId); if (!cls) return "Non classé"; const cat = categoriesOf(wealth).find(g => g.id === classCategory(cls)); return `${cat ? `${cat.name} › ` : ""}${cls.name}${cls.active === false ? " (classe désactivée)" : ""} — ${classHasTarget(cls) ? `objectif ${cls.target} %` : "objectif non défini"}`; })()}</p>
        <div className="grid gap-3 md:grid-cols-2">
          <div><p className={item}>Données saisies à l’origine</p><p className="font-mono text-xs">{c.original ? `${ident(c.original)} — créé le ${ts(c.originalAt)}` : "Non enregistrées (fiche créée avant le journal des modifications)"}</p><p className="font-mono text-xs text-muted-foreground">Fiche actuelle : {ident(c.current)}</p></div>
          <div><p className={item}>Données vérifiées</p><p className="font-mono text-xs">{c.verified ? `${c.verified.isin || "ISIN —"} · ${c.verified.symbol || "symbole —"} · ${c.verified.exchange || "place —"} · ${c.verified.currency}` : "Aucune vérification de marché enregistrée"}</p></div>
          <div><p className={item}>Source et symbole fournisseur</p><p>{c.source}{c.symbol ? ` · ${c.symbol}` : ""}</p></div>
          <div><p className={item}>Dernière cotation valide</p><p>{c.quote ? `${c.quote.price.toLocaleString("fr-FR", { maximumFractionDigits: 4 })} ${c.quote.currency} · ${c.quote.marketAt ? `marché ${ts(c.quote.marketAt)}` : `séance du ${day(c.quote.date)} (heure de marché non enregistrée)`}` : "Aucune cotation enregistrée"}</p></div>
          <div><p className={item}>Récupération</p><p>{c.fetchedAt ? ts(c.fetchedAt) : c.quote ? `Heure de récupération non enregistrée — valorisation inscrite le ${ts(c.recordedAt)}` : c.recordedAt ? `Saisie le ${ts(c.recordedAt)}` : "—"}</p></div>
          <div><p className={item}>Change</p><p>{c.fx ? `${c.fx.rate.toLocaleString("fr-FR", { minimumFractionDigits: 6, maximumFractionDigits: 6 })} € pour 1 ${c.fx.currency} · BCE du ${day(c.fx.date)}` : c.quote ? "Non applicable (cotation en euros)" : "Non applicable"}</p></div>
          <div><p className={item}>État de la valorisation</p><p>{c.valuation === "auto" ? "Automatique" : c.valuation === "manual" ? "Manuelle" : "Aucune valorisation enregistrée"}{c.value !== null && c.valueDate ? ` · ${eur(c.value)} au ${day(c.valueDate)}` : ""} · fiche en mode {i.mode === "auto" ? "automatique" : "manuel"}</p></div>
        </div>
        <div><p className={item}>Corrections</p>{c.corrections.length ? <ul className="list-disc pl-5 text-xs">{c.corrections.map((x, n) => <li key={n}>{ts(x.at)} — {x.label}{x.changes.length > 0 && " : "}{x.changes.map(ch => `${ch.field} « ${ch.from} » → « ${ch.to} »`).join(" ; ")}</li>)}</ul> : <p className="text-xs">Aucune correction enregistrée</p>}</div>
        <Button asChild variant="link" size="sm" className="h-auto p-0"><Link to="/gestion" search={{ instrument: i.id }}>Ouvrir la fiche dans Gestion</Link></Button>
      </article>; })}
      <Button asChild variant="link" className="p-0"><Link to="/gestion">Gérer les nouveaux instruments et leurs valorisations</Link></Button>
      <p className="text-xs text-muted-foreground">Pour corriger la place de cotation, l’ISIN ou la devise d’une ligne, utilisez « Modifier » dans Positions individuelles puis actualisez.</p>
    </section>
  </main>;
}
