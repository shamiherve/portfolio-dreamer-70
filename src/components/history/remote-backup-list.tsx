import { useEffect, useMemo, useState } from "react";
import { BACKUP_ACCESS_EVENT } from "./backup-access";
import { FileQuestion, FlaskConical, LockKeyhole, RefreshCw, ShieldCheck, ShieldPlus } from "lucide-react";
import { useServerFn } from "@tanstack/react-start";
import { Button } from "@/components/ui/button";
import { EncryptedRestorationCheck } from "@/components/portfolio/encrypted-restoration-check";
import { listRemoteBackups, protectRemoteBackup } from "@/lib/github-app.functions";
import { protectedCopyPath } from "@/lib/remote-archive";
import { BACKUP_ORIGINS, ORIGIN_LABEL, testableBackupName, type BackupOrigin, type RemoteBackupFile, type RemoteBackupList as RemoteList } from "@/lib/remote-backups";
import { useAutoBackupStatus } from "@/components/portfolio/auto-backup-runner";
import { ArchiveCleanup } from "./archive-cleanup";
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

const originTone: Record<BackupOrigin, string> = { manuelle: "border-success text-success", automatique: "border-info text-info", securite: "border-warning text-warning", protegee: "border-success text-success" };
const sortDate = (file: RemoteBackupFile) => file.commitDate ?? file.nameDate;
/** Regroupement par mois, du plus récent au plus ancien ; l'ordre des fichiers dans chaque mois est celui de la liste. */
function byMonth(files: RemoteBackupFile[]) {
  const groups: { key: string; label: string; files: RemoteBackupFile[] }[] = [];
  for (const file of files) {
    const iso = sortDate(file);
    const key = iso ? `${new Date(iso).getFullYear()}-${String(new Date(iso).getMonth() + 1).padStart(2, "0")}` : "sans-date";
    const label = iso ? new Date(iso).toLocaleDateString("fr-FR", { month: "long", year: "numeric" }) : "Sans date connue";
    const group = groups.find(g => g.key === key);
    if (group) group.files.push(file); else groups.push({ key, label, files: [file] });
  }
  return groups;
}

function DateLine({ label, iso, note }: { label: string; iso: string | null; note: string }) {
  return <div className="min-w-0">
    <dt className="text-xs text-muted-foreground">{label}</dt>
    <dd className="text-sm">{iso ? <><span className="tabular-nums">{local(iso)}</span><span className="block text-xs text-muted-foreground tabular-nums">{utc(iso)}</span></> : <span className="text-muted-foreground">{note}</span>}</dd>
  </div>;
}

