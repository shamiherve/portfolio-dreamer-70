import { AutoBackupEngine, type AutoBackupDeps, type AutoBackupStatus } from "./auto-backup";

/**
 * Moteur unique de l'onglet. La clé de session ne vit que dans cet objet en mémoire : recharger ou fermer
 * l'onglet la fait disparaître. Les écrans s'abonnent ici, qu'ils s'affichent avant ou après le démarrage.
 */
type Calls = Pick<AutoBackupDeps, "upload" | "download">;
let engine: AutoBackupEngine | null = null;
let calls: Calls | null = null;
let current: AutoBackupStatus | null = null;
const listeners = new Set<(status: AutoBackupStatus | null) => void>();

/** Un seul onglet envoie à la fois, quand le navigateur le permet. */
const exclusive = async <T,>(run: () => Promise<T>): Promise<T | null> => {
  if (typeof navigator === "undefined" || !("locks" in navigator)) return run();
  return navigator.locks.request("equilibre-auto-backup", { ifAvailable: true }, lock => lock ? run() : null);
};

/** Démarre le moteur au premier appel ; les appels suivants ne font que rafraîchir les accès au dépôt. */
export function startAutoBackup(next: Calls): AutoBackupEngine {
  calls = next;
  if (engine) return engine;
  engine = new AutoBackupEngine({
    storage: localStorage,
    upload: input => (calls as Calls).upload(input),
    download: input => (calls as Calls).download(input),
    now: () => Date.now(),
    setTimer: (run, ms) => window.setTimeout(run, ms),
    clearTimer: timer => { window.clearTimeout(timer as number); },
    exclusive,
  });
  engine.subscribe(status => { current = status; for (const listener of listeners) listener(status); });
  void engine.start();
  return engine;
}
export const autoBackupEngine = () => engine;
export function subscribeAutoBackup(listener: (status: AutoBackupStatus | null) => void) {
  listeners.add(listener);
  listener(current ?? engine?.getStatus() ?? null);
  return () => { listeners.delete(listener); };
}
