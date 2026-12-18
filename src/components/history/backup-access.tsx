import { useEffect, useId, useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import { ShieldAlert, ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { PassphraseInput } from "@/components/portfolio/passphrase-input";
import { backupAccessState, lockBackupAccess, unlockBackupAccess, type BackupAccessState } from "@/lib/github-app.functions";

/** Signale aux autres blocs de la page que l'accès au coffre vient de changer. */
export const BACKUP_ACCESS_EVENT = "equilibre-backup-access";

/** Code d'accès du coffre : vérifié par le serveur avant toute action GitHub. Distinct de la phrase secrète, qui ne quitte jamais ce navigateur. */
export function BackupAccess() {
  const read = useServerFn(backupAccessState);
  const open = useServerFn(unlockBackupAccess);
  const close = useServerFn(lockBackupAccess);
  const codeId = useId();
  const [state, setState] = useState<BackupAccessState | null>(null);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const apply = (next: BackupAccessState, announce: boolean) => { setState(next); if (announce) window.dispatchEvent(new Event(BACKUP_ACCESS_EVENT)); };
  useEffect(() => { read().then(next => apply(next, false), () => setError("L’état de l’accès au coffre n’a pas pu être lu (erreur réseau).")); }, [read]);
  const act = async (call: () => Promise<BackupAccessState>) => {
    setBusy(true); setError("");
    try { const next = await call(); apply(next, true); if (!next.unlocked && next.message) setError(next.message); }
    catch { setError("Le serveur n’a pas pu être joint (erreur réseau)."); }
    finally { setCode(""); setBusy(false); }
  };
  return <section className="space-y-3 border-b border-border pb-6 text-sm" aria-label="Accès au coffre GitHub" data-testid="backup-access">
    <h2 className="text-base font-semibold">Accès au coffre GitHub</h2>
    {!state && !error && <p role="status" className="text-muted-foreground">Lecture de l’état de l’accès…</p>}
    {state?.unlocked && <div className="flex flex-wrap items-center gap-2">
      <p className="flex items-center gap-2 text-success"><ShieldCheck className="size-4 shrink-0" />Accès ouvert dans ce navigateur (30 jours au plus).</p>
      <Button size="sm" variant="outline" disabled={busy} onClick={() => void act(() => close())}>Fermer l’accès</Button>
    </div>}
    {state && !state.unlocked && !state.configured && <p role="alert" className="flex items-start gap-2 text-destructive"><ShieldAlert className="mt-0.5 size-4 shrink-0" />{state.message}</p>}
    {state && !state.unlocked && state.configured && <form className="space-y-3 border-l-2 border-info bg-surface-muted p-4" onSubmit={event => { event.preventDefault(); void act(() => open({ data: { code } })); }}>
      <p>Le serveur refuse de lister, lire, créer, protéger ou supprimer une sauvegarde tant que le code d’accès du coffre n’a pas été saisi dans ce navigateur. Ce code est vérifié par le serveur ; il est distinct de votre phrase secrète, qui n’est jamais transmise.</p>
      <div className="max-w-sm space-y-1"><Label htmlFor={codeId}>Code d’accès du coffre</Label><PassphraseInput id={codeId} autoComplete="off" required value={code} onChange={event => setCode(event.target.value)} /></div>
      <Button type="submit" size="sm" disabled={busy || !code}>{busy ? "Vérification…" : "Ouvrir l’accès"}</Button>
    </form>}
    {error && state?.configured !== false && <p role="alert" className="text-destructive">{error}</p>}
  </section>;
}
