import { BackupCompatibilityError } from "./backup-compatibility";

/**
 * Migrations des sauvegardes complètes vers le format actuel : explicites, ordonnées, exécutées en mémoire.
 * Le texte d'origine n'est jamais modifié ; chaque étape reçoit une copie et rend un nouvel objet.
 * Ajouter une version = ajouter une étape ici et un fichier figé de l'ancienne version dans les essais.
 */
export const FULL_FORMAT = "equilibre-full-backup";
export const LEGACY_ETF_FORMAT = "equilibre-backup";
export const CURRENT_BACKUP_VERSION = 2;
/** Version interne de chaque section versionnée du format actuel. */
export const SECTION_VERSIONS = { wealth: 1, ledger: 1, financialRegistry: 1, snapshots: 1 } as const;

export type BackupRecord = Record<string, unknown>;
export type Migration = { from: number; to: number; label: string; apply: (backup: BackupRecord) => BackupRecord };

/** Étapes disponibles. Vide aujourd'hui : la version 2 est le format actuel et aucune version antérieure n'est migrable. */
export const MIGRATIONS: readonly Migration[] = [];
/** Versions anciennes volontairement sans migration, avec la raison affichée. */
export const UNMIGRATABLE: Readonly<Record<number, string>> = {
  1: "sauvegarde complète v1 : elle ne contient pas le grand livre, l’historique des opérations en est donc absent. Aucune migration fiable n’est possible et aucun grand livre vide n’est créé à sa place ; ce fichier reste consultable et téléchargeable, mais il n’est pas restaurable comme sauvegarde complète",
};

const isRecord = (value: unknown): value is BackupRecord => !!value && typeof value === "object" && !Array.isArray(value);
const SECTION_LABEL: Record<keyof typeof SECTION_VERSIONS, string> = { wealth: "Patrimoine", ledger: "Grand livre", financialRegistry: "Gestion financière", snapshots: "Instantanés quotidiens" };

export type MigrationResult = { json: string; from: number; applied: string[]; legacyEtf: boolean };

/**
 * Amène une sauvegarde au format actuel, ou la refuse en nommant sa famille. Sans étape à appliquer,
 * le texte rendu est exactement celui reçu. Les exports ETF seuls sont un autre format : ils ressortent tels quels.
 */
export function migrateBackup(plainJson: string, migrations: readonly Migration[] = MIGRATIONS, current = CURRENT_BACKUP_VERSION, unmigratable: Readonly<Record<number, string>> = UNMIGRATABLE): MigrationResult {
  let parsed: unknown;
  try { parsed = JSON.parse(plainJson); } catch { throw new BackupCompatibilityError("corrompue", "contenu illisible (JSON mal formé)"); }
  if (!isRecord(parsed) || typeof parsed["format"] !== "string") throw new BackupCompatibilityError("corrompue", "format de sauvegarde absent ou non reconnu");
  if (parsed["format"] === LEGACY_ETF_FORMAT) return { json: plainJson, from: 1, applied: [], legacyEtf: true };
  if (parsed["format"] !== FULL_FORMAT) throw new BackupCompatibilityError("corrompue", "format de sauvegarde non reconnu");
  const declared = parsed["version"];
  if (typeof declared !== "number" || !Number.isInteger(declared) || declared < 1) throw new BackupCompatibilityError("corrompue", "numéro de version absent ou invalide");
  if (declared > current) throw new BackupCompatibilityError("version-future", `version ${declared}, alors que cette application lit jusqu’à la version ${current} ; mettez l’application à jour avant de restaurer ce fichier`);

  const froms = migrations.map(m => m.from);
  if (new Set(froms).size !== froms.length || migrations.some(m => m.to !== m.from + 1)) throw new Error("Registre des migrations incohérent : une seule étape par version, vers la version suivante.");

  let work: BackupRecord = parsed;
  let version = declared;
  const applied: string[] = [];
  while (version < current) {
    const step = migrations.find(m => m.from === version);
    if (!step) throw new BackupCompatibilityError("ancienne-non-migrable", unmigratable[version] ?? `version ${version} : aucune migration vers la version ${current} n’est disponible`);
    let next: BackupRecord;
    try { next = step.apply(structuredClone(work)); }
    catch (cause) { throw new BackupCompatibilityError("ancienne-non-migrable", `la migration « ${step.label} » a échoué (${cause instanceof Error ? cause.message.replace(/\.$/, "") : "erreur"})`); }
    if (!isRecord(next) || next["version"] !== step.to) throw new Error(`Migration « ${step.label} » incohérente : version ${step.to} attendue.`);
    work = next; version = step.to; applied.push(step.label);
  }

  // Sections versionnées : une sous-version inconnue n'est jamais lue comme la version actuelle.
  for (const [field, known] of Object.entries(SECTION_VERSIONS) as [keyof typeof SECTION_VERSIONS, number][]) {
    const section = work[field];
    const sub = isRecord(section) ? section["version"] : undefined;
    if (typeof sub !== "number") continue;
    if (sub > known) throw new BackupCompatibilityError("version-future", `section ${SECTION_LABEL[field]} en version ${sub}, alors que cette application lit la version ${known} ; mettez l’application à jour avant de restaurer ce fichier`);
    if (sub < known) throw new BackupCompatibilityError("ancienne-non-migrable", `section ${SECTION_LABEL[field]} en version ${sub} : aucune migration vers la version ${known} n’est disponible`);
  }
  return { json: applied.length ? JSON.stringify(work, null, 2) : plainJson, from: declared, applied, legacyEtf: false };
}
