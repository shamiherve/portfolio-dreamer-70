import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { Plus, Pencil, Power, RefreshCw, History, Trash2 } from "lucide-react";
import { useLocalRecord } from "@/lib/use-local-record";
import { LEDGER_KEY, emptyLedger, ledgerSchema } from "@/lib/ledger";
import { Button } from "@/components/ui/button";
import { usePortfolio } from "@/lib/use-portfolio";
import { useWealth } from "@/lib/use-wealth";
import { useFinancialRegistry } from "@/lib/use-financial-registry";
import { accountTypes, instrumentTypes, visibleAccounts, visibleInstruments, saveAccount, saveInstrument, appendValuation, recordQuoteValuation, effectiveValuations, valuationFromQuote, deletionBlockers, lastChange, deleteAccount, deleteInstrument, supportValue, type FinancialRegistry, type FinancialAccount, type FinancialInstrument, type Valuation } from "@/lib/financial-registry";
import { writeRegistry } from "@/lib/financial-storage";
import { snapshot } from "@/lib/local-transaction";
import { refreshMarket } from "@/lib/market.functions";
import { downloadJson } from "@/components/portfolio/target-editor";
import { FullBackupExport } from "@/components/portfolio/full-backup-export";
import { eur } from "@/lib/rebalance";
import { makeId } from "@/lib/portfolio";
import { AccountForm, InstrumentForm, ValuationForm } from "./financial-forms";
import { FinancialHistory } from "./financial-history";
import { buildWealthSnapshot } from "@/lib/wealth-snapshot";
import { AccountValues } from "./account-values";
import { ClassificationManager } from "./classification-manager";

