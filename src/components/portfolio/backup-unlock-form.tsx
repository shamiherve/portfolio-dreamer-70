import { useId, useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import { KeyRound, LockKeyholeOpen } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { PassphraseInput } from "@/components/portfolio/passphrase-input";
import { changePassphrase, UnlockError, unlockWithRepository } from "@/lib/auto-backup";
import { autoBackupEngine } from "@/lib/auto-backup-runtime";
import { downloadEncryptedBackupForTest, listRemoteBackups } from "@/lib/github-app.functions";

/** Déverrouillage de la sauvegarde GitHub là où une écriture l'exige. Même vérification que dans « Historique & sauvegardes ». */
export function BackupUnlockForm({ onUnlocked }: { onUnlocked: () => void }) {
  const list = useServerFn(listRemoteBackups);
  const download = useServerFn(downloadEncryptedBackupForTest);
  const phraseId = useId(), confirmId = useId();
  const [passphrase, setPassphrase] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [needsConfirmation, setNeedsConfirmation] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const unlock = async () => {
    const engine = autoBackupEngine();
    if (!engine) { setError("La sauvegarde n’est pas encore prête dans cet onglet : réessayez dans un instant."); return; }
    setBusy(true); setError("");
    try {
      const { session } = await unlockWithRepository({ passphrase, list: () => list(), download: input => download(input), now: Date.now(), ...(needsConfirmation ? { confirmation } : {}) });
      await engine.unlock(session);
      onUnlocked();
    } catch (cause) {
      if (cause instanceof UnlockError && cause.needsConfirmation) setNeedsConfirmation(true);
      setError(cause instanceof Error ? cause.message : "Déverrouillage impossible.");
    } finally { setPassphrase(""); setConfirmation(""); setBusy(false); }
  };
  return <form className="space-y-3 border-l-2 border-info bg-surface-muted p-4" aria-label="Déverrouiller la sauvegarde GitHub" onSubmit={event => { event.preventDefault(); void unlock(); }}>
    <p className="text-sm">Sauvegarde verrouillée. Saisissez votre phrase secrète : elle est vérifiée dans ce navigateur sur la sauvegarde la plus récente du dépôt ; elle n’est ni transmise ni enregistrée.</p>
    <div className="grid gap-3 sm:grid-cols-2">
      <div className="space-y-1"><Label htmlFor={phraseId}>Phrase secrète des sauvegardes</Label><PassphraseInput id={phraseId} autoComplete="off" minLength={12} required value={passphrase} onChange={event => setPassphrase(event.target.value)} /></div>
      {needsConfirmation && <div className="space-y-1"><Label htmlFor={confirmId}>Confirmer la phrase secrète</Label><PassphraseInput id={confirmId} autoComplete="off" minLength={12} required value={confirmation} onChange={event => setConfirmation(event.target.value)} /></div>}
    </div>
    <Button type="submit" size="sm" disabled={busy || !passphrase || (needsConfirmation && !confirmation)}><LockKeyholeOpen />{busy ? "Vérification de la phrase…" : "Déverrouiller"}</Button>
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
  </form>;
}

/**
 * Changement de phrase secrète : l'ancienne est vérifiée sur la sauvegarde de référence, la nouvelle saisie deux
 * fois, puis une première sauvegarde est créée et relue avec elle. Aucune archive existante n'est modifiée.
 */
export function PassphraseChange() {
  const list = useServerFn(listRemoteBackups);
  const download = useServerFn(downloadEncryptedBackupForTest);
  const currentId = useId(), nextId = useId(), confirmId = useId();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState("");
  const change = async () => {
    const engine = autoBackupEngine();
    if (!engine) return;
    setBusy(true); setError(""); setDone("");
    try {
      const { session, reference } = await changePassphrase({ current, next, confirmation, list: () => list(), download: input => download(input), now: Date.now() });
      await engine.unlock(session);
      const outcome = await engine.backupNow();
      if (outcome.status === "creee") {
        setDone(`Phrase changée. Première sauvegarde chiffrée avec la nouvelle phrase, relue et contrôlée : ${outcome.path}. Les sauvegardes antérieures (jusqu’à ${reference}) n’ont pas été modifiées et ne se déchiffrent qu’avec l’ancienne phrase : conservez-la.`);
      } else {
        // Sans première sauvegarde réussie, la référence du dépôt reste chiffrée avec l'ancienne phrase : rien n'a changé.
        await engine.lock();
        setError(`Changement non effectué : la première sauvegarde avec la nouvelle phrase n’a pas abouti${"message" in outcome ? ` (${outcome.message})` : ""}. Votre ancienne phrase reste la phrase en vigueur ; aucune archive n’a été modifiée.`);
      }
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Changement impossible."); }
    finally { setCurrent(""); setNext(""); setConfirmation(""); setBusy(false); }
  };
  return <details className="text-sm" data-testid="passphrase-change">
    <summary className="cursor-pointer text-muted-foreground">Changer de phrase secrète</summary>
    <form className="mt-3 space-y-3 border-l-2 border-warning bg-surface-muted p-4" onSubmit={event => { event.preventDefault(); void change(); }}>
      <p>Les sauvegardes déjà dans le dépôt ne sont ni réécrites ni supprimées : chacune reste lisible avec la phrase utilisée à sa création. La nouvelle phrase ne s’applique qu’aux sauvegardes suivantes. <span className="text-warning">Conservez l’ancienne phrase tant que vous gardez d’anciennes sauvegardes.</span> Aucune phrase n’est transmise ni enregistrée.</p>
      <div className="grid gap-3 sm:grid-cols-3">
        <div className="space-y-1"><Label htmlFor={currentId}>Phrase secrète actuelle</Label><PassphraseInput id={currentId} autoComplete="off" required value={current} onChange={event => setCurrent(event.target.value)} /></div>
        <div className="space-y-1"><Label htmlFor={nextId}>Nouvelle phrase secrète</Label><PassphraseInput id={nextId} autoComplete="off" minLength={12} required value={next} onChange={event => setNext(event.target.value)} /></div>
        <div className="space-y-1"><Label htmlFor={confirmId}>Confirmer la nouvelle phrase</Label><PassphraseInput id={confirmId} autoComplete="off" minLength={12} required value={confirmation} onChange={event => setConfirmation(event.target.value)} /></div>
      </div>
      <Button type="submit" size="sm" variant="outline" disabled={busy || !current || !next || !confirmation}><KeyRound />{busy ? "Vérification, chiffrement et envoi…" : "Changer de phrase et créer une sauvegarde"}</Button>
      {error && <p role="alert" className="text-destructive">{error}</p>}
      {done && <p role="status" className="text-success">{done}</p>}
    </form>
  </details>;
}
