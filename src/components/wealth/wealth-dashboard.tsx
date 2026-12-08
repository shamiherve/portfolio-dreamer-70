import { useMemo, useState } from "react";
import { Link } from "@tanstack/react-router";
import { RefreshCw, AlertTriangle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { usePortfolio } from "@/lib/use-portfolio";
import { useQuotes } from "@/lib/use-quotes";
import { useWealth } from "@/lib/use-wealth";
import { useMarket } from "@/lib/use-market";
import { QuoteStatusPanel } from "./quote-status";
import { WealthEvolution } from "./wealth-evolution";
import { AdditionalFinancial } from "./additional-financial";
import { FinancialHistory } from "./financial-history";
import { UNINVESTED_CLASS } from "@/lib/financial-registry";
import { buildWealthSnapshot } from "@/lib/wealth-snapshot";
import { peaPositions } from "@/lib/pea-pocket";
import { useFinancialRegistry } from "@/lib/use-financial-registry";
import { useLocalRecord } from "@/lib/use-local-record";
import { LEDGER_KEY, emptyLedger, ledgerSchema } from "@/lib/ledger";
import { analyse, bestAccount, recommendations, simulateContribution, ETF_ACCOUNT, ETF_CLASS, type Wealth } from "@/lib/wealth";
import { ALL_ACCOUNTS, minimalToTargets, optimizeAllAccounts, type CellSplit } from "@/lib/contribution";
import { wholeUnitProposal, scoreLabel } from "@/lib/whole-unit";
import { eur } from "@/lib/rebalance";
import { accountsSplit, envelopeSplit, type AccountSplit } from "@/lib/account-split";
import type { Position } from "@/lib/portfolio";
import { AllocationTable, Donut, field, fmtPct, fmtPp, sevClass } from "./shared";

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
  const rawWealth = wealth;
  // Real allocation: supports of linked accounts (e.g. Linxea → AV) count once, in memory only; saved data and targets are untouched.
  const snapshot = useMemo(() => buildWealthSnapshot(portfolio, rawWealth, fin.registry, ledger.value, new Date().toISOString().slice(0, 10)), [portfolio, rawWealth, fin.registry, ledger.value]);
  const realWealth = snapshot.scoreWealth;
  const a = snapshot.allocation;
  const frozen = snapshot.scoreAnalysis;
  // PEA pocket handed to the unchanged whole-unit engine: reference ETF plus weighted PEA ETF from Gestion.
  const pea = useMemo(() => peaPositions(portfolio, fin.registry, ledger.value.events, new Date().toISOString().slice(0, 10)), [portfolio, fin.registry, ledger.value.events]);
  const [mode, setMode] = useState<"amount" | "target">("amount");
  const [amount, setAmount] = useState("1000");
  const [account, setAccount] = useState(ETF_ACCOUNT);
  const amt = Math.max(0, Number(amount.replace(",", ".")) || 0);
  const single = mode === "amount" && account !== ALL_ACCOUNTS;
  const sim = useMemo(() => single ? simulateContribution(portfolio, realWealth, amt, account) : null, [single, portfolio, realWealth, amt, account]);
  const allSim = useMemo(() => mode === "amount" && account === ALL_ACCOUNTS ? optimizeAllAccounts(portfolio, realWealth, amt) : null, [mode, account, portfolio, realWealth, amt]);
  const targetPlan = useMemo(() => mode === "target" ? minimalToTargets(portfolio, realWealth, pea) : null, [mode, portfolio, realWealth, pea]);
  const best = useMemo(() => single ? bestAccount(portfolio, realWealth, amt) : null, [single, portfolio, realWealth, amt]);
  const etfPart = single ? (sim?.split.find(s => s.classId === ETF_CLASS)?.value ?? 0) : (allSim?.byClass.find(c => c.id === ETF_CLASS)?.value ?? 0);
  const etfPlan = useMemo(() => { try { return mode === "amount" && amt > 0 && etfPart > 0 ? wholeUnitProposal(pea, etfPart, "budget") : null; } catch { return null; } }, [mode, amt, pea, etfPart]);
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
      <div className="flex flex-wrap items-center gap-2"><p className="text-xs text-muted-foreground">Dernière valorisation : {a.lastDate ? new Date(a.lastDate).toLocaleDateString("fr-FR") : "—"}</p><Button size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={() => { void quotes.refresh(); void market.refresh(); }} disabled={market.busy !== null || quotes.loading}><RefreshCw className={market.busy !== null || quotes.loading ? "animate-spin" : ""} />Actualiser tous les cours</Button></div>
    </header>
    {(error || we || fin.error || ledger.error) && <p role="alert" className="text-sm text-destructive">{error ?? we ?? fin.error ?? ledger.error}</p>}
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

    <WealthEvolution portfolio={portfolio} wealth={wealth} splits={{ pea: accountsSplit(snapshot, ["pea"]), cto: accountsSplit(snapshot, ["cto"]), global: accountsSplit(snapshot, ["pea", "cto"]) }} />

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
      <div className="grid gap-3 sm:grid-cols-3">
        <label className="space-y-1 text-xs text-muted-foreground">Mode<select aria-label="Mode de simulation" className={field} value={mode} onChange={e => setMode(e.target.value as "amount" | "target")}><option value="amount">Simuler un apport</option><option value="target">Atteindre mes cibles</option></select></label>
        {mode === "amount" && <label className="space-y-1 text-xs text-muted-foreground">Montant (€)<input aria-label="Montant de l’apport" className={field} inputMode="decimal" value={amount} onChange={e => setAmount(e.target.value)} /></label>}
        {mode === "amount" && <label className="space-y-1 text-xs text-muted-foreground">Compte<select aria-label="Compte de l’apport" className={field} value={account} onChange={e => setAccount(e.target.value)}><option value={ALL_ACCOUNTS}>Tous les comptes — Optimisation globale</option>{wealth.accounts.map(x => <option key={x.id} value={x.id}>{x.name}</option>)}</select></label>}
        {mode === "amount" && single && <div className="text-sm"><p className="text-xs text-muted-foreground">Destination la plus utile</p><p className="py-2 font-medium">{best && amt > 0 ? `${name(best.id, wealth.accounts)} (score ${Math.round(best.score)})` : "—"}</p></div>}
      </div>

      {mode === "amount" && amt > 0 && sim && <>
        <p className="text-sm">Score global : {scoreText(sim.before.score)} → <strong>{scoreText(sim.after.score)}</strong>. Valeur après apport : {eur(sim.after.total)}.</p>
        {sim.unallocated > 0 && <p className="text-sm text-warning">Ce compte n’a aucune classe cible : l’apport ne peut pas être réparti.</p>}
        <ClassSimTable before={sim.before} after={sim.after} split={new Map(sim.split.map(s => [s.classId, s.value]))} />
        {etfPlan && etfPlan.valid && <EtfPlanBlock positions={pea} plan={etfPlan} part={etfPart} />}
      </>}

      {mode === "amount" && amt > 0 && allSim && <>
        <p className="text-sm">Score global : {scoreText(allSim.before.score)} → <strong>{scoreText(allSim.after.score)}</strong>. Valeur après apport : {eur(allSim.after.total)}.</p>
        {allSim.unallocated > 0 && <p className="text-sm text-warning">Aucune combinaison compte × classe cible : l’apport ne peut pas être réparti.</p>}
        {allSim.unmapped.length > 0 && <p className="text-sm text-warning">Hors cibles compte × classe : {allSim.unmapped.map(u => `${u.name} (${eur(u.value)})`).join(", ")} — leur poids ne peut diminuer que par dilution.</p>}
        <SplitSummary byAccount={allSim.byAccount} byClass={allSim.byClass} wealth={wealth} />
        <CellTable split={allSim.split} wealth={wealth} />
        <ClassSimTable before={allSim.before} after={allSim.after} split={new Map(allSim.byClass.map(c => [c.id, c.value]))} />
        {etfPlan && etfPlan.valid && <EtfPlanBlock positions={pea} plan={etfPlan} part={etfPart} />}
      </>}

      {mode === "target" && targetPlan && <TargetPlanView plan={targetPlan} wealth={wealth} positions={pea} />}
      <p className="text-xs text-muted-foreground">Simulation uniquement, achats seulement : aucune transaction n’est exécutée ni enregistrée.</p>
      </Fold>
      <Fold title="Détail des comptes, supports et liquidités"><AdditionalFinancial wealth={wealth} showHistory={false} /></Fold>
      <Fold title="Évolution des comptes ajoutés"><FinancialHistory registry={fin.registry} wealth={wealth} events={ledger.value.events} /></Fold>
      <Fold title={`Qualité des données et cours manquants${snapshot.issues.length ? ` (${snapshot.issues.length} alerte${snapshot.issues.length > 1 ? "s" : ""})` : ""}`}>
        {snapshot.issues.map(issue => <p key={issue} role="alert" className="text-sm text-warning">{issue}</p>)}
        <QuoteStatusPanel portfolio={portfolio} wealth={wealth} busy={market.busy !== null || quotes.loading} message={[market.message, quotes.status].filter(Boolean).join(" ")} onRefresh={() => { void quotes.refresh(); void market.refresh(); }} />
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

const nm = (id: string, list: { id: string; name: string }[]) => list.find(x => x.id === id)?.name ?? id;

function SplitSummary({ byAccount, byClass, wealth }: { byAccount: { id: string; value: number }[]; byClass: { id: string; value: number }[]; wealth: Wealth }) {
  return <div className="grid gap-3 text-sm sm:grid-cols-2">
    <div><p className="font-medium">Répartition recommandée par compte</p><ul className="list-disc pl-5">{byAccount.map(a => <li key={a.id}>{nm(a.id, wealth.accounts)} : <span className="font-mono">{eur(a.value)}</span></li>)}</ul></div>
    <div><p className="font-medium">Répartition recommandée par classe</p><ul className="list-disc pl-5">{byClass.map(c => <li key={c.id}>{nm(c.id, wealth.classes)} : <span className="font-mono">{eur(c.value)}</span></li>)}</ul></div>
  </div>;
}

function CellTable({ split, wealth }: { split: CellSplit[]; wealth: Wealth }) {
  const data = split.filter(s => s.value > 0.005);
  if (!data.length) return null;
  return <div className="overflow-x-auto"><table className="w-full min-w-[480px] text-sm">
    <thead className="text-left text-xs text-muted-foreground"><tr className="border-b border-border">{["Compte", "Classe", "Apport recommandé"].map((h, i) => <th key={h} className={`px-2 py-2 font-medium ${i === 2 ? "num" : ""}`}>{h}</th>)}</tr></thead>
    <tbody>{data.map(s => <tr key={`${s.accountId}|${s.classId}`} className="border-b border-border/60"><td className="px-2 py-2">{nm(s.accountId, wealth.accounts)}</td><td className="px-2 py-2">{nm(s.classId, wealth.classes)}</td><td className="num px-2 py-2 font-mono">{eur(s.value)}</td></tr>)}</tbody></table></div>;
}

function ClassSimTable({ before, after, split }: { before: ReturnType<typeof analyse>; after: ReturnType<typeof analyse>; split: Map<string, number> }) {
  return <div className="overflow-x-auto"><table className="w-full min-w-[640px] text-sm">
    <thead className="text-left text-xs text-muted-foreground"><tr className="border-b border-border">{["Classe", "Apport", "Actuel", "Cible", "Après", "Écart après"].map((h, i) => <th key={h} className={`px-2 py-2 font-medium ${i > 0 ? "num" : ""}`}>{h}</th>)}</tr></thead>
    <tbody>{after.classRows.map((r, i) => { const b = before.classRows[i]!; return <tr key={r.id} className="border-b border-border/60">
      <td className="px-2 py-2">{r.name}</td><td className="num px-2 py-2 font-mono">{eur(split.get(r.id) ?? 0)}</td>
      <td className="num px-2 py-2 font-mono">{fmtPct(b.actual)}</td><td className="num px-2 py-2 font-mono">{fmtPct(r.target)}</td><td className="num px-2 py-2 font-mono">{fmtPct(r.actual)}</td>
      <td className={`num px-2 py-2 font-mono ${sevClass[r.severity]}`}>{fmtPp(r.diffPp)}</td>
    </tr>; })}</tbody></table></div>;
}

function EtfPlanBlock({ positions, plan, part }: { positions: Position[]; plan: NonNullable<ReturnType<typeof wholeUnitProposal>>; part: number }) {
  return <div className="text-sm"><p className="font-medium">Part ETF ({eur(part)}) en parts entières :</p>
    <ul className="list-disc pl-5">{positions.map((p, i) => (plan.units[i] ?? 0) > 0 && <li key={p.id}>{plan.units[i]} × {p.name} (≈ {eur((plan.units[i] ?? 0) * (p.price ?? 0))})</li>)}</ul>
    <p className="text-muted-foreground">Dépensé {eur(plan.spent)} · reste {eur(Math.max(0, part - plan.spent))}. <Link to="/" className="underline">Ajuster dans le Portefeuille ETF</Link></p></div>;
}

function TargetPlanView({ plan, wealth, positions }: { plan: NonNullable<ReturnType<typeof minimalToTargets>>; wealth: Wealth; positions: Position[] }) {
  if (!plan.possible) return <div className="space-y-2 text-sm">
    <p className="text-warning">Les cibles exactes ne sont pas atteignables par une stratégie sans vente{plan.unmapped.length > 0 ? ` : ${plan.unmapped.map(u => `${u.name} (${eur(u.value)})`).join(", ")} se trouvent hors des combinaisons compte × classe cibles` : ""}.</p>
    <p className="text-muted-foreground">Aucun montant minimal fiable ne peut être calculé. Utilisez « Simuler un apport » pour approcher le meilleur équilibre possible.</p>
  </div>;
  const shown = plan.investable ?? plan;
  return <>
    <div className="grid gap-3 sm:grid-cols-2">
      <Mini label="Minimum théorique (sans contrainte de parts)" v={eur(plan.theoretical)} />
      <Mini label="Minimum réellement investissable" v={plan.investable ? `${eur(plan.investable.amount)}${plan.investable.leftover > 0.01 ? ` · reliquat ${eur(plan.investable.leftover)}` : ""}` : "Non calculable : cours ETF manquants"} />
    </div>
    <p className="text-xs text-muted-foreground">Le minimum théorique est un calcul mathématique sans contrainte de parts entières : il n’est pas nécessairement réalisable en pratique.</p>
    <p className="text-sm">Score global : {scoreText(plan.before.score)} → <strong>{scoreText(shown.after.score)}</strong>. Valeur après investissement : {eur(shown.after.total)}.</p>
    <SplitSummary byAccount={shown.byAccount} byClass={shown.byClass} wealth={wealth} />
    <CellTable split={shown.split} wealth={wealth} />
    {plan.etfPlan && <EtfPlanBlock positions={positions} plan={plan.etfPlan} part={plan.byClass.find(c => c.id === ETF_CLASS)?.value ?? 0} />}
    <ClassSimTable before={plan.before} after={shown.after} split={new Map(shown.byClass.map(c => [c.id, c.value]))} />
  </>;
}
