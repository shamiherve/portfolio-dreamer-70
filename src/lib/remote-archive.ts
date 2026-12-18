import { z } from "zod";
import { planRetention } from "./backup-retention";
import { API_ROOT, backupLocation, backupPath, githubHeaders, providerError, sha256Hex, storeEncryptedBackup, uploadContentProblem, type EncryptedUploadResult } from "./remote-backups";

/** Accès au dépôt pour l'archivage : seul endroit où une suppression peut être demandée à GitHub. */
export type ArchiveFetch = (url: string, init: { method: "GET" | "PUT" | "DELETE"; headers: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<Response>;

/**
 * Gestion des archives du dépôt privé : nettoyage confirmé des sauvegardes automatiques hors politique et copie
 * protégée. Le serveur recalcule lui-même la politique sur l'état réel du dépôt : une suppression demandée pour un
 * fichier que la politique conserve, ou hors du dossier automatique, est refusée quel que soit l'appelant.
 * Une suppression retire le fichier de la branche, jamais de l'historique Git, qui n'est pas réécrit.
 */
const treeSchema = z.object({ truncated: z.boolean().optional(), tree: z.array(z.object({ path: z.string().min(1), type: z.string(), sha: z.string() })) });
export type RepositoryTree = { ok: true; files: { path: string; sha: string }[] } | { ok: false; message: string };

export async function readRepositoryTree(fetchImpl: ArchiveFetch, token: string): Promise<RepositoryTree> {
  try {
    const response = await fetchImpl(`${API_ROOT}/git/trees/HEAD?recursive=1`, { method: "GET", headers: githubHeaders(token), signal: AbortSignal.timeout(15000) });
    if (response.status === 409) return { ok: true, files: [] };
    if (!response.ok) return { ok: false, message: await providerError(response) };
    const tree = treeSchema.parse(await response.json());
    if (tree.truncated) return { ok: false, message: "GitHub a renvoyé une liste partielle du dépôt : aucune opération d’archivage n’est tentée sur une liste incomplète." };
    return { ok: true, files: tree.tree.filter(entry => entry.type === "blob").map(entry => ({ path: entry.path, sha: entry.sha })) };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? `Lecture du dépôt impossible : ${error.message}` : "Lecture du dépôt impossible." };
  }
}

export type CleanupResult =
  | { ok: true; deleted: string[]; failed: { path: string; message: string }[]; remaining: number; cleanedAt: string }
  | { ok: false; message: string; cleanedAt: string };

/** Supprime exactement les fichiers demandés, à condition que la politique recalculée ici les déclare tous hors conservation. */
export async function cleanAutomaticBackups(fetchImpl: ArchiveFetch, token: string, request: { paths: string[]; protectedPaths: string[] }, now: () => Date = () => new Date()): Promise<CleanupResult> {
  const cleanedAt = now().toISOString();
  if (!request.paths.length) return { ok: false, message: "Aucun fichier à supprimer.", cleanedAt };
  const tree = await readRepositoryTree(fetchImpl, token);
  if (!tree.ok) return { ok: false, message: `${tree.message} Aucun fichier n’a été supprimé.`, cleanedAt };
  const plan = planRetention(tree.files, request.protectedPaths);
  const removable = new Map(plan.removable.map(entry => [entry.path, tree.files.find(file => file.path === entry.path)?.sha]));
  const refused = request.paths.filter(path => !removable.get(path) || backupLocation(path)?.origin !== "automatique");
  if (refused.length) return { ok: false, message: `Nettoyage refusé : ${refused.length} fichier${refused.length > 1 ? "s" : ""} demandé${refused.length > 1 ? "s" : ""} ${refused.length > 1 ? "sont conservés" : "est conservé"} par la politique ou ${refused.length > 1 ? "ne sont" : "n’est"} plus dans le dépôt (${refused[0]}). Relisez la prévisualisation. Aucun fichier n’a été supprimé.`, cleanedAt };

  const deleted: string[] = [], failed: { path: string; message: string }[] = [];
  for (const path of request.paths) {
    try {
      const response = await fetchImpl(`${API_ROOT}/contents/${path}`, {
        method: "DELETE",
        headers: { ...githubHeaders(token), "Content-Type": "application/json" },
        body: JSON.stringify({ message: `Nettoyage confirmé des sauvegardes automatiques : ${path.slice(path.lastIndexOf("/") + 1)}`, sha: removable.get(path) }),
        signal: AbortSignal.timeout(20000),
      });
      if (response.ok) deleted.push(path); else failed.push({ path, message: await providerError(response) });
    } catch (error) { failed.push({ path, message: error instanceof Error ? error.message : "erreur réseau" }); }
  }
  const after = await readRepositoryTree(fetchImpl, token);
  const remaining = after.ok ? after.files.filter(file => backupLocation(file.path)?.origin === "automatique").length : -1;
  // Une suppression annoncée mais encore visible n'est jamais comptée comme faite.
  const stillThere = after.ok ? deleted.filter(path => after.files.some(file => file.path === path)) : [];
  for (const path of stillThere) failed.push({ path, message: "fichier encore présent après la suppression" });
  return { ok: true, deleted: deleted.filter(path => !stillThere.includes(path)), failed, remaining, cleanedAt };
}

/**
 * Copie protégée : le contenu chiffré est relu tel quel dans le dépôt puis créé sous backups/protegees/, sans
 * remplacement, avec relecture et contrôle SHA-256. Rien n'est déchiffré et l'original n'est ni modifié ni supprimé.
 */
export async function protectBackup(fetchImpl: ArchiveFetch, token: string, path: string, now: () => Date = () => new Date()): Promise<EncryptedUploadResult> {
  const uploadedAt = now().toISOString();
  const located = backupLocation(path);
  const fail = (step: Extract<EncryptedUploadResult, { ok: false }>["step"], message: string): EncryptedUploadResult => ({ ok: false, step, message, filename: located?.name ?? path, uploadedAt });
  if (!located) return fail("contenu", "Chemin de sauvegarde non admissible.");
  if (located.origin === "protegee") return fail("contenu", "Cette sauvegarde est déjà protégée.");
  let content: string;
  try {
    const response = await fetchImpl(`${API_ROOT}/contents/${path}`, { method: "GET", headers: { ...githubHeaders(token), Accept: "application/vnd.github.raw+json" }, signal: AbortSignal.timeout(20000) });
    if (!response.ok) return fail("envoi", `Lecture de la sauvegarde à protéger impossible : ${await providerError(response)}`);
    content = await response.text();
  } catch (error) { return fail("envoi", error instanceof Error ? `Lecture de la sauvegarde à protéger impossible : ${error.message}` : "Lecture impossible."); }
  const problem = uploadContentProblem(content);
  if (problem) return fail("contenu", problem);
  const stored = await storeEncryptedBackup(fetchImpl, token, { filename: located.name, content, origin: "protegee" }, now);
  if (stored.ok && stored.sha256 !== await sha256Hex(content)) return fail("verification", "La copie protégée diffère de l’original.");
  return stored;
}
export const protectedCopyPath = (path: string) => { const located = backupLocation(path); return located ? backupPath("protegee", located.name) : null; };
