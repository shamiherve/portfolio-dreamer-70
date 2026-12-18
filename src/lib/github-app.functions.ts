import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { encryptedBackupEnvelopeSchema } from "./encrypted-backup";
import { backupAccess, closeBackupAccess, openBackupAccess } from "./backup-access.server";
import { cleanAutomaticBackups, protectBackup, type CleanupResult } from "./remote-archive";
import { fetchRemoteBackupList, storeEncryptedBackup, testableBackupName, testableBackupPathSchema, uploadContentProblem, type EncryptedDownloadResult, type EncryptedUploadResult, type RemoteBackupList } from "./remote-backups";

const REPOSITORY = "shamiherve/equilibre-data";
const API_VERSION = "2026-03-10";

type TestResult =
  | { ok: true; message: string; repository: string; private: true; testedAt: string }
  | { ok: false; message: string; step: "configuration" | "jeton" | "lecture"; testedAt: string };

const bytesToBase64Url = (bytes: Uint8Array) => {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
};

const textToBase64Url = (value: string) => bytesToBase64Url(new TextEncoder().encode(value));

const sha256Hex = async (value: string) => {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
};

const derLength = (length: number) => {
  if (length < 128) return Uint8Array.of(length);
  const bytes: number[] = [];
  for (let remaining = length; remaining > 0; remaining = Math.floor(remaining / 256)) bytes.unshift(remaining % 256);
  return Uint8Array.of(0x80 | bytes.length, ...bytes);
};

const joinBytes = (...parts: Uint8Array[]) => {
  const joined = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
  let offset = 0;
  for (const part of parts) { joined.set(part, offset); offset += part.length; }
  return joined;
};

/** Web Crypto attend PKCS#8 ; GitHub fournit habituellement une clé RSA PKCS#1. */
const pkcs1ToPkcs8 = (key: Uint8Array) => {
  const versionAndAlgorithm = Uint8Array.of(
    0x02, 0x01, 0x00,
    0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00,
  );
  const privateKey = joinBytes(Uint8Array.of(0x04), derLength(key.length), key);
  const body = joinBytes(versionAndAlgorithm, privateKey);
  return joinBytes(Uint8Array.of(0x30), derLength(body.length), body);
};

async function createAppJwt(appId: string, privateKeyPem: string) {
  const pem = privateKeyPem.replace(/\\n/g, "\n");
  const isPkcs1 = pem.includes("-----BEGIN RSA PRIVATE KEY-----");
  const base64 = pem
    .replace(/-----BEGIN (?:RSA )?PRIVATE KEY-----/g, "")
    .replace(/-----END (?:RSA )?PRIVATE KEY-----/g, "")
    .replace(/\s/g, "");
  const binary = atob(base64);
  const pemBytes = Uint8Array.from(binary, character => character.charCodeAt(0));
  const keyBytes = isPkcs1 ? pkcs1ToPkcs8(pemBytes) : pemBytes;
  const key = await crypto.subtle.importKey(
    "pkcs8",
    keyBytes,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const now = Math.floor(Date.now() / 1000);
  const header = textToBase64Url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = textToBase64Url(JSON.stringify({ iat: now - 60, exp: now + 9 * 60, iss: appId }));
  const unsigned = `${header}.${payload}`;
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned));
  return `${unsigned}.${bytesToBase64Url(new Uint8Array(signature))}`;
}

async function providerError(response: Response) {
  try {
    const body = z.object({ message: z.string().max(500).optional() }).parse(await response.json());
    return body.message ? `GitHub (${response.status}) : ${body.message}` : `GitHub a répondu avec le statut ${response.status}.`;
  } catch {
    return `GitHub a répondu avec le statut ${response.status}.`;
  }
}

