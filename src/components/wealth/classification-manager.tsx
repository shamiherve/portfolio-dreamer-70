import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { Plus, Pencil, Power } from "lucide-react";
import { Button } from "@/components/ui/button";
import { downloadJson } from "@/components/portfolio/target-editor";
import { snapshot } from "@/lib/local-transaction";
import { notifyLocalData } from "@/lib/local-data-events";
import { categoriesOf, classCategory, classHasTarget, WEALTH_KEY, type Wealth } from "@/lib/wealth";
import { saveCategory, saveClass, setCategoryActive, setClassActive, writeClassification } from "@/lib/classification";
import { field } from "./shared";
import { F } from "./financial-forms";

type Form =
  | { kind: "category"; id: string | null; name: string }
  | { kind: "class"; id: string | null; name: string; categoryId: string; accountIds: string[] }
  | { kind: "toggle"; target: "category" | "class"; id: string; active: boolean; label: string };

/** Categories and classes are edited here; percentages only in « Modifier les objectifs ». Nothing is deleted. */
export function ClassificationManager({ wealth, classCounts, blocked }: { wealth: Wealth; classCounts: Record<string, number>; blocked: boolean }) {
  const [form, setForm] = useState<Form | null>(null);
  const [expected, setExpected] = useState<Record<string, string | null> | null>(null);
  const [ok, setOk] = useState(false); const [msg, setMsg] = useState(""); const [err, setErr] = useState("");
  const cats = categoriesOf(wealth);
  const start = (f: Form) => { setExpected(snapshot(localStorage)); setForm(f); setOk(false); setMsg(""); setErr(""); };
  function submit() {
    if (!form || !expected || blocked) return;
    try {
      writeClassification(localStorage, (w, at) => form.kind === "category" ? saveCategory(w, form, at) : form.kind === "class" ? saveClass(w, form, at) : form.target === "category" ? setCategoryActive(w, form.id, form.active, at) : setClassActive(w, form.id, form.active, at), expected, downloadJson);
      notifyLocalData([WEALTH_KEY]); setForm(null);
      setMsg("Classification enregistrée. Sauvegarde complète téléchargée ; aucun objectif, aucune valeur ni aucun historique modifié.");
    } catch (e) { setErr(e instanceof Error ? e.message : "Enregistrement refusé."); }
  }
  const accountsOf = (classId: string) => wealth.mapping.filter(m => m.classId === classId);
  const objective = (classId: string) => { const c = wealth.classes.find(x => x.id === classId); return !c ? "—" : classHasTarget(c) ? `${c.target} %` : "Objectif non défini"; };
  const confirm = <div className="space-y-3 border-t border-border pt-3"><label className="flex items-start gap-2 text-sm"><input type="checkbox" aria-label="Confirmer la classification" checked={ok} onChange={e => setOk(e.target.checked)} />Je confirme cette modification et la sauvegarde avant enregistrement.</label>{err && <p role="alert" className="text-sm text-destructive">{err}</p>}<div className="flex flex-wrap gap-2"><Button size="sm" type="submit" disabled={!ok || blocked}>Sauvegarder puis enregistrer</Button><Button size="sm" type="button" variant="ghost" onClick={() => setForm(null)}>Annuler</Button></div></div>;
  return <section className="space-y-6" aria-label="Catégories et classes">
    <p className="text-sm text-muted-foreground">Trois niveaux : grande catégorie → classe d’actifs → instrument. Renommer, rattacher ou désactiver ne change aucun montant, aucun objectif et aucun historique. Les pourcentages se règlent uniquement dans <Link to="/allocation" className="underline">Allocation cible → Modifier les objectifs</Link>. Les liquidités restent calculées automatiquement, sans classe ni objectif.</p>
    {msg && <p role="status" className="text-sm text-success">{msg}</p>}
    {form && <form className="space-y-4 border-y border-border py-4" aria-label="Modifier la classification" onSubmit={e => { e.preventDefault(); submit(); }}>
      {form.kind === "category" && <><h2 className="font-semibold">{form.id ? "Renommer la catégorie" : "Nouvelle grande catégorie"}</h2><div className="grid gap-3 sm:grid-cols-2"><F name="Nom de la catégorie"><input className={field} aria-label="Nom de la catégorie" required value={form.name} onChange={e => { setForm({ ...form, name: e.target.value }); setOk(false); }} /></F></div></>}
      {form.kind === "class" && <><h2 className="font-semibold">{form.id ? "Modifier la classe" : "Nouvelle classe d’actifs"}</h2>
        <div className="grid gap-3 sm:grid-cols-2">
          <F name="Nom de la classe"><input className={field} aria-label="Nom de la classe" required value={form.name} onChange={e => { setForm({ ...form, name: e.target.value }); setOk(false); }} /></F>
          <F name="Grande catégorie"><select className={field} aria-label="Grande catégorie" required value={form.categoryId} onChange={e => { setForm({ ...form, categoryId: e.target.value }); setOk(false); }}><option value="" disabled>Choisir…</option>{cats.filter(g => g.active || g.id === form.categoryId).map(g => <option key={g.id} value={g.id}>{g.name}</option>)}</select></F>
        </div>
        <fieldset className="space-y-1 text-sm"><legend className="text-xs text-muted-foreground">Comptes où cette classe peut recevoir un objectif</legend>{wealth.accounts.map(a => { const m = form.id ? accountsOf(form.id).find(x => x.accountId === a.id) : undefined; const lockedIn = Boolean(m && m.target !== 0); return <label key={a.id} className="flex items-center gap-2"><input type="checkbox" aria-label={`Autoriser dans ${a.name}`} checked={form.accountIds.includes(a.id)} disabled={lockedIn} onChange={e => { setForm({ ...form, accountIds: e.target.checked ? [...form.accountIds, a.id] : form.accountIds.filter(x => x !== a.id) }); setOk(false); }} />{a.name}{lockedIn && <span className="text-xs text-muted-foreground">objectif {m?.target} % — à ramener à 0 % avant de retirer</span>}</label>; })}</fieldset>
        {!form.id && <p className="text-xs text-muted-foreground">La classe est créée avec « Objectif non défini » : aucun pourcentage n’est inventé et les autres objectifs ne bougent pas.</p>}</>}
      {form.kind === "toggle" && <><h2 className="font-semibold">{form.label}</h2><p className="text-sm">Rien n’est supprimé : opérations, valorisations, instruments rattachés et historiques sont conservés.</p></>}
      {confirm}
    </form>}
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2"><h2 className="font-semibold">Grandes catégories</h2><Button size="sm" disabled={blocked} onClick={() => start({ kind: "category", id: null, name: "" })}><Plus />Créer une catégorie</Button></div>
      <div className="overflow-x-auto"><table className="w-full min-w-[560px] text-left text-sm"><thead className="text-xs text-muted-foreground"><tr>{["Catégorie", "Classes rattachées", "Statut", ""].map((h, k) => <th key={k} className="p-2">{h}</th>)}</tr></thead>
        <tbody>{cats.map(g => { const cs = wealth.classes.filter(c => classCategory(c) === g.id); return <tr key={g.id} className="border-t border-border"><td className="p-2 font-medium">{g.name}</td><td className="p-2">{cs.length ? cs.map(c => c.name).join(", ") : "Aucune"}</td><td className="p-2">{g.active ? "Active" : "Désactivée"}</td>
          <td className="p-2"><div className="flex justify-end gap-1"><Button size="sm" variant="ghost" disabled={blocked} aria-label={`Renommer ${g.name}`} onClick={() => start({ kind: "category", id: g.id, name: g.name })}><Pencil /></Button><Button size="sm" variant="ghost" disabled={blocked} aria-label={`${g.active ? "Désactiver" : "Réactiver"} ${g.name}`} onClick={() => start({ kind: "toggle", target: "category", id: g.id, active: !g.active, label: `${g.active ? "Désactiver" : "Réactiver"} la catégorie « ${g.name} » ?` })}><Power /></Button></div></td></tr>; })}</tbody></table></div>
    </div>
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2"><h2 className="font-semibold">Classes d’actifs</h2><Button size="sm" disabled={blocked} onClick={() => start({ kind: "class", id: null, name: "", categoryId: "", accountIds: [] })}><Plus />Créer une classe</Button></div>
      <div className="overflow-x-auto"><table className="w-full min-w-[820px] text-left text-sm"><thead className="text-xs text-muted-foreground"><tr>{["Classe", "Grande catégorie", "Comptes autorisés et objectifs", "Objectif global", "Instruments", "Statut", ""].map((h, k) => <th key={k} className="p-2">{h}</th>)}</tr></thead>
        <tbody>{wealth.classes.map(c => { const active = c.active !== false, cat = classCategory(c); return <tr key={c.id} className="border-t border-border"><td className="p-2 font-medium">{c.name}</td><td className="p-2">{cats.find(g => g.id === cat)?.name ?? "Sans catégorie"}</td>
          <td className="p-2">{accountsOf(c.id).length ? accountsOf(c.id).map(m => `${wealth.accounts.find(a => a.id === m.accountId)?.name ?? m.accountId} : ${classHasTarget(c) ? `${m.target} %` : "non défini"}`).join(" · ") : "Aucun compte"}</td>
          <td className="p-2">{objective(c.id)}</td><td className="p-2 font-mono">{classCounts[c.id] ?? 0}</td><td className="p-2">{active ? "Active" : "Désactivée"}</td>
          <td className="p-2"><div className="flex justify-end gap-1"><Button size="sm" variant="ghost" disabled={blocked} aria-label={`Modifier ${c.name}`} onClick={() => start({ kind: "class", id: c.id, name: c.name, categoryId: cat ?? "", accountIds: accountsOf(c.id).map(m => m.accountId) })}><Pencil /></Button><Button size="sm" variant="ghost" disabled={blocked} aria-label={`${active ? "Désactiver" : "Réactiver"} ${c.name}`} onClick={() => start({ kind: "toggle", target: "class", id: c.id, active: !active, label: `${active ? "Désactiver" : "Réactiver"} la classe « ${c.name} » ?` })}><Power /></Button></div></td></tr>; })}</tbody></table></div>
    </div>
    <details className="text-sm"><summary className="cursor-pointer font-medium">Historique de la classification ({wealth.classificationHistory?.length ?? 0})</summary>
      {!wealth.classificationHistory?.length ? <p className="mt-2 text-xs text-muted-foreground">Aucune modification : classification d’origine.</p> : <ul className="mt-2 space-y-1 text-xs">{[...wealth.classificationHistory].reverse().map(h => <li key={h.id} className="border-t border-border/60 pt-1"><span className="font-medium">{new Date(h.at).toLocaleString("fr-FR")}</span> — {h.label}</li>)}</ul>}
    </details>
  </section>;
}
