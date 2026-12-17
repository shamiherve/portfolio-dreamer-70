import { useMemo } from "react";
import { Link } from "@tanstack/react-router";
import { RefreshCw, AlertTriangle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { usePortfolio } from "@/lib/use-portfolio";
import { useQuotes } from "@/lib/use-quotes";
import { useWealth } from "@/lib/use-wealth";
import { useMarket } from "@/lib/use-market";
import { QuoteStatusPanel } from "./quote-status";
import { RegistryQuoteReview, useRegistryQuotes } from "./registry-quote-refresh";
import { WealthEvolution } from "./wealth-evolution";
import { AdditionalFinancial } from "./additional-financial";
import { FinancialHistory } from "./financial-history";
import { ContributionSimulator } from "./contribution-simulator";
import { UNINVESTED_CLASS } from "@/lib/financial-registry";
import { buildWealthSnapshot } from "@/lib/wealth-snapshot";
import { peaPositions } from "@/lib/pea-pocket";
import { useFinancialRegistry } from "@/lib/use-financial-registry";
import { useLocalRecord } from "@/lib/use-local-record";
import { LEDGER_KEY, emptyLedger, ledgerSchema } from "@/lib/ledger";
import { recommendations } from "@/lib/wealth";
import { scoreLabel } from "@/lib/whole-unit";
import { eur } from "@/lib/rebalance";
import { envelopeSplit, type AccountSplit } from "@/lib/account-split";
import { AllocationTable, Donut, fmtPct, fmtPp, sevClass } from "./shared";

const ts = (s: string | null | undefined) => s ? new Date(s).toLocaleString("fr-FR", { timeZone: "Europe/Paris" }) : "—";
// Same wording as « Patrimoine total »; amounts come straight from the shared snapshot.
const splitText = (x: AccountSplit | null) => x ? `Investi ${eur(x.invested)}${x.investedComplete ? "" : " connus"} · liquidités ${x.cash === null ? "indisponibles" : eur(x.cash)}` : null;
const scoreText = (s: number | null) => s === null ? "—" : `${Math.round(s)} / 100`;

export function WealthDashboard() {
  const { portfolio, hydrated, error, commit } = usePortfolio();
  const { wealth, hydrated: wh, error: we, commit: wcommit } = useWealth();
  const market = useMarket(wealth, wh && !we, wcommit);
  const quotes = useQuotes(hydrated, Boolean(error), commit);
  const fin = useFinancialRegistry();
  const ledger = useLocalRecord(LEDGER_KEY, emptyLedger, raw => ledgerSchema.parse(raw), "Grand livre illisible.");
  // One handler for both « Actualiser tous les cours » controls: original positions as before, plus a confirmed proposal for instruments created in Gestion.
  const regQuotes = useRegistryQuotes({ portfolio, wealth, ready: hydrated && wh && fin.ready && !error && !we && !fin.error, setRegistry: fin.setRegistry });
  const refreshing = market.busy !== null || quotes.loading || regQuotes.busy;
  const refreshAll = () => { void quotes.refresh(); void market.refresh(); void regQuotes.request(); };
  const rawWealth = wealth;
  // Real allocation: supports of linked accounts (e.g. Linxea → AV) count once, in memory only; saved data and targets are untouched.
  const snapshot = useMemo(() => buildWealthSnapshot(portfolio, rawWealth, fin.registry, ledger.value, new Date().toISOString().slice(0, 10)), [portfolio, rawWealth, fin.registry, ledger.value]);
  const realWealth = snapshot.scoreWealth;
  const a = snapshot.allocation;
  const frozen = snapshot.scoreAnalysis;
  // PEA pocket handed to the unchanged whole-unit engine: reference ETF plus weighted PEA ETF from Gestion.
  const pea = useMemo(() => peaPositions(portfolio, fin.registry, ledger.value.events, new Date().toISOString().slice(0, 10)), [portfolio, fin.registry, ledger.value.events]);
  const planContext = useMemo(() => ({ portfolio, wealth: realWealth, registry: fin.registry, events: ledger.value.events, date: new Date().toISOString().slice(0, 10), pea }), [portfolio, realWealth, fin.registry, ledger.value.events, pea]);
  if (!hydrated || !wh || !fin.ready || !ledger.ready) return <p className="p-8">Chargement des données locales…</p>;
  const name = (id: string, list: { id: string; name: string }[]) => list.find(x => x.id === id)?.name ?? id;
  const causes = [...frozen.classRows, ...frozen.accountRows].filter(r => r.status !== "balanced").sort((x, y) => Math.abs(y.diffPp) - Math.abs(x.diffPp)).slice(0, 3);
  const under = frozen.classRows.filter(r => r.status === "under").sort((x, y) => x.diffEur - y.diffEur);
  const over = frozen.classRows.filter(r => r.status === "over").sort((x, y) => y.diffPp - x.diffPp);
  const underAcc = frozen.accountRows.filter(r => r.status === "under").sort((x, y) => x.diffEur - y.diffEur);
  const all = [...frozen.classRows, ...frozen.accountRows];
  const maxEur = all.length ? all.reduce((m, r) => Math.abs(r.diffEur) > Math.abs(m.diffEur) ? r : m) : null;
  const maxPp = all.length ? all.reduce((m, r) => Math.abs(r.diffPp) > Math.abs(m.diffPp) ? r : m) : null;
  const overall = a.total > 0 ? a.classRows.reduce((s, r) => s + Math.abs(r.diffPp), 0) / 2 : 0;
  const cov = snapshot.coverage;
  const gapRows = [...a.classRows].sort((x, y) => Math.abs(y.diffPp) - Math.abs(x.diffPp));
  return <main className="mx-auto max-w-7xl space-y-6 px-4 py-8 sm:px-6">
    <header className="flex flex-wrap items-end justify-between gap-2">
      <div><p className="text-xs uppercase tracking-wide text-muted-foreground">Vue globale</p><h1 className="text-2xl font-semibold">Dashboard Patrimonial</h1></div>
      <div className="flex flex-wrap items-center gap-2"><p className="text-xs text-muted-foreground">Dernière valorisation : {a.lastDate ? new Date(a.lastDate).toLocaleDateString("fr-FR") : "—"}</p><Button size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={refreshAll} disabled={refreshing}><RefreshCw className={refreshing ? "animate-spin" : ""} />Actualiser tous les cours</Button></div>
    </header>
    {(error || we || fin.error || ledger.error) && <p role="alert" className="text-sm text-destructive">{error ?? we ?? fin.error ?? ledger.error}</p>}
    <RegistryQuoteReview state={regQuotes} wealth={wealth} />
    {a.issues.length > 0 && <div role="alert" className="rounded-md border border-warning/50 bg-warning/10 p-3 text-sm"><p className="flex items-center gap-2 font-medium"><AlertTriangle className="size-4" />Cibles incohérentes — résultats à interpréter avec prudence</p><ul className="ml-6 list-disc">{a.issues.map(i => <li key={i}>{i}</li>)}</ul><Link to="/allocation" className="underline">Consulter les cibles figées</Link></div>}

    <section aria-label="Synthèse" className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
      <div className="rounded-lg border border-primary/40 bg-surface p-4 sm:col-span-2"><p className="text-xs text-muted-foreground">Patrimoine total</p><p className="mt-1 font-mono text-3xl font-semibold">{snapshot.total === null ? "Indisponible" : eur(snapshot.total)}</p><p className="text-xs text-muted-foreground">Investi {eur(a.total - snapshot.cash)} · liquidités {eur(snapshot.cash)}</p></div>
      <div className="rounded-lg border border-border bg-surface p-4 sm:col-span-2"><p className="text-xs text-muted-foreground">Score d’équilibre global — patrimoine complet</p><p className="mt-1 font-mono text-2xl">{scoreText(a.score)} <span className="text-sm font-sans text-muted-foreground">{a.score === null ? "Portefeuille vide" : scoreLabel(a.score)}</span></p>
        <p className="text-xs text-muted-foreground">Classes {scoreText(a.classScore)} · Comptes {scoreText(a.accountScore)} · écart global {overall.toFixed(1)} pp</p>
        {cov.reliable ? <p className="text-xs text-muted-foreground">Tous les actifs ({eur(cov.total)}) sont comparés à un objectif.</p>
          : <p role="alert" className="text-xs font-medium text-warning"><AlertTriangle className="mr-1 inline size-3.5" />Score partiellement fiable : {cov.count} anomalie{cov.count > 1 ? "s" : ""}, {eur(cov.anomalyValue)} sans objectif complet · périmètre couvert {eur(cov.covered)} sur {eur(cov.total)}{cov.coveredPct === null ? "" : ` (${fmtPct(cov.coveredPct)})`}.</p>}
        <p className="text-xs text-muted-foreground">Référence historique : {scoreText(frozen.score)} sur le périmètre initial de {eur(frozen.total)}.</p>
        <details className="mt-1 text-xs"><summary className="cursor-pointer font-medium">Comment ce score est-il calculé ?</summary><p className="mt-1 text-muted-foreground">Formule inchangée : pour les classes d’actifs puis pour les comptes, 100 − ½ Σ |écart à l’objectif| ; le score est la moyenne des deux. Il porte désormais sur tout le patrimoine ({eur(a.total)}) : tous les comptes et instruments, y compris ceux créés dans Gestion et les liquidités, qui comptent dans le total et dans leur compte sans classe ni objectif. Un actif sans objectif complet reste compté ; il est signalé dans « Fiabilité du score » et aucun objectif n’est inventé. La référence historique conserve son périmètre initial ({eur(frozen.total)}) ; elle n’est ni recalculée ni remplacée, et sert toujours aux recommandations et au simulateur d’apport.</p></details></div>
      {a.accountRows.map(r => <Stat key={r.id} label={r.name} value={snapshot.total === null ? `${eur(r.value)} connus` : eur(r.value)} split={splitText(envelopeSplit(snapshot, r.id))} hint={`${fmtPct(r.actual)} actuel · ${r.noTarget ? "objectif non défini" : `objectif ${fmtPct(r.target)}`}`} />)}
    </section>

    <WealthEvolution portfolio={portfolio} wealth={wealth} />

    <section className="grid gap-4 lg:grid-cols-2">
      <div className="space-y-2"><h2 className="text-lg font-semibold">Allocation actuelle</h2>
        <div className="grid gap-3 sm:grid-cols-2">
          <Donut title="Par classe" data={[...a.classRows.map(r => ({ name: r.name, value: r.value, pct: r.actual })), { name: "Liquidités non investies", value: snapshot.cash, pct: a.total > 0 ? snapshot.cash / a.total * 100 : 0 }]} />
          <Donut title="Par compte" data={a.accountRows.map(r => ({ name: r.name, value: r.value, pct: r.actual }))} />
        </div>
      </div>
      <div className="space-y-2"><div className="flex items-center justify-between"><h2 className="text-lg font-semibold">Écart aux objectifs</h2><Link to="/allocation" className="text-sm underline">Voir les objectifs</Link></div>
        <ul className="grid grid-cols-[minmax(0,1fr)_auto_auto] divide-y divide-border rounded-lg border border-border bg-surface text-sm">{gapRows.map(r => <li key={r.id} className="col-span-3 grid grid-cols-subgrid items-center gap-x-3 px-3 py-2"><span className="min-w-0 break-words">{r.name}</span>{" "}{r.noTarget ? <span className="col-span-2 text-right text-xs text-muted-foreground">Objectif non défini</span> : <><span className={`num font-mono font-medium ${sevClass[r.severity]}`}>{fmtPp(r.diffPp)}</span>{" "}<span className={`whitespace-nowrap text-xs font-medium ${sevClass[r.severity]}`}><span aria-hidden>{gapIcon(r.status)} </span>{gapLabel[r.status]}</span></>}</li>)}</ul>
        <p className="text-sm text-muted-foreground">{under[0] ? `Rééquilibrage prioritaire par apport : ${under[0].name} (${eur(Math.abs(under[0].diffEur))} sous l’objectif).` : "Aucune classe en dessous de son objectif."}</p>
      </div>
    </section>

    <div className="space-y-2">
      <Fold title={`Fiabilité du score${cov.count ? ` (${cov.count} anomalie${cov.count > 1 ? "s" : ""})` : ""}`}>
        <div className="grid gap-3 text-sm sm:grid-cols-2 lg:grid-cols-4">
          <Mini label="Score calculé" v={scoreText(a.score)} /><Mini label="Périmètre couvert par des objectifs" v={`${eur(cov.covered)} sur ${eur(cov.total)}`} />
          <Mini label="Valeur concernée par des anomalies" v={eur(cov.anomalyValue)} /><Mini label="Nombre d’anomalies" v={String(cov.count)} />
        </div>
        {cov.count === 0 ? <p className="text-sm text-muted-foreground">Aucune anomalie : chaque actif a une classe et un compte dotés d’un objectif.</p>
          : <div className="overflow-x-auto"><table className="w-full min-w-[820px] text-left text-sm" aria-label="Anomalies du score"><thead className="text-xs text-muted-foreground"><tr className="border-b border-border">{["Compte", "Instrument ou classe", "Valeur", "Problème", "Correction nécessaire"].map((h, i) => <th key={h} className={`px-2 py-2 font-medium ${i === 2 ? "num" : ""}`}>{h}</th>)}</tr></thead>
            <tbody>{cov.anomalies.map(x => <tr key={x.id} className="border-b border-border/60 align-top"><td className="px-2 py-2">{x.accountName}</td><td className="px-2 py-2">{x.subject}</td><td className="num px-2 py-2 font-mono">{eur(x.value)}</td><td className="px-2 py-2"><span className="font-medium text-warning">{x.label}</span> — {x.problem}</td><td className="px-2 py-2">{x.fix}</td></tr>)}</tbody></table></div>}
        <p className="text-xs text-muted-foreground">Aucun actif n’est retiré du patrimoine ni du score pour une configuration incomplète, et aucun objectif n’est créé automatiquement. Un compte ou une classe vide ne produit aucune anomalie.</p>
      </Fold>
      <Fold title="Détail complet des objectifs et des écarts">
        <div className="grid gap-4 sm:grid-cols-2"><Donut title="Objectif par classe" data={a.classRows.map(r => ({ name: r.name, value: r.targetValue, pct: r.target }))} /><Donut title="Objectif par compte" data={a.accountRows.map(r => ({ name: r.name, value: r.targetValue, pct: r.target }))} /></div>
        {a.parents.map(p => <p key={p.id} className="text-sm"><strong>{p.name}</strong> (grande catégorie, non additionnée) : cible {p.noTarget ? "non définie" : fmtPct(p.target)} · actuel {fmtPct(p.actual)} · {eur(p.value)} = {p.children.map(c => name(c, wealth.classes)).join(" + ")}</p>)}
        <h3 className="font-medium">Cible vs actuel — classes d’actifs</h3>
        <AllocationTable label="Classe d’actifs" rows={a.classRows}>{r => { const c = wealth.classes.find(x => x.id === r.id); return c?.parent ? <span className="pl-4 before:mr-1 before:content-['↳']">{r.name}{c.active === false && " (désactivée)"}</span> : r.name; }}</AllocationTable>
        {a.lines.filter(l => l.classId === UNINVESTED_CLASS).map(l => <p key={l.id} className="text-sm">{l.name} : <span className="font-mono">{eur(l.value)}</span> ({fmtPct(a.total > 0 ? l.value / a.total * 100 : 0)} du total) — sans classe d’actifs cible ; comptées dans le total et dans leur compte, pas dans les classes.</p>)}
        <h3 className="font-medium">Cible vs actuel — comptes</h3><AllocationTable label="Compte" rows={a.accountRows} />
      </Fold>
      <Fold title="Recommandations détaillées de rééquilibrage">
        {causes.length > 0 && <p className="text-sm text-muted-foreground">Principales causes d’écart : {causes.map(c => `${c.name} (${fmtPp(c.diffPp)})`).join(" ; ")}.</p>}
        <div className="grid gap-3 text-sm sm:grid-cols-2 lg:grid-cols-5">
          <Mini label="Classe la plus sous-pondérée" v={under[0] ? `${under[0].name} (${eur(under[0].diffEur)})` : "Aucune"} />
          <Mini label="Classe la plus surpondérée" v={over[0] ? `${over[0].name} (${fmtPp(over[0].diffPp)})` : "Aucune"} />
          <Mini label="Compte le plus sous-pondéré" v={underAcc[0] ? `${underAcc[0].name} (${eur(underAcc[0].diffEur)})` : "Aucun"} />
          <Mini label="Plus grand écart en €" v={maxEur && a.total > 0 ? `${maxEur.name} (${eur(maxEur.diffEur)})` : "—"} />
          <Mini label="Plus grand écart en pp" v={maxPp && a.total > 0 ? `${maxPp.name} (${fmtPp(maxPp.diffPp)})` : "—"} />
        </div>
        <ul className="list-disc space-y-1 pl-5 text-sm">{recommendations(frozen).map(r => <li key={r}>{r}</li>)}</ul>
        <p className="text-xs text-muted-foreground">Informations uniquement : aucune vente n’est jamais recommandée et aucun ordre n’est passé.</p>
      </Fold>
      <Fold title="Simulateur d’apport">
        <ContributionSimulator context={planContext} wealth={wealth} />
      </Fold>
      <Fold title="Détail des comptes, supports et liquidités"><AdditionalFinancial wealth={wealth} showHistory={false} /></Fold>
      <Fold title="Évolution des comptes ajoutés"><FinancialHistory registry={fin.registry} wealth={wealth} events={ledger.value.events} /></Fold>
      <Fold title={`Qualité des données et cours manquants${snapshot.issues.length ? ` (${snapshot.issues.length} alerte${snapshot.issues.length > 1 ? "s" : ""})` : ""}`}>
        {snapshot.issues.map(issue => <p key={issue} role="alert" className="text-sm text-warning">{issue}</p>)}
        <QuoteStatusPanel portfolio={portfolio} wealth={wealth} busy={refreshing} message={[market.message, quotes.status, regQuotes.review ? "Instruments ajoutés dans Gestion : cotations proposées en haut de page, à confirmer." : ""].filter(Boolean).join(" ")} onRefresh={refreshAll} />
      </Fold>
      <Fold title="Informations techniques et dernières actualisations">
        <p className="text-sm">Dernière valorisation : {a.lastDate ? new Date(a.lastDate).toLocaleDateString("fr-FR") : "—"} · Cours ETF vérifiés : {ts(portfolio.quotesCheckedAt)}</p>
        <Button size="sm" variant="outline" onClick={() => void quotes.refresh()} disabled={quotes.loading}><RefreshCw className={quotes.loading ? "animate-spin" : ""} />Actualiser les cours ETF</Button>{quotes.status && <p className="text-xs">{quotes.status}</p>}
        <p className="text-xs text-muted-foreground">Score et allocation : patrimoine complet ({eur(a.total)}). Recommandations et simulations conservées sur leur périmètre de référence ({eur(frozen.total)}).</p>
      </Fold>
    </div>
  </main>;
}
const gapLabel = { under: "En dessous de l’objectif", balanced: "Conforme à l’objectif", over: "Au-dessus de l’objectif" } as const;
const gapIcon = (s: keyof typeof gapLabel) => s === "under" ? "▼" : s === "over" ? "▲" : "●";
function Fold({ title, children }: { title: string; children: React.ReactNode }) {
  return <details className="group rounded-lg border border-border bg-surface"><summary className="flex cursor-pointer items-center justify-between gap-2 px-4 py-3 font-medium"><span className="min-w-0">{title}</span><span aria-hidden className="shrink-0 text-muted-foreground transition-transform group-open:rotate-90">›</span></summary><div className="space-y-4 border-t border-border p-4 [&>section]:border-y-0 [&>section]:py-0">{children}</div></details>;
}
function Stat({ label, value, split, hint, extra }: { label: string; value: string; split?: string | null; hint?: string; extra?: string | undefined }) { return <div className="rounded-lg border border-border bg-surface p-4"><p className="text-xs text-muted-foreground">{label}</p><p className="mt-1 font-mono text-xl">{value}</p>{split && <p className="text-xs text-muted-foreground">{split}</p>}{hint && <p className="text-xs text-muted-foreground">{hint}</p>}{extra && <p className="mt-1 text-xs font-medium text-foreground">{extra}</p>}</div>; }
function Mini({ label, v }: { label: string; v: string }) { return <div className="rounded-md border border-border p-3"><p className="text-xs text-muted-foreground">{label}</p><p className="mt-1 font-medium">{v}</p></div>; }