type Editor = { kind: "account"; value: FinancialAccount } | { kind: "instrument"; value: FinancialInstrument } | { kind: "valuation"; value: Valuation; instrument: FinancialInstrument };
type Pending = { label: string; update: (r: FinancialRegistry) => FinancialRegistry; danger?: boolean; blockers?: string[]; fallback?: () => void };
export function FinancialManager({ focusInstrument }: { focusInstrument?: string } = {}) {
  const { portfolio, hydrated, error: pe } = usePortfolio();
  const { wealth, hydrated: wh, error: we } = useWealth();
  const { registry, ready, error, setRegistry } = useFinancialRegistry();
  const [editor, setEditor] = useState<Editor | null>(null);
  const [expected, setExpected] = useState<Record<string, string | null> | null>(null);
  const [tab, setTab] = useState<"accounts" | "instruments" | "values" | "classes">(focusInstrument ? "instruments" : "accounts");
  const [msg, setMsg] = useState("");
  const [failure, setFailure] = useState("");
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<Pending | null>(null);
  const [ack, setAck] = useState(false);
  const callMarket = useServerFn(refreshMarket);
  const ledger = useLocalRecord(LEDGER_KEY, emptyLedger, raw => ledgerSchema.parse(raw), "Grand livre illisible.");
  if (!hydrated || !wh || !ready || !ledger.ready) return <p className="p-8">Chargement des données locales…</p>;
  const accounts = visibleAccounts(registry, wealth);
  const instruments = visibleInstruments(registry, portfolio, wealth);
  const blocked = Boolean(error || pe || we || busy || ledger.error);
  const events = ledger.value.events;
  const today = new Date().toISOString().slice(0, 10);
  const current = buildWealthSnapshot(portfolio, wealth, registry, ledger.value, today);
  const name = (id: string) => accounts.find(a => a.id === id)?.name ?? id;
  function start(e: Editor) { setExpected(snapshot(localStorage)); setEditor(e); setFailure(""); setMsg(""); }
  function apply(update: (r: FinancialRegistry) => FinancialRegistry) {
    if (blocked || !expected) return;
    try {
      const next = writeRegistry(localStorage, update, expected, downloadJson);
      setRegistry(next); window.dispatchEvent(new Event("financial-registry-changed"));
      setEditor(null); setPending(null); setExpected(null); setFailure("");
      setMsg("Enregistré. Sauvegarde complète téléchargée ; positions et objectifs existants inchangés.");
    } catch (e) { setFailure(e instanceof Error ? e.message : "Enregistrement refusé."); }
  }
  function toggleAccount(a: FinancialAccount) { setExpected(snapshot(localStorage)); setPending({ label: `${a.active ? "Désactiver" : "Réactiver"} « ${a.name} » ?`, update: r => saveAccount(r, { ...a, active: !a.active }) }); }
  function toggleInstrument(i: FinancialInstrument) { setExpected(snapshot(localStorage)); setPending({ label: `${i.active ? "Désactiver" : "Réactiver"} « ${i.name} » ?`, update: r => saveInstrument(r, { ...i, active: !i.active }) }); }
  function askDelete(kind: "account" | "instrument", id: string, label: string, deactivate: () => void) {
    setExpected(snapshot(localStorage)); setAck(false);
    const blockers = deletionBlockers(registry, kind, id, events);
    setPending({ label: blockers.length ? `Suppression de « ${label} » impossible` : `Supprimer définitivement « ${label} » ?`, danger: true, blockers, fallback: deactivate,
      update: r => kind === "account" ? deleteAccount(r, id, events) : deleteInstrument(r, id, events) });
  }
  const valuationEditor = (i: FinancialInstrument, old?: Valuation) => start({ kind: "valuation", instrument: i, value: { id: makeId(), instrumentId: i.id, accountId: i.accountId, date: old?.date ?? new Date().toISOString().slice(0, 10), value: old?.value ?? 0, comment: old?.comment ?? "", at: new Date().toISOString(), supersedes: old?.id ?? null, externalFlow: old?.externalFlow ?? null, origin: "manual", quote: null } });
  async function requestQuote(i: FinancialInstrument) {
    const before = snapshot(localStorage); setBusy(true); setFailure("");
    try {
      const result = await callMarket({ data: { items: [{ id: i.id, name: i.name, isin: i.isin, ticker: i.ticker, exchange: i.exchange, currency: i.currency, kind: "quantity", userSymbol: null }] } });
      const q = result.results.find(x => x.id === i.id);
      if (!q) throw new Error("Aucun cours reçu ; valorisation manuelle disponible.");
      const v = valuationFromQuote(i, q, result.fx, result.at, makeId());
      recordQuoteValuation(registry, v, new Date().toISOString()); // refused here, before any confirmation, when a manual entry holds the day
      setExpected(before);
      setPending({ label: `Enregistrer ${eur(v.value)} au ${v.date} pour ${i.name} (${v.quote?.symbol}, ${v.quote?.exchange}) ?`, update: r => recordQuoteValuation(r, v, new Date().toISOString()) });
    } catch (e) { setFailure(e instanceof Error ? e.message : "Cours indisponible ; dernier montant conservé."); }
    finally { setBusy(false); }
  }
  return <main className="mx-auto max-w-7xl space-y-6 px-4 py-8 sm:px-6">
    <header className="space-y-2"><p className="text-xs uppercase tracking-wide text-muted-foreground">Portefeuille financier</p><h1 className="text-2xl font-semibold">Gérer mes comptes et instruments</h1></header>
    <FullBackupExport ready={!blocked} />
    {(error || pe || we || failure) && <p role="alert" className="text-sm text-destructive">{error ?? pe ?? we ?? failure}</p>}
    {msg && <p role="status" className="text-sm text-success">{msg}</p>}
    <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-3">
      <div role="tablist" aria-label="Gestion financière" className="flex flex-wrap gap-1">{([["accounts", "Comptes"], ["instruments", "Instruments"], ["values", "Valorisations"], ["classes", "Catégories et classes"]] as const).map(([id, label]) => <Button role="tab" aria-selected={tab === id} key={id} variant={tab === id ? "default" : "ghost"} size="sm" onClick={() => { setTab(id); setEditor(null); setPending(null); }}>{label}</Button>)}</div>
      {tab === "accounts" && <Button size="sm" disabled={blocked} onClick={() => start({ kind: "account", value: { id: makeId(), legacyId: null, name: "", type: "other", institution: "", currency: "EUR", openedAt: null, mode: "manual", active: true, targetAccountId: null } })}><Plus />Créer un compte</Button>}
      {tab === "instruments" && <Button size="sm" disabled={blocked || !accounts.some(a => a.active)} onClick={() => start({ kind: "instrument", value: { id: makeId(), legacyRef: null, accountId: accounts.find(a => !a.legacyId && a.active)?.id ?? accounts.find(a => a.active)?.id ?? "", name: "", isin: "", ticker: "", exchange: "", currency: "EUR", type: "other", mode: "manual", active: true, classId: null, quantity: 0 } })}><Plus />Créer un instrument</Button>}
    </div>
    {pending && <section role="dialog" aria-label="Confirmer la modification" className="space-y-3 border-l-2 border-warning bg-surface-muted p-4"><h2 className="font-semibold">{pending.label}</h2>
      {pending.blockers?.length ? <><p className="text-sm">Éléments encore liés (rien n’est supprimé automatiquement) :</p><ul className="list-disc pl-5 text-sm">{pending.blockers.map(b => <li key={b}>{b}</li>)}</ul><p className="text-sm">Solution sûre : désactivez l’élément, ou supprimez d’abord les éléments liés s’ils sont erronés.</p><div className="flex flex-wrap gap-2">{pending.fallback && <Button size="sm" variant="outline" disabled={blocked} onClick={pending.fallback}>Désactiver à la place</Button>}<Button size="sm" variant="ghost" onClick={() => setPending(null)}>Fermer</Button></div></>
      : <><p className="text-sm">{pending.danger ? "Aucune opération, valorisation ni position liée. Sauvegarde complète téléchargée avant suppression." : "Historique et transactions conservés. Sauvegarde complète avant toute écriture ; aucun objectif modifié."}</p>
      {pending.danger && <label className="flex items-start gap-2 text-sm"><input type="checkbox" checked={ack} onChange={e => setAck(e.target.checked)} />Je confirme la suppression définitive.</label>}
      <div className="flex flex-wrap gap-2"><Button size="sm" variant={pending.danger ? "destructive" : "default"} disabled={blocked || (pending.danger && !ack)} onClick={() => apply(pending.update)}>{pending.danger ? "Sauvegarder puis supprimer" : "Sauvegarder puis confirmer"}</Button><Button size="sm" variant="ghost" onClick={() => setPending(null)}>Annuler</Button></div></>}
    </section>}
    {editor?.kind === "account" && <AccountForm key={editor.value.id} initial={editor.value} wealth={wealth} cancel={() => setEditor(null)} save={a => apply(r => saveAccount(r, a))} />}
    {editor?.kind === "instrument" && <InstrumentForm key={editor.value.id} initial={editor.value} wealth={wealth} accounts={accounts} hasHistory={registry.valuations.some(v => v.instrumentId === editor.value.id)} cancel={() => setEditor(null)} save={i => apply(r => saveInstrument(r, i))} />}
    {editor?.kind === "valuation" && <ValuationForm key={editor.value.id} initial={editor.value} instrument={editor.instrument} cancel={() => setEditor(null)} save={v => apply(r => appendValuation(r, { ...v, at: new Date().toISOString() }, new Date().toISOString()))} />}
    {(tab === "accounts" || tab === "instruments") && <RegistryJournal registry={registry} kind={tab === "accounts" ? "account" : "instrument"} />}
    {tab === "classes" && <ClassificationManager wealth={current.objectives} blocked={blocked} classCounts={instruments.reduce<Record<string, number>>((m, i) => { if (i.classId) m[i.classId] = (m[i.classId] ?? 0) + 1; return m; }, {})} />}
    {tab === "accounts" && <>
      {!blocked && <AccountValues snapshot={current} />}
      <div className="overflow-x-auto"><table className="w-full min-w-[720px] text-left text-sm"><thead className="text-xs text-muted-foreground"><tr>{["Compte", "Type", "Établissement", "Objectif", "Devise", "Ouverture", "Valorisation", "Statut", ""].map((h, k) => <th key={k} className="p-2">{h}</th>)}</tr></thead><tbody>{accounts.map(a => <tr key={a.id} className="border-t border-border"><td className="p-2 font-medium">{a.name}</td><td className="p-2">{accountTypes[a.type]}</td><td className="p-2">{a.institution || "Non renseigné"}</td><td className="p-2">{a.legacyId ? "Objectif du compte" : a.targetAccountId ? `Partagé avec ${wealth.accounts.find(x => x.id === a.targetAccountId)?.name ?? a.targetAccountId}` : (() => { const o = current.objectives.accounts.find(x => x.id === a.id); return o && o.targetDefined !== false ? `Propre : ${o.target} %` : "Propre : non défini"; })()}</td><td className="p-2">{a.currency}</td><td className="p-2">{a.openedAt ?? "—"}</td><td className="p-2">{a.mode === "auto" ? "Automatique" : "Manuelle"}</td><td className="p-2">{a.active ? "Actif" : "Inactif"}<Changed at={lastChange(registry, "account", a.id)} /></td><td className="p-2"><div className="flex gap-1"><Button size="icon" variant="ghost" title={`Modifier ${a.name}`} aria-label={`Modifier le compte ${a.name}`} disabled={blocked} onClick={() => start({ kind: "account", value: a })}><Pencil /></Button><Button size="icon" variant="ghost" title={a.active ? "Désactiver" : "Réactiver"} aria-label={`${a.active ? "Désactiver" : "Réactiver"} le compte ${a.name}`} disabled={blocked} onClick={() => toggleAccount(a)}><Power /></Button>{!a.legacyId && <Button size="icon" variant="ghost" title="Supprimer" aria-label={`Supprimer le compte ${a.name}`} disabled={blocked} onClick={() => askDelete("account", a.id, a.name, () => toggleAccount({ ...a, active: true }))}><Trash2 /></Button>}</div></td></tr>)}</tbody></table></div>
      <p className="text-xs text-muted-foreground">Objectifs actuels : {current.objectives.accounts.map(a => `${a.name} ${a.targetDefined === false ? "non défini" : `${a.target} %`}`).join(" · ")}. Créer ou modifier un compte ne change aucun objectif : les pourcentages se règlent dans Allocation cible → Modifier les objectifs. Un compte sans objectif reste compté dans le patrimoine et signalé.</p>
    </>}
    {tab === "instruments" && <div className="overflow-x-auto"><table className="w-full min-w-[880px] text-left text-sm"><thead className="text-xs text-muted-foreground"><tr>{["Instrument", "Compte", "Type", "ISIN / ticker", "Place / devise", "Valorisation", "Statut", ""].map((h, k) => <th key={k} className="p-2">{h}</th>)}</tr></thead><tbody>{instruments.map(i => <tr key={i.id} className={`border-t border-border ${i.id === focusInstrument ? "bg-secondary" : ""}`} aria-current={i.id === focusInstrument ? "true" : undefined}><td className="p-2 font-medium">{i.name}{i.legacyRef && <p className="text-xs font-normal text-muted-foreground">Position existante</p>}</td><td className="p-2">{name(i.accountId)}</td><td className="p-2">{instrumentTypes[i.type]}</td><td className="p-2 font-mono text-xs">{i.isin || "Sans ISIN"}<br />{i.ticker || "Sans ticker"}</td><td className="p-2">{i.exchange || "—"} / {i.currency}</td><td className="p-2">{i.mode === "auto" ? "Automatique" : "Manuelle"}</td><td className="p-2">{i.active ? "Actif" : "Inactif"}<Changed at={lastChange(registry, "instrument", i.id)} /></td><td className="p-2"><div className="flex gap-1"><Button size="icon" variant="ghost" title="Modifier" aria-label={`Modifier l’instrument ${i.name}`} disabled={blocked} onClick={() => start({ kind: "instrument", value: i })}><Pencil /></Button><Button size="icon" variant="ghost" title={i.active ? "Désactiver" : "Réactiver"} aria-label={`${i.active ? "Désactiver" : "Réactiver"} l’instrument ${i.name}`} disabled={blocked} onClick={() => toggleInstrument(i)}><Power /></Button>{!i.legacyRef && <Button size="icon" variant="ghost" title="Supprimer" aria-label={`Supprimer l’instrument ${i.name}`} disabled={blocked} onClick={() => askDelete("instrument", i.id, i.name, () => toggleInstrument({ ...i, active: true }))}><Trash2 /></Button>}{!i.legacyRef && <Button size="icon" variant="ghost" title="Valorisations" aria-label={`Valorisations de ${i.name}`} onClick={() => { setTab("values"); }}><History /></Button>}</div></td></tr>)}</tbody></table></div>}
    {tab === "values" && <>
      <div className="overflow-x-auto"><table className="w-full min-w-[620px] text-left text-sm"><thead className="text-xs text-muted-foreground"><tr><th className="p-2">Support</th><th className="p-2">Compte</th><th className="num p-2">Dernière valeur (€)</th><th className="p-2">Date effective</th><th className="p-2" /></tr></thead><tbody>{instruments.filter(i => !i.legacyRef).map(i => { const sv = current.supports.find(l => l.instrument.id === i.id) ?? supportValue(registry, i, events, today); const v = sv.valuation; const a = accounts.find(x => x.id === i.accountId); const line = current.lines.find(l => l.id === i.id); return <tr key={i.id} className="border-t border-border"><td className="p-2">{i.name}{!i.active && " (inactif)"}</td><td className="p-2">{name(i.accountId)}</td><td className="num p-2 font-mono">{sv.value !== null ? eur(sv.value) : sv.flows.length ? "Indisponible (retraits supérieurs à la valeur)" : "Non renseignée"}{sv.direct && sv.flows.length > 0 && <p className="whitespace-normal font-sans text-xs text-muted-foreground">dont affectations après la dernière valeur : {eur(sv.flow)}</p>}</td><td className="p-2">{line?.date ?? v?.date ?? "—"}</td><td className="p-2"><div className="flex flex-wrap gap-1"><Button size="sm" variant="outline" disabled={blocked || !i.active || !a?.active} onClick={() => valuationEditor(i)}><Plus />Saisir une valeur</Button>{i.mode === "auto" && <Button size="icon" variant="ghost" title="Actualiser le cours" aria-label={`Actualiser ${i.name}`} disabled={blocked || !i.active || !a?.active || i.quantity <= 0} onClick={() => void requestQuote(i)}><RefreshCw /></Button>}</div></td></tr>; })}</tbody></table></div>
      {!instruments.some(i => !i.legacyRef) && <p className="text-sm text-muted-foreground">Aucun nouveau support enregistré. <Link to="/positions" className="underline">Positions existantes</Link></p>}
      {registry.valuations.length > 0 && <section className="space-y-3"><h2 className="text-lg font-semibold">Toutes les valorisations et corrections</h2><div className="overflow-x-auto"><table className="w-full min-w-[680px] text-left text-xs"><thead><tr>{["Date", "Instrument", "Compte", "Valeur €", "Commentaire", "État", ""].map((h, k) => <th key={k} className={`p-2 font-medium text-muted-foreground ${k === 3 ? "num" : ""}`}>{h}</th>)}</tr></thead><tbody>{[...registry.valuations].reverse().map(v => { const i = instruments.find(x => x.id === v.instrumentId); const effective = effectiveValuations(registry).some(x => x.id === v.id); return <tr key={v.id} className="border-t border-border"><td className="whitespace-nowrap p-2">{v.date}</td><td className="p-2">{i?.name}</td><td className="p-2">{name(v.accountId)}</td><td className="num p-2 font-mono">{eur(v.value)}</td><td className="max-w-64 break-words p-2">{v.comment || "—"}</td><td className="p-2">{effective ? v.supersedes ? "Correction active" : "Active" : "Ancienne valeur conservée"}<Changed at={v.at} label="Saisie le" /></td><td className="p-2">{i && effective && <Button size="icon" variant="ghost" title="Corriger la valorisation" aria-label={`Corriger ${i.name} du ${v.date}`} disabled={blocked || !i.active || !accounts.find(a => a.id === i.accountId)?.active} onClick={() => valuationEditor(i, v)}><Pencil /></Button>}</td></tr>; })}</tbody></table></div></section>}
      <p className="text-sm">Nouveaux supports actifs valorisés : <strong className="font-mono">{eur(current.additionalInvested)}</strong> · inclus dans la valeur réelle des comptes.</p>
      <p className="text-xs text-muted-foreground">Fonds euros et supports manuels : aucune cotation recherchée. Sur un contrat d’assurance-vie, un versement reste en liquidités non investies : pour l’affecter à un support (ex. fonds euro), saisissez dans Historique un « Achat » sur ce support (montant seul). Intérêts : saisissez la nouvelle valeur constatée, ou une opération « Intérêts / revalorisation » dans Historique, jamais les deux pour le même montant.</p>
      <FinancialHistory registry={registry} wealth={wealth} events={events} />
    </>}
  </main>;
}
const when = (at: string) => new Date(at).toLocaleString("fr-FR");
function Changed({ at, label = "Modifié le" }: { at: string | null; label?: string }) {
  return at ? <span className="block text-xs text-muted-foreground">{label} {when(at)}</span> : null;
}
const actions = { creation: "Création", modification: "Modification", activation: "Réactivation", desactivation: "Désactivation", suppression: "Suppression" } as const;
const fieldLabels: Record<string, string> = { name: "Nom", type: "Type", institution: "Établissement", targetAccountId: "Enveloppe cible", currency: "Devise", openedAt: "Ouverture", mode: "Valorisation", active: "Statut", accountId: "Compte", isin: "ISIN", ticker: "Ticker", exchange: "Place", classId: "Classe", quantity: "Quantité", price: "Cours", fxRate: "Taux de change", value: "Valorisation (€)", priceDate: "Date du cours" };
const show = (v: unknown) => v === null || v === undefined || v === "" ? "—" : typeof v === "boolean" ? (v ? "actif" : "inactif") : String(v);
/** Append-only trace of changes made here; changes made before the journal existed are not reconstructed. */
function RegistryJournal({ registry, kind }: { registry: FinancialRegistry; kind: "account" | "instrument" }) {
  const items = [...(registry.journal ?? [])].filter(j => j.kind === kind).reverse();
  return <details className="rounded-md border border-border p-3 text-xs">
    <summary className="cursor-pointer text-sm font-medium">Journal des modifications ({items.length})</summary>
    {!items.length ? <p className="mt-2 text-muted-foreground">Aucune modification enregistrée depuis l’activation du journal.</p>
      : <ul className="mt-2 space-y-2">{items.map(j => { const label = String((j.after ?? j.before)?.["name"] ?? j.itemId); const diffs = j.before && j.after ? Object.keys(fieldLabels).filter(k => JSON.stringify(j.before![k]) !== JSON.stringify(j.after![k])) : [];
        return <li key={j.id} className="border-t border-border/60 pt-2"><p><span className="font-medium">{actions[j.action]}</span> · {label} · {when(j.at)}</p>{diffs.map(k => <p key={k} className="ml-3">{fieldLabels[k]} : {show(j.before![k])} → {show(j.after![k])}</p>)}</li>; })}</ul>}
  </details>;
}
