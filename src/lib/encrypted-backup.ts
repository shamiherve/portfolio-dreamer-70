import { z } from "zod";
import { BackupCompatibilityError, classifyBackupError } from "./backup-compatibility";

export const ENCRYPTED_BACKUP_FORMAT = "equilibre-encrypted-backup";
/** Paramètre d'écriture des nouvelles sauvegardes. Le relever ne change rien à la lecture des anciennes. */
export const PBKDF2_ITERATIONS = 600_000;
/**
 * Paramètres acceptés à la lecture, distincts de ceux d'écriture : le fichier dit lui-même comment il a été chiffré.
 * Le plancher reste celui des premières sauvegardes ; ne jamais le relever, sinon elles deviendraient illisibles.
 */
export const READABLE_ITERATIONS = { min: 600_000, max: 10_000_000 } as const;
export const READABLE_ENVELOPE_VERSIONS = [1] as const;
export const READABLE_BACKUP_VERSIONS = [2] as const;
/**
 * Donnée liée au chiffrement, déduite de la version déclarée par le fichier. Un fichier d'essai porte en plus la
 * marque `purpose: "essai"` : la retirer rend le fichier indéchiffrable. Une sauvegarde normale ne porte aucune marque.
 */
const aad = (backupVersion: number, trial: boolean) => new TextEncoder().encode(`equilibre-full-backup-v${backupVersion}${trial ? "|essai" : ""}`);

/** Enveloppe écrite aujourd'hui (contrôle des envois). */
export const encryptedBackupEnvelopeSchema = z.object({
  format: z.literal(ENCRYPTED_BACKUP_FORMAT),
  version: z.literal(1),
  backupFormat: z.literal("equilibre-full-backup"),
  backupVersion: z.literal(2),
  cipher: z.literal("AES-256-GCM"),
  kdf: z.literal("PBKDF2-SHA-256"),
  iterations: z.literal(PBKDF2_ITERATIONS),
  salt: z.string().min(1),
  iv: z.string().min(1),
  ciphertext: z.string().min(1),
  purpose: z.literal("essai").optional(),
}).strict();

export type EncryptedBackupEnvelope = z.infer<typeof encryptedBackupEnvelopeSchema>;

const readableEnvelopeSchema = z.object({
  format: z.literal(ENCRYPTED_BACKUP_FORMAT),
  version: z.number().int(),
  backupFormat: z.literal("equilibre-full-backup"),
  backupVersion: z.number().int(),
  cipher: z.string(),
  kdf: z.string(),
  iterations: z.number().int(),
  salt: z.string().min(1),
  iv: z.string().min(1),
  ciphertext: z.string().min(1),
  purpose: z.literal("essai").optional(),
}).strict();
const UPDATE = "mettez l’application à jour avant de lire ce fichier";

/** Lit une enveloppe chiffrée, actuelle ou ancienne, et range tout refus dans sa famille. */
export function readEncryptedEnvelope(content: string) {
  let raw: unknown;
  try { raw = JSON.parse(content); } catch { throw new BackupCompatibilityError("corrompue", "fichier chiffré illisible (JSON mal formé)"); }
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || (raw as Record<string, unknown>)["format"] !== ENCRYPTED_BACKUP_FORMAT) throw new BackupCompatibilityError("corrompue", "ce fichier n’est pas une sauvegarde chiffrée Équilibre");
  let envelope: z.infer<typeof readableEnvelopeSchema>;
  try { envelope = readableEnvelopeSchema.parse(raw); }
  catch (cause) { const failure = classifyBackupError(cause); throw new BackupCompatibilityError(failure.family, `enveloppe chiffrée — ${failure.detail}`); }
  const newest = (known: readonly number[]) => Math.max(...known);
  if (envelope.version > newest(READABLE_ENVELOPE_VERSIONS)) throw new BackupCompatibilityError("version-future", `enveloppe chiffrée en version ${envelope.version} ; ${UPDATE}`);
  if (!READABLE_ENVELOPE_VERSIONS.some(v => v === envelope.version)) throw new BackupCompatibilityError("corrompue", `version d’enveloppe chiffrée inconnue (${envelope.version})`);
  if (envelope.backupVersion > newest(READABLE_BACKUP_VERSIONS)) throw new BackupCompatibilityError("version-future", `sauvegarde chiffrée en version ${envelope.backupVersion} ; ${UPDATE}`);
  if (!READABLE_BACKUP_VERSIONS.some(v => v === envelope.backupVersion)) throw new BackupCompatibilityError("ancienne-non-migrable", `sauvegarde chiffrée en version ${envelope.backupVersion} : aucune lecture de cette version n’est disponible`);
  if (envelope.cipher !== "AES-256-GCM" || envelope.kdf !== "PBKDF2-SHA-256") throw new BackupCompatibilityError("version-future", `méthode de chiffrement inconnue de cette version (${envelope.cipher}, ${envelope.kdf}) ; ${UPDATE}`);
  if (envelope.iterations < READABLE_ITERATIONS.min || envelope.iterations > READABLE_ITERATIONS.max) throw new BackupCompatibilityError("corrompue", `paramètre de chiffrement hors des bornes admises (${envelope.iterations} itérations)`);
  return envelope;
}

