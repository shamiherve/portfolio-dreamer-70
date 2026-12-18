import { useEffect, useMemo, useRef, useState } from "react";
import { FileSpreadsheet, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { FullBackupExport } from "@/components/portfolio/full-backup-export";
import { readCompleteBackup, snapshot, type CompleteBackup } from "@/lib/backup-restoration";
import { assertNoPendingTransaction } from "@/lib/local-transaction";
import { fieldLabels, detectMapping, previewHistory, readHistoryFile, type Field, type ImportOptions, type ImportSheet, type RowOverride } from "@/lib/history-import";
import { operationLabels, operationTypes, RECONCILIATION, instruments, type OperationType } from "@/lib/ledger";
import { bankDefaults, auditSourceSheet } from "@/lib/history-source-audit";
import { isConsolidatedSource, normalizeConsolidated } from "@/lib/history-consolidated";
import { confirmedWorkbookOptions, finalHistoryReview } from "@/lib/history-final-review";
import { FinalOverview } from "./final-overview";
import { ConsolidatedImport } from "./consolidated-import";
import { SourceReport } from "./source-report";
import { ManualOperations } from "./manual-operations";
import { RemoteBackupList } from "./remote-backup-list";
import { AutoBackupPanel } from "./auto-backup-panel";
import { BackupAccess } from "./backup-access";
import { StorageStatus } from "./storage-status";
import { subscribeLocalData } from "@/lib/local-data-events";
import { DATA_KEYS } from "@/lib/local-transaction";

const inputClass = "w-full rounded-md border border-input bg-surface px-3 py-2 text-sm outline-none focus:ring-1 focus:ring-ring";
const money = (n: number, currency = "EUR") => new Intl.NumberFormat("fr-FR", { style: "currency", currency, maximumFractionDigits: 2 }).format(n);
const statusLabels = { valid: "Admissible techniquement", review: "À vérifier", duplicate: "Doublon exclu", "existing-etf": "ETF existant exclu", ignored: "Ignorée" };
const initialOptions: ImportOptions = { accountId: "pea", broker: "fortuneo", file: "", headerRow: 1, mapping: {}, decimal: "comma", timezone: "Europe/Paris", currency: "EUR", amountBasis: "unknown", importedAt: "", overrides: {} };

export function HistoryWorkbench() {
  const [data, setData] = useState<CompleteBackup | null>(null);
  const [expected, setExpected] = useState<Record<string, string | null> | null>(null);
  const [sheets, setSheets] = useState<ImportSheet[]>([]);
  const [sheetIndex, setSheetIndex] = useState(0);
  const [options, setOptions] = useState(initialOptions);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [usualBrowser, setUsualBrowser] = useState(false);
  const [readAt, setReadAt] = useState("");
  const [sheetOptions, setSheetOptions] = useState<Record<number, ImportOptions>>({});
  const [page, setPage] = useState(0); const [cashObserved, setCashObserved] = useState("");
  const file = useRef<HTMLInputElement>(null);
  const expectedRef = useRef<Record<string, string | null> | null>(null);
  const reload = () => {
    try { assertNoPendingTransaction(localStorage); setUsualBrowser(false); setReadAt(new Date().toISOString()); setData(readCompleteBackup(localStorage).backup); const next = snapshot(localStorage); expectedRef.current = next; setExpected(next); setError(""); }
    catch (e) { setData(null); setError(`Lecture bloquée : ${e instanceof Error ? e.message : "données invalides"}. Aucune donnée remplacée.`); }
  };
  useEffect(() => {
    reload();
    const readChanged = () => { if (expectedRef.current && JSON.stringify(snapshot(localStorage)) !== JSON.stringify(expectedRef.current)) reload(); };
    return subscribeLocalData(DATA_KEYS, readChanged);
  }, []);
  const sheet = sheets[sheetIndex];
  const result = useMemo(() => {
    if (!sheet || !data) return { preview: null, error: "" };
    try { return { preview: previewHistory(sheet, options, data.portfolio, data.wealth, data.ledger), error: "" }; }
    catch (e) { return { preview: null, error: e instanceof Error ? e.message : "Fichier invalide." }; }
  }, [sheet, options, data]);
  const preview = result.preview;
  const update = (patch: Partial<ImportOptions>) => { const next = { ...options, ...patch }; setOptions(next); setSheetOptions(all => ({ ...all, [sheetIndex]: next })); setPage(0); };
  const override = (row: number, patch: RowOverride) => update({ overrides: { ...options.overrides, [row]: { ...options.overrides[row], ...patch } } });
  const reference = RECONCILIATION[options.accountId];
  const eur = preview?.cash.find(c => c.currency === "EUR");
  const ledgerEvents = data?.ledger.events ?? [];
  const allOptions = sheets.map((_, i) => i === sheetIndex ? options : sheetOptions[i] ?? initialOptions);
  const finalReview = useMemo(() => {
    if (!data || !sheets.length) return null;
    try { return finalHistoryReview(sheets, allOptions, data.portfolio, data.wealth, data.ledger, usualBrowser); } catch { return null; }
  }, [data, sheets, options, sheetOptions, usualBrowser]);
  const known = data ? instruments(data.portfolio, data.wealth).filter(i => i.accountId === options.accountId && i.isin) : [];
  return <main className="mx-auto max-w-7xl space-y-8 px-4 py-8 sm:px-6">
    <header className="flex flex-wrap items-start justify-between gap-4"><div><h1 className="text-2xl font-semibold">Historique PEA & CTO</h1><p className="mt-2 text-sm text-muted-foreground">Grand livre indépendant · {ledgerEvents.length} événements enregistrés</p></div><Button variant="outline" size="sm" onClick={reload}><RefreshCw />Relire les données locales</Button></header>
    <FullBackupExport ready={data !== null} />
    <BackupAccess />
    <AutoBackupPanel />
    <RemoteBackupList />
    <StorageStatus />
    <ManualOperations data={data} expected={expected} onSaved={reload} />
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    <section className="space-y-5 border-b border-border pb-6" aria-label="Import historique">
      <div className="flex flex-wrap items-center justify-between gap-3"><h2 className="text-lg font-semibold">Prévisualisation d’import</h2><Button variant="outline" disabled={!data || loading} onClick={() => file.current?.click()}><FileSpreadsheet />{loading ? "Lecture…" : "Choisir un CSV ou Excel"}</Button></div>
      <p className="text-sm text-muted-foreground">Fichiers traités uniquement dans ce navigateur. Les positions, quantités, allocations et cours actuels restent inchangés. Aucun événement n’est enregistré sans confirmation.</p>
      <input ref={file} className="hidden" type="file" accept=".csv,.tsv,.xlsx" aria-label="Historique CSV ou Excel" onChange={async e => {
        const f = e.target.files?.[0]; e.target.value = ""; if (!f) return;
        setSheets([]); setError(""); setLoading(true);
        try { const loaded = (await readHistoryFile(f)).map(s => isConsolidatedSource(s) ? normalizeConsolidated(s) : s); const first = loaded[0]; if (!first) throw new Error("Aucune feuille."); reload(); const at = new Date().toISOString(); const configured = Object.fromEntries(loaded.map((s, i) => [i, { ...initialOptions, file: f.name, importedAt: at, headerRow: 1, mapping: detectMapping(s.grid[0] ?? []), ...confirmedWorkbookOptions(s, f.name) }])); setSheetOptions(configured); setSheets(loaded); setSheetIndex(0); setOptions(configured[0] ?? initialOptions); setPage(0); }
        catch (err) { setError(err instanceof Error ? err.message : "Lecture impossible."); }
        finally { setLoading(false); }
      }} />
      <SourceReport sheets={sheets} options={allOptions} />
      {data && sheets.length > 0 && <section className="space-y-3 border-y border-border py-4" aria-label="Contrôle des données de ce navigateur"><p className="text-sm">Lecture locale : {readAt} · {data.portfolio.transactions.length} transactions ETF · {data.ledger.events.length} événements du grand livre. Aucun contrôle effectué ailleurs ne certifie ces données.</p><label className="flex items-start gap-2 text-sm"><Checkbox aria-label="Confirmer le navigateur habituel" checked={usualBrowser} onCheckedChange={checked => { try { if (!expected || JSON.stringify(snapshot(localStorage)) !== JSON.stringify(expected)) { reload(); return; } setUsualBrowser(checked === true); } catch { reload(); } }} /><span>Ces données sont celles de mon navigateur habituel, contenant mes transactions ETF et mon grand livre.</span></label></section>}
      {finalReview && <FinalOverview review={finalReview} usualBrowserConfirmed={usualBrowser} />}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <label className="space-y-2 text-xs text-muted-foreground">Compte / source<select className={inputClass} aria-label="Compte de l’historique" value={options.accountId} onChange={e => { const accountId = e.target.value === "cto" ? "cto" : "pea"; update({ accountId, broker: accountId === "pea" ? "fortuneo" : "trade-republic", overrides: {} }); setCashObserved(""); }}><option value="pea">PEA · Fortuneo · depuis janvier 2026</option><option value="cto">CTO · Trade Republic · depuis juillet 2026</option></select></label>
        <label className="space-y-2 text-xs text-muted-foreground">Décimales<select className={inputClass} aria-label="Format des nombres" value={options.decimal} onChange={e => update({ decimal: e.target.value === "dot" ? "dot" : "comma" })}><option value="comma">Virgule · 1 234,56</option><option value="dot">Point · 1,234.56</option></select></label>
        <label className="space-y-2 text-xs text-muted-foreground">Heures sans décalage UTC<select className={inputClass} value={options.timezone} onChange={e => update({ timezone: e.target.value === "UTC" ? "UTC" : "Europe/Paris" })}><option>Europe/Paris</option><option>UTC</option></select></label>
        <label className="space-y-2 text-xs text-muted-foreground">Nature des montants<select className={inputClass} aria-label="Nature des montants" value={options.amountBasis} onChange={e => update({ amountBasis: e.target.value === "gross" ? "gross" : e.target.value === "net" ? "net" : "unknown" })}><option value="unknown">À confirmer</option><option value="gross">Bruts · frais/taxes séparés</option><option value="net">Nets · frais/taxes déjà inclus</option></select></label>
      </div>
      {sheet && <div className="space-y-3 text-sm">
        {bankDefaults(sheet).accountId === "cto" && <label className="flex items-start gap-2"><Checkbox checked={options.inboundExternalConfirmed ?? false} aria-label="Confirmer les apports extérieurs CTO" onCheckedChange={checked => update({ inboundExternalConfirmed: checked === true })} /><span>Les virements entrants de cet export CTO sont des apports extérieurs, pas des transferts depuis un autre compte du patrimoine.</span></label>}
        {bankDefaults(sheet).accountId === "pea" && <label className="flex items-start gap-2"><Checkbox checked={options.missingCurrencyConfirmed ?? false} aria-label="Confirmer la devise PEA" onCheckedChange={checked => update({ missingCurrencyConfirmed: checked === true })} /><span>Les débits/crédits de l’export Fortuneo sont exprimés en EUR.</span></label>}
      </div>}
      {sheet && <>
        <div className="grid gap-4 sm:grid-cols-3"><label className="space-y-2 text-xs text-muted-foreground">Feuille<select aria-label="Feuille du classeur" className={inputClass} value={sheetIndex} onChange={e => { const i = Number(e.target.value); setSheetOptions(all => ({ ...all, [sheetIndex]: options })); setSheetIndex(i); const next = sheetOptions[i]; if (next) setOptions(next); setCashObserved(""); setPage(0);  }}>{sheets.map((s, i) => <option key={i} value={i}>{s.name}</option>)}</select></label><label className="space-y-2 text-xs text-muted-foreground">Ligne d’en-tête<input className={inputClass} aria-label="Ligne d’en-tête" type="number" min="1" max={sheet.grid.length} value={options.headerRow} onChange={e => { const r = Math.max(1, Number(e.target.value) || 1); update({ headerRow: r, mapping: detectMapping(sheet.grid[r - 1] ?? []), overrides: {} }); }} /></label><label className="space-y-2 text-xs text-muted-foreground">Devise si colonne absente<select className={inputClass} value={options.currency} onChange={e => update({ currency: e.target.value })}><option>EUR</option><option>USD</option><option>GBP</option><option>CHF</option></select></label></div>
        <details open className="border-y border-border py-4"><summary className="cursor-pointer text-sm font-medium">Colonnes · {options.file}</summary><div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">{(Object.keys(fieldLabels) as Field[]).map(field => <label key={field} className="space-y-1 text-xs text-muted-foreground">{fieldLabels[field]}<select aria-label={`Colonne ${fieldLabels[field]}`} className={inputClass} value={options.mapping[field] ?? ""} onChange={e => { const mapping = { ...options.mapping }; if (e.target.value === "") delete mapping[field]; else mapping[field] = Number(e.target.value); update({ mapping }); }}><option value="">Non présente</option>{(sheet.grid[options.headerRow - 1] ?? []).map((c, i) => <option key={i} value={i}>{i + 1} · {c.text || "Sans intitulé"}</option>)}</select></label>)}</div></details>
      </>}
      {result.error && <p role="alert" className="text-sm text-destructive">{result.error}</p>}
      {preview && <>
        <div role="status" className="flex flex-wrap gap-x-6 gap-y-2 border-y border-border py-4 text-sm"><span>{preview.rows.length} lignes non vides</span><span>{preview.counts.recognized} reconnues</span><span>{preview.counts.valid} admissibles techniquement, non importées</span><span>{preview.counts.ignored} ignorées</span><span>{preview.counts.duplicates} doublons exclus</span><span className="text-warning">{preview.counts.review} à vérifier</span></div>
        <div className="overflow-x-auto"><table className="w-full min-w-[1150px] text-left text-xs" aria-label="Opérations prévisualisées"><thead className="border-b border-border text-muted-foreground"><tr>{["Ligne / état", "Opération / correction", "Dates opération / valeur", "Instrument / ISIN", "Quantité / prix (documentés)", "Montant brut", "Frais / taxes / retenue", "Devise / FX", "Contrôles / exclusion"].map(h => <th key={h} className="px-2 py-3">{h}</th>)}</tr></thead><tbody>{preview.rows.slice(page * 50, (page + 1) * 50).map(r => <tr key={r.row} className="border-b border-border align-top"><td className="px-2 py-3">{r.row}<span className={`mt-1 block ${r.status === "valid" ? "text-success" : r.status === "review" ? "text-warning" : "text-muted-foreground"}`}>{statusLabels[r.status]}</span></td><td className="max-w-48 px-2 py-3"><select className={inputClass} aria-label={`Opération ligne ${r.row}`} value={options.overrides[r.row]?.type ?? r.event?.type ?? r.recognizedType ?? ""} onChange={e => { if (e.target.value) override(r.row, { type: e.target.value as OperationType }); }}><option value="">À identifier</option>{operationTypes.map(t => <option key={t} value={t}>{operationLabels[t]}</option>)}</select>{(r.event?.type === "split" || options.overrides[r.row]?.type === "split") && <label className="mt-2 block">Ratio<input aria-label={`Ratio ligne ${r.row}`} className={inputClass} value={options.overrides[r.row]?.splitRatio ?? String(r.event?.splitRatio ?? "")} onChange={e => override(r.row, { splitRatio: e.target.value })} /></label>}</td><td className="px-2 py-3">{(r.event?.operationDate ?? r.facts.operationDate) ?? "—"}<br />{(r.event?.settlementDate ?? r.facts.settlementDate) ?? "Non fournie"}<br /><span className="text-muted-foreground">{(r.event?.timestamp ?? r.facts.timestamp)}</span></td><td className="max-w-52 px-2 py-3"><span className="mb-1 block">{(r.event?.instrumentName ?? r.facts.instrumentName)}</span>{options.accountId === "pea" ? <select className={inputClass} aria-label={`ISIN ligne ${r.row}`} value={options.overrides[r.row]?.isin ?? r.event?.isin ?? r.facts.isin ?? ""} onChange={e => override(r.row, { isin: e.target.value })}><option value="">À confirmer dans le référentiel</option>{known.map(k => <option key={k.id} value={k.isin}>{k.name} · {k.isin}</option>)}</select> : <><input className={inputClass} aria-label={`ISIN ligne ${r.row}`} value={options.overrides[r.row]?.isin ?? r.event?.isin ?? r.facts.isin ?? ""} onChange={e => override(r.row, { isin: e.target.value })} /><label className="mt-2 flex items-center gap-2"><Checkbox checked={options.overrides[r.row]?.verifyInstrument ?? false} onCheckedChange={checked => override(r.row, { verifyInstrument: checked === true })} aria-label={`Vérifier instrument historique ligne ${r.row}`} />Instrument historique vérifié</label></>}</td><td className="px-2 py-3 space-y-2"><input aria-label={`Quantité ligne ${r.row}`} className={inputClass} value={options.overrides[r.row]?.quantity ?? String(r.event?.quantity ?? r.facts.quantity ?? "")} onChange={e => override(r.row, { quantity: e.target.value })} /><input aria-label={`Prix documenté ligne ${r.row}`} placeholder="Prix indisponible" className={inputClass} value={options.overrides[r.row]?.executionPrice ?? String(r.event?.executionPrice ?? r.facts.executionPrice ?? "")} onChange={e => override(r.row, { executionPrice: e.target.value })} /></td><td className="px-2 py-3 font-mono">{(r.event?.amount ?? r.facts.amount) ?? "—"}</td><td className="px-2 py-3 font-mono">{r.event ? `${r.event.fees} / ${r.event.taxes} / ${r.event.withholding}` : "—"}</td><td className="px-2 py-3">{(r.event?.currency ?? r.facts.currency) ?? "—"}<br />{(r.event?.fxRate ?? r.facts.fxRate) ?? "—"}</td><td className="max-w-72 px-2 py-3"><ul className="space-y-1 text-warning">{[...r.issues, ...r.notes].map((issue, i) => <li key={i}>{issue}</li>)}</ul><details className="my-2"><summary className="cursor-pointer">Ligne source</summary>{r.cells.map((c, i) => <p key={i} className="break-words">{i + 1} : {c.text}</p>)}</details><label className="flex items-center gap-2"><Checkbox checked={options.overrides[r.row]?.ignore ?? false} aria-label={`Ignorer ligne ${r.row}`} onCheckedChange={checked => override(r.row, { ignore: checked === true })} />Ignorer</label></td></tr>)}</tbody></table></div>
        <div className="flex items-center justify-between gap-3 text-xs"><Button variant="outline" size="sm" disabled={page === 0} onClick={() => setPage(p => p - 1)}>Précédent</Button><span>Page {page + 1} / {Math.max(1, Math.ceil(preview.rows.length / 50))} · total {preview.rows.length} lignes</span><Button variant="outline" size="sm" disabled={(page + 1) * 50 >= preview.rows.length} onClick={() => setPage(p => p + 1)}>Suivant</Button></div>
        <section className="space-y-3 border-y border-border py-5" aria-label="Rapprochement espèces"><h3 className="font-semibold">Rapprochement espèces · {options.accountId.toUpperCase()}</h3><p className="text-xs text-muted-foreground">Grand livre déjà enregistré + lignes prêtes. Espèces initiales non documentées exclues. Frais/retenues absents du fichier supposés non documentés ; vérifiez qu’aucune colonne ne manque. Les contrôles déclarés ne sont jamais imposés.</p>
          <div className="overflow-x-auto"><table className="w-full min-w-[540px] text-left text-sm"><thead className="border-b border-border text-muted-foreground"><tr><th className="py-2">Contrôle EUR</th><th>Prévu</th><th>Déclaré</th><th>Différence</th></tr></thead><tbody>{(["deposit", "buy", "dividend", "fees", "taxes", "balance"] as const).map(key => <tr key={key} className="border-b border-border"><td className="py-2">{{ deposit: "Versements", buy: "Achats", dividend: "Dividendes bruts", fees: "Frais", taxes: "Taxes", balance: "Solde théorique" }[key]}</td><td className="font-mono">{money(eur?.[key] ?? 0)}</td><td className="font-mono">{money(reference[key])}</td><td className={`font-mono ${Math.abs((eur?.[key] ?? 0) - reference[key]) > 0.005 ? "text-warning" : "text-success"}`}>{money((eur?.[key] ?? 0) - reference[key])}</td></tr>)}</tbody></table></div>
          {preview.cash.filter(c => c.currency !== "EUR").map(c => <p key={c.currency} className="text-sm">Solde théorique {c.currency} : {money(c.balance, c.currency)} · achats {money(c.buy, c.currency)} · frais {money(c.fees, c.currency)}. Espèces conservées par devise, non fusionnées avec EUR.</p>)}
          <p className="text-xs text-warning">Origines possibles des écarts : historique partiel, {preview.counts.review} lignes à vérifier, {preview.counts.ignored} ignorées, {preview.existingEtfCount} transactions ETF existantes exclues du grand livre indépendant, frais/taxes ou espèces initiales manquants, montants nets/bruts ou devises différents. Aucun solde n’est forcé à zéro.</p>
          <label className="block max-w-xs space-y-1 text-xs text-muted-foreground">Solde EUR constaté (facultatif)<input className={inputClass} aria-label="Solde espèces constaté" type="number" step="0.01" value={cashObserved} onChange={e => setCashObserved(e.target.value)} /></label>{cashObserved !== "" && Number.isFinite(Number(cashObserved)) && <p className="text-sm">Écart fichier complet − solde constaté : {money((sheet ? auditSourceSheet(sheet).balance : 0) - Number(cashObserved))} · espèces initiales et exhaustivité restent à vérifier ; aucun mouvement ajouté.</p>}
          {preview.split.issues.map(s => <p key={s} className="text-sm text-warning">{s}</p>)}
        </section>
        {finalReview && data && expected && <ConsolidatedImport review={finalReview} sheets={sheets} data={data} expected={expected} usualBrowser={usualBrowser} onDone={reload} />}
      </>}
    </section>

  </main>;
}