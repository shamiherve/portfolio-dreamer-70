import { useMemo, useState } from "react";
import { Link } from "@tanstack/react-router";
import { bestAccount, ETF_ACCOUNT, type Wealth } from "@/lib/wealth";
import { ALL_ACCOUNTS } from "@/lib/contribution";
import { ALL_CLASSES, classChoices, simulatePlan, targetPlan, type LeftoverReason, type PlanCell, type PlanContext } from "@/lib/contribution-plan";
import { eur } from "@/lib/rebalance";
import { field, fmtPct, fmtPp, sevClass } from "./shared";

const score = (s: number | null) => s === null ? "—" : `${s.toFixed(1).replace(".", ",")} / 100`;
const nm = (id: string, list: { id: string; name: string }[]) => list.find(x => x.id === id)?.name ?? id;
type Executed = Omit<ReturnType<typeof simulatePlan>, "unallocated">;
const capLevel = { cell: "objectif de la combinaison compte × classe", class: "objectif de la classe", account: "objectif du compte" } as const;

function reasonText(c: PlanCell): string {
  const r: LeftoverReason = c.reason;
  if (r === "none") return "—";
  if (r === "whole-units") return `Parts entières : le reste est inférieur au prix de la part la moins chère${c.cheapest ? ` (${eur(c.cheapest)})` : ""}.`;
  if (r === "degrades") return "Un achat supplémentaire éloignerait les ETF de leurs pondérations.";
  if (r === "no-price") return "Cours manquant pour un ETF pondéré : achats non calculables.";
  return "Aucun titre n’est choisi automatiquement dans cette classe : le montant reste en liquidités jusqu’à votre choix.";
}

/** Display only: the unchanged engines give the theoretical split, contribution-plan.ts what can really be bought. Nothing is saved. */
export function ContributionSimulator({ context, wealth }: { context: PlanContext; wealth: Wealth }) {
  const [mode, setMode] = useState<"amount" | "target">("amount");
  const [amount, setAmount] = useState("1000");
  const [account, setAccount] = useState(ETF_ACCOUNT);
  const [chosenClass, setChosenClass] = useState(ALL_CLASSES);
  const amt = Math.max(0, Number(amount.replace(",", ".")) || 0);
  const classes = useMemo(() => classChoices(context.portfolio, context.wealth, context.registry, account), [context, account]);
  // A class that the newly chosen account does not offer falls back to « Toutes les classes ».
  const cls = classes.some(c => c.id === chosenClass) ? chosenClass : ALL_CLASSES;
  const sim = useMemo(() => mode === "amount" && amt > 0 ? simulatePlan(context, amt, account, cls) : null, [mode, context, amt, account, cls]);
  const target = useMemo(() => mode === "target" ? targetPlan(context, account, cls) : null, [mode, context, account, cls]);
  const best = useMemo(() => mode === "amount" && account !== ALL_ACCOUNTS && amt > 0 ? bestAccount(context.portfolio, context.wealth, amt) : null, [mode, context, account, amt]);
  return <>
    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
      <label className="space-y-1 text-xs text-muted-foreground">Mode<select aria-label="Mode de simulation" className={field} value={mode} onChange={e => setMode(e.target.value as "amount" | "target")}><option value="amount">Simuler un apport</option><option value="target">Atteindre mes cibles</option></select></label>
      {mode === "amount" && <label className="space-y-1 text-xs text-muted-foreground">Montant (€)<input aria-label="Montant de l’apport" className={field} inputMode="decimal" value={amount} onChange={e => setAmount(e.target.value)} /></label>}
      <label className="space-y-1 text-xs text-muted-foreground">Compte<select aria-label="Compte de l’apport" className={field} value={account} onChange={e => setAccount(e.target.value)}><option value={ALL_ACCOUNTS}>Tous les comptes — Optimisation globale</option>{wealth.accounts.map(x => <option key={x.id} value={x.id}>{x.name}</option>)}</select></label>
      <label className="space-y-1 text-xs text-muted-foreground">Classe à privilégier<select aria-label="Classe à privilégier" className={field} value={cls} onChange={e => setChosenClass(e.target.value)}><option value={ALL_CLASSES}>Toutes les classes</option>{classes.map(x => <option key={x.id} value={x.id}>{x.name}</option>)}</select></label>
    </div>
    {best && <p className="text-sm text-muted-foreground">Destination la plus utile en théorie : <span className="font-medium text-foreground">{nm(best.id, wealth.accounts)}</span> (score {Math.round(best.score)} si tout l’apport était investi).</p>}

    {sim && <>
      {sim.unallocated > 0.005 && <p className="text-sm text-warning">Aucune combinaison compte × classe cible pour cette destination : {eur(sim.unallocated)} ne peuvent pas être répartis.</p>}
      <Result plan={sim} wealth={wealth} amountLabel="Apport initial" />
    </>}
    {target && !target.possible && <div className="space-y-2 text-sm">
      <p className="text-warning">{target.problem}{target.unmapped.length > 0 ? ` ${target.unmapped.map(u => `${u.name} (${eur(u.value)})`).join(", ")} se trouvent hors des combinaisons compte × classe cibles.` : ""}</p>
      <p className="text-muted-foreground">Utilisez « Simuler un apport » pour approcher le meilleur équilibre possible.</p>
    </div>}
    {target && target.possible && <>
      <p className="text-xs text-muted-foreground">Le montant nécessaire est un calcul sans contrainte de parts entières ; le montant réellement investi est celui des achats exécutables, qui peut laisser les cibles légèrement en dessous.</p>
      {target.need < 0.005 ? <p className="text-sm">Cette destination est déjà à son objectif ou au-dessus : aucun achat n’est nécessaire.</p> : <Result plan={target} wealth={wealth} amountLabel="Montant nécessaire (théorique)" />}
    </>}
    <p className="text-xs text-muted-foreground">Simulation uniquement, achats seulement : aucune transaction n’est exécutée ni enregistrée.</p>
  </>;
}