/** Consultation, test isolé, restauration confirmée, copie protégée et nettoyage confirmé des seules sauvegardes automatiques hors politique. */
export function RemoteBackupList() {
  const list = useServerFn(listRemoteBackups);
  const [result, setResult] = useState<RemoteList | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const [last, setLast] = useState<RestorationReport | null>(null);
  const protect = useServerFn(protectRemoteBackup);
  const auto = useAutoBackupStatus();
  const [protecting, setProtecting] = useState("");
  const [protection, setProtection] = useState<{ path: string; ok: boolean; message: string } | null>(null);
  const lastVerified = auto?.lastSuccess?.path ?? null;

  const refresh = async () => {
    setBusy(true); setFailure("");
    try { setResult(await list()); }
    catch { setResult(null); setFailure("La liste n’a pas pu être demandée (erreur réseau). Aucun fichier distant ni aucune donnée locale n’a été modifié."); }
    finally { setBusy(false); }
  };
  useEffect(() => { void refresh(); setLast(readLastRestoration(localStorage)); }, []);
  // Accès au coffre ouvert ou fermé sur cette page : la liste est relue sans rechargement.
  useEffect(() => { const reload = () => { void refresh(); }; window.addEventListener(BACKUP_ACCESS_EVENT, reload); return () => window.removeEventListener(BACKUP_ACCESS_EVENT, reload); }, []);
  // Après une restauration : le bilan mémorisé et la nouvelle sauvegarde de sécurité apparaissent sans rechargement.
  const restored = () => { setLast(readLastRestoration(localStorage)); void refresh(); };

  const protectFile = async (path: string) => {
    setProtecting(path); setProtection(null);
    try {
      const response = await protect({ data: { path } });
      setProtection(response.ok ? { path, ok: true, message: `Copie protégée créée et vérifiée : ${response.path}. L’original n’a pas été modifié.` } : { path, ok: false, message: `${response.message} Aucun fichier n’a été modifié ni supprimé.` });
      if (response.ok) void refresh();
    } catch { setProtection({ path, ok: false, message: "La copie protégée n’a pas pu être demandée (erreur réseau)." }); }
    finally { setProtecting(""); }
  };
  // La dernière sauvegarde vérifiée par ce navigateur est conservée quoi qu'il arrive ; calcul stable entre deux rendus.
  const protectedPaths = useMemo(() => lastVerified && testableBackupName(lastVerified) ? [lastVerified] : [], [lastVerified]);
  const files = result?.ok ? result.files : [];
  const paths = useMemo(() => new Set(files.map(file => file.path)), [files]);
  const counts = useMemo(() => Object.fromEntries(BACKUP_ORIGINS.map(origin => [origin, files.filter(file => file.origin === origin).length])) as Record<BackupOrigin, number>, [files]);
  const groups = useMemo(() => byMonth(files), [files]);

  const latest = result?.ok ? result.latestComplete : null;
  return <section className="space-y-3 border-b border-border pb-6" aria-label="Sauvegardes distantes sur GitHub" data-testid="remote-backups">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="min-w-0">
        <h2 className="text-base font-semibold">Sauvegardes distantes · GitHub</h2>
        <p className="text-sm text-muted-foreground">Dépôt privé <span className="font-medium break-all">shamiherve/equilibre-data</span> · aucun fichier distant n’est jamais remplacé ; seules des sauvegardes automatiques hors politique peuvent être supprimées, après prévisualisation et confirmation. Un contenu n’est téléchargé et déchiffré que pour un test, une restauration ou la vérification de votre phrase.</p>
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
      <dl className="grid gap-3 border-l-2 border-border bg-surface-muted p-4 sm:grid-cols-4" data-testid="origin-counts">
        {BACKUP_ORIGINS.map(origin => <div key={origin}><dt className="text-xs text-muted-foreground">{{ manuelle: "Manuelles", automatique: "Automatiques", securite: "De sécurité (avant restauration)", protegee: "Protégées" }[origin]}</dt><dd className="text-lg font-semibold tabular-nums">{counts[origin]}</dd></div>)}
      </dl>
      <ArchiveCleanup files={files} protectedPaths={protectedPaths} onDone={() => void refresh()} />
      <div className="space-y-3">
        {groups.map((group, index) => <details key={group.key} open={index === 0} className="space-y-3" data-testid="backup-month">
          <summary className="cursor-pointer border-b border-border py-2 text-sm font-semibold first-letter:uppercase">{group.label} · {group.files.length} fichier{group.files.length > 1 ? "s" : ""}</summary>
          <ul className="space-y-3 pt-3">
            {group.files.map(file => {
          const style = kindStyle[file.kind];
          return <li key={file.path} data-testid="remote-backup-file" className={`space-y-3 border-l-2 ${style.border} bg-surface-muted p-4`}>
            <div className="min-w-0 space-y-1">
              <p className={`flex items-center gap-2 text-sm font-semibold ${style.text}`}><style.Icon className="size-4 shrink-0" />{file.kindLabel}</p>
              <p className="font-mono text-sm break-all">{file.name}</p>
              {file.origin && <p className="flex flex-wrap items-center gap-2 text-xs"><span data-testid="backup-origin" className={`border px-1.5 py-0.5 font-medium ${originTone[file.origin]}`}>{file.origin === "protegee" && <ShieldCheck className="mr-1 inline size-3" />}{ORIGIN_LABEL[file.origin]}</span>{file.origin !== "automatique" && <span className="text-muted-foreground">jamais supprimée par un nettoyage</span>}{file.path === lastVerified && <span className="text-success">dernière sauvegarde vérifiée par ce navigateur</span>}</p>}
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
                {file.origin === "automatique" && <div className="space-y-2 border-t border-border pt-3">
                  {paths.has(protectedCopyPath(file.path) ?? "")
                    ? <p className="flex items-center gap-2 text-xs text-success"><ShieldCheck className="size-4 shrink-0" />Une copie protégée de cette sauvegarde existe déjà.</p>
                    : <Button size="sm" variant="outline" disabled={protecting !== ""} onClick={() => void protectFile(file.path)}><ShieldPlus className="text-success" />{protecting === file.path ? "Copie et vérification…" : "Protéger cette sauvegarde"}</Button>}
                  {protection?.path === file.path && <p role={protection.ok ? "status" : "alert"} className={`text-sm ${protection.ok ? "text-success" : "text-destructive"}`}>{protection.message}</p>}
                </div>}
              </>
              : <p className="border-t border-border pt-3 text-xs text-muted-foreground">Test et restauration indisponibles : seuls les fichiers de backups/ au nom daté de l’application sont admis.</p>}
          </li>;
            })}
          </ul>
        </details>)}
      </div>
      <p className="text-xs text-muted-foreground">Git ne conserve pas de date propre à un fichier : la date du commit est l’heure d’enregistrement chez GitHub, la date du nom est l’heure de l’ordinateur qui a créé la sauvegarde. Regroupement par mois et classement par date du commit, à défaut par date du nom ; l’origine (manuelle, automatique, de sécurité, protégée) se lit dans le dossier du fichier, sans ouvrir son contenu. Figurer dans cette liste ne prouve pas qu’un fichier est valide : seuls le déchiffrement et la validation l’établissent. Une restauration ne remplace vos données qu’après le récapitulatif, votre confirmation et la sauvegarde de sécurité de l’état actuel.</p>
    </>}
  </section>;
}
