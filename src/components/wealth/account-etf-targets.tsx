import { useMemo, useState } from "react";
import { Link } from "@tanstack/react-router";
import { Pencil } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { downloadJson } from "@/components/portfolio/target-editor";
import { useWealth } from "@/lib/use-wealth";
import { useFinancialRegistry } from "@/lib/use-financial-registry";
import { useLocalRecord } from "@/lib/use-local-record";
import { LEDGER_KEY, emptyLedger, ledgerSchema } from "@/lib/ledger";
import { snapshot } from "@/lib/local-transaction";
import { writeRegistry } from "@/lib/financial-storage";
import { visibleAccounts, type FinancialAccount, type FinancialRegistry } from "@/lib/financial-registry";
import { buildWealthSnapshot } from "@/lib/wealth-snapshot";
import { accountEtfs, etfPocket, etfTargetHistory, setAccountEtfTargets } from "@/lib/etf-targets";
import { ETF_ACCOUNT } from "@/lib/wealth";
import type { Portfolio } from "@/lib/portfolio";
import { eur, pct, pp } from "@/lib/rebalance";

const input = "w-24 rounded-md border border-input bg-surface px-2 py-1 text-right font-mono text-sm";
const num = (s: string) => { const n = Number(s.replace(",", ".").trim()); return Number.isFinite(n) ? n : NaN; };
const none = <span className="text-muted-foreground">Objectif non défini</span>;

/** ETF weights of every account other than the PEA pocket: one independent, protected set per account. */
export function AccountEtfTargets({ portfolio }: { portfolio: Portfolio }) {
  const { wealth, hydrated } = useWealth();
  const { registry, ready, error, setRegistry } = useFinancialRegistry();
  const ledger = useLocalRecord(LEDGER_KEY, emptyLedger, raw => ledgerSchema.parse(raw), "Grand livre illisible.");
  const values = useMemo(() => new Map(buildWealthSnapshot(portfolio, wealth, registry, ledger.value, new Date().toISOString().slice(0, 10)).supports.map(l => [l.instrument.id, l.value])), [portfolio, wealth, registry, ledger.value]);
  if (!hydrated || !ready || !ledger.ready) return <p className="text-sm">Chargement des comptes…</p>;
  const accounts = visibleAccounts(registry, wealth).filter(a => a.active || etfPocket(registry, a.id, values).rows.length > 0);
  const extraPea = accountEtfs(registry, ETF_ACCOUNT).filter(i => i.active);
  return <section className="space-y-6" aria-label="Pondérations ETF par compte">
    <header className="space-y-1"><h2 className="text-lg font-semibold">Pondérations ETF des autres comptes</h2><p className="text-sm text-muted-foreground">Chaque compte a ses propres pondérations, contrôlées à 100 % séparément. Elles ne sont jamais reprises d’un autre compte et restent distinctes des objectifs par compte, par catégorie et par classe. Tout instrument de type « ETF » créé dans <Link to="/gestion" className="underline">Gestion</Link> apparaît ici automatiquement.</p></header>
    {(error || ledger.error) && <p role="alert" className="text-sm text-destructive">{error ?? ledger.error}</p>}
    {extraPea.length > 0 && <div className="space-y-1 text-sm"><h3 className="font-medium">PEA — autres ETF</h3>{extraPea.map(i => <p key={i.id} className="flex justify-between gap-3 border-b border-border/60 py-2"><span>{i.name}</span>{none}</p>)}<p className="text-xs text-muted-foreground">Ces ETF restent comptés dans le patrimoine et le score. Les pondérations du PEA portent sur ses quatre ETF de référence, dans le formulaire ci-dessus.</p></div>}
    {accounts.filter(a => a.id !== ETF_ACCOUNT).map(a => <AccountPocket key={a.id} account={a} registry={registry} values={values} blocked={Boolean(error || ledger.error)} onSaved={setRegistry} />)}
  </section>;
}

