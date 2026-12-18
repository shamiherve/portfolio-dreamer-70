import { useState } from "react";
import { CloudUpload, LockKeyhole } from "lucide-react";
import { useServerFn } from "@tanstack/react-start";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PassphraseInput } from "@/components/portfolio/passphrase-input";
import { checkBackupReadiness, createGuardedEncryptedBackup, type BackupReadiness } from "@/lib/backup-guard";
import { uploadEncryptedBackup } from "@/lib/github-app.functions";

type UploadSuccess = Extract<Awaited<ReturnType<typeof uploadEncryptedBackup>>, { ok: true }>;

export function EncryptedGithubBackup({ ready }: { ready: boolean }) {
  const upload = useServerFn(uploadEncryptedBackup);
  const [open, setOpen] = useState(false);
  const [passphrase, setPassphrase] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<UploadSuccess | null>(null);
  const [readiness, setReadiness] = useState<BackupReadiness | null>(null);

  const submit = async () => {
    if (passphrase.length < 12) { setError("Utilisez une phrase secrète d’au moins 12 caractères."); return; }
    if (passphrase !== confirmation) { setError("Les deux phrases secrètes ne correspondent pas."); return; }
    setBusy(true); setError(""); setResult(null);
    try {
      // Garde-fou relu au moment de l'envoi : aucun chiffrement ni appel GitHub si les données sont vides ou incomplètes.
      const outcome = await createGuardedEncryptedBackup(localStorage, passphrase, upload);
      if (outcome.status === "blocked") { setReadiness(outcome.block); return; }
      const response = outcome.response;
      if (!response.ok) setError(`${response.message} Aucune donnée locale n’a été modifiée.`);
      else setResult(response);
    } catch (cause) {
      setError(`Sauvegarde chiffrée impossible : ${cause instanceof Error ? cause.message : "erreur réseau ou chiffrement"}. Aucune donnée locale n’a été modifiée.`);
    } finally {
      setPassphrase(""); setConfirmation(""); setBusy(false);
    }
  };

  return <div className="space-y-3 border-t border-border pt-3">
    <Button size="sm" variant="outline" disabled={!ready || busy} onClick={() => { setOpen(value => !value); setError(""); setResult(null); setReadiness(checkBackupReadiness(localStorage)); }}>
      <CloudUpload className="text-info" />Créer une sauvegarde chiffrée sur GitHub
    </Button>
    {open && <form className="space-y-3 border-l-2 border-info bg-surface-muted p-4" onSubmit={event => { event.preventDefault(); void submit(); }}>
      <div className="space-y-1 text-sm">
        <p className="font-semibold flex items-center gap-2"><LockKeyhole className="size-4 text-info" />Sauvegarde complète v2 chiffrée avant envoi</p>
        <p>Dépôt cible exclusif : <span className="font-medium">shamiherve/equilibre-data</span> (privé).</p>
        <p className="text-warning">Conservez précieusement cette phrase secrète : sa perte rendra définitivement la sauvegarde irrécupérable. Elle n’est ni transmise ni enregistrée.</p>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1"><Label htmlFor="backup-passphrase">Phrase secrète</Label><PassphraseInput id="backup-passphrase" autoComplete="new-password" minLength={12} required value={passphrase} onChange={event => setPassphrase(event.target.value)} /></div>
        <div className="space-y-1"><Label htmlFor="backup-passphrase-confirmation">Confirmer la phrase secrète</Label><PassphraseInput id="backup-passphrase-confirmation" autoComplete="new-password" minLength={12} required value={confirmation} onChange={event => setConfirmation(event.target.value)} /></div>
      </div>
      {readiness?.ok && readiness.state === "sans-position" && <p className="text-sm text-muted-foreground">Données complètes et cohérentes · portefeuille actuellement sans position investie.</p>}
      {readiness && !readiness.ok && <p role="alert" className="text-sm text-destructive">{readiness.message}</p>}
      <Button type="submit" size="sm" disabled={busy || !passphrase || !confirmation || (readiness !== null && !readiness.ok)}>{busy ? "Chiffrement, envoi et vérification…" : "Chiffrer et créer la sauvegarde"}</Button>
    </form>}
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {result && <div role="status" className="space-y-1 text-sm">
      <p className="font-semibold text-success">Sauvegarde chiffrée créée et vérifiée le {new Date(result.uploadedAt).toLocaleString("fr-FR", { timeZone: "Europe/Paris" })} (Paris).</p>
      <p>Fichier : <span className="font-mono break-all">{result.path}</span></p>
      <p className="text-muted-foreground">Présence confirmée · contenu non vide · identité SHA-256 vérifiée · {result.size.toLocaleString("fr-FR")} octets.</p>
      <p className="font-mono text-xs break-all text-muted-foreground">{result.sha256}</p>
    </div>}
  </div>;
}
