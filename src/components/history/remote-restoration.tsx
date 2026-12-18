import { useEffect, useId, useRef, useState } from "react";
import { ArchiveRestore, ShieldCheck, TriangleAlert } from "lucide-react";
import { useServerFn } from "@tanstack/react-start";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PassphraseInput } from "@/components/portfolio/passphrase-input";
import { downloadEncryptedBackupForTest, uploadEncryptedBackup } from "@/lib/github-app.functions";
import { CONFIRMATION_WORD, executeRemoteRestoration, prepareRemoteRestoration, type PreparedRestoration, type RestorationOutcome, type RestorationReport } from "@/lib/remote-restoration";

const when = (iso: string) => { const date = new Date(iso); return Number.isFinite(date.getTime()) ? date.toLocaleString("fr-FR", { dateStyle: "short", timeStyle: "medium" }) : iso; };

/** Bilan relu après une restauration : nombres attendus et relus, sections conservées, sauvegarde de sécurité. */
export function RestorationReportView({ report }: { report: RestorationReport }) {
  return <div className="space-y-2 text-sm" data-testid="restoration-report">
    <p className="font-semibold text-success">Restauration réussie et relue le {when(report.restoredAt)}.</p>
    <p>Sauvegarde restaurée : <span className="font-mono break-all">{report.path}</span> · créée le {when(report.backupExportedAt)}.</p>
    <div className="overflow-x-auto"><table className="w-full text-left text-sm tabular-nums">
      <thead className="text-xs text-muted-foreground"><tr><th className="py-1 pr-3 font-normal">Élément</th><th className="py-1 pr-3 text-right font-normal">Sauvegarde</th><th className="py-1 text-right font-normal">Relu après restauration</th></tr></thead>
      <tbody>{report.counts.map(row => <tr key={row.label} className="border-t border-border"><td className="py-1 pr-3">{row.label}</td><td className="py-1 pr-3 text-right">{row.backup}</td><td className={`py-1 text-right ${row.backup === row.restored ? "text-success" : "text-warning"}`}>{row.restored}</td></tr>)}</tbody>
    </table></div>
    {(report.absent?.length ?? 0) > 0 && <p className="text-warning">Sections absentes de la sauvegarde, donc absentes de ce navigateur après restauration : {report.absent?.join(" · ")}.{(report.removed?.length ?? 0) > 0 ? ` Retirées de ce navigateur et conservées dans la sauvegarde de sécurité : ${report.removed?.join(" · ")}.` : ""}</p>}
    {report.preserved.length > 0 && <p className="text-warning">Sections absentes de la sauvegarde, conservées telles qu’elles étaient dans ce navigateur : {report.preserved.join(" · ")}.</p>}
    <p className="text-muted-foreground">Les instantanés ont été repris tels qu’enregistrés : aucun n’a été recalculé ni réécrit.</p>
    {report.safety
      ? <p>Sauvegarde de sécurité de l’état précédent : <span className="font-mono break-all">{report.safety.path}</span> · {report.safety.size.toLocaleString("fr-FR")} octets · présence et identité SHA-256 vérifiées.</p>
      : <p className="text-muted-foreground">{report.safetyNote ?? "Aucune sauvegarde de sécurité distante n’a été nécessaire."}</p>}
  </div>;
}

/**
 * Parcours de restauration réelle d'un fichier du dépôt privé : phrase secrète saisie ici, déchiffrement local,
 * récapitulatif et comparaison, puis confirmation volontaire. La phrase n'est ni transmise ni enregistrée.
 */
