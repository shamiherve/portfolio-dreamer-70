import { useId, useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import { CloudUpload, LockKeyhole, LockKeyholeOpen } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PassphraseInput } from "@/components/portfolio/passphrase-input";
import { PassphraseChange } from "@/components/portfolio/backup-unlock-form";
import { Switch } from "@/components/ui/switch";
import { useAutoBackupStatus } from "@/components/portfolio/auto-backup-runner";
import { AUTO_BACKUP, UnlockError, unlockWithRepository, type AutoBackupStatus, type BackupRunOutcome } from "@/lib/auto-backup";
import { autoBackupEngine } from "@/lib/auto-backup-runtime";
import { downloadEncryptedBackupForTest, listRemoteBackups } from "@/lib/github-app.functions";

const when = (value: string | number) => new Date(value).toLocaleString("fr-FR", { dateStyle: "short", timeStyle: "medium" });
const hour = (value: number) => new Date(value).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });
const minutes = (ms: number) => `${Math.round(ms / 60_000)} min`;

function statusText(status: AutoBackupStatus): { text: string; tone: string } {
  switch (status.phase) {
    case "desactivee": return { text: "Désactivée : aucune sauvegarde n’est créée sans votre action.", tone: "text-muted-foreground" };
    case "a-jour": return { text: status.lastSuccess ? "Activée · vos données sont identiques à la dernière sauvegarde réussie." : "Activée · rien à sauvegarder pour l’instant.", tone: "text-success" };
    case "modifications-en-attente": return { text: `Activée · modification détectée, sauvegarde prévue vers ${status.dueAt ? hour(status.dueAt) : "…"}.`, tone: "text-info" };
    case "attente-deverrouillage": return { text: "Sauvegarde en attente : des modifications ne sont pas encore sauvegardées. Déverrouillez pour qu’elles le soient.", tone: "text-warning" };
    case "en-cours": return { text: "Sauvegarde en cours : chiffrement, envoi et vérification…", tone: "text-info" };
    case "erreur": return { text: `Erreur lors de la dernière tentative${status.dueAt ? ` · nouvel essai vers ${hour(status.dueAt)}` : ""}.`, tone: "text-destructive" };
    case "bloquee": return { text: "Sauvegarde bloquée par le contrôle des données locales.", tone: "text-destructive" };
  }
}

