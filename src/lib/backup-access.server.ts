import { getRequestHeader, useSession } from "@tanstack/react-start/server";
import { accessCodeHash, codeMatches, configurationProblem, decideAccess, type AccessDecision } from "./backup-access";

type AccessSession = { codeHash?: string };
// Construit à chaque appel : l'environnement est injecté par requête. SameSite=None pour l'aperçu en cadre.
const sessionConfig = (password: string) => ({
  password, name: "equilibre-coffre", maxAge: 60 * 60 * 24 * 30,
  cookie: { httpOnly: true, secure: true, sameSite: "none" as const, path: "/" },
});

/** Contrôle exigé au début de chaque action GitHub : configuration, provenance de la requête, session ouverte. */
export async function backupAccess(): Promise<AccessDecision> {
  const code = process.env["BACKUP_ACCESS_CODE"], sessionSecret = process.env["SESSION_SECRET"];
  const sessionCodeHash = configurationProblem(code, sessionSecret) ? undefined : (await useSession<AccessSession>(sessionConfig(sessionSecret as string))).data.codeHash;
  return decideAccess({ code, sessionSecret, fetchSite: getRequestHeader("sec-fetch-site"), sessionCodeHash });
}
/** Ouvre la session si le code saisi est le bon ; la session est liée au code en vigueur. */
export async function openBackupAccess(input: string): Promise<AccessDecision> {
  const code = process.env["BACKUP_ACCESS_CODE"], sessionSecret = process.env["SESSION_SECRET"];
  const problem = configurationProblem(code, sessionSecret);
  if (problem) return { ok: false, reason: "configuration", message: problem };
  const fetchSite = getRequestHeader("sec-fetch-site");
  if (fetchSite !== undefined && fetchSite !== "same-origin") return { ok: false, reason: "origine", message: "Requête refusée : elle ne provient pas de l’application." };
  if (!await codeMatches(input, code as string)) return { ok: false, reason: "session", message: "Code d’accès incorrect." };
  const session = await useSession<AccessSession>(sessionConfig(sessionSecret as string));
  await session.update({ codeHash: await accessCodeHash(code as string) });
  return { ok: true };
}
export async function closeBackupAccess() {
  const sessionSecret = process.env["SESSION_SECRET"];
  if (!sessionSecret || sessionSecret.length < 32) return;
  await (await useSession<AccessSession>(sessionConfig(sessionSecret))).clear();
}
