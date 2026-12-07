import { useState } from "react";
import { Pencil } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { downloadJson } from "@/components/portfolio/target-editor";
import { snapshot } from "@/lib/local-transaction";
import { notifyLocalData } from "@/lib/local-data-events";
import { targetIssues, categoriesOf, classCategory, WEALTH_KEY, type Wealth, type TargetSet } from "@/lib/wealth";
import { currentTargets, writeWealthTargets, writeEtfTargets } from "@/lib/target-change";
import type { Portfolio } from "@/lib/portfolio";
import { PORTFOLIO_KEY, extraTargetWeights } from "@/lib/portfolio";

const input = "w-24 rounded-md border border-input bg-surface px-2 py-1 text-right font-mono text-sm";
const num = (s: string) => { const n = Number(s.replace(",", ".").trim()); return s.trim() === "" || !Number.isFinite(n) ? NaN : n; };
const fmt = (n: number) => `${n.toLocaleString("fr-FR", { maximumFractionDigits: 2 })} %`;
const when = (at: string) => new Date(at).toLocaleString("fr-FR");

/** Explicit edit form for the global targets: confirmation, 100 % checks, backup before write, append-only history. */
export function WealthTargetForm({ wealth, accounts }: { wealth: Wealth; accounts: Wealth["accounts"] }) {
  const [draft, setDraft] = useState<Record<string, string> | null>(null);
  const [expected, setExpected] = useState<Record<string, string | null> | null>(null);
  const [ok, setOk] = useState(false); const [msg, setMsg] = useState(""); const [err, setErr] = useState("");
  const base = currentTargets(wealth);
  const key = { a: (id: string) => `a:${id}`, c: (id: string) => `c:${id}`, m: (a: string, c: string) => `m:${a}|${c}`, g: (id: string) => `g:${id}` };
  // Deactivated classes without any objective stay out of the form; their stored values are sent back unchanged.
  const shown = wealth.classes.filter(c => c.active !== false || c.target !== 0);
  const groups = categoriesOf(wealth).map(g => ({ ...g, classes: shown.filter(c => classCategory(c) === g.id) })).filter(g => g.classes.length > 0);
  const loose = shown.filter(c => !groups.some(g => g.classes.includes(c)));
  function open() {
    const d: Record<string, string> = {};
    base.accounts.forEach(a => d[key.a(a.id)] = a.defined === false ? "" : String(a.target)); base.classes.forEach(c => d[key.c(c.id)] = c.defined === false ? "" : String(c.target)); base.mapping.forEach(m => d[key.m(m.accountId, m.classId)] = String(m.target));
    groups.forEach(g => d[key.g(g.id)] = String(Math.round(g.classes.reduce((t, c) => t + c.target, 0) * 100) / 100));
    setDraft(d); setExpected(snapshot(localStorage)); setOk(false); setMsg(""); setErr("");
  }
  const next: TargetSet | null = draft && {
    // An empty account field means « Objectif non défini »: the account stays counted and is reported, never given an invented percentage.
    accounts: base.accounts.map(a => (draft[key.a(a.id)] ?? "").trim() === "" ? { id: a.id, target: 0, defined: false } : { id: a.id, target: num(draft[key.a(a.id)] ?? "") }),
    // An empty class field means "Objectif non défini": counted as 0 in the totals, never as an invented percentage.
    classes: base.classes.map(c => (draft[key.c(c.id)] ?? "").trim() === "" ? { id: c.id, target: 0, defined: false } : { id: c.id, target: num(draft[key.c(c.id)] ?? "") }),
    mapping: base.mapping.map(m => ({ ...m, target: num(draft[key.m(m.accountId, m.classId)] ?? "") })),
  };
  const groupTargets = draft ? groups.map(g => ({ g, target: num(draft[key.g(g.id)] ?? "") })) : [];
  const invalid = next ? [...next.accounts, ...next.classes, ...next.mapping, ...groupTargets].some(x => Number.isNaN(x.target) || x.target < 0 || x.target > 100) : false;
  const issues = next && !invalid ? [
    ...targetIssues({ ...wealth, accounts: wealth.accounts.map(a => ({ ...a, target: next.accounts.find(x => x.id === a.id)!.target })), classes: wealth.classes.map(c => ({ ...c, target: next.classes.find(x => x.id === c.id)!.target })), mapping: next.mapping }),
    ...groupTargets.flatMap(({ g, target }) => { const total = g.classes.reduce((t, c) => t + next.classes.find(x => x.id === c.id)!.target, 0); return Math.abs(total - target) < 0.01 ? [] : [`${g.name} : ses classes totalisent ${total.toFixed(2)} % pour un objectif de catégorie de ${target} %.`]; }),
  ] : [];
  const changed = next && JSON.stringify(next) !== JSON.stringify(base);
  function save() {
    if (!next || !expected) return;
    try { writeWealthTargets(localStorage, next, expected, downloadJson); notifyLocalData([WEALTH_KEY]); setDraft(null); setMsg("Objectifs enregistrés. Sauvegarde complète téléchargée ; écarts et score recalculés ; référence historique du score conservée."); }
    catch (e) { setErr(e instanceof Error ? e.message : "Enregistrement refusé."); }
  }
  const field = (k: string, placeholder?: string) => draft && <input aria-label={k} inputMode="decimal" className={input} placeholder={placeholder} value={draft[k] ?? ""} onChange={e => { setDraft({ ...draft, [k]: e.target.value }); setOk(false); }} />;
  const name = (list: { id: string; name: string }[], id: string) => list.find(x => x.id === id)?.name ?? id;
  const show = (x: { target: number; defined?: boolean | undefined } | undefined) => x === undefined ? "—" : x.defined === false ? "Objectif non défini" : fmt(x.target);
  const classField = (c: { id: string; name: string }, indent: boolean) => <label key={c.id} className={`flex items-center justify-between gap-2 ${indent ? "pl-4" : ""}`}>{c.name}{field(key.c(c.id), "non défini")}</label>;
  return <section className="space-y-3 border-t border-border pt-6" aria-label="Modifier les objectifs">
    <div className="flex flex-wrap items-center justify-between gap-3"><h2 className="text-lg font-semibold">Modifier les objectifs</h2>{!draft && <Button variant="outline" onClick={open}><Pencil />Modifier les objectifs</Button>}</div>
    {msg && <p role="status" className="text-sm">{msg}</p>}
    {draft && next && <div className="space-y-4 rounded-md border border-border p-4 text-sm">
      <p className="text-xs text-muted-foreground">Seuls les pourcentages changent. Rien n’est modifié avant votre confirmation ; les opérations et valorisations passées ne sont jamais recalculées rétroactivement. Un champ de compte ou de classe laissé vide signifie « Objectif non défini ». Les classes proposées pour chaque compte se règlent dans Gestion, onglet « Catégories et classes ». Les liquidités n’ont pas d’objectif : elles restent calculées automatiquement.</p>
      <div className="grid gap-4 md:grid-cols-2">
        <div className="space-y-1"><h3 className="font-medium">Par compte</h3>{accounts.map(a => <label key={a.id} className="flex items-center justify-between gap-2">{a.name}{field(key.a(a.id), "non défini")}</label>)}</div>
        <div className="space-y-1"><h3 className="font-medium">Par grande catégorie et classe d’actifs</h3>
          {groups.map(g => <div key={g.id} className="space-y-1 border-b border-border/60 pb-2"><label className="flex items-center justify-between gap-2 font-medium">{g.name} (catégorie){field(key.g(g.id))}</label>{g.classes.map(c => classField(c, true))}</div>)}
          {loose.map(c => classField(c, false))}
        </div>
      </div>
      <div className="space-y-1"><h3 className="font-medium">Répartition compte × classe</h3>{wealth.mapping.filter(m => shown.some(c => c.id === m.classId) && accounts.some(a => a.id === m.accountId)).map(m => <label key={`${m.accountId}|${m.classId}`} className="flex items-center justify-between gap-2">{name(wealth.accounts, m.accountId)} · {name(wealth.classes, m.classId)}{field(key.m(m.accountId, m.classId))}</label>)}</div>
      {invalid && <p role="alert" className="text-xs text-destructive">Chaque objectif doit être un nombre entre 0 et 100.</p>}
      {issues.map(i => <p key={i} role="alert" className="text-xs text-destructive">{i}</p>)}
      {changed && !invalid && !issues.length && <ul className="text-xs">{[...next.accounts.map(x => [name(wealth.accounts, x.id), show(base.accounts.find(b => b.id === x.id)), show(x)] as const), ...next.classes.map(x => [name(wealth.classes, x.id), show(base.classes.find(b => b.id === x.id)), show(x)] as const), ...next.mapping.map(x => [`${name(wealth.accounts, x.accountId)} · ${name(wealth.classes, x.classId)}`, show(base.mapping.find(b => b.accountId === x.accountId && b.classId === x.classId)), show(x)] as const)].filter(([, a, b]) => a !== b).map(([n, a, b]) => <li key={n}>{n} : {a} → {b}</li>)}</ul>}
      <label className="flex items-start gap-2"><Checkbox checked={ok} disabled={!changed || invalid || issues.length > 0} onCheckedChange={c => setOk(c === true)} aria-label="Confirmer les objectifs" /><span>Je confirme ces nouveaux objectifs.</span></label>
      {err && <p role="alert" className="text-xs text-destructive">{err}</p>}
      <div className="flex gap-2"><Button disabled={!ok || !changed || invalid || issues.length > 0} onClick={save}>Sauvegarder puis enregistrer</Button><Button variant="outline" onClick={() => setDraft(null)}>Annuler</Button></div>
    </div>}
    <details className="text-sm"><summary className="cursor-pointer font-medium">Historique des objectifs ({wealth.targetHistory?.length ?? 0})</summary>
      {!wealth.targetHistory?.length ? <p className="mt-2 text-xs text-muted-foreground">Aucune modification depuis l’activation de l’historique : objectifs d’origine.</p>
        : <ul className="mt-2 space-y-2 text-xs">{[...wealth.targetHistory].reverse().map(h => <li key={h.id} className="border-t border-border/60 pt-2"><p className="font-medium">{when(h.at)}</p>
          {[...h.after.accounts.map(x => [name(wealth.accounts, x.id), show(h.before.accounts.find(b => b.id === x.id)), show(x)] as const), ...h.after.classes.map(x => [name(wealth.classes, x.id), show(h.before.classes.find(b => b.id === x.id)), show(x)] as const), ...h.after.mapping.map(x => [`${name(wealth.accounts, x.accountId)} · ${name(wealth.classes, x.classId)}`, show(h.before.mapping.find(b => b.accountId === x.accountId && b.classId === x.classId)), show(x)] as const)].filter(([, a, b]) => a !== b).map(([n, a, b]) => <p key={n}>{n} : {a} → {b}</p>)}
        </li>)}</ul>}
    </details>
  </section>;
}