/** Test en lecture seule : le jeton d'installation reste exclusivement dans ce gestionnaire serveur. */
export const testGithubAppConnection = createServerFn({ method: "POST" }).handler(async (): Promise<TestResult> => {
  const testedAt = new Date().toISOString();
  const access = await backupAccess();
  if (!access.ok) return { ok: false, step: "configuration", message: access.message, testedAt };
  const appId = process.env["GITHUB_APP_ID"];
  const installationId = process.env["GITHUB_INSTALLATION_ID"];
  const privateKey = process.env["GITHUB_APP_PRIVATE_KEY"];
  if (!appId || !installationId || !privateKey) {
    return {
      ok: false,
      step: "configuration",
      message: "Un ou plusieurs secrets GitHub App sont absents de l’environnement serveur.",
      testedAt,
    };
  }

  let installationToken: string;
  try {
    const jwt = await createAppJwt(appId, privateKey);
    const response = await fetch(`https://api.github.com/app/installations/${encodeURIComponent(installationId)}/access_tokens`, {
      method: "POST",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${jwt}`,
        "X-GitHub-Api-Version": API_VERSION,
        "User-Agent": "Equilibre-GitHub-App-Test",
      },
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) {
      return { ok: false, step: "jeton", message: await providerError(response), testedAt };
    }
    installationToken = z.object({ token: z.string().min(1) }).parse(await response.json()).token;
  } catch (error) {
    return {
      ok: false,
      step: "jeton",
      message: error instanceof Error ? `Impossible d’obtenir le jeton d’installation : ${error.message}` : "Impossible d’obtenir le jeton d’installation.",
      testedAt,
    };
  }

  try {
    const response = await fetch(`https://api.github.com/repos/${REPOSITORY}`, {
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${installationToken}`,
        "X-GitHub-Api-Version": API_VERSION,
        "User-Agent": "Equilibre-GitHub-App-Test",
      },
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) {
      return { ok: false, step: "lecture", message: await providerError(response), testedAt };
    }
    const repository = z.object({
      full_name: z.literal(REPOSITORY),
      private: z.literal(true),
    }).parse(await response.json());
    return {
      ok: true,
      message: `Connexion réussie : accès en lecture confirmé au dépôt privé ${repository.full_name}.`,
      repository: repository.full_name,
      private: repository.private,
      testedAt,
    };
  } catch (error) {
    return {
      ok: false,
      step: "lecture",
      message: error instanceof Error ? `Le dépôt obtenu ne correspond pas au dépôt privé attendu : ${error.message}` : "Le dépôt obtenu ne correspond pas au dépôt privé attendu.",
      testedAt,
    };
  }
});

const TEST_PATH = "tests/connection-test.json";
const TEST_CONTENT = '{"test":"equilibre-github-app","status":"ok"}';
type WriteStep = { ok: boolean; message: string };
type WriteTestResult = {
  ok: boolean;
  creation: WriteStep;
  lecture: WriteStep;
  suppression: WriteStep;
  absence: WriteStep;
  testedAt: string;
};

const writeHeaders = (token: string, accept = "application/vnd.github+json") => ({
  Accept: accept,
  Authorization: `Bearer ${token}`,
  "Content-Type": "application/json",
  "X-GitHub-Api-Version": API_VERSION,
  "User-Agent": "Equilibre-GitHub-App-Test",
});

/** Test limité à tests/connection-test.json ; aucune sauvegarde patrimoniale n'est lue ou écrite. */
export const testGithubAppWrite = createServerFn({ method: "POST" }).handler(async (): Promise<WriteTestResult> => {
  const testedAt = new Date().toISOString();
  const result: WriteTestResult = {
    ok: false,
    creation: { ok: false, message: "Non exécutée." },
    lecture: { ok: false, message: "Non exécutée." },
    suppression: { ok: false, message: "Non exécutée." },
    absence: { ok: false, message: "Non vérifiée." },
    testedAt,
  };
  const access = await backupAccess();
  if (!access.ok) { result.creation.message = access.message; return result; }
  const appId = process.env["GITHUB_APP_ID"];
  const installationId = process.env["GITHUB_INSTALLATION_ID"];
  const privateKey = process.env["GITHUB_APP_PRIVATE_KEY"];
  if (!appId || !installationId || !privateKey) {
    result.creation.message = "Secrets GitHub App absents de l’environnement serveur.";
    return result;
  }

  let token: string;
  try {
    const jwt = await createAppJwt(appId, privateKey);
    const response = await fetch(`https://api.github.com/app/installations/${encodeURIComponent(installationId)}/access_tokens`, {
      method: "POST",
      headers: writeHeaders(jwt),
      body: JSON.stringify({}),
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) {
      result.creation.message = `Jeton d’installation indisponible : ${await providerError(response)}`;
      return result;
    }
    token = z.object({ token: z.string().min(1) }).parse(await response.json()).token;
  } catch (error) {
    result.creation.message = error instanceof Error ? `Authentification impossible : ${error.message}` : "Authentification impossible.";
    return result;
  }

  const url = `https://api.github.com/repos/${REPOSITORY}/contents/${TEST_PATH}`;
  let sha: string;
  try {
    const response = await fetch(url, {
      method: "PUT",
      headers: writeHeaders(token),
      body: JSON.stringify({
        message: "Test temporaire de connexion Equilibre",
        content: btoa(TEST_CONTENT),
      }),
      signal: AbortSignal.timeout(15000),
    });
    if (response.status !== 201) {
      result.creation.message = await providerError(response);
      return result;
    }
    sha = z.object({ content: z.object({ sha: z.string().min(1) }) }).parse(await response.json()).content.sha;
    result.creation = { ok: true, message: `Création réussie : ${TEST_PATH}.` };
  } catch (error) {
    result.creation.message = error instanceof Error ? `Création échouée : ${error.message}` : "Création échouée.";
    return result;
  }

  try {
    const response = await fetch(url, {
      headers: writeHeaders(token, "application/vnd.github.raw+json"),
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) result.lecture.message = await providerError(response);
    else if (await response.text() !== TEST_CONTENT) result.lecture.message = "Le contenu relu est différent du contenu exact attendu.";
    else result.lecture = { ok: true, message: "Lecture réussie et contenu exact vérifié." };
  } catch (error) {
    result.lecture.message = error instanceof Error ? `Lecture échouée : ${error.message}` : "Lecture échouée.";
  }

  try {
    const response = await fetch(url, {
      method: "DELETE",
      headers: writeHeaders(token),
      body: JSON.stringify({ message: "Suppression du test temporaire Equilibre", sha }),
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) result.suppression.message = await providerError(response);
    else result.suppression = { ok: true, message: `Suppression réussie : ${TEST_PATH}.` };
  } catch (error) {
    result.suppression.message = error instanceof Error ? `Suppression échouée : ${error.message}` : "Suppression échouée.";
  }

  try {
    const response = await fetch(url, {
      headers: writeHeaders(token, "application/vnd.github.raw+json"),
      signal: AbortSignal.timeout(15000),
    });
    if (response.status === 404) result.absence = { ok: true, message: "Absence du fichier temporaire confirmée." };
    else if (response.ok) result.absence.message = "Le fichier temporaire est encore présent.";
    else result.absence.message = await providerError(response);
  } catch (error) {
    result.absence.message = error instanceof Error ? `Vérification impossible : ${error.message}` : "Vérification impossible.";
  }

  result.ok = result.creation.ok && result.lecture.ok && result.suppression.ok && result.absence.ok;
  return result;
});

const encryptedUploadInput = z.object({
  filename: z.string().regex(/^equilibre-v2-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}\.json\.enc$/),
  content: z.string().min(1).max(30 * 1024 * 1024),
  /** Dossier de rangement ; les copies protégées ne passent jamais par un envoi. */
  origin: z.enum(["manuelle", "automatique", "securite"]).default("manuelle"),
}).strict();

/** Reçoit exclusivement l'enveloppe chiffrée ; ne remplace ni ne supprime jamais une sauvegarde. */
export const uploadEncryptedBackup = createServerFn({ method: "POST" })
  .inputValidator((input: unknown) => encryptedUploadInput.parse(input))
  .handler(async ({ data }): Promise<EncryptedUploadResult> => {
    const uploadedAt = new Date().toISOString();
    const access = await backupAccess();
    if (!access.ok) return { ok: false, step: "authentification", message: access.message, filename: data.filename, uploadedAt };
    const problem = uploadContentProblem(data.content);
    if (problem) return { ok: false, step: "contenu", message: problem, filename: data.filename, uploadedAt };

    const appId = process.env["GITHUB_APP_ID"];
    const installationId = process.env["GITHUB_INSTALLATION_ID"];
    const privateKey = process.env["GITHUB_APP_PRIVATE_KEY"];
    if (!appId || !installationId || !privateKey) {
      return { ok: false, step: "authentification", message: "Secrets GitHub App absents de l’environnement serveur.", filename: data.filename, uploadedAt };
    }

    let token: string;
    try {
      const jwt = await createAppJwt(appId, privateKey);
      const response = await fetch(`https://api.github.com/app/installations/${encodeURIComponent(installationId)}/access_tokens`, {
        method: "POST",
        headers: writeHeaders(jwt),
        body: JSON.stringify({}),
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) return { ok: false, step: "authentification", message: await providerError(response), filename: data.filename, uploadedAt };
      token = z.object({ token: z.string().min(1) }).parse(await response.json()).token;
    } catch (error) {
      return { ok: false, step: "authentification", message: error instanceof Error ? `Authentification impossible : ${error.message}` : "Authentification impossible.", filename: data.filename, uploadedAt };
    }

    return storeEncryptedBackup((url, init) => fetch(url, init), token, data);
  });

/**
 * Lecture seule d'un fichier du dépôt privé pour le test isolé : uniquement backups/ et un nom
 * strictement au format daté de l'application ; seul le contenu chiffré est renvoyé.
 */
export const downloadEncryptedBackupForTest = createServerFn({ method: "POST" })
  .inputValidator((input: unknown) => z.object({ path: testableBackupPathSchema }).strict().parse(input))
  .handler(async ({ data }): Promise<EncryptedDownloadResult> => {
    const downloadedAt = new Date().toISOString();
    const access = await backupAccess();
    if (!access.ok) return { ok: false, message: access.message, downloadedAt };
    const appId = process.env["GITHUB_APP_ID"];
    const installationId = process.env["GITHUB_INSTALLATION_ID"];
    const privateKey = process.env["GITHUB_APP_PRIVATE_KEY"];
    if (!appId || !installationId || !privateKey) return { ok: false, message: "Secrets GitHub App absents de l’environnement serveur.", downloadedAt };
    try {
      const jwt = await createAppJwt(appId, privateKey);
      const tokenResponse = await fetch(`https://api.github.com/app/installations/${encodeURIComponent(installationId)}/access_tokens`, {
        method: "POST",
        headers: writeHeaders(jwt),
        body: JSON.stringify({}),
        signal: AbortSignal.timeout(15000),
      });
      if (!tokenResponse.ok) return { ok: false, message: await providerError(tokenResponse), downloadedAt };
      const token = z.object({ token: z.string().min(1) }).parse(await tokenResponse.json()).token;
      const response = await fetch(`https://api.github.com/repos/${REPOSITORY}/contents/${data.path}`, {
        headers: writeHeaders(token, "application/vnd.github.raw+json"),
        signal: AbortSignal.timeout(20000),
      });
      if (response.status === 404) return { ok: false, message: `Fichier absent du dépôt privé : ${data.path} (GitHub 404)`, downloadedAt };
      if (!response.ok) return { ok: false, message: await providerError(response), downloadedAt };
      const content = await response.text();
      encryptedBackupEnvelopeSchema.parse(JSON.parse(content));
      if (!content.length) return { ok: false, message: "Le fichier chiffré téléchargé est vide.", downloadedAt };
      return { ok: true, path: data.path, filename: testableBackupName(data.path) ?? data.path, content, size: new TextEncoder().encode(content).length, sha256: await sha256Hex(content), downloadedAt };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? `Téléchargement ou validation du fichier chiffré impossible : ${error.message}` : "Téléchargement du fichier chiffré impossible.", downloadedAt };
    }
  });

/** Liste en lecture seule : noms, tailles et dates uniquement ; aucun contenu de sauvegarde n'est demandé à GitHub. */
export const listRemoteBackups = createServerFn({ method: "GET" }).handler(async (): Promise<RemoteBackupList> => {
  const checkedAt = new Date().toISOString();
  const access = await backupAccess();
  if (!access.ok) return { ok: false, kind: access.reason === "configuration" ? "configuration" : "acces", message: access.message, checkedAt };
  const appId = process.env["GITHUB_APP_ID"];
  const installationId = process.env["GITHUB_INSTALLATION_ID"];
  const privateKey = process.env["GITHUB_APP_PRIVATE_KEY"];
  if (!appId || !installationId || !privateKey) {
    return { ok: false, kind: "configuration", message: "L’accès GitHub n’est pas configuré sur le serveur : la liste ne peut pas être lue.", checkedAt };
  }
  let token: string;
  try {
    const jwt = await createAppJwt(appId, privateKey);
    // Seul appel POST : l'échange d'identité auprès de GitHub. Il ne touche pas au dépôt.
    const response = await fetch(`https://api.github.com/app/installations/${encodeURIComponent(installationId)}/access_tokens`, {
      method: "POST",
      headers: writeHeaders(jwt),
      body: JSON.stringify({}),
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) {
      console.error(`Jeton GitHub refusé [${response.status}]`);
      return { ok: false, kind: "acces", message: `GitHub a refusé l’identification de l’application (${response.status}).`, checkedAt };
    }
    token = z.object({ token: z.string().min(1) }).parse(await response.json()).token;
  } catch {
    return { ok: false, kind: "reseau", message: "GitHub n’a pas pu être joint pour l’identification (erreur réseau ou délai dépassé). Rien n’a été modifié.", checkedAt };
  }
  return fetchRemoteBackupList((url, init) => fetch(url, init), token);
});


/** Jeton d'installation pour les opérations d'archivage ; il ne quitte jamais ce fichier serveur. */
async function archiveToken(): Promise<{ token: string } | { message: string }> {
  const access = await backupAccess();
  if (!access.ok) return { message: access.message };
  const appId = process.env["GITHUB_APP_ID"];
  const installationId = process.env["GITHUB_INSTALLATION_ID"];
  const privateKey = process.env["GITHUB_APP_PRIVATE_KEY"];
  if (!appId || !installationId || !privateKey) return { message: "Secrets GitHub App absents de l’environnement serveur." };
  try {
    const jwt = await createAppJwt(appId, privateKey);
    const response = await fetch(`https://api.github.com/app/installations/${encodeURIComponent(installationId)}/access_tokens`, {
      method: "POST", headers: writeHeaders(jwt), body: JSON.stringify({}), signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) return { message: await providerError(response) };
    return { token: z.object({ token: z.string().min(1) }).parse(await response.json()).token };
  } catch (error) {
    return { message: error instanceof Error ? `Authentification impossible : ${error.message}` : "Authentification impossible." };
  }
}

/**
 * Nettoyage confirmé : ne supprime que des sauvegardes automatiques que la politique, recalculée ici sur l'état
 * réel du dépôt, place hors conservation. L'historique Git n'est jamais réécrit.
 */
export const cleanRemoteAutomaticBackups = createServerFn({ method: "POST" })
  .inputValidator((input: unknown) => z.object({ paths: z.array(testableBackupPathSchema).min(1).max(500), protectedPaths: z.array(testableBackupPathSchema).max(10).default([]) }).strict().parse(input))
  .handler(async ({ data }): Promise<CleanupResult> => {
    const access = await archiveToken();
    if ("message" in access) return { ok: false, message: `${access.message} Aucun fichier n’a été supprimé.`, cleanedAt: new Date().toISOString() };
    return cleanAutomaticBackups((url, init) => fetch(url, init), access.token, data);
  });

/** Copie protégée d'une sauvegarde du dépôt : contenu chiffré recopié tel quel, original intact. */
export const protectRemoteBackup = createServerFn({ method: "POST" })
  .inputValidator((input: unknown) => z.object({ path: testableBackupPathSchema }).strict().parse(input))
  .handler(async ({ data }): Promise<EncryptedUploadResult> => {
    const access = await archiveToken();
    if ("message" in access) return { ok: false, step: "authentification", message: access.message, filename: data.path, uploadedAt: new Date().toISOString() };
    return protectBackup((url, init) => fetch(url, init), access.token, data.path);
  });

export type BackupAccessState = { configured: boolean; unlocked: boolean; message: string | null };
const accessState = (access: Awaited<ReturnType<typeof backupAccess>>): BackupAccessState =>
  access.ok ? { configured: true, unlocked: true, message: null } : { configured: access.reason !== "configuration", unlocked: false, message: access.message };

/** État de l'accès au coffre pour ce navigateur ; ne renvoie ni code ni secret. */
export const backupAccessState = createServerFn({ method: "GET" }).handler(async (): Promise<BackupAccessState> => accessState(await backupAccess()));

/** Vérifie le code d'accès côté serveur, en temps constant, puis ouvre une session chiffrée dans un cookie illisible par la page. */
export const unlockBackupAccess = createServerFn({ method: "POST" })
  .inputValidator((input: unknown) => z.object({ code: z.string().min(1).max(200) }).strict().parse(input))
  .handler(async ({ data }): Promise<BackupAccessState> => accessState(await openBackupAccess(data.code)));

export const lockBackupAccess = createServerFn({ method: "POST" }).handler(async (): Promise<BackupAccessState> => {
  await closeBackupAccess();
  return accessState(await backupAccess());
});
