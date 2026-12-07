import { useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import { Button } from "@/components/ui/button";
import { Plus, Download, Upload, ArrowUpRight, Save, RefreshCw } from "lucide-react";
import { usePortfolio } from "@/lib/use-portfolio";
import { useQuotes } from "@/lib/use-quotes";
import { exportBackup, parseBackup, purchaseProposal, SIMULATIONS_KEY, PORTFOLIO_KEY, type Backup, type Position } from "@/lib/portfolio";
import { eur, pct, pp } from "@/lib/rebalance";
import { downloadJson } from "./target-editor";
import { PurchasePlanner } from "./purchase-planner";
import { atomicFinancialEdit, financialChanges, journalPositionEdit, type FieldChange } from "@/lib/financial-edit";
import { FinancialEditConfirm } from "@/components/wealth/financial-edit-confirm";
import { notifyLocalData } from "@/lib/local-data-events";
import { REGISTRY_KEY } from "@/lib/financial-registry";
import { useFinancialRegistry } from "@/lib/use-financial-registry";
import { useLocalRecord } from "@/lib/use-local-record";
import { LEDGER_KEY, emptyLedger, ledgerSchema } from "@/lib/ledger";
import { peaPositions } from "@/lib/pea-pocket";

const etfLabels = { quantity: "Nombre de parts", price: "Dernier cours connu (€)", priceDate: "Date du cours" } as const;

const field = "w-full rounded-md border border-input bg-surface px-2 py-2 text-sm outline-none focus:ring-1 focus:ring-ring";
const nonnegative = (s: string) => Math.max(0, Number(s) || 0);
const timestamp = (s: string | null | undefined) => s ? new Date(s).toLocaleString("fr-FR", { timeZone: "Europe/Paris" }) : "Aucune";

function PositionForm({ position, onSave, onCancel }: { position: Position; onSave: (p: Position) => void; onCancel: () => void }) {
  const [draft, setDraft] = useState(position);
  const [message, setMessage] = useState("");
  return <form onSubmit={(e) => {
    e.preventDefault();
    if (draft.price !== null && !draft.priceDate) { setMessage("Renseignez la date du cours."); return; }
    try { onSave(draft); } catch (err) { setMessage(err instanceof Error ? err.message : "Saisie invalide."); }
  }} className="space-y-4 border-y border-border bg-surface-muted/50 py-5">
    <h3 className="font-medium">Modifier la position</h3>
    <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
      <label className="space-y-1 text-xs text-muted-foreground">Nom de l’ETF<input required className={field} value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} /></label>
      <label className="space-y-1 text-xs text-muted-foreground">ISIN<input className={field} value={draft.isin} onChange={(e) => setDraft({ ...draft, isin: e.target.value })} /></label>
      <label className="space-y-1 text-xs text-muted-foreground">Nombre de parts<input className={field} type="number" min="0" step="any" value={draft.quantity} onChange={(e) => setDraft({ ...draft, quantity: nonnegative(e.target.value) })} /></label>
      <label className="space-y-1 text-xs text-muted-foreground">Dernier cours connu (€)<input className={field} type="number" min="0.000001" step="any" value={draft.price ?? ""} placeholder="Non renseigné" onChange={(e) => setDraft({ ...draft, price: e.target.value && Number(e.target.value) > 0 ? Number(e.target.value) : null, priceDate: e.target.value && Number(e.target.value) > 0 ? draft.priceDate : null })} /></label>
      <label className="space-y-1 text-xs text-muted-foreground">Date du cours<input className={field} type="date" disabled={draft.price === null} value={draft.priceDate ?? ""} onChange={(e) => setDraft({ ...draft, priceDate: e.target.value || null })} /></label>
      <div className="space-y-1 text-xs text-muted-foreground"><span>Valeur de la position</span><p className="py-2 font-mono text-lg text-foreground">{draft.price === null && draft.quantity > 0 ? "Non valorisée" : eur(draft.quantity * (draft.price ?? 0))}</p></div>
    </div>
    <div className="flex gap-2"><Button type="submit" size="sm"><Save />Enregistrer la position</Button><Button type="button" size="sm" variant="ghost" onClick={onCancel}>Annuler</Button></div>
    {message && <p role="alert" className="text-sm text-destructive">{message}</p>}
  </form>;
}

