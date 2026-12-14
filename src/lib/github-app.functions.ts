import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";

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