function AccountPocket({ account, registry, values, blocked, onSaved }: { account: FinancialAccount; registry: FinancialRegistry; values: ReadonlyMap<string, number | null>; blocked: boolean; onSaved: (r: FinancialRegistry) => void }) {
  const [draft, setDraft] = useState<Record<string, string> | null>(null);
  const [expected, setExpected] = useState<Record<string, string | null> | null>(null);
  const [ok, setOk] = useState(false); const [msg, setMsg] = useState(""); const [err, setErr] = useState("");
  const pocket = etfPocket(registry, account.id, values), history = etfTargetHistory(registry, account.id);
  const editable = pocket.rows.filter(x => x.instrument.active && x.instrument.type === "etf");
  const name = (id: string) => registry.instruments.find(i => i.id === id)?.name ?? id;
  const filled = draft ? editable.filter(x => (draft[x.instrument.id] ?? "").trim() !== "").map(x => ({ instrumentId: x.instrument.id, weight: num(draft[x.instrument.id] ?? "") })) : [];
  const invalid = filled.some(x => Number.isNaN(x.weight) || x.weight < 0 || x.weight > 100);
  const total = filled.reduce((s, x) => s + (Number.isNaN(x.weight) ? 0 : x.weight), 0);
  const off = filled.length > 0 && Math.abs(total - 100) >= 0.01;
  const before = (id: string) => pocket.set?.weights.find(x => x.instrumentId === id)?.weight ?? null;
  const after = (id: string) => filled.find(x => x.instrumentId === id)?.weight ?? null;
  const changes = draft ? pocket.rows.filter(x => before(x.instrument.id) !== after(x.instrument.id)) : [];
  const show = (v: number | null) => v === null ? "Objectif non défini" : pct(v);
  function open() { setDraft(Object.fromEntries(editable.map(x => [x.instrument.id, x.target === null ? "" : String(x.target)]))); setExpected(snapshot(localStorage)); setOk(false); setMsg(""); setErr(""); }
  function save() {
    if (!expected || blocked) return;
    try {
      const next = writeRegistry(localStorage, r => setAccountEtfTargets(r, account.id, filled, new Date().toISOString()), expected, downloadJson);
      onSaved(next); window.dispatchEvent(new Event("financial-registry-changed")); setDraft(null);
      setMsg("Pondérations enregistrées et ajoutées à l’historique de ce compte. Sauvegarde complète téléchargée ; aucun autre compte ni objectif modifié.");
    } catch (e) { setErr(e instanceof Error ? e.message : "Enregistrement refusé."); }
  }
  return <section className="space-y-3 border-t border-border pt-5" aria-label={`Pondérations ETF — ${account.name}`}>
    <div className="flex flex-wrap items-center justify-between gap-3"><h3 className="font-medium">{account.name}{!account.active && " (désactivé)"}</h3>{!draft && editable.length > 0 && <Button variant="outline" size="sm" disabled={blocked} onClick={open}><Pencil />Modifier les pondérations</Button>}</div>
    {msg && <p role="status" className="text-sm">{msg}</p>}
    {!pocket.rows.length ? <p className="text-sm text-muted-foreground">Aucun ETF dans ce compte : rien à pondérer, le compte reste pleinement utilisable.</p>
      : <div className="overflow-x-auto"><table className="w-full min-w-[620px] text-left text-sm"><thead><tr className="border-b border-border text-xs text-muted-foreground"><th className="py-2">ETF / ISIN</th><th className="text-right">Valeur</th><th className="text-right">Poids actuel</th><th className="text-right">Cible</th><th className="text-right">Écart</th></tr></thead>
        <tbody>{pocket.rows.map(x => <tr key={x.instrument.id} className="border-b border-border/60"><td className="py-2">{x.instrument.name}{!x.instrument.active && " (désactivé)"}<span className="block font-mono text-xs text-muted-foreground">{x.instrument.isin || "ISIN non renseigné"}</span></td><td className="text-right font-mono">{x.value === null ? "—" : eur(x.value)}</td><td className="text-right font-mono">{x.actual === null ? "—" : pct(x.actual)}</td><td className="text-right font-mono">{x.target === null ? none : pct(x.target)}</td><td className="text-right font-mono">{x.diffPp === null ? "—" : pp(x.diffPp)}</td></tr>)}</tbody></table></div>}
    {pocket.rows.length > 0 && <p className="text-sm">{pocket.defined ? `Total des pondérations : ${pocket.rows.reduce((s, x) => s + (x.target ?? 0), 0).toFixed(2)} %` : "Aucun objectif ETF défini pour ce compte."} · Poche ETF : {eur(pocket.total)}</p>}
    {pocket.issues.map(i => <p key={i} role="alert" className="text-sm text-warning">{i}</p>)}
    {draft && <div className="space-y-3 rounded-md border border-border p-4 text-sm">
      <p className="text-xs text-muted-foreground">Un champ vide signifie « Objectif non défini » : l’ETF reste dans le compte, sans objectif. Videz tous les champs pour retirer les objectifs ETF de ce compte. Seules les pondérations de ce compte changent.</p>
      {editable.map(x => <label key={x.instrument.id} className="flex items-center justify-between gap-2">{x.instrument.name}<input aria-label={`${account.name} · ${x.instrument.name}`} inputMode="decimal" placeholder="non défini" className={input} value={draft[x.instrument.id] ?? ""} onChange={e => { setDraft({ ...draft, [x.instrument.id]: e.target.value }); setOk(false); }} /></label>)}
      <p className={off ? "text-destructive" : ""} role={off ? "alert" : undefined}>{filled.length ? `Total : ${total.toFixed(2)} %${off ? " — doit être 100 % pour ce compte" : ""}` : "Aucun objectif ETF pour ce compte."}</p>
      {invalid && <p role="alert" className="text-xs text-destructive">Chaque pondération doit être un nombre entre 0 et 100.</p>}
      {changes.length > 0 && !invalid && !off && <ul className="text-xs">{changes.map(x => <li key={x.instrument.id}>{x.instrument.name} : {show(before(x.instrument.id))} → {show(after(x.instrument.id))}</li>)}</ul>}
      <label className="flex items-start gap-2"><Checkbox checked={ok} disabled={!changes.length || invalid || off} onCheckedChange={c => setOk(c === true)} aria-label={`Confirmer les pondérations — ${account.name}`} /><span>Je confirme ces pondérations pour {account.name}.</span></label>
      {err && <p role="alert" className="text-xs text-destructive">{err}</p>}
      <div className="flex gap-2"><Button disabled={!ok || !changes.length || invalid || off || blocked} onClick={save}>Sauvegarder puis enregistrer</Button><Button variant="outline" onClick={() => setDraft(null)}>Annuler</Button></div>
    </div>}
    <details className="text-sm"><summary className="cursor-pointer font-medium">Historique des pondérations de ce compte ({history.length})</summary>
      {!history.length ? <p className="mt-2 text-xs text-muted-foreground">Aucune pondération enregistrée.</p> : <ul className="mt-2 space-y-1 text-xs">{[...history].reverse().map((t, k) => <li key={t.id} className="border-t border-border/60 pt-1"><span className="font-medium">{new Date(t.at).toLocaleString("fr-FR")}</span> — {t.weights.length ? t.weights.map(x => `${name(x.instrumentId)} ${pct(x.weight)}`).join(" · ") : "objectifs ETF retirés"}{k === 0 ? " · en vigueur" : ""}</li>)}</ul>}
    </details>
  </section>;
}