export function Dashboard() {
  const { portfolio, hydrated, error, commit, restore } = usePortfolio();
  const [editing, setEditing] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  const [pending, setPending] = useState<Backup | null>(null);
  const quotes = useQuotes(hydrated && !error, editing !== null || pending !== null, commit);
  const file = useRef<HTMLInputElement>(null);
  const fin = useFinancialRegistry();
  const ledger = useLocalRecord(LEDGER_KEY, emptyLedger, raw => ledgerSchema.parse(raw), "Grand livre illisible.");
  // PEA pocket: the reference ETF plus any PEA ETF created in Gestion that received a weight (same list when there is none).
  const pocket = peaPositions(portfolio, fin.registry, ledger.value.events, new Date().toISOString().slice(0, 10));
  const extras = pocket.slice(portfolio.positions.length);
  const proposal = purchaseProposal(pocket, portfolio.budget);
  const result = proposal.continuous;
  const currentMaxGap = Math.max(0, ...result.lines.map((line) => Math.abs(line.currentWeight - line.target)));
  const active = portfolio.targets.find((t) => t.id === portfolio.activeTargetId);
  const run = (fn: () => void, success?: string) => {
    try { fn(); if (success) setMessage(success); }
    catch (e) { setMessage(e instanceof Error && !e.message.startsWith("[") ? e.message : "Données invalides : vérifiez les nombres et les dates."); }
  };
  const edit = portfolio.positions.find((p) => p.id === editing);
  const [etfPending, setEtfPending] = useState<{ p: Position; changes: FieldChange[] } | null>(null);
  const applyEtf = (p: Position) => { if (!edit) return; const changedPrice = p.price !== edit.price || p.priceDate !== edit.priceDate; const changedIsin = p.isin !== edit.isin; commit(current => ({ ...current, positions: current.positions.map((pos) => pos.id === p.id ? { ...p, ...(changedPrice || changedIsin ? { priceSource: "manual" as const, quoteUpdatedAt: null, tradeTimestamp: changedIsin ? null : pos.tradeTimestamp } : { price: pos.price, priceDate: pos.priceDate, tradeTimestamp: pos.tradeTimestamp, quoteUpdatedAt: pos.quoteUpdatedAt, priceSource: pos.priceSource }) } : pos), updatedAt: new Date().toISOString() })); setEditing(null); setMessage("Position enregistrée."); };
  return <main className="mx-auto max-w-7xl space-y-8 px-4 py-8 sm:px-6">
    <header className="flex flex-wrap items-start justify-between gap-4"><div className="space-y-2"><p className="font-mono text-[10px] uppercase tracking-widest text-muted-foreground">PEA · Approximation MSCI ACWI</p><h1 className="text-2xl font-semibold">Mon portefeuille ETF</h1><p className="text-xs text-muted-foreground">Euronext · Dernières transactions différées en EUR · Heure de Paris</p></div><div className="flex flex-wrap gap-2">
      <Button size="sm" variant="outline" disabled={!hydrated || Boolean(error) || quotes.loading || editing !== null || pending !== null} onClick={() => void quotes.refresh()}><RefreshCw className={quotes.loading ? "animate-spin motion-reduce:animate-none" : ""} />{quotes.loading ? "Actualisation…" : "Actualiser les cours"}</Button>
      <Button size="sm" variant="outline" disabled={!hydrated} onClick={() => run(() => downloadJson(exportBackup(portfolio, JSON.parse(localStorage.getItem(SIMULATIONS_KEY) ?? "[]")), "equilibre-sauvegarde.json"), "Sauvegarde exportée.")}><Download />Exporter la sauvegarde</Button>
      <Button size="sm" variant="outline" disabled={!hydrated} onClick={() => file.current?.click()}><Upload />Importer une sauvegarde</Button>
      <input ref={file} aria-label="Importer une sauvegarde" type="file" className="hidden" accept=".json,application/json" onChange={async (e) => {
        const f = e.target.files?.[0]; if (!f) return;
        try { setPending(parseBackup(await f.text())); setMessage(""); } catch { setMessage("Import refusé : fichier invalide ou version non reconnue. Vos données restent intactes."); }
        e.target.value = "";
      }} />
    </div></header>
    <p className="border-l-2 border-warning pl-3 text-xs text-muted-foreground">Données conservées dans ce navigateur uniquement. Exportez régulièrement une sauvegarde ; effacer les données du navigateur les supprimera.</p>
    {!hydrated && <p role="status" className="text-sm text-muted-foreground">Chargement des données locales…</p>}
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {quotes.status && <p role={quotes.failed ? "alert" : "status"} className={`text-sm ${quotes.failed ? "text-warning" : "text-muted-foreground"}`}>{quotes.status}</p>}
    {message && <p role="status" className="text-sm text-muted-foreground">{message}</p>}
    {pending && <section role="dialog" aria-label="Confirmer le remplacement des données" className="space-y-3 rounded-md border border-border bg-surface p-5"><h2 className="font-semibold">Remplacer les données existantes ?</h2><p className="text-sm text-muted-foreground">Cette sauvegarde remplacera les positions, cibles, transactions et simulations de ce navigateur ({pending.portfolio.positions.length} positions, {pending.simulations.length} simulations). Exportez d’abord vos données actuelles si nécessaire.</p><div className="flex flex-wrap gap-2"><Button size="sm" onClick={() => run(() => { restore(pending); setPending(null); setEditing(null); }, "Sauvegarde importée.")}>Confirmer le remplacement</Button><Button size="sm" variant="outline" onClick={() => setPending(null)}>Annuler</Button></div></section>}
    <section className="grid gap-6 border-y border-border py-6 sm:grid-cols-2 lg:grid-cols-4">
      <div><p className="text-xs text-muted-foreground">Valeur totale des positions</p><p className="mt-2 font-mono text-2xl">{proposal.missingValuation ? "Incomplète" : eur(result.total)}</p>{proposal.missingValuation && <p className="mt-1 text-xs text-warning">Valeur connue : {eur(result.total)}</p>}</div>
      <div><p className="text-xs text-muted-foreground">Prochain versement</p><label className="mt-2 flex items-center gap-2"><input aria-label="Montant du prochain versement" type="number" min="0" step="any" disabled={!hydrated} value={portfolio.budget} onChange={(e) => run(() => commit({ ...portfolio, budget: nonnegative(e.target.value) }))} className="w-full max-w-44 rounded-md border border-input bg-surface px-2 py-1 font-mono text-xl outline-none focus:ring-1 focus:ring-ring" /><span className="text-muted-foreground">€</span></label></div>
      <div><p className="text-xs text-muted-foreground">Dernière mise à jour du flux réussie</p><p className="mt-2 text-sm">{timestamp(portfolio.feedUpdatedAt)}</p><p className="mt-1 text-[11px] text-muted-foreground">Dernière lecture réussie : {timestamp(portfolio.quotesCheckedAt)}</p><p className="mt-1 text-[11px] text-muted-foreground">Dernière modification du portefeuille : {timestamp(portfolio.updatedAt)}</p></div>
      <div><p className="text-xs text-muted-foreground">Écart maximal actuel</p><p className="mt-2 font-mono text-2xl">{proposal.valid ? `${currentMaxGap.toFixed(2)} pp` : "—"}</p><p className="mt-1 text-xs text-muted-foreground">Hors liquidités · Avant les achats proposés</p></div>
    </section>
    <section className="space-y-4"><div className="flex flex-wrap items-center justify-between gap-3"><h2 className="text-base font-semibold">Positions détenues</h2><Button asChild variant="outline" size="sm"><Link to="/gestion"><Plus />Gérer mes instruments</Link></Button></div>
    <div className="overflow-x-auto"><table className="w-full text-left text-sm"><thead className="border-b border-border bg-surface-muted/50 text-[11px] text-muted-foreground"><tr><th className="px-3 py-3">ETF / ISIN</th><th className="px-3 text-right">Parts</th><th className="px-3 text-right">Cours / date</th><th className="px-3 text-right">Valeur</th><th className="px-3 text-right">Réel</th><th className="px-3 text-right">Cible</th><th className="px-3 text-right">Écart</th><th /></tr></thead><tbody>
      {portfolio.positions.map((p, i) => { const line = result.lines[i]; return <tr key={p.id} className="border-b border-border"><td className="min-w-48 px-3 py-4"><Button className="h-auto max-w-80 whitespace-normal p-0 text-left text-sm" variant="link" disabled={!hydrated} onClick={() => setEditing(p.id)}>{p.name}</Button><span className="mt-1 block font-mono text-[10px] text-muted-foreground">{p.isin || "ISIN non renseigné"}</span></td><td className="px-3 text-right font-mono">{p.quantity}</td><td className="min-w-28 px-3 text-right font-mono text-xs">{p.price === null ? "Non renseigné" : eur(p.price)}<span className="mt-1 block text-[10px] text-muted-foreground">{p.priceDate ?? "Date absente"}</span></td><td className="whitespace-nowrap px-3 text-right font-mono text-xs">{p.quantity > 0 && p.price === null ? "—" : eur(line?.value ?? 0)}</td><td className="px-3 text-right font-mono text-xs">{proposal.missingValuation ? "—" : pct(line?.currentWeight ?? 0)}</td><td className="px-3 text-right font-mono text-xs">{pct(p.target)}</td><td className="whitespace-nowrap px-3 text-right font-mono text-xs text-muted-foreground">{proposal.missingValuation ? "—" : pp((line?.currentWeight ?? 0) - p.target)}</td><td className="px-2"></td></tr>; })}
      {extras.map((p, k) => { const line = result.lines[portfolio.positions.length + k]; return <tr key={p.id} className="border-b border-border"><td className="min-w-48 px-3 py-4"><span className="text-sm">{p.name}</span><span className="mt-1 block font-mono text-[10px] text-muted-foreground">{p.isin || "ISIN non renseigné"} · géré dans Gestion</span></td><td className="px-3 text-right font-mono">{p.quantity}</td><td className="min-w-28 px-3 text-right font-mono text-xs">{p.price === null ? "Non renseigné" : eur(p.price)}<span className="mt-1 block text-[10px] text-muted-foreground">{p.priceDate ?? "Date absente"}</span></td><td className="whitespace-nowrap px-3 text-right font-mono text-xs">{p.quantity > 0 && p.price === null ? "—" : eur(line?.value ?? 0)}</td><td className="px-3 text-right font-mono text-xs">{proposal.missingValuation ? "—" : pct(line?.currentWeight ?? 0)}</td><td className="px-3 text-right font-mono text-xs">{pct(p.target)}</td><td className="whitespace-nowrap px-3 text-right font-mono text-xs">{proposal.valid && line ? pp(line.currentWeight - p.target) : "—"}</td><td /></tr>; })}
    </tbody></table></div>
    {edit && !etfPending && <PositionForm key={edit.id} position={edit} onCancel={() => setEditing(null)} onSave={(p) => { const changes = financialChanges(edit, p, etfLabels); if (changes.length) setEtfPending({ p, changes }); else applyEtf(p); }} />}
    {etfPending && <FinancialEditConfirm changes={etfPending.changes} onConfirm={() => { const { p, changes } = etfPending; setEtfPending(null); try { atomicFinancialEdit(localStorage, PORTFOLIO_KEY, () => journalPositionEdit(localStorage, `etf:${p.id}`, p.name, changes), () => applyEtf(p)); notifyLocalData([REGISTRY_KEY, PORTFOLIO_KEY]); window.dispatchEvent(new Event("financial-registry-changed")); } catch (err) { notifyLocalData([REGISTRY_KEY, PORTFOLIO_KEY]); setEditing(null); setMessage(err instanceof Error ? err.message : "Enregistrement impossible."); } }} onCancel={() => setEtfPending(null)} />}
    <ul className="grid gap-2 text-xs text-muted-foreground sm:grid-cols-2">{portfolio.positions.map(p => <li key={p.id}><span className="font-mono">{p.isin || p.name}</span> · {p.priceSource === "euronext" ? "Euronext" : "Saisie manuelle"}<span className="mt-1 block">{p.priceSource === "manual" && p.tradeTimestamp ? "Dernière transaction Euronext reçue" : "Dernière transaction"} : {timestamp(p.tradeTimestamp)}</span></li>)}</ul>
    {Boolean(portfolio.quoteHistory?.length) && <details className="text-xs"><summary className="cursor-pointer text-muted-foreground">Historique des cours Euronext ({portfolio.quoteHistory?.length})</summary><div className="mt-3 max-h-64 overflow-auto"><table className="w-full text-left"><thead><tr><th className="p-2">ISIN</th><th className="p-2">Cours EUR</th><th className="p-2">Transaction (Paris)</th><th className="p-2">Mise à jour du flux (Paris)</th></tr></thead><tbody>{[...(portfolio.quoteHistory ?? [])].reverse().map((q, i) => <tr key={i} className="border-t border-border"><td className="whitespace-nowrap p-2 font-mono">{q.isin}</td><td className="whitespace-nowrap p-2 font-mono">{eur(q.price)}</td><td className="whitespace-nowrap p-2">{timestamp(q.tradeTimestamp)}</td><td className="whitespace-nowrap p-2">{timestamp(q.updateTimestamp)}</td></tr>)}</tbody></table></div></details>}
    <div className="flex flex-wrap justify-between gap-3 text-xs"><span className={result.targetsValid ? "text-success" : "text-warning"}>Total des cibles : {result.targetSum.toFixed(2)} %{!result.targetsValid && " · Pondérations à renseigner"}</span><Button asChild size="sm" variant="link" className="h-auto p-0"><Link to="/targets">Modifier les pondérations cibles<ArrowUpRight /></Link></Button></div>
    {active && <p className="text-xs text-muted-foreground">Cibles du {active.date} · Source : {active.source}</p>}
    </section>
    {hydrated && <PurchasePlanner portfolio={portfolio} positions={pocket} />}
    <section className="space-y-5 border-t border-border pt-7"><h2 className="font-semibold">Historique des transactions</h2>
      <Button asChild size="sm" variant="outline"><Link to="/historique"><Plus />Ajouter une opération dans Historique</Link></Button>
      {!portfolio.transactions.length && <p className="text-sm text-muted-foreground">Aucune transaction enregistrée.</p>}
      <ul className="divide-y divide-border">{portfolio.transactions.map((t) => <li key={t.id} className="flex flex-wrap justify-between gap-3 py-3 text-sm"><span><span className={t.type === "buy" ? "text-success" : "text-destructive"}>{t.type === "buy" ? "Achat" : "Vente"}</span> · {t.name}<span className="mt-1 block text-xs text-muted-foreground">{t.date}</span></span><span className="font-mono text-xs">{t.quantity} parts × {eur(t.price)} = {eur(t.quantity * t.price)}</span></li>)}</ul>
    </section>
    <footer className="space-y-2 border-t border-border py-6 text-xs text-muted-foreground"><p>Approximation du MSCI ACWI. Les calculs ne constituent pas un conseil en investissement.</p><p>Source : Euronext, données différées MiFID II. Dernières transactions disponibles, pas des cours de clôture officiels. <a className="underline" href="https://shamiherve.github.io/euronext-etf-quotes/" target="_blank" rel="noreferrer">Attribution et avertissement Euronext</a></p></footer>
  </main>;
}