import { useEffect, useState } from "react";
import { FileQuestion, FlaskConical, LockKeyhole, RefreshCw, ShieldCheck } from "lucide-react";
import { useServerFn } from "@tanstack/react-start";
import { Button } from "@/components/ui/button";
import { EncryptedRestorationCheck } from "@/components/portfolio/encrypted-restoration-check";
import { listRemoteBackups } from "@/lib/github-app.functions";
import { testableBackupName, type RemoteBackupFile, type RemoteBackupList as RemoteList } from "@/lib/remote-backups";
import { readLastRestoration, type RestorationReport } from "@/lib/remote-restoration";
import { RemoteRestoration, RestorationReportView } from "./remote-restoration";

const utc = (iso: string) => `${new Date(iso).toLocaleString("fr-FR", { timeZone: "UTC", dateStyle: "short", timeStyle: "medium" })} UTC`;
// dateStyle/timeStyle ne se combinent pas avec timeZoneName : champs explicites.
const local = (iso: string) => new Date(iso).toLocaleString("fr-FR", { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", timeZoneName: "short" });
const size = (bytes: number | null) => bytes === null ? "Taille non communiquée" : `${bytes.toLocaleString("fr-FR")} octets`;

const kindStyle: Record<RemoteBackupFile["kind"], { border: string; text: string; Icon: typeof ShieldCheck }> = {
  complete: { border: "border-success", text: "text-success", Icon: ShieldCheck },
  essai: { border: "border-warning", text: "text-warning", Icon: FlaskConical },
  chiffree: { border: "border-info", text: "text-info", Icon: LockKeyhole },
  inattendu: { border: "border-border", text: "text-muted-foreground", Icon: FileQuestion },
};

function DateLine({ label, iso, note }: { label: string; iso: string | null; note: string }) {
  return <div className="min-w-0">
    <dt className="text-xs text-muted-foreground">{label}</dt>
    <dd className="text-sm">{iso ? <><span className="tabular-nums">{local(iso)}</span><span className="block text-xs text-muted-foreground tabular-nums">{utc(iso)}</span></> : <span className="text-muted-foreground">{note}</span>}</dd>
  </div>;
}

/** Consultation, test isolé et restauration confirmée à la demande : aucun bouton de suppression ou de déplacement. */
export function RemoteBackupList() {
  const list = useServerFn(listRemoteBackups);
  const [result, setResult] = useState<RemoteList | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const [last, setLast] = useState<RestorationReport | null>(null);

  const refresh = async () => {
    setBusy(true); setFailure("");
    try { setResult(await list()); }
    catch { setResult(null); setFailure("La liste n’a pas pu être demandée (erreur réseau). Aucun fichier distant ni aucune donnée locale n’a été modifié."); }
    finally { setBusy(false); }
  };
  useEffect(() => { void refresh(); setLast(readLastRestoration(localStorage)); }, []);
  // Après une restauration : le bilan mémorisé et la nouvelle sauvegarde de sécurité apparaissent sans rechargement.
  const restored = () => { setLast(readLastRestoration(localStorage)); void refresh(); };

  const latest = result?.ok ? result.latestComplete : null;
  return <section className="space-y-3 border-b border-border pb-6" aria-label="Sauvegardes distantes sur GitHub" data-testid="remote-backups">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="min-w-0">
        <h2 className="text-base font-semibold">Sauvegardes distantes · GitHub</h2>
        <p className="text-sm text-muted-foreground">Dépôt privé <span className="font-medium break-all">shamiherve/equilibre-data</span> · aucun fichier distant n’est jamais supprimé ni remplacé ; un contenu n’est téléchargé et déchiffré que pour un test ou une restauration que vous lancez.</p>
      </div>
      <Button size="sm" variant="outline" disabled={busy} onClick={() => void refresh()}><RefreshCw className={busy ? "animate-spin motion-reduce:animate-none" : ""} />{busy ? "Lecture…" : "Actualiser la liste"}</Button>
    </div>

    {last && <div className="space-y-3 border-l-2 border-success bg-surface-muted p-4" data-testid="last-restoration">
      <h3 className="text-sm font-semibold">Dernière restauration dans ce navigateur</h3>
      <RestorationReportView report={last} />
      {last.safety && <>
        <p className="text-sm text-muted-foreground">Pour revenir à l’état d’avant cette restauration, restaurez la sauvegarde de sécurité ci-dessous ; vos données du moment seront elles-mêmes sauvegardées avant ce retour.</p>
        <RemoteRestoration path={last.safety.path} label="Revenir à la sauvegarde de sécurité…" onRestored={restored} />
      </>}
    </div>}
    {!result && !failure && <p role="status" className="text-sm text-muted-foreground">Lecture de la liste…</p>}
    {failure && <p role="alert" className="text-sm text-destructive">{failure}</p>}
    {result && !result.ok && <p role="alert" className="text-sm text-destructive">Dépôt inaccessible : {result.message}</p>}
    {result?.ok && result.empty && <p role="status" className="text-sm text-muted-foreground">Le dépôt ne contient aucun fichier. Lu le {local(result.checkedAt)}.</p>}

    {result?.ok && !result.empty && <>
      <dl className="grid gap-3 border-l-2 border-border bg-surface-muted p-4 sm:grid-cols-3">
        <div><dt className="text-xs text-muted-foreground">Fichiers dans le dépôt</dt><dd className="text-lg font-semibold tabular-nums">{result.total}</dd></div>
        <div className="min-w-0"><dt className="text-xs text-muted-foreground">Sauvegarde complète la plus récente</dt>
          <dd className="text-sm">{latest ? <><span className="font-semibold tabular-nums">{local(latest.date)}</span><span className="block text-xs text-muted-foreground tabular-nums">{utc(latest.date)} · {latest.source === "commit" ? "date du commit GitHub" : "date inscrite dans le nom"}</span></> : <span className="text-muted-foreground">Aucune sauvegarde complète établie</span>}</dd></div>
        <div><dt className="text-xs text-muted-foreground">Liste lue le</dt><dd className="text-sm tabular-nums">{local(result.checkedAt)}</dd></div>
      </dl>
      {result.truncated && <p className="text-sm text-warning">GitHub a renvoyé une liste partielle : certains fichiers peuvent manquer.</p>}
      <ul className="space-y-3">
        {result.files.map(file => {
          const style = kindStyle[file.kind];
          return <li key={file.path} data-testid="remote-backup-file" className={`space-y-3 border-l-2 ${style.border} bg-surface-muted p-4`}>
            <div className="min-w-0 space-y-1">
              <p className={`flex items-center gap-2 text-sm font-semibold ${style.text}`}><style.Icon className="size-4 shrink-0" />{file.kindLabel}</p>
              <p className="font-mono text-sm break-all">{file.name}</p>
              <p className="text-xs text-muted-foreground">{file.kindBasis}</p>
            </div>
            <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <DateLine label={file.commitModified ? "Dernier commit GitHub (fichier modifié après sa création)" : "Enregistrement dans le dépôt (date du commit GitHub)"} iso={file.commitDate} note={file.commitNote ?? "Date du commit indisponible."} />
              <DateLine label="Création dans le navigateur (date inscrite dans le nom)" iso={file.nameDate} note="Le nom ne porte pas de date." />
              <div><dt className="text-xs text-muted-foreground">Taille</dt><dd className="text-sm tabular-nums">{size(file.size)}</dd></div>
              <div className="min-w-0"><dt className="text-xs text-muted-foreground">Type · chemin</dt><dd className="text-sm">{file.fileType}<span className="block font-mono text-xs break-all text-muted-foreground">{file.path}</span></dd></div>
            </dl>
            {testableBackupName(file.path)
              ? <>
                <EncryptedRestorationCheck ready path={file.path} label="Tester cette sauvegarde" />
                {file.kind === "essai"
                  ? <p className="border-t border-border pt-3 text-xs text-muted-foreground">Restauration indisponible : un fichier d’essai ne peut pas être restauré.</p>
                  : <RemoteRestoration path={file.path} onRestored={restored} />}
              </>
              : <p className="border-t border-border pt-3 text-xs text-muted-foreground">Test et restauration indisponibles : seuls les fichiers de backups/ au nom daté de l’application sont admis.</p>}
          </li>;
        })}
      </ul>
      <p className="text-xs text-muted-foreground">Git ne conserve pas de date propre à un fichier : la date du commit est l’heure d’enregistrement chez GitHub, la date du nom est l’heure de l’ordinateur qui a créé la sauvegarde. Classement par date du commit, à défaut par date du nom. Figurer dans cette liste ne prouve pas qu’un fichier est valide : seuls le déchiffrement et la validation l’établissent. Une restauration ne remplace vos données qu’après le récapitulatif, votre confirmation et la sauvegarde de sécurité de l’état actuel.</p>
    </>}
  </section>;
}
