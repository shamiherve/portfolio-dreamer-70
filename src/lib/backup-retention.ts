import { backupLocation, nameDate, type BackupOrigin } from "./remote-backups";

/**
 * Politique de conservation des sauvegardes automatiques. Calcul pur : il ne lit ni ne supprime rien.
 * Seuls les fichiers du dossier des sauvegardes automatiques peuvent sortir de la politique ; les sauvegardes
 * manuelles, de sécurité et protégées, ainsi que tout fichier non reconnu, ne sont jamais proposés à la suppression.
 */
export const RETENTION = { daily: 14, weekly: 8, monthly: 12 } as const;
export const RETENTION_TEXT = `${RETENTION.daily} quotidiennes (la dernière de chacun des ${RETENTION.daily} derniers jours ayant une sauvegarde), ${RETENTION.weekly} hebdomadaires (la dernière de chacune des ${RETENTION.weekly} dernières semaines) et ${RETENTION.monthly} mensuelles (la dernière de chacun des ${RETENTION.monthly} derniers mois)`;

export type RetentionInput = { path: string };
export type RetentionEntry = { path: string; origin: BackupOrigin; date: string; reasons: string[] };
export type RetentionPlan = {
  /** Sauvegardes automatiques conservées, avec la ou les règles qui les retiennent. */
  kept: RetentionEntry[];
  /** Sauvegardes automatiques hors politique : seules candidates à une suppression confirmée. */
  removable: RetentionEntry[];
  /** Fichiers jamais concernés par un nettoyage, par origine. */
  untouched: { manuelle: number; securite: number; protegee: number; autres: number };
};

const dayKey = (iso: string) => iso.slice(0, 10);
const monthKey = (iso: string) => iso.slice(0, 7);
/** Semaine ISO 8601 (lundi à dimanche, UTC), comme l'heure inscrite dans le nom des fichiers. */
export function isoWeekKey(iso: string) {
  const date = new Date(iso);
  const day = (date.getUTCDay() + 6) % 7;
  const thursday = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() - day + 3));
  const firstThursday = new Date(Date.UTC(thursday.getUTCFullYear(), 0, 4));
  const week = 1 + Math.round(((thursday.getTime() - firstThursday.getTime()) / 86_400_000 - 3 + ((firstThursday.getUTCDay() + 6) % 7)) / 7);
  return `${thursday.getUTCFullYear()}-S${String(week).padStart(2, "0")}`;
}

/**
 * @param protectedPaths chemins à conserver quoi qu'il arrive (dernière sauvegarde vérifiée par ce navigateur, par exemple).
 */
export function planRetention(files: readonly RetentionInput[], protectedPaths: readonly string[] = []): RetentionPlan {
  const untouched = { manuelle: 0, securite: 0, protegee: 0, autres: 0 };
  const dated: RetentionEntry[] = [];
  for (const file of files) {
    const located = backupLocation(file.path);
    const date = located ? nameDate(located.name) : null;
    if (!located || !date) { untouched.autres += 1; continue; }
    dated.push({ path: file.path, origin: located.origin, date, reasons: [] });
    if (located.origin !== "automatique") untouched[located.origin] += 1;
  }
  const newestFirst = (a: RetentionEntry, b: RetentionEntry) => a.date < b.date ? 1 : a.date > b.date ? -1 : a.path < b.path ? -1 : 1;
  const automatic = dated.filter(entry => entry.origin === "automatique").sort(newestFirst);

  const keepLatestOf = (key: (iso: string) => string, count: number, label: (rank: number) => string) => {
    const seen: string[] = [];
    for (const entry of automatic) {
      const k = key(entry.date);
      if (seen.includes(k)) continue;
      if (seen.length >= count) break;
      seen.push(k);
      entry.reasons.push(label(seen.length));
    }
  };
  keepLatestOf(dayKey, RETENTION.daily, rank => `quotidienne ${rank}/${RETENTION.daily}`);
  keepLatestOf(isoWeekKey, RETENTION.weekly, rank => `hebdomadaire ${rank}/${RETENTION.weekly}`);
  keepLatestOf(monthKey, RETENTION.monthly, rank => `mensuelle ${rank}/${RETENTION.monthly}`);

  // La sauvegarde la plus récente du dépôt, toutes origines confondues, n'est jamais supprimable.
  const newest = [...dated].sort(newestFirst)[0];
  for (const entry of automatic) {
    if (newest && entry.path === newest.path && !entry.reasons.length) entry.reasons.push("dernière sauvegarde du dépôt");
    if (protectedPaths.includes(entry.path)) entry.reasons.push("dernière sauvegarde vérifiée par ce navigateur");
  }
  return { kept: automatic.filter(e => e.reasons.length > 0), removable: automatic.filter(e => e.reasons.length === 0), untouched };
}