/** Réglage, déverrouillage et état de la sauvegarde automatique. La phrase saisie ici n'est ni transmise ni enregistrée. */
export function AutoBackupPanel() {
  const status = useAutoBackupStatus();
  const list = useServerFn(listRemoteBackups);
  const download = useServerFn(downloadEncryptedBackupForTest);
  const phraseId = useId(), confirmId = useId(), switchId = useId();
  const [passphrase, setPassphrase] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [needsConfirmation, setNeedsConfirmation] = useState(false);
  const [busy, setBusy] = useState<"" | "unlock" | "manual">("");
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [manual, setManual] = useState<BackupRunOutcome | { status: "occupee" } | null>(null);
  const engine = autoBackupEngine();
  if (!status || !engine) return <section className="border-b border-border pb-6" aria-label="Sauvegarde automatique"><p role="status" className="text-sm text-muted-foreground">Sauvegarde automatique : lecture de l’état…</p></section>;

  const unlock = async () => {
    setBusy("unlock"); setError(""); setNote("");
    try {
      const { session, reference } = await unlockWithRepository({ passphrase, list: () => list(), download: input => download(input), now: Date.now(), ...(needsConfirmation ? { confirmation } : {}) });
      await engine.unlock(session);
      setNeedsConfirmation(false);
      setNote(reference ? `Phrase vérifiée : elle déchiffre ${reference}.` : "Phrase confirmée par double saisie : le dépôt ne contient encore aucune sauvegarde.");
    } catch (cause) {
      if (cause instanceof UnlockError && cause.needsConfirmation) setNeedsConfirmation(true);
      setError(cause instanceof Error ? cause.message : "Déverrouillage impossible.");
    } finally { setPassphrase(""); setConfirmation(""); setBusy(""); }
  };
  const backupNow = async () => {
    setBusy("manual"); setManual(null);
    try { setManual(await engine.backupNow()); } finally { setBusy(""); }
  };

  const line = statusText(status);
  return <section className="space-y-4 border-b border-border pb-6" aria-label="Sauvegarde automatique" data-testid="auto-backup">
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div className="min-w-0">
        <h2 className="text-base font-semibold">Sauvegarde automatique · GitHub</h2>
        <p className="text-sm text-muted-foreground">Après une modification réelle de vos données, une sauvegarde chiffrée dans ce navigateur est envoyée dans le dépôt privé, puis relue et contrôlée. Les actualisations de cours, de change et de cache n’en déclenchent jamais.</p>
      </div>
      <div className="flex items-center gap-2"><Switch id={switchId} checked={status.enabled} disabled={busy !== ""} onCheckedChange={checked => { void engine.setEnabled(checked); }} /><Label htmlFor={switchId}>Sauvegarde automatique</Label></div>
    </div>

    <div className="space-y-2 border-l-2 border-border bg-surface-muted p-4 text-sm">
      <p role="status" data-testid="auto-backup-status" className={`font-semibold ${line.tone}`}>{line.text}</p>
      {status.blockMessage && <p role="alert" className="text-destructive">{status.blockMessage}</p>}
      {status.lastError && (status.phase === "erreur" || status.phase === "attente-deverrouillage" || status.phase === "modifications-en-attente") && <p role="alert" className="text-destructive">Dernière erreur ({when(status.lastError.at)}) : {status.lastError.message}</p>}
      {status.lastSuccess
        ? <p>Dernière sauvegarde réussie : {when(status.lastSuccess.at)} · {status.lastSuccess.origin === "automatique" ? "automatique" : "manuelle"} · <span className="font-mono break-all">{status.lastSuccess.path}</span> · {status.lastSuccess.size.toLocaleString("fr-FR")} octets · relue et contrôlée par SHA-256.</p>
        : <p className="text-muted-foreground">Aucune sauvegarde réussie n’a encore été enregistrée depuis ce navigateur.</p>}
      {status.enabled && status.lastCheckAt && <p className="text-muted-foreground">Dernière vérification des données : {when(status.lastCheckAt)}.</p>}
    </div>

    <div className="space-y-3">
      {status.unlocked
        ? <div className="flex flex-wrap items-center gap-2 text-sm">
          <p className="flex items-center gap-2 text-success"><LockKeyholeOpen className="size-4 shrink-0" />Déverrouillée jusqu’à {status.sessionExpiresAt ? when(status.sessionExpiresAt) : "la fermeture de l’onglet"}.</p>
          <Button size="sm" variant="outline" disabled={busy !== ""} onClick={() => { setNote(""); void engine.lock(); }}><LockKeyhole />Verrouiller</Button>
          <Button size="sm" disabled={busy !== "" || status.phase === "en-cours"} onClick={() => void backupNow()}><CloudUpload />{busy === "manual" ? "Chiffrement, envoi et vérification…" : "Sauvegarder maintenant"}</Button>
        </div>
        : <form className="space-y-3 border-l-2 border-info bg-surface-muted p-4" onSubmit={event => { event.preventDefault(); void unlock(); }}>
          <p className="text-sm">Verrouillée. Saisissez votre phrase secrète habituelle : elle est vérifiée en déchiffrant, dans ce navigateur, la sauvegarde la plus récente du dépôt. Elle n’est ni transmise ni enregistrée ; seule la clé qui en découle reste en mémoire, jusqu’au verrouillage, à la fermeture ou au rechargement de l’onglet, et au plus {Math.round(AUTO_BACKUP.sessionMs / 3_600_000)} heures.</p>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1"><Label htmlFor={phraseId}>Phrase secrète des sauvegardes</Label><PassphraseInput id={phraseId} autoComplete="off" minLength={12} required value={passphrase} onChange={event => setPassphrase(event.target.value)} /></div>
            {needsConfirmation && <div className="space-y-1"><Label htmlFor={confirmId}>Confirmer la phrase secrète</Label><PassphraseInput id={confirmId} autoComplete="off" minLength={12} required value={confirmation} onChange={event => setConfirmation(event.target.value)} /></div>}
          </div>
          <Button type="submit" size="sm" disabled={busy !== "" || !passphrase || (needsConfirmation && !confirmation)}><LockKeyholeOpen />{busy === "unlock" ? "Vérification de la phrase…" : "Déverrouiller"}</Button>
          <p className="text-xs text-muted-foreground">Sans déverrouillage, « Sauvegarder maintenant » reste indisponible ; la création manuelle avec saisie de la phrase, plus haut, fonctionne toujours.</p>
        </form>}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      {note && <p role="status" className="text-sm text-success">{note}</p>}
      {manual && <p role={manual.status === "creee" ? "status" : "alert"} data-testid="manual-backup-result" className={`text-sm ${manual.status === "creee" ? "text-success" : "text-destructive"}`}>
        {manual.status === "creee" && <>Sauvegarde manuelle créée et vérifiée : <span className="font-mono break-all">{manual.path}</span> · {manual.size.toLocaleString("fr-FR")} octets.</>}
        {manual.status === "bloquee" && manual.message}
        {manual.status === "verrouillee" && "Session verrouillée ou expirée : déverrouillez avant de sauvegarder."}
        {manual.status === "occupee" && "Une sauvegarde est déjà en cours dans cet onglet ou dans un autre."}
        {manual.status === "erreur" && <>{manual.message}{manual.created ? ` Fichier présent dans le dépôt : ${manual.created}.` : ""}</>}
        {manual.status === "inchangee" && "Données identiques à la dernière sauvegarde."}
      </p>}
    </div>

    <PassphraseChange />

    <details className="text-sm text-muted-foreground">
      <summary className="cursor-pointer">Règles appliquées et limites</summary>
      <ul className="mt-2 list-disc space-y-1 pl-5">
        <li>Une sauvegarde part après {minutes(AUTO_BACKUP.stabilityMs)} sans nouvelle modification, au plus tard {minutes(AUTO_BACKUP.maxGroupMs)} après la première, et jamais à moins de {minutes(AUTO_BACKUP.minIntervalMs)} de la sauvegarde automatique précédente.</li>
        <li>Aucune sauvegarde n’est créée si vos données sont identiques à la dernière sauvegarde réussie. Les cours, dates de cours, taux de change et historiques de cotations ne comptent pas ; un nouvel instantané quotidien compte.</li>
        <li>Une vérification a lieu à l’ouverture puis toutes les 24 heures tant que l’application reste ouverte.</li>
        <li>Application fermée, rien ne tourne : une modification non sauvegardée est signalée à la prochaine ouverture et part après le déverrouillage.</li>
        <li>Données locales vides, incomplètes ou invalides : aucune sauvegarde. Aucun fichier existant n’est jamais remplacé.</li>
        <li>Pas de synchronisation entre ordinateurs : chaque navigateur sauvegarde ses propres données.</li>
      </ul>
    </details>
  </section>;
}
