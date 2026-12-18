import { z } from "zod";

/**
 * Trois familles de refus, jamais confondues : une sauvegarde écrite par une version plus récente,
 * une ancienne sauvegarde qu'aucune migration fiable ne sait amener au format actuel, et un contenu
 * réellement corrompu ou incohérent. Une évolution normale du portefeuille n'appartient à aucune.
 */
export type BackupFamily = "version-future" | "ancienne-non-migrable" | "corrompue";
export const FAMILY_LABEL: Record<BackupFamily, string> = {
  "version-future": "Sauvegarde plus récente que cette application",
  "ancienne-non-migrable": "Ancienne sauvegarde sans migration fiable",
  "corrompue": "Sauvegarde corrompue ou incohérente",
};
export class BackupCompatibilityError extends Error {
  readonly family: BackupFamily;
  readonly detail: string;
  constructor(family: BackupFamily, detail: string) {
    super(`${FAMILY_LABEL[family]} : ${detail}`);
    this.name = "BackupCompatibilityError";
    this.family = family;
    this.detail = detail;
  }
}

const trim = (text: string) => text.replace(/\.$/, "");
const UNKNOWN_FIELD = /champ inconnu|unrecognized key/i;
/** Les contrôles d'ensemble relaient parfois le libellé d'origine du validateur : il est rendu en français. */
function french(message: string) {
  if (/^Invalid input: expected .*received/i.test(message) || /^Required$/i.test(message)) return "valeur absente ou de type inattendu";
  if (/^Invalid (option|input)/i.test(message)) return "valeur non reconnue";
  if (/^Too small/i.test(message)) return "valeur vide ou trop petite";
  if (/^Too big/i.test(message)) return "valeur trop grande";
  if (/^Invalid/i.test(message)) return "valeur invalide";
  if (/^Unrecognized key/i.test(message)) return "champ inconnu";
  return message;
}
function issueText(issue: z.core.$ZodIssue) {
  const what = issue.code === "invalid_type" ? "valeur absente ou de type inattendu"
    : issue.code === "invalid_value" ? "valeur non reconnue"
    : issue.code === "too_small" ? "valeur vide ou trop petite"
    : issue.code === "too_big" ? "valeur trop grande"
    : issue.code === "invalid_format" ? "format invalide"
    : issue.code === "unrecognized_keys" ? `champ inconnu (${issue.keys.join(", ")})`
    : french(trim(issue.message));
  return issue.path.length ? `${issue.path.join(".")} : ${what}` : what;
}

/** Range une erreur de lecture dans sa famille. Un champ inconnu n'est jamais ignoré : il signale une version plus récente. */
export function classifyBackupError(cause: unknown): BackupCompatibilityError {
  if (cause instanceof BackupCompatibilityError) return cause;
  if (cause instanceof z.ZodError) {
    const unknown = cause.issues.find(issue => issue.code === "unrecognized_keys" || UNKNOWN_FIELD.test(issue.message));
    if (unknown) return new BackupCompatibilityError("version-future", `${issueText(unknown)} ; mettez l’application à jour avant de restaurer ce fichier`);
    const first = cause.issues[0];
    return new BackupCompatibilityError("corrompue", first ? `structure invalide (${issueText(first)})` : "structure invalide");
  }
  const message = cause instanceof Error ? trim(cause.message) : "contenu non conforme";
  if (UNKNOWN_FIELD.test(message)) return new BackupCompatibilityError("version-future", `${message} ; mettez l’application à jour avant de restaurer ce fichier`);
  return new BackupCompatibilityError("corrompue", message);
}
