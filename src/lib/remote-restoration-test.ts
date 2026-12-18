import { checkBackupReadiness } from "./backup-guard";
import { parseRestoration, type CompleteBackup } from "./backup-restoration";
import { decryptCompleteBackup } from "./encrypted-backup";
import { simulateEncryptedRestoration, type RestorationTestSummary } from "./encrypted-restoration-test";
import { testableBackupName, type EncryptedDownloadResult } from "./remote-backups";

/** Lecture seule par construction : aucun accès en écriture n'est transmis à ce module. */
type ReadableStorage = Pick<Storage, "getItem" | "key" | "length">;

export type CurrentComparison =
  | { available: true; backupExportedAt: string; counts: { label: string; backup: number; current: number }[]; sections: { label: string; identical: boolean }[] }
  | { available: false; reason: string };

export type RemoteRestorationResult = RestorationTestSummary & {
  path: string; filename: string; size: number; sha256: string; downloadedAt: string;
  comparison: CurrentComparison; localUnchanged: true;
};

const storageSnapshot = (storage: ReadableStorage) => JSON.stringify(
  Array.from({ length: storage.length }, (_, index) => storage.key(index))
    .filter((key): key is string => key !== null)
    .sort()
    .map(key => [key, storage.getItem(key)]),
);

// Comparaison indépendante de l'ordre des clés, pour ne jamais annoncer une différence qui n'en est pas une.
const canonical = (value: unknown): string => JSON.stringify(value, (_, v: unknown) =>
  v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : v);

/** Compare la sauvegarde déchiffrée aux données actuelles du navigateur, sans rien écrire. */
export function compareWithCurrentData(plainJson: string, storage: Pick<Storage, "getItem">): CurrentComparison {
  const restoration = parseRestoration(plainJson);
  if (restoration.kind !== "complete-v2") return { available: false, reason: "La sauvegarde déchiffrée n’est pas une sauvegarde complète v2." };
  const backup = restoration.backup;
  let current: CompleteBackup;
  try {
    const readiness = checkBackupReadiness(storage);
    if (!readiness.ok) return { available: false, reason: `Données actuelles de ce navigateur non comparables : ${readiness.message}` };
    // Même validation des deux côtés, afin de comparer deux contenus normalisés de la même façon.
    const parsed = parseRestoration(readiness.backup.content);
    if (parsed.kind !== "complete-v2") return { available: false, reason: "Données actuelles de ce navigateur illisibles." };
    current = parsed.backup;
  } catch {
    return { available: false, reason: "Données actuelles de ce navigateur illisibles." };
  }
  const pairs: [string, unknown, unknown][] = [
    ["Portefeuille ETF", backup.portfolio, current.portfolio],
    ["Patrimoine, comptes et classes", backup.wealth, current.wealth],
    ["Simulations", backup.simulations, current.simulations],
    ["Grand livre", backup.ledger, current.ledger],
    ["Thème", backup.theme, current.theme],
    ["Gestion financière", backup.financialRegistry ?? null, current.financialRegistry ?? null],
    ["Instantanés quotidiens", backup.snapshots ?? null, current.snapshots ?? null],
  ];
  return {
    available: true,
    backupExportedAt: backup.exportedAt,
    counts: [
      { label: "Positions ETF", backup: backup.portfolio.positions.length, current: current.portfolio.positions.length },
      { label: "Positions non-ETF", backup: backup.wealth.holdings.length, current: current.wealth.holdings.length },
      { label: "Comptes", backup: backup.wealth.accounts.length, current: current.wealth.accounts.length },
      { label: "Événements du grand livre", backup: backup.ledger.events.length, current: current.ledger.events.length },
      { label: "Simulations", backup: backup.simulations.length, current: current.simulations.length },
      { label: "Instantanés quotidiens", backup: backup.snapshots?.items.length ?? 0, current: current.snapshots?.items.length ?? 0 },
    ],
    sections: pairs.map(([label, a, b]) => ({ label, identical: canonical(a) === canonical(b) })),
  };
}

/**
 * Raccorde un fichier de la liste distante au test existant : téléchargement du seul contenu chiffré,
 * déchiffrement local, validation v2 et restauration simulée en mémoire isolée (mécanismes inchangés).
 * La phrase secrète ne quitte jamais cette fonction ; le stockage réel n'est que lu.
 */
export async function runRemoteRestorationTest(input: {
  path: string;
  passphrase: string;
  download: (request: { data: { path: string } }) => Promise<EncryptedDownloadResult>;
  storage: ReadableStorage;
}): Promise<RemoteRestorationResult> {
  const { path, passphrase, download, storage } = input;
  if (!testableBackupName(path)) throw new Error("Fichier non admissible au test : seuls les fichiers du dossier backups/ nommés equilibre-v2-AAAA-MM-JJ-HH-MM-SS.json.enc peuvent être testés");
  const before = storageSnapshot(storage);
  const downloaded = await download({ data: { path } });
  if (!downloaded.ok) throw new Error(downloaded.message);
  if (downloaded.path !== path) throw new Error("Le fichier reçu n’est pas celui qui a été demandé");
  const plainJson = await decryptCompleteBackup(downloaded.content, passphrase);
  const summary = simulateEncryptedRestoration(plainJson);
  const comparison = compareWithCurrentData(plainJson, storage);
  if (before !== storageSnapshot(storage)) throw new Error("Le contrôle du LocalStorage réel signale une différence");
  return { ...summary, path, filename: downloaded.filename, size: downloaded.size, sha256: downloaded.sha256, downloadedAt: downloaded.downloadedAt, comparison, localUnchanged: true };
}
