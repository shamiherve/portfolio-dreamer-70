import { useCallback, useEffect, useRef, useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import { Button } from "@/components/ui/button";
import { refreshMarket } from "@/lib/market.functions";
import { makeId, type Portfolio } from "@/lib/portfolio";
import type { Wealth } from "@/lib/wealth";
import { readRegistry, valuationSourceLabel, visibleAccounts, type FinancialRegistry } from "@/lib/financial-registry";
import { marketItem, proposeValuations, RefreshBlocked, saveRefreshAfterBackup, refreshableInstruments, type QuoteProposal, type RefreshSkip } from "@/lib/registry-refresh";
import { BackupUnlockForm } from "@/components/portfolio/backup-unlock-form";
import { autoBackupEngine } from "@/lib/auto-backup-runtime";
import { eur } from "@/lib/rebalance";

interface Review { proposals: QuoteProposal[]; failures: RefreshSkip[]; skipped: RefreshSkip[]; unchanged: string[]; at: string }
/** Quotes for instruments created in Gestion: fetched with the other refreshes, written only after an explicit confirmation. */
export function useRegistryQuotes({ portfolio, wealth, ready, setRegistry }: { portfolio: Portfolio; wealth: Wealth; ready: boolean; setRegistry: (r: FinancialRegistry) => void }) {
  const call = useServerFn(refreshMarket);
  const [busy, setBusy] = useState(false);
  const [review, setReview] = useState<Review | null>(null);
  const [message, setMessage] = useState("");
  const [failure, setFailure] = useState("");
  // The write waits for the explicit confirmation and, when the data changed since the last one, for a verified GitHub backup.
  const [saving, setSaving] = useState(false);
  const [locked, setLocked] = useState(false);
  const running = useRef(false);
  const request = useCallback(async () => {
    if (!ready || running.current) return;
    setFailure(""); setMessage(""); setLocked(false);
    let registry: FinancialRegistry;
    try { registry = readRegistry(localStorage); } catch { setFailure("Comptes et instruments illisibles : aucun cours demandé pour les instruments ajoutés dans Gestion."); return; }
    const { items, skipped } = refreshableInstruments(registry, portfolio, wealth);
    if (!items.length) { setReview(skipped.length ? { proposals: [], failures: [], skipped, unchanged: [], at: new Date().toISOString() } : null); return; }
    running.current = true; setBusy(true);
    try {
      const out = await call({ data: { items: items.map(marketItem) } });
      const { proposals, failures, unchanged, manual } = proposeValuations(readRegistry(localStorage), items, out.results, out.fx, out.at, makeId);
      setReview({ proposals, failures, skipped: [...skipped, ...manual], unchanged: unchanged.map(i => i.name), at: out.at });
    } catch (e) { setFailure(`Instruments ajoutés dans Gestion : cours indisponibles (${e instanceof Error ? e.message : "erreur réseau"}). Dernières valeurs conservées.`); }
    finally { running.current = false; setBusy(false); }
  }, [ready, portfolio, wealth, call]);
  const save = useCallback(async (chosen: readonly QuoteProposal[]) => {
    if (!chosen.length || saving) return;
    setSaving(true); setFailure("");
    try {
      // Write boundary: no valuation is written unless the required encrypted GitHub backup succeeded and was read back;
      // identical data create no file. Registry, quantities and same-day valuations are then re-read as before.
      const { registry, created } = await saveRefreshAfterBackup(localStorage, chosen, async () => {
        const engine = autoBackupEngine();
        return engine ? engine.backupBeforeWrite() : { status: "occupee" as const };
      }, () => new Date().toISOString());
      setRegistry(registry); window.dispatchEvent(new Event("financial-registry-changed"));
      setReview(null); setLocked(false);
      setMessage(`${chosen.length} valorisation(s) enregistrée(s) après votre confirmation ; quantités, opérations et objectifs inchangés. ${created ? `Sauvegarde GitHub créée et vérifiée avant l’enregistrement : ${created}.` : "Données déjà protégées par la dernière sauvegarde GitHub : aucun nouveau fichier créé."}`);
    } catch (e) {
      setLocked(e instanceof RefreshBlocked && e.locked);
      setFailure(`${e instanceof Error ? e.message : "Enregistrement refusé."} Aucune valorisation enregistrée.`);
    } finally { setSaving(false); }
  }, [saving, setRegistry]);
  const cancel = useCallback(() => { setReview(null); setLocked(false); setFailure(""); setMessage("Aucune valorisation enregistrée."); }, []);
  return { busy, review, message, failure, saving, locked, setLocked, request, save, cancel };
}

const pct = (n: number) => `${n >= 0 ? "+" : ""}${(n * 100).toFixed(2)} %`;
const stamp = (s: string | undefined) => s ? new Date(s).toLocaleString("fr-FR", { timeZone: "Europe/Paris" }) : "—";
export function RegistryQuoteReview({ state, wealth }: { state: ReturnType<typeof useRegistryQuotes>; wealth: Wealth }) {
  const { review, message, failure, saving, locked, setLocked, save, cancel } = state;
  const [off, setOff] = useState<string[]>([]);
  const box = useRef<HTMLElement>(null);
  useEffect(() => { if (review) { setOff(review.proposals.filter(p => p.flagged).map(p => p.instrument.id)); box.current?.scrollIntoView({ block: "nearest" }); } }, [review]);
  if (!review) return <>{failure && <p role="alert" className="text-sm text-destructive">{failure}</p>}{message && <p role="status" className="text-sm text-muted-foreground">{message}</p>}</>;
  let accounts: ReturnType<typeof visibleAccounts> = [];
  try { accounts = visibleAccounts(readRegistry(localStorage), wealth); } catch { /* names only */ }
  const account = (id: string) => accounts.find(a => a.id === id)?.name ?? id;
  const chosen = review.proposals.filter(p => !off.includes(p.instrument.id));
  return <section ref={box} role="dialog" aria-label="Cotations proposées pour les instruments ajoutés dans Gestion" className="space-y-3 rounded-lg border border-border border-l-2 border-l-warning bg-surface p-4 text-sm">
    <h2 className="font-semibold">Cotations proposées — instruments ajoutés dans Gestion</h2>
    <p className="text-muted-foreground">Rien n’est encore enregistré. Cours relevés le {stamp(review.at)}. Les positions d’origine sont actualisées par leur circuit habituel.</p>
    {failure && <p role="alert" className="text-destructive">{failure}</p>}
    {review.proposals.length > 0 && <div className="overflow-x-auto"><table className="w-full min-w-[860px] text-left text-xs"><thead className="text-muted-foreground"><tr>{["", "Instrument", "Compte", "Cours proposé", "Symbole · place", "Source", "Date du cours", "Taux BCE", "Valeur proposée", "Valeur actuelle", "Variation du cours"].map((h, k) => <th key={k} className="p-1">{h}</th>)}</tr></thead>
      <tbody>{review.proposals.map(p => { const q = p.valuation.quote; const id = p.instrument.id; return <tr key={id} className="border-t border-border">
        <td className="p-1"><input type="checkbox" aria-label={`Enregistrer la cotation de ${p.instrument.name}`} checked={!off.includes(id)} disabled={saving} onChange={e => setOff(o => e.target.checked ? o.filter(x => x !== id) : [...o, id])} /></td>
        <td className="p-1 font-medium">{p.instrument.name}<span className="block font-mono font-normal text-muted-foreground">{p.instrument.isin || "Sans ISIN"}</span></td>
        <td className="p-1">{account(p.instrument.accountId)}</td>
        <td className="p-1 tabular-nums">{q ? `${q.price} ${q.currency}` : "—"}</td>
        <td className="p-1">{q ? `${q.symbol || "—"} · ${q.exchange || "—"}` : "—"}</td>
        <td className="p-1">{valuationSourceLabel(p.valuation)}</td>
        <td className="p-1">{stamp(q?.marketAt ?? `${p.valuation.date}T00:00:00.000Z`)}</td>
        <td className="p-1 tabular-nums">{q && q.currency !== "EUR" ? `${q.fxRate.toFixed(4)} (${q.fxDate})` : "—"}</td>
        <td className="p-1 tabular-nums">{eur(p.valuation.value)}</td>
        <td className="p-1 tabular-nums">{p.previous ? `${eur(p.previous.value)} (${p.previous.date})` : "Aucune"}</td>
        <td className={`p-1 tabular-nums ${p.flagged ? "font-medium text-warning" : ""}`}>{p.variation === null ? "—" : pct(p.variation)}{p.flagged && " — variation anormale, à cocher vous-même"}</td>
      </tr>; })}</tbody></table></div>}
    {review.unchanged.length > 0 && <p className="text-muted-foreground">Déjà à jour, aucune nouvelle ligne : {review.unchanged.join(", ")}.</p>}
    {review.failures.map(f => <p key={f.instrument.id} role="alert" className="text-warning">{f.instrument.name} : {f.reason}</p>)}
    {review.skipped.map(f => <p key={f.instrument.id} className="text-muted-foreground">{f.instrument.name} : {f.reason}</p>)}
    {review.proposals.length > 0 && <p className="text-xs text-muted-foreground">Rien n’est enregistré avant votre confirmation. Si vos données ont changé depuis la dernière sauvegarde GitHub réussie, une sauvegarde chiffrée est d’abord envoyée et vérifiée ; si elles sont identiques, aucun fichier n’est créé. Sans sauvegarde requise réussie, aucune valorisation n’est enregistrée. Ensuite, une seule valorisation automatique est gardée par instrument et par jour : celle du même jour est remplacée par la plus récente ; les jours précédents et les saisies manuelles sont conservés, et aucun cours n’est proposé le jour d’une saisie manuelle. Aucune quantité, opération, liquidité ni objectif n’est modifié.</p>}
    {locked && <BackupUnlockForm onUnlocked={() => setLocked(false)} />}
    <div className="flex flex-wrap gap-2">
      {review.proposals.length > 0 && <Button size="sm" disabled={!chosen.length || saving} onClick={() => void save(chosen)}>{saving ? "Sauvegarde et enregistrement…" : `Enregistrer ${chosen.length} valorisation(s)`}</Button>}
      <Button size="sm" variant="ghost" onClick={cancel}>{review.proposals.length ? "Annuler" : "Fermer"}</Button></div>
  </section>;
}