function Box({ label, v, hint }: { label: string; v: string; hint?: string }) { return <div className="rounded-md border border-border p-3"><p className="text-xs text-muted-foreground">{label}</p><p className="mt-1 font-mono font-medium">{v}</p>{hint && <p className="text-xs text-muted-foreground">{hint}</p>}</div>; }

function Result({ plan, wealth, amountLabel }: { plan: Executed; wealth: Wealth; amountLabel: string }) {
  const purchases = plan.cells.flatMap(c => c.purchases.map(p => ({ ...p, accountId: c.accountId })));
  const gap = plan.theoreticalAfter.score !== null && plan.after.score !== null ? plan.after.score - plan.theoreticalAfter.score : null;
  const byClass = new Map<string, number>();
  for (const c of plan.cells) byClass.set(c.classId, (byClass.get(c.classId) ?? 0) + c.invested);
  return <>
    <p className="text-sm text-muted-foreground">Les objectifs d’allocation sont des repères de répartition, jamais des obligations d’achat. Seuls les ETF sont calculés automatiquement, selon les pondérations de leur compte ; pour les actions, l’or, les fonds euros et les autres classes, le choix du titre vous appartient et le montant affecté reste en liquidités.</p>
    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
      <Box label={amountLabel} v={eur(plan.amount)} />
      <Box label="Montant réellement investi" v={eur(plan.invested)} hint="Achats d’ETF exécutables" />
      <Box label="Conservé en liquidités" v={eur(plan.kept + plan.surplus)} hint={plan.surplus > 0.005 ? "Titre à choisir, ou objectif atteint" : "Titre à choisir par vous"} />
      <Box label="Reliquat de parts entières" v={eur(plan.remainder)} hint="Non plaçable en ETF" />
      <Box label="Score avant → après exécution" v={`${score(plan.before.score)} → ${score(plan.after.score)}`} hint={`Patrimoine après apport : ${eur(plan.after.total)}`} />
    </div>
    {plan.surplus > 0.005 && <div role="status" className="text-sm text-warning"><p>{eur(plan.surplus)} ne sont affectés à aucun achat : les objectifs de la destination choisie sont atteints. Ce montant reste en liquidités ; aucun objectif n’est dépassé pour utiliser l’apport.</p>
      {plan.caps.length > 0 && <ul className="mt-1 list-disc pl-5 text-muted-foreground">{plan.caps.map(c => <li key={`${c.accountId}|${c.classId}`}>{nm(c.accountId, wealth.accounts)} × {nm(c.classId, wealth.classes)} : plafond de {eur(c.cap)} ({capLevel[c.level]}).</li>)}</ul>}</div>}
    <p className="text-sm">Écart avec la répartition théorique : si tout le montant affecté était investi, le score serait de {score(plan.theoreticalAfter.score)}{gap !== null ? ` (${gap >= 0 ? "+" : "−"}${Math.abs(gap).toFixed(1).replace(".", ",")} point avec les achats exécutables)` : ""}. Les deux scores portent sur le même patrimoine après apport ({eur(plan.after.total)}) : les liquidités conservées et le reliquat en font partie et restent dans leur compte, sans être rattachés à une classe.</p>
    {plan.unmapped.length > 0 && <p className="text-sm text-warning">Hors cibles compte × classe : {plan.unmapped.map(u => `${u.name} (${eur(u.value)})`).join(", ")} — leur poids ne peut diminuer que par dilution.</p>}
    {!plan.exact && <p role="status" className="text-sm text-warning">Montant élevé : la recherche des parts entières est limitée aux combinaisons proches de la répartition théorique. Le résultat respecte toutes les règles mais n’est pas garanti comme le meilleur possible.</p>}
    {plan.cells.length > 0 && <div className="overflow-x-auto"><table className="w-full min-w-[860px] text-sm">
      <thead className="text-left text-xs text-muted-foreground"><tr className="border-b border-border">{["Compte", "Classe", "Affecté (théorique)", "Réellement investi", "Conservé en liquidités", "Reliquat parts entières", "Explication"].map((h, i) => <th key={h} className={`px-2 py-2 font-medium ${i >= 2 && i <= 5 ? "num" : ""}`}>{h}</th>)}</tr></thead>
      <tbody>{plan.cells.map(c => <tr key={`${c.accountId}|${c.classId}`} className="border-b border-border/60 align-top">
        <td className="px-2 py-2">{nm(c.accountId, wealth.accounts)}</td><td className="px-2 py-2">{nm(c.classId, wealth.classes)}</td>
        <td className="num px-2 py-2 font-mono">{eur(c.theoretical)}</td><td className="num px-2 py-2 font-mono">{eur(c.invested)}</td><td className="num px-2 py-2 font-mono">{eur(c.kept)}</td><td className="num px-2 py-2 font-mono">{eur(c.remainder)}</td>
        <td className="px-2 py-2 text-muted-foreground">{reasonText(c)}</td>
      </tr>)}</tbody></table></div>}
    <div className="text-sm"><p className="font-medium">Supports retenus et quantités</p>
      {purchases.length === 0 ? <p className="text-muted-foreground">Aucun achat exécutable pour cette destination.</p> : <div className="overflow-x-auto"><table className="w-full min-w-[560px] text-sm">
        <thead className="text-left text-xs text-muted-foreground"><tr className="border-b border-border">{["Support", "Compte", "Parts", "Cours", "Montant"].map((h, i) => <th key={h} className={`px-2 py-2 font-medium ${i >= 2 ? "num" : ""}`}>{h}</th>)}</tr></thead>
        <tbody>{purchases.map(p => <tr key={p.id} className="border-b border-border/60"><td className="px-2 py-2">{p.name}</td><td className="px-2 py-2">{nm(p.accountId, wealth.accounts)}</td><td className="num px-2 py-2 font-mono">{p.units}</td><td className="num px-2 py-2 font-mono">{eur(p.price)}</td><td className="num px-2 py-2 font-mono">{eur(p.amount)}</td></tr>)}</tbody></table></div>}
      {purchases.length > 0 && <p className="mt-1 text-muted-foreground"><Link to="/" className="underline">Ajuster dans le Portefeuille ETF</Link></p>}
    </div>
    <div className="overflow-x-auto"><table className="w-full min-w-[640px] text-sm">
      <thead className="text-left text-xs text-muted-foreground"><tr className="border-b border-border">{["Classe", "Investi", "Actuel", "Cible", "Après", "Écart après"].map((h, i) => <th key={h} className={`px-2 py-2 font-medium ${i > 0 ? "num" : ""}`}>{h}</th>)}</tr></thead>
      <tbody>{plan.after.classRows.map((r, i) => { const b = plan.before.classRows[i]!; return <tr key={r.id} className="border-b border-border/60">
        <td className="px-2 py-2">{r.name}</td><td className="num px-2 py-2 font-mono">{eur(byClass.get(r.id) ?? 0)}</td>
        <td className="num px-2 py-2 font-mono">{fmtPct(b.actual)}</td><td className="num px-2 py-2 font-mono">{fmtPct(r.target)}</td><td className="num px-2 py-2 font-mono">{fmtPct(r.actual)}</td>
        <td className={`num px-2 py-2 font-mono ${sevClass[r.severity]}`}>{fmtPp(r.diffPp)}</td>
      </tr>; })}
        <tr className="border-b border-border/60 text-muted-foreground"><td className="px-2 py-2">Liquidités issues de l’apport</td><td className="num px-2 py-2 font-mono">{eur(plan.cash)}</td><td className="num px-2 py-2 font-mono">—</td><td className="num px-2 py-2 font-mono">—</td><td className="num px-2 py-2 font-mono">{fmtPct(plan.after.total > 0 ? plan.cash / plan.after.total * 100 : 0)}</td><td className="num px-2 py-2 font-mono">—</td></tr>
      </tbody></table></div>
    <p className="text-xs text-muted-foreground">Pourcentages « Après » : part du patrimoine après apport ({eur(plan.after.total)}), liquidités comprises.</p>
  </>;
}