export function RemoteRestoration({ path, label = "Restaurer cette sauvegarde…", onRestored }: { path: string; label?: string; onRestored?: () => void }) {
  const download = useServerFn(downloadEncryptedBackupForTest);
  const upload = useServerFn(uploadEncryptedBackup);
  const phraseId = useId();
  const confirmId = useId();
  // Gardée en mémoire le temps du parcours seulement, pour chiffrer la sauvegarde de sécurité avec la même phrase.
  const secret = useRef("");
  const [open, setOpen] = useState(false);
  const [passphrase, setPassphrase] = useState("");
  const [prepared, setPrepared] = useState<PreparedRestoration | null>(null);
  const [confirmation, setConfirmation] = useState("");
  const [busy, setBusy] = useState<"" | "verification" | "restauration">("");
  const [error, setError] = useState("");
  const [outcome, setOutcome] = useState<RestorationOutcome | null>(null);
  useEffect(() => () => { secret.current = ""; }, []);

  const reset = () => { secret.current = ""; setPassphrase(""); setPrepared(null); setConfirmation(""); };
  const close = () => { reset(); setOpen(false); setError(""); };

  const verify = async () => {
    setBusy("verification"); setError(""); setOutcome(null); setPrepared(null);
    try {
      const result = await prepareRemoteRestoration({ path, passphrase, download, storage: localStorage });
      secret.current = passphrase; setPrepared(result);
    } catch (cause) {
      secret.current = "";
      setError(`${(cause instanceof Error ? cause.message : "Vérification impossible").replace(/\.$/, "")}. Aucune donnée n’a été modifiée.`);
    } finally { setPassphrase(""); setBusy(""); }
  };

  const restore = async () => {
    if (!prepared) return;
    setBusy("restauration"); setError("");
    try {
      const result = await executeRemoteRestoration({ prepared, confirmation, passphrase: secret.current, storage: localStorage, download, upload });
      setOutcome(result);
      // Une confirmation mal saisie laisse le récapitulatif ouvert ; tout autre résultat clôt le parcours.
      if (result.ok || result.stage !== "confirmation") { reset(); setOpen(false); }
      if (result.ok) onRestored?.();
    } catch (cause) {
      reset(); setOpen(false);
      setError(`Restauration interrompue : ${cause instanceof Error ? cause.message : "erreur inattendue"}. Rechargez la page avant toute autre action.`);
    } finally { setBusy(""); }
  };

  const comparison = prepared?.test.comparison;
  const blocked = prepared?.safety.status === "bloquee";
  return <div className="space-y-3 border-t border-border pt-3" data-testid="remote-restoration">
    <Button size="sm" variant="outline" disabled={busy !== ""} onClick={() => { if (open) close(); else { setOpen(true); setError(""); setOutcome(null); } }}>
      <ArchiveRestore className="text-warning" />{label}
    </Button>

    {open && !prepared && <form className="space-y-3 border-l-2 border-warning bg-surface-muted p-4" onSubmit={event => { event.preventDefault(); void verify(); }}>
      <div className="space-y-1 text-sm">
        <p className="font-semibold">Étape 1 sur 2 · vérification de <span className="font-mono break-all">{path}</span></p>
        <p>Le fichier chiffré est téléchargé, déchiffré dans ce navigateur, validé puis comparé à vos données actuelles. Rien n’est remplacé à cette étape.</p>
        <p className="text-muted-foreground">La phrase secrète n’est ni transmise ni enregistrée ; elle reste en mémoire le temps de ce parcours.</p>
      </div>
      <div className="space-y-1"><Label htmlFor={phraseId}>Phrase secrète de cette sauvegarde</Label><PassphraseInput id={phraseId} autoComplete="off" minLength={12} required value={passphrase} onChange={event => setPassphrase(event.target.value)} /></div>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" size="sm" disabled={busy !== "" || !passphrase}>{busy === "verification" ? "Téléchargement, déchiffrement et validation…" : "Déchiffrer et vérifier"}</Button>
        <Button type="button" size="sm" variant="outline" disabled={busy !== ""} onClick={close}>Annuler</Button>
      </div>
    </form>}

    {open && prepared && <form role="group" aria-label="Récapitulatif avant restauration" className="space-y-3 border-l-2 border-warning bg-surface-muted p-4 text-sm" onSubmit={event => { event.preventDefault(); void restore(); }}>
      <p className="font-semibold">Étape 2 sur 2 · récapitulatif de <span className="font-mono break-all">{prepared.path}</span></p>
      <p className="text-success">Déchiffrement réussi · sauvegarde complète v2 valide · restauration préparée en mémoire et cohérente.</p>
      <dl className="grid gap-3 sm:grid-cols-3">
        <div><dt className="text-xs text-muted-foreground">Sauvegarde créée le</dt><dd className="tabular-nums">{when(prepared.exportedAt)}</dd></div>
        <div><dt className="text-xs text-muted-foreground">Version</dt><dd>Sauvegarde complète v2</dd></div>
        <div><dt className="text-xs text-muted-foreground">Taille du fichier chiffré</dt><dd className="tabular-nums">{prepared.test.size.toLocaleString("fr-FR")} octets</dd></div>
      </dl>
      <div className="overflow-x-auto"><table className="w-full text-left text-sm tabular-nums">
        <thead className="text-xs text-muted-foreground"><tr><th className="py-1 pr-3 font-normal">Élément</th><th className="py-1 pr-3 text-right font-normal">Sauvegarde</th><th className="py-1 text-right font-normal">Actuel</th></tr></thead>
        <tbody>{prepared.contents.map(row => {
          const current = comparison?.available ? comparison.counts.find(c => c.label === row.label)?.current : undefined;
          return <tr key={row.label} className="border-t border-border"><td className="py-1 pr-3">{row.label}</td><td className="py-1 pr-3 text-right">{row.value}</td><td className={`py-1 text-right ${current === undefined || current === row.value ? "" : "text-warning"}`}>{current ?? "—"}</td></tr>;
        })}</tbody>
      </table></div>
      {comparison?.available
        ? <ul className="space-y-1">{comparison.sections.map(section => <li key={section.label} className={section.identical ? "text-muted-foreground" : "text-warning"}>{section.label} : {section.identical ? "identique aux données actuelles" : "différent — sera remplacé"}</li>)}</ul>
        : comparison && <p className="text-warning">{comparison.reason}</p>}
      <p className="text-muted-foreground">Sections obligatoires toutes présentes et valides : portefeuille ETF, patrimoine, grand livre, simulations.</p>
      {prepared.absent.length > 0 && <p className="text-warning" data-testid="absent-sections">Absente{prepared.absent.length > 1 ? "s" : ""} de cette sauvegarde : {prepared.absent.join(" · ")}. Après restauration, {prepared.absent.length > 1 ? "ces sections seront absentes" : "cette section sera absente"} de ce navigateur, comme au moment de la sauvegarde.{prepared.removed.length > 0 ? ` Ce navigateur contient aujourd’hui ${prepared.removed.join(" et ")} : ${prepared.removed.length > 1 ? "elles seront retirées" : "elle sera retirée"}, jamais mélangée${prepared.removed.length > 1 ? "s" : ""} à la sauvegarde ; la sauvegarde de sécurité ${prepared.removed.length > 1 ? "les" : "la"} conserve.` : ""}</p>}

      <div className="space-y-1 border-t border-border pt-3">
        <p className="flex items-center gap-2 font-semibold"><ShieldCheck className="size-4 shrink-0 text-info" />Sauvegarde de sécurité avant remplacement</p>
        {prepared.safety.status === "requise" && <p>Vos données actuelles seront d’abord chiffrées dans ce navigateur avec la même phrase secrète, envoyées dans le dépôt privé, puis relues et contrôlées par SHA-256. Si cette sauvegarde échoue, rien n’est restauré.</p>}
        {prepared.safety.status === "sans-objet" && <p className="text-muted-foreground">{prepared.safety.reason}</p>}
        {prepared.safety.status === "bloquee" && <p role="alert" className="text-destructive">{prepared.safety.message}</p>}
      </div>

      {!blocked && <div className="space-y-3 border-t border-border pt-3">
        <p className="flex items-start gap-2 font-semibold text-destructive"><TriangleAlert className="mt-0.5 size-4 shrink-0" />La restauration remplace les données actuelles de ce navigateur par celles de cette sauvegarde : positions, comptes, opérations, simulations et instantanés. Fermez les autres onglets de l’application.</p>
        <div className="space-y-1"><Label htmlFor={confirmId}>Pour confirmer, saisissez {CONFIRMATION_WORD}</Label><Input id={confirmId} autoComplete="off" autoCapitalize="characters" spellCheck={false} className="max-w-xs" value={confirmation} onChange={event => setConfirmation(event.target.value)} /></div>
      </div>}
      <div className="flex flex-wrap gap-2">
        {!blocked && <Button type="submit" size="sm" variant="destructive" disabled={busy !== "" || confirmation !== CONFIRMATION_WORD}>{busy === "restauration" ? "Sauvegarde de sécurité, restauration et relecture…" : "Restaurer maintenant"}</Button>}
        <Button type="button" size="sm" variant="outline" disabled={busy !== ""} onClick={close}>Annuler sans rien modifier</Button>
      </div>
    </form>}

    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {outcome && !outcome.ok && <div role="alert" className="space-y-1 text-sm">
      <p className="font-semibold text-destructive">Restauration non effectuée.</p>
      <p className="text-destructive">{outcome.message}</p>
      <p className={outcome.dataIntact ? "text-success" : "text-destructive"}>{outcome.dataIntact ? "Données de ce navigateur identiques à celles d’avant, contrôle fait après l’échec." : "Les données de ce navigateur ne sont pas identiques à celles d’avant."}</p>
      {outcome.safety && <p className="text-muted-foreground">Une sauvegarde de sécurité a été créée avant l’échec et reste dans le dépôt : <span className="font-mono break-all">{outcome.safety.path}</span>.</p>}
    </div>}
    {outcome?.ok && <div role="status" className="space-y-2">
      <RestorationReportView report={outcome.report} />
      {!outcome.reportSaved && <p className="text-sm text-warning">Ce bilan n’a pas pu être mémorisé dans ce navigateur : notez le chemin de la sauvegarde de sécurité.</p>}
      <Button size="sm" variant="outline" onClick={() => window.location.reload()}>Recharger l’application</Button>
    </div>}
  </div>;
}