/** PEA ETF weights: same protections, history kept in the existing dated target versions. `extras`: other active PEA ETF created in Gestion. */
export function EtfTargetForm({ portfolio, extras = [] }: { portfolio: Portfolio; extras?: { id: string; name: string }[] }) {
  const [draft, setDraft] = useState<Record<string, string> | null>(null);
  const [expected, setExpected] = useState<Record<string, string | null> | null>(null);
  const [ok, setOk] = useState(false); const [msg, setMsg] = useState(""); const [err, setErr] = useState("");
  const current = new Map<string, number>([...portfolio.positions.map(p => [p.id, p.target] as const), ...extraTargetWeights(portfolio).map(w => [w.id, w.weight] as const)]);
  // The reference ETF always carry a weight; another PEA ETF left empty has no objective.
  const weights = draft ? [...portfolio.positions.map(p => ({ id: p.id, weight: num(draft[p.id] ?? "") })), ...extras.filter(e => (draft[e.id] ?? "").trim() !== "").map(e => ({ id: e.id, weight: num(draft[e.id] ?? "") }))] : [];
  const invalid = weights.some(w => Number.isNaN(w.weight) || w.weight < 0 || w.weight > 100);
  const total = weights.reduce((s, w) => s + (Number.isNaN(w.weight) ? 0 : w.weight), 0);
  const off = Math.abs(total - 100) > 0.01;
  const rows = [...portfolio.positions.map(p => ({ id: p.id, name: p.name })), ...extras];
  const after = (id: string) => weights.find(w => w.id === id)?.weight ?? null;
  const changes = draft ? [...rows, ...[...current.keys()].filter(id => !rows.some(r => r.id === id)).map(id => ({ id, name: portfolio.targets.find(t => t.id === portfolio.activeTargetId)?.weights.find(w => w.id === id)?.name ?? id }))].filter(r => (current.get(r.id) ?? null) !== after(r.id)) : [];
  const changed = changes.length > 0;
  const show = (v: number | null | undefined) => v === null || v === undefined ? "Objectif non défini" : fmt(v);
  function save() {
    if (!expected) return;
    try { writeEtfTargets(localStorage, weights, expected, downloadJson); notifyLocalData([PORTFOLIO_KEY]); setDraft(null); setMsg("Pondérations enregistrées et ajoutées à l’historique. Sauvegarde complète téléchargée."); }
    catch (e) { setErr(e instanceof Error ? e.message : "Enregistrement refusé."); }
  }
  return <section className="space-y-3" aria-label="Modifier les pondérations ETF">
    <div className="flex flex-wrap items-center justify-between gap-3"><h2 className="text-lg font-semibold">Modifier les pondérations</h2>{!draft && <Button variant="outline" size="sm" onClick={() => { setDraft(Object.fromEntries(rows.map(r => [r.id, current.has(r.id) ? String(current.get(r.id)) : ""]))); setExpected(snapshot(localStorage)); setOk(false); setErr(""); setMsg(""); }}><Pencil />Modifier les pondérations</Button>}</div>
    {msg && <p role="status" className="text-sm">{msg}</p>}
    {draft && <div className="space-y-3 rounded-md border border-border p-4 text-sm">
      {portfolio.positions.map(p => <label key={p.id} className="flex items-center justify-between gap-2">{p.name}<input aria-label={p.name} inputMode="decimal" className={input} value={draft[p.id] ?? ""} onChange={e => { setDraft({ ...draft, [p.id]: e.target.value }); setOk(false); }} /></label>)}
      {extras.map(p => <label key={p.id} className="flex items-center justify-between gap-2">{p.name}<input aria-label={p.name} inputMode="decimal" placeholder="non défini" className={input} value={draft[p.id] ?? ""} onChange={e => { setDraft({ ...draft, [p.id]: e.target.value }); setOk(false); }} /></label>)}
      {extras.length > 0 && <p className="text-xs text-muted-foreground">Un champ vide pour un ETF ajouté dans Gestion signifie « Objectif non défini » : l’ETF et son historique sont conservés.</p>}
      <p className={off ? "text-destructive" : ""}>Total : {fmt(total)}{off ? " — doit être 100 %" : ""}</p>
      {invalid && <p role="alert" className="text-xs text-destructive">Chaque pondération doit être un nombre entre 0 et 100.</p>}
      {changed && !invalid && !off && <ul className="text-xs">{changes.map(r => <li key={r.id}>{r.name} : {show(current.get(r.id))} → {show(after(r.id))}</li>)}</ul>}
      <p className="text-xs text-muted-foreground">Achat uniquement, aucune vente proposée, parts entières sur le PEA : règles inchangées.</p>
      <label className="flex items-start gap-2"><Checkbox checked={ok} disabled={!changed || invalid || off} onCheckedChange={c => setOk(c === true)} aria-label="Confirmer les pondérations" /><span>Je confirme ces nouvelles pondérations.</span></label>
      {err && <p role="alert" className="text-xs text-destructive">{err}</p>}
      <div className="flex gap-2"><Button disabled={!ok || !changed || invalid || off} onClick={save}>Sauvegarder puis enregistrer</Button><Button variant="outline" onClick={() => setDraft(null)}>Annuler</Button></div>
    </div>}
  </section>;
}
