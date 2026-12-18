import { useId, useMemo, useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import { Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { planRetention, RETENTION_TEXT } from "@/lib/backup-retention";
import { cleanRemoteAutomaticBackups } from "@/lib/github-app.functions";
import type { CleanupResult } from "@/lib/remote-archive";

export const CLEANUP_WORD = "SUPPRIMER";
const name = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/** Nettoyage des sauvegardes automatiques : politique visible, prévisualisation, puis confirmation saisie. Rien n'est supprimé sans elle. */
export function ArchiveCleanup({ files, protectedPaths, onDone }: { files: readonly { path: string }[]; protectedPaths: string[]; onDone: () => void }) {
  const clean = useServerFn(cleanRemoteAutomaticBackups);
  const confirmId = useId();
  const plan = useMemo(() => planRetention(files, protectedPaths), [files, protectedPaths]);
  const [open, setOpen] = useState(false);
  const [confirmation, setConfirmation] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<CleanupResult | null>(null);
  const [failure, setFailure] = useState("");

  const run = async () => {
    setBusy(true); setFailure(""); setResult(null);
    try { setResult(await clean({ data: { paths: plan.removable.map(entry => entry.path), protectedPaths } })); setOpen(false); onDone(); }
    catch { setFailure("Le nettoyage n’a pas pu être demandé (erreur réseau). Relisez la liste avant de recommencer."); }
    finally { setConfirmation(""); setBusy(false); }
  };

  return <div className="space-y-3 border-l-2 border-border bg-surface-muted p-4 text-sm" data-testid="archive-cleanup">
    <h3 className="font-semibold">Conservation des sauvegardes automatiques</h3>
    <p>Politique : {RETENTION_TEXT}. Elle ne concerne que le dossier <span className="font-mono">backups/auto/</span>.</p>
    <p className="text-muted-foreground">Jamais supprimées : {plan.untouched.manuelle} manuelle{plan.untouched.manuelle > 1 ? "s" : ""}, {plan.untouched.securite} de sécurité, {plan.untouched.protegee} protégée{plan.untouched.protegee > 1 ? "s" : ""}{plan.untouched.autres ? `, ${plan.untouched.autres} autre${plan.untouched.autres > 1 ? "s" : ""} fichier${plan.untouched.autres > 1 ? "s" : ""}` : ""}, ainsi que la sauvegarde la plus récente du dépôt. Aucun nettoyage ne se lance seul.</p>
    <p data-testid="retention-counts"><span className="font-semibold tabular-nums">{plan.kept.length}</span> automatique{plan.kept.length > 1 ? "s" : ""} conservée{plan.kept.length > 1 ? "s" : ""} par la politique · <span className={`font-semibold tabular-nums ${plan.removable.length ? "text-warning" : ""}`}>{plan.removable.length}</span> hors politique.</p>
    <Button size="sm" variant="outline" disabled={busy || plan.removable.length === 0} onClick={() => { setOpen(value => !value); setConfirmation(""); setResult(null); setFailure(""); }}><Trash2 className="text-destructive" />{plan.removable.length ? "Prévisualiser le nettoyage…" : "Rien à nettoyer"}</Button>

    {open && <form role="group" aria-label="Prévisualisation du nettoyage" className="space-y-3 border-t border-border pt-3" onSubmit={event => { event.preventDefault(); void run(); }}>
      <p className="font-semibold text-destructive">{plan.removable.length} fichier{plan.removable.length > 1 ? "s" : ""} serai{plan.removable.length > 1 ? "ent" : "t"} supprimé{plan.removable.length > 1 ? "s" : ""} du dépôt :</p>
      <ul className="max-h-60 space-y-1 overflow-y-auto font-mono text-xs">{plan.removable.map(entry => <li key={entry.path} className="break-all">{entry.path}</li>)}</ul>
      <details><summary className="cursor-pointer">Sauvegardes automatiques conservées ({plan.kept.length}) et règle qui les retient</summary>
        <ul className="mt-2 max-h-60 space-y-1 overflow-y-auto text-xs">{plan.kept.map(entry => <li key={entry.path} className="break-all"><span className="font-mono">{name(entry.path)}</span> · {entry.reasons.join(", ")}</li>)}</ul>
      </details>
      <p className="text-muted-foreground">Le serveur recalcule la politique sur l’état réel du dépôt et refuse toute suppression d’un fichier qu’elle conserve. Supprimer un fichier le retire du dépôt, pas de l’historique Git, qui n’est jamais réécrit : son contenu chiffré peut y rester lisible par qui a accès au dépôt.</p>
      <div className="space-y-1"><Label htmlFor={confirmId}>Pour confirmer, saisissez {CLEANUP_WORD}</Label><Input id={confirmId} autoComplete="off" autoCapitalize="characters" spellCheck={false} className="max-w-xs" value={confirmation} onChange={event => setConfirmation(event.target.value)} /></div>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" size="sm" variant="destructive" disabled={busy || confirmation !== CLEANUP_WORD}>{busy ? "Suppression et relecture…" : `Supprimer ${plan.removable.length} fichier${plan.removable.length > 1 ? "s" : ""} hors politique`}</Button>
        <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => setOpen(false)}>Annuler sans rien supprimer</Button>
      </div>
    </form>}
    {failure && <p role="alert" className="text-destructive">{failure}</p>}
    {result && !result.ok && <p role="alert" className="text-destructive">{result.message}</p>}
    {result?.ok && <div role="status" className="space-y-1">
      <p className={result.failed.length ? "text-warning" : "text-success"}>{result.deleted.length} fichier{result.deleted.length > 1 ? "s" : ""} supprimé{result.deleted.length > 1 ? "s" : ""}, absence relue dans le dépôt{result.remaining >= 0 ? ` · ${result.remaining} sauvegarde${result.remaining > 1 ? "s" : ""} automatique${result.remaining > 1 ? "s" : ""} restante${result.remaining > 1 ? "s" : ""}` : ""}.</p>
      {result.failed.map(item => <p key={item.path} className="text-destructive">Non supprimé : <span className="font-mono break-all">{item.path}</span> ({item.message}).</p>)}
    </div>}
  </div>;
}
