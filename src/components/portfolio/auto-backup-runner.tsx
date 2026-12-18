import { useEffect, useState } from "react";
import { Link } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { CloudAlert, CloudCheck, CloudOff, CloudUpload, LockKeyhole } from "lucide-react";
import { AUTO_BACKUP_KEY, type AutoBackupPhase, type AutoBackupStatus } from "@/lib/auto-backup";
import { startAutoBackup, subscribeAutoBackup } from "@/lib/auto-backup-runtime";
import { downloadEncryptedBackupForTest, uploadEncryptedBackup } from "@/lib/github-app.functions";
import { subscribeLocalData } from "@/lib/local-data-events";
import { DATA_KEYS } from "@/lib/local-transaction";

/** Fait tourner la sauvegarde automatique sur toutes les pages, tant que l'onglet est ouvert. N'affiche rien. */
export function AutoBackupRunner() {
  const upload = useServerFn(uploadEncryptedBackup);
  const download = useServerFn(downloadEncryptedBackupForTest);
  useEffect(() => {
    const engine = startAutoBackup({ upload: input => upload(input), download: input => download(input) });
    const offData = subscribeLocalData(DATA_KEYS, () => { void engine.dataChanged(); });
    // Réglage ou résultat modifié par un autre onglet : simple relecture, sans rien écrire.
    const other = (event: StorageEvent) => { if (event.key === null || event.key === AUTO_BACKUP_KEY) void engine.refresh(); };
    window.addEventListener("storage", other);
    return () => { offData(); window.removeEventListener("storage", other); };
  }, [upload, download]);
  return null;
}

export function useAutoBackupStatus() {
  const [status, setStatus] = useState<AutoBackupStatus | null>(null);
  useEffect(() => subscribeAutoBackup(setStatus), []);
  return status;
}

const BADGE: Record<AutoBackupPhase, { label: string; tone: string; Icon: typeof CloudCheck }> = {
  "desactivee": { label: "Sauvegarde auto désactivée", tone: "text-muted-foreground", Icon: CloudOff },
  "a-jour": { label: "Sauvegarde à jour", tone: "text-success", Icon: CloudCheck },
  "modifications-en-attente": { label: "Sauvegarde prévue", tone: "text-info", Icon: CloudUpload },
  "attente-deverrouillage": { label: "Sauvegarde en attente · déverrouiller", tone: "text-warning", Icon: LockKeyhole },
  "en-cours": { label: "Sauvegarde en cours…", tone: "text-info", Icon: CloudUpload },
  "erreur": { label: "Sauvegarde en erreur", tone: "text-destructive", Icon: CloudAlert },
  "bloquee": { label: "Sauvegarde bloquée", tone: "text-destructive", Icon: CloudAlert },
};

/** État de la sauvegarde automatique, visible sur toutes les pages ; mène à « Historique & sauvegardes ». */
export function AutoBackupBadge() {
  const status = useAutoBackupStatus();
  if (!status) return null;
  const { label, tone, Icon } = BADGE[status.phase];
  return <Link to="/historique" data-testid="auto-backup-badge" className={`inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium hover:bg-secondary ${tone}`}>
    <Icon className="size-4 shrink-0" />{label}
  </Link>;
}