const bytesToBase64 = (bytes: Uint8Array) => {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary);
};

const base64ToBytes = (value: string) => {
  const binary = atob(value);
  return Uint8Array.from(binary, character => character.charCodeAt(0));
};

async function deriveKey(passphrase: string, salt: Uint8Array<ArrayBuffer>, iterations: number) {
  const material = await crypto.subtle.importKey("raw", new TextEncoder().encode(passphrase), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

async function seal(plainJson: string, key: CryptoKey, salt: Uint8Array, trial: boolean): Promise<{ content: string; envelope: EncryptedBackupEnvelope }> {
  // IV unique à chaque chiffrement, y compris lorsque la clé de session est réutilisée.
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad(2, trial), tagLength: 128 }, key, new TextEncoder().encode(plainJson));
  const envelope: EncryptedBackupEnvelope = {
    format: ENCRYPTED_BACKUP_FORMAT,
    version: 1,
    backupFormat: "equilibre-full-backup",
    backupVersion: 2,
    cipher: "AES-256-GCM",
    kdf: "PBKDF2-SHA-256",
    iterations: PBKDF2_ITERATIONS,
    salt: bytesToBase64(salt),
    iv: bytesToBase64(iv),
    ciphertext: bytesToBase64(new Uint8Array(encrypted)),
    ...(trial ? { purpose: "essai" as const } : {}),
  };
  return { envelope, content: JSON.stringify(envelope) };
}

export async function encryptCompleteBackup(plainJson: string, passphrase: string, options: { trial?: boolean } = {}): Promise<{ content: string; envelope: EncryptedBackupEnvelope }> {
  if (passphrase.length < 12) throw new Error("La phrase secrète doit contenir au moins 12 caractères.");
  const salt = crypto.getRandomValues(new Uint8Array(32));
  return seal(plainJson, await deriveKey(passphrase, salt, PBKDF2_ITERATIONS), salt, options.trial === true);
}

/**
 * Clé de session : dérivée une fois de la phrase secrète avec un sel aléatoire propre à la session, non extractible,
 * gardée en mémoire seulement. Elle remplace la phrase pour les sauvegardes de la session : la phrase peut être oubliée
 * aussitôt. Chaque fichier reste lisible avec la phrase seule, puisque l'enveloppe porte le sel.
 */
export type BackupSessionKey = { readonly key: CryptoKey; readonly salt: string };
export async function deriveSessionKey(passphrase: string): Promise<BackupSessionKey> {
  if (passphrase.length < 12) throw new Error("La phrase secrète doit contenir au moins 12 caractères.");
  const salt = crypto.getRandomValues(new Uint8Array(32));
  return { key: await deriveKey(passphrase, salt, PBKDF2_ITERATIONS), salt: bytesToBase64(salt) };
}
export function encryptWithSessionKey(plainJson: string, session: BackupSessionKey) {
  return seal(plainJson, session.key, base64ToBytes(session.salt), false);
}
/** Relecture d'un fichier chiffré pendant cette session, sans la phrase : uniquement s'il porte le sel de la session. */
export async function decryptWithSessionKey(content: string, session: BackupSessionKey): Promise<string> {
  const envelope = readEncryptedEnvelope(content);
  if (envelope.salt !== session.salt || envelope.iterations !== PBKDF2_ITERATIONS) throw new Error("Ce fichier n’a pas été chiffré pendant cette session.");
  try {
    const decrypted = await crypto.subtle.decrypt({ name: "AES-GCM", iv: base64ToBytes(envelope.iv), additionalData: aad(envelope.backupVersion, envelope.purpose === "essai"), tagLength: 128 }, session.key, base64ToBytes(envelope.ciphertext));
    return new TextDecoder().decode(decrypted);
  } catch { throw new Error("Sauvegarde chiffrée altérée."); }
}

export async function decryptCompleteBackup(content: string, passphrase: string): Promise<string> {
  const envelope = readEncryptedEnvelope(content);
  try {
    const key = await deriveKey(passphrase, base64ToBytes(envelope.salt), envelope.iterations);
    const decrypted = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: base64ToBytes(envelope.iv), additionalData: aad(envelope.backupVersion, envelope.purpose === "essai"), tagLength: 128 },
      key,
      base64ToBytes(envelope.ciphertext),
    );
    return new TextDecoder().decode(decrypted);
  } catch {
    throw new Error("Phrase secrète incorrecte ou sauvegarde chiffrée altérée.");
  }
}

/** Vrai si le fichier chiffré se déclare lui-même fichier d'essai : il ne doit jamais être restauré ni rangé avec les sauvegardes. */
export function isTrialBackup(content: string): boolean {
  try { return readEncryptedEnvelope(content).purpose === "essai"; } catch { return false; }
}

export function encryptedBackupFilename(exportedAt: string) {
  const date = new Date(exportedAt);
  if (!Number.isFinite(date.getTime())) throw new Error("Date de sauvegarde invalide.");
  const stamp = date.toISOString().slice(0, 19).replace("T", "-").replace(/:/g, "-");
  return `equilibre-v2-${stamp}.json.enc`;
}
