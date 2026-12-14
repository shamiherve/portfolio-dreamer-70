import { describe, expect, it } from "vitest";
import { decryptCompleteBackup, encryptCompleteBackup, encryptedBackupFilename, encryptedBackupEnvelopeSchema } from "./encrypted-backup";

const passphrase = "phrase de test suffisamment longue";
const plain = JSON.stringify({ format: "equilibre-full-backup", version: 2, portfolio: { marker: "DONNEE_PRIVEE_917" } });

describe("sauvegarde chiffrée", () => {
  it("chiffre puis déchiffre exactement la sauvegarde sans exposer son contenu", async () => {
    const encrypted = await encryptCompleteBackup(plain, passphrase);
    expect(encryptedBackupEnvelopeSchema.parse(JSON.parse(encrypted.content))).toEqual(encrypted.envelope);
    expect(encrypted.content).not.toContain("DONNEE_PRIVEE_917");
    expect(encrypted.content).not.toContain(passphrase);
    expect(encrypted.content).not.toContain(plain);
    expect(await decryptCompleteBackup(encrypted.content, passphrase)).toBe(plain);
  });

  it("utilise un sel et un IV aléatoires pour deux chiffrements identiques", async () => {
    const first = await encryptCompleteBackup(plain, passphrase);
    const second = await encryptCompleteBackup(plain, passphrase);
    expect(first.envelope.salt).not.toBe(second.envelope.salt);
    expect(first.envelope.iv).not.toBe(second.envelope.iv);
    expect(first.envelope.ciphertext).not.toBe(second.envelope.ciphertext);
  });

  it("refuse proprement une phrase secrète incorrecte", async () => {
    const encrypted = await encryptCompleteBackup(plain, passphrase);
    await expect(decryptCompleteBackup(encrypted.content, "une autre phrase secrète")).rejects.toThrow("Phrase secrète incorrecte");
  });

  it("détecte toute altération du contenu chiffré", async () => {
    const encrypted = await encryptCompleteBackup(plain, passphrase);
    const tampered = {
      ...encrypted.envelope,
      ciphertext: `${encrypted.envelope.ciphertext[0] === "A" ? "B" : "A"}${encrypted.envelope.ciphertext.slice(1)}`,
    };
    await expect(decryptCompleteBackup(JSON.stringify(tampered), passphrase)).rejects.toThrow("altérée");
  });

  it("produit un nom daté réservé aux sauvegardes v2 chiffrées", () => {
    expect(encryptedBackupFilename("2026-12-14T15:25:30.123Z")).toBe("equilibre-v2-2026-12-14-15-25-30.json.enc");
  });
});
