import { Link } from "@tanstack/react-router";
import { Button } from "@/components/ui/button";
import { useWealth } from "@/lib/use-wealth";
import { targetIssues, categoriesOf, classCategory, classHasTarget, accountHasTarget } from "@/lib/wealth";
import { useFinancialRegistry } from "@/lib/use-financial-registry";
import { withAccountObjectives } from "@/lib/financial-registry";
import { WealthTargetForm } from "./target-form";

export function AllocationSettings() {
  const { wealth: saved, hydrated, error } = useWealth();
  const fin = useFinancialRegistry();
  if (!hydrated || !fin.ready) return <p className="p-8">Chargement…</p>;
  // Every account created in Gestion gets its own objective line; a deactivated account without objective is not listed.
  const wealth = withAccountObjectives(saved, fin.registry);
  const inactive = new Set(fin.registry.accounts.filter(a => !a.active).map(a => a.id));
  const accounts = wealth.accounts.filter(a => !inactive.has(a.id) || a.target !== 0);
  const issues = targetIssues(wealth);
  const shown = wealth.classes.filter(c => c.active !== false || c.target !== 0);
  const groups = categoriesOf(wealth).map(g => ({ ...g, classes: shown.filter(c => classCategory(c) === g.id) })).filter(g => g.classes.length > 0);
  const loose = shown.filter(c => !groups.some(g => g.classes.includes(c)));
  return <main className="mx-auto max-w-5xl space-y-8 px-4 py-8 sm:px-6">
    <header><p className="text-xs uppercase tracking-wide text-muted-foreground">Objectifs de référence</p><h1 className="text-2xl font-semibold">Allocation cible</h1><p className="mt-2 text-sm text-muted-foreground">Allocations protégées : modifiables uniquement par le formulaire « Modifier les objectifs », avec confirmation, sauvegarde et historique. Créer une catégorie, une classe ou un instrument ne change jamais ces objectifs ni leurs dénominateurs.</p></header>
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    <section className="space-y-2"><h2 className="text-lg font-semibold">Par compte</h2>{accounts.map(a => <div key={a.id} className="flex justify-between gap-3 border-b border-border/60 py-2"><span>{a.name}{inactive.has(a.id) && " (désactivé)"}</span><span className="num font-mono">{accountHasTarget(a) ? `${a.target} %` : "Objectif non défini"}</span></div>)}<p className="text-xs text-muted-foreground">Chaque compte créé dans Gestion apparaît ici. Sans objectif, il reste compté dans le patrimoine et signalé dans la fiabilité du score ; un compte rattaché à un autre partage l’objectif de celui-ci.</p></section>
    <section className="space-y-2"><h2 className="text-lg font-semibold">Par grande catégorie et classe d’actifs</h2>
      {groups.map(g => <div key={g.id}>
        <div className="flex justify-between gap-3 border-b border-border py-2 font-medium"><span>{g.name}{!g.active && " (désactivée)"}</span><span className="num font-mono">{g.classes.every(c => !classHasTarget(c)) ? "Objectif non défini" : `${g.classes.reduce((s, c) => s + c.target, 0)} %`}</span></div>
        {g.classes.map(c => <div key={c.id} className="flex justify-between gap-3 border-b border-border/60 py-2"><span className="pl-4">↳ {c.name}{c.active === false && " (désactivée)"}</span><span className="num font-mono">{classHasTarget(c) ? `${c.target} %` : "Objectif non défini"}</span></div>)}
      </div>)}
      {loose.map(c => <div key={c.id} className="flex justify-between gap-3 border-b border-border/60 py-2"><span>{c.name}</span><span className="num font-mono">{classHasTarget(c) ? `${c.target} %` : "Objectif non défini"}</span></div>)}
      <p className="text-xs text-muted-foreground">L’objectif d’une grande catégorie est la somme de ses classes ; il n’est pas additionné une seconde fois. Les liquidités n’ont pas d’objectif : elles sont calculées automatiquement à partir des comptes.</p>
    </section>
    <section className="space-y-2"><h2 className="text-lg font-semibold">Répartition compte × classe</h2><div className="overflow-x-auto"><table className="w-full min-w-[620px] text-sm"><thead><tr className="border-b border-border text-left text-xs text-muted-foreground"><th className="p-2 font-medium">Compte</th>{shown.map(c => <th key={c.id} className="p-2 text-right font-medium">{c.name}</th>)}</tr></thead><tbody>{accounts.map(a => <tr key={a.id} className="border-b border-border/60"><td className="p-2">{a.name}</td>{shown.map(c => { const m = wealth.mapping.find(x => x.accountId === a.id && x.classId === c.id); return <td key={c.id} className="num p-2 font-mono">{!m ? "—" : classHasTarget(c) ? `${m.target} %` : "non défini"}</td>; })}</tr>)}</tbody></table></div><p className="text-xs text-muted-foreground">« — » : classe non autorisée dans ce compte. Les autorisations se règlent dans Gestion, onglet « Catégories et classes ».</p></section>
    {issues.length > 0 && <div role="alert" className="text-sm text-warning">{issues.join(" ")} Aucun objectif corrigé automatiquement.</div>}
    {!error && !fin.error && <WealthTargetForm wealth={wealth} accounts={accounts} />}
    <div className="flex flex-wrap gap-2"><Button asChild variant="outline"><Link to="/targets">Consulter les pondérations ETF</Link></Button><Button asChild variant="outline"><Link to="/gestion">Gérer les catégories et les classes</Link></Button></div>
  </main>;
}
