/**
 * Accès au coffre GitHub : décision pure, sans dépendance serveur, pour être testée telle quelle.
 * Un code d'accès partagé est une barrière, pas une identité : il ne distingue pas des personnes.
 */
export const MIN_ACCESS_CODE_LENGTH = 12;
export type AccessDecision = { ok: true } | { ok: false; reason: "configuration" | "origine" | "session"; message: string };

const digest = async (text: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
/** Empreinte du code : c'est elle, jamais le code, qui est rangée dans la session chiffrée. */
export const accessCodeHash = async (code: string) => Array.from(await digest(code), byte => byte.toString(16).padStart(2, "0")).join("");
/** Comparaison en temps constant sur les empreintes, pour ne rien révéler de la longueur ni du contenu. */
export async function codeMatches(input: string, expected: string) {
  const [a, b] = await Promise.all([digest(input), digest(expected)]);
  let difference = 0;
  for (let i = 0; i < a.length; i += 1) difference |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return difference === 0;
}
/** Sans code d'accès suffisant ni clé de session, aucune action GitHub n'est servie. */
export function configurationProblem(code: string | undefined, sessionSecret: string | undefined): string | null {
  if (!code || code.length < MIN_ACCESS_CODE_LENGTH) return `Le code d’accès du coffre GitHub n’est pas configuré sur le serveur (au moins ${MIN_ACCESS_CODE_LENGTH} caractères) : toutes les actions GitHub sont bloquées.`;
  if (!sessionSecret || sessionSecret.length < 32) return "La clé de session du serveur est absente : toutes les actions GitHub sont bloquées.";
  return null;
}
export async function decideAccess(input: { code: string | undefined; sessionSecret: string | undefined; fetchSite: string | undefined; sessionCodeHash: string | undefined }): Promise<AccessDecision> {
  const problem = configurationProblem(input.code, input.sessionSecret);
  if (problem) return { ok: false, reason: "configuration", message: problem };
  // Un navigateur annonce d'où part la requête : une autre page web ne peut pas agir avec la session de l'utilisateur.
  if (input.fetchSite !== undefined && input.fetchSite !== "same-origin") return { ok: false, reason: "origine", message: "Requête refusée : elle ne provient pas de l’application." };
  if (!input.sessionCodeHash || input.sessionCodeHash !== await accessCodeHash(input.code as string)) {
    return { ok: false, reason: "session", message: "Accès au coffre GitHub non autorisé : saisissez le code d’accès du coffre dans « Historique & sauvegardes »." };
  }
  return { ok: true };
}
