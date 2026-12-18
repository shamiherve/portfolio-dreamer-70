import { z } from "zod";

export const ENCRYPTED_BACKUP_FORMAT = "equilibre-encrypted-backup";
export const PBKDF2_ITERATIONS = 600_000;
const AAD = new TextEncoder().encode("equilibre-full-backup-v2");
/**
 * Un fichier d'essai porte la marque `purpose: "essai"`, liée au chiffrement : la retirer rend le fichier
 * indéchiffrable. Une sauvegarde normale ne porte aucune marque, son enveloppe reste celle d'origine.
 */
const TRIAL_AAD = new TextEncoder().encode("equilibre-full-backup-v2|essai");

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

export async function encryptCompleteBackup(plainJson: string, passphrase: string, options: { trial?: boolean } = {}): Promise<{ content: string; envelope: EncryptedBackupEnvelope }> {
  if (passphrase.length < 12) throw new Error("La phrase secrète doit contenir au moins 12 caractères.");
  const salt = crypto.getRandomValues(new Uint8Array(32));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(passphrase, salt, PBKDF2_ITERATIONS);
  const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: options.trial ? TRIAL_AAD : AAD, tagLength: 128 }, key, new TextEncoder().encode(plainJson));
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
    ...(options.trial ? { purpose: "essai" as const } : {}),
  };
  return { envelope, content: JSON.stringify(envelope) };
}

export async function decryptCompleteBackup(content: string, passphrase: string): Promise<string> {
  const envelope = encryptedBackupEnvelopeSchema.parse(JSON.parse(content));
  try {
    const key = await deriveKey(passphrase, base64ToBytes(envelope.salt), envelope.iterations);
    const decrypted = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: base64ToBytes(envelope.iv), additionalData: envelope.purpose === "essai" ? TRIAL_AAD : AAD, tagLength: 128 },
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
  try { return encryptedBackupEnvelopeSchema.parse(JSON.parse(content)).purpose === "essai"; } catch { return false; }
}

export function encryptedBackupFilename(exportedAt: string) {
  const date = new Date(exportedAt);
  if (!Number.isFinite(date.getTime())) throw new Error("Date de sauvegarde invalide.");
  const stamp = date.toISOString().slice(0, 19).replace("T", "-").replace(/:/g, "-");
  return `equilibre-v2-${stamp}.json.enc`;
}
