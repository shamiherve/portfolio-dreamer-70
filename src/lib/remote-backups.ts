import { z } from "zod";
import { encryptedBackupEnvelopeSchema, isTrialBackup } from "./encrypted-backup";

/** Dépôt privé unique des sauvegardes : aucune autre cible n'est jamais interrogée. */
export const BACKUP_REPOSITORY = "shamiherve/equilibre-data";
export const API_ROOT = `https://api.github.com/repos/${BACKUP_REPOSITORY}`;
const API_VERSION = "2026-03-10";
/** Une requête de date par fichier : au-delà, la date du commit reste « non chargée » plutôt que supposée. */
export const MAX_COMMIT_LOOKUPS = 40;

export type RemoteFileKind = "complete" | "essai" | "chiffree" | "inattendu";

export type RemoteBackupFile = {
  name: string;
  path: string;
  size: number | null;
  blobSha: string;
  fileType: string;
  kind: RemoteFileKind;
  kindLabel: string;
  /** Ce qui établit la nature affichée, ou pourquoi elle ne l'est pas. */
  kindBasis: string;
  /** Origine déduite du seul dossier : manuelle, automatique, de sécurité ou protégée ; null hors de ces dossiers. */
  origin: BackupOrigin | null;
  /** Heure UTC inscrite dans le nom par le navigateur qui a créé le fichier. */
  nameDate: string | null;
  /** Heure du dernier commit GitHub ayant enregistré ce fichier. */
  commitDate: string | null;
  /** Vrai si plusieurs commits touchent ce chemin : le dernier n'est alors pas la création. */
  commitModified: boolean;
  commitNote: string | null;
};

export type RemoteBackupList =
  | {
    ok: true;
    repository: string;
    checkedAt: string;
    /** Identité Git de l'état du dépôt lu : identique avant et après une consultation. */
    treeSha: string | null;
    empty: boolean;
    total: number;
    files: RemoteBackupFile[];
    latestComplete: { path: string; date: string; source: "commit" | "nom" } | null;
    truncated: boolean;
  }
  | { ok: false; kind: "configuration" | "acces" | "reseau" | "reponse"; message: string; checkedAt: string };

/**
 * Fichiers dont la nature a été établie hors de cet écran (audit du dépôt du 17/12/2026,
 * confirmé par l'utilisateur). L'identité Git du contenu doit correspondre : un fichier de
 * même nom mais de contenu différent n'hérite jamais de la mention.
 */
const KNOWN_FILES: ReadonlyArray<{ path: string; blobSha: string; size: number; kind: "complete" | "essai" }> = [
  { path: "backups/equilibre-v2-2026-12-14-15-35-27.json.enc", blobSha: "02f8b1a6a2ca8a6be0b170af4517a7287c7af7e8", size: 398804, kind: "complete" },
  { path: "backups/equilibre-v2-2026-12-14-15-29-28.json.enc", blobSha: "df91f06c0c7870711061c7837630ebe8a2a3556b", size: 5040, kind: "essai" },
];

/** Vrai si ce contenu (identité Git) est un fichier d'essai établi : il ne doit jamais pouvoir être restauré. */
export const knownTestContent = (blobSha: string) => KNOWN_FILES.some(k => k.kind === "essai" && k.blobSha === blobSha);

const BACKUP_NAME = /^equilibre-v2-(\d{4})-(\d{2})-(\d{2})-(\d{2})-(\d{2})-(\d{2})\.json\.enc$/;

/** Date UTC portée par le nom, ou null si le nom ne suit pas le format ou désigne une date impossible. */
export function nameDate(name: string): string | null {
  const m = BACKUP_NAME.exec(name);
  if (!m) return null;
  const [y, mo, d, h, mi, s] = m.slice(1).map(Number) as [number, number, number, number, number, number];
  const date = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
  const valid = date.getUTCFullYear() === y && date.getUTCMonth() === mo - 1 && date.getUTCDate() === d
    && date.getUTCHours() === h && date.getUTCMinutes() === mi && date.getUTCSeconds() === s;
  return valid ? date.toISOString() : null;
}

/**
 * Rangement des sauvegardes dans le dépôt privé : l'origine d'un fichier se lit dans son dossier, sans jamais ouvrir
 * son contenu. La racine backups/ reste celle des sauvegardes manuelles, y compris celles créées avant ce rangement.
 */
export const BACKUP_FOLDERS = { manuelle: "backups/", automatique: "backups/auto/", securite: "backups/securite/", protegee: "backups/protegees/" } as const;
export type BackupOrigin = keyof typeof BACKUP_FOLDERS;
export const BACKUP_ORIGINS = ["manuelle", "automatique", "securite", "protegee"] as const satisfies readonly BackupOrigin[];
export const ORIGIN_LABEL: Record<BackupOrigin, string> = { manuelle: "Manuelle", automatique: "Automatique", securite: "Sécurité avant restauration", protegee: "Protégée" };

/** Origine et nom d'un chemin admis, sinon null : un des quatre dossiers exactement, et un nom daté réel. */
export function backupLocation(path: string): { origin: BackupOrigin; name: string } | null {
  const slash = path.lastIndexOf("/");
  const folder = path.slice(0, slash + 1), name = path.slice(slash + 1);
  const origin = BACKUP_ORIGINS.find(o => BACKUP_FOLDERS[o] === folder);
  return origin && nameDate(name) ? { origin, name } : null;
}
export const backupPath = (origin: BackupOrigin, filename: string) => `${BACKUP_FOLDERS[origin]}${filename}`;

/**
 * Seuls chemins admis au test, à la restauration et à l'archivage : un des dossiers de sauvegarde du dépôt privé
 * et un nom strictement au format daté produit par l'application (date réelle). Renvoie le nom, sinon null.
 * Être admissible ne dit rien de la validité du contenu : seul le test l'établit.
 */
export function testableBackupName(path: string): string | null {
  return backupLocation(path)?.name ?? null;
}
export const testableBackupPathSchema = z.string().max(80).refine(path => testableBackupName(path) !== null, "Chemin de sauvegarde non admissible.");

export type EncryptedDownloadResult =
  | { ok: true; path: string; filename: string; content: string; size: number; sha256: string; downloadedAt: string }
  | { ok: false; message: string; downloadedAt: string };

export function fileType(name: string): string {
  const lower = name.toLowerCase();
  if (lower.endsWith(".json.enc")) return "JSON chiffré (.json.enc)";
  if (lower.endsWith(".json")) return "JSON (.json)";
  const dot = lower.lastIndexOf(".");
  return dot > 0 && dot < lower.length - 1 ? `Fichier .${lower.slice(dot + 1)}` : "Sans extension";
}

export function classifyRemoteFile(path: string, blobSha: string, size: number | null): Pick<RemoteBackupFile, "kind" | "kindLabel" | "kindBasis"> {
  const known = KNOWN_FILES.find(k => k.path === path);
  if (known && known.blobSha === blobSha && known.size === size) {
    return known.kind === "complete"
      ? { kind: "complete", kindLabel: "Sauvegarde complète", kindBasis: "Établi : fichier identifié lors de l’audit du dépôt du 17/12/2026, contenu inchangé depuis." }
      : { kind: "essai", kindLabel: "Fichier d’essai", kindBasis: "Établi : essai sur données fictives identifié lors de l’audit du dépôt du 17/12/2026, contenu inchangé depuis." };
  }
  const name = path.slice(path.lastIndexOf("/") + 1);
  if (/^(tests|essais)\//.test(path)) return { kind: "essai", kindLabel: "Fichier d’essai", kindBasis: "Établi par son emplacement : dossier réservé aux essais." };
  const located = backupLocation(path);
  if (located && located.origin !== "manuelle") {
    const basis: Record<Exclude<BackupOrigin, "manuelle">, string> = {
      automatique: "Établi par son emplacement : dossier des sauvegardes automatiques, soumis à la politique de conservation.",
      securite: "Établi par son emplacement : état sauvegardé juste avant une restauration, jamais supprimé automatiquement.",
      protegee: "Établi par son emplacement : copie protégée à votre demande, jamais supprimée automatiquement.",
    };
    return { kind: "chiffree", kindLabel: `Sauvegarde ${located.origin === "automatique" ? "automatique" : located.origin === "securite" ? "de sécurité" : "protégée"} · contenu non lu`, kindBasis: basis[located.origin] };
  }
  if (path === `backups/${name}` && BACKUP_NAME.test(name)) {
    return {
      kind: "chiffree",
      kindLabel: "Sauvegarde chiffrée · nature non établie",
      kindBasis: known
        ? "Même nom qu’un fichier connu, mais contenu différent : la mention connue n’est pas reprise."
        : "Nom et emplacement d’une sauvegarde de l’application ; son contenu n’est jamais lu, donc essai ou sauvegarde complète non distingués.",
    };
  }
  return { kind: "inattendu", kindLabel: "Fichier inattendu", kindBasis: "Nom ou emplacement différent de ceux produits par l’application." };
}

const sortDate = (f: RemoteBackupFile) => f.commitDate ?? f.nameDate;

/** De la plus récente à la plus ancienne ; les fichiers sans aucune date connue en dernier, par chemin. */
export function sortRemoteFiles(files: RemoteBackupFile[]): RemoteBackupFile[] {
  return [...files].sort((a, b) => {
    const da = sortDate(a), db = sortDate(b);
    if (da && db && da !== db) return da < db ? 1 : -1;
    if (da && !db) return -1;
    if (!da && db) return 1;
    return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
  });
}

const treeSchema = z.object({
  sha: z.string().optional(),
  truncated: z.boolean().optional(),
  tree: z.array(z.object({ path: z.string().min(1), type: z.string(), sha: z.string(), size: z.number().int().nonnegative().optional() })),
});
const commitsSchema = z.array(z.object({ commit: z.object({ committer: z.object({ date: z.string() }).nullable().optional(), author: z.object({ date: z.string() }).nullable().optional() }) }));

type Fetch = (url: string, init: { method: "GET"; headers: Record<string, string>; signal?: AbortSignal }) => Promise<Response>;

export const githubHeaders = (token: string) => ({
  Accept: "application/vnd.github+json",
  Authorization: `Bearer ${token}`,
  "X-GitHub-Api-Version": API_VERSION,
  "User-Agent": "Equilibre-Backup-List",
});

async function providerMessage(response: Response) {
  try {
    const body = z.object({ message: z.string().max(300).optional() }).parse(await response.json());
    return body.message ?? "";
  } catch { return ""; }
}

const isoOrNull = (value: string | undefined) => {
  if (!value) return null;
  const time = Date.parse(value);
  return Number.isNaN(time) ? null : new Date(time).toISOString();
};

/**
 * Lecture seule : uniquement des requêtes GET sur l'arborescence et l'historique du dépôt privé.
 * Le contenu des fichiers n'est jamais demandé, donc jamais téléchargé ni déchiffré.
 */
export async function fetchRemoteBackupList(fetchImpl: Fetch, token: string, now: () => Date = () => new Date()): Promise<RemoteBackupList> {
  const checkedAt = now().toISOString();
  const get = (url: string) => fetchImpl(url, { method: "GET", headers: githubHeaders(token), signal: AbortSignal.timeout(15000) });

  let response: Response;
  try { response = await get(`${API_ROOT}/git/trees/HEAD?recursive=1`); }
  catch { return { ok: false, kind: "reseau", message: "GitHub n’a pas pu être joint (erreur réseau ou délai dépassé). La liste n’a pas été lue ; rien n’a été modifié.", checkedAt }; }

  const emptyList: RemoteBackupList = { ok: true, repository: BACKUP_REPOSITORY, checkedAt, treeSha: null, empty: true, total: 0, files: [], latestComplete: null, truncated: false };
  if (!response.ok) {
    const detail = await providerMessage(response);
    // Un dépôt sans aucun commit répond 409 « Git Repository is empty ».
    if (response.status === 409) return emptyList;
    if (response.status === 401 || response.status === 403) return { ok: false, kind: "acces", message: `Accès refusé par GitHub (${response.status})${detail ? ` : ${detail}` : ""}. Vérifiez que l’application GitHub est toujours installée sur le dépôt privé.`, checkedAt };
    if (response.status === 404) return { ok: false, kind: "acces", message: "Dépôt privé introuvable ou inaccessible pour l’application GitHub (404).", checkedAt };
    return { ok: false, kind: "reponse", message: `GitHub a répondu avec le statut ${response.status}${detail ? ` : ${detail}` : ""}.`, checkedAt };
  }

  let tree: z.infer<typeof treeSchema>;
  try { tree = treeSchema.parse(await response.json()); }
  catch { return { ok: false, kind: "reponse", message: "Réponse de GitHub illisible : la liste n’a pas pu être établie.", checkedAt }; }

  const blobs = tree.tree.filter(entry => entry.type === "blob");
  if (!blobs.length) return { ...emptyList, treeSha: tree.sha ?? null, truncated: tree.truncated ?? false };

  const base = blobs.map((entry): RemoteBackupFile => {
    const name = entry.path.slice(entry.path.lastIndexOf("/") + 1);
    const size = entry.size ?? null;
    return {
      name, path: entry.path, size, blobSha: entry.sha, fileType: fileType(name),
      ...classifyRemoteFile(entry.path, entry.sha, size),
      origin: backupLocation(entry.path)?.origin ?? null,
      nameDate: nameDate(name), commitDate: null, commitModified: false, commitNote: null,
    };
  });

  // Les fichiers les plus récents d'après leur nom d'abord, pour que la limite touche les plus anciens.
  const ordered = sortRemoteFiles(base);
  const files = await Promise.all(ordered.map(async (file, index): Promise<RemoteBackupFile> => {
    if (index >= MAX_COMMIT_LOOKUPS) return { ...file, commitNote: "Date du commit non chargée (liste longue)." };
    try {
      // Deux commits demandés : un second prouve que le fichier a été modifié après sa création
      // (l'en-tête de pagination de GitHub annonce une page suivante même quand elle est vide).
      const r = await get(`${API_ROOT}/commits?path=${encodeURIComponent(file.path)}&per_page=2`);
      if (!r.ok) return { ...file, commitNote: `Date du commit indisponible (GitHub ${r.status}).` };
      const commits = commitsSchema.parse(await r.json());
      const first = commits[0];
      const date = isoOrNull(first?.commit.committer?.date ?? first?.commit.author?.date);
      if (!date) return { ...file, commitNote: "Date du commit indisponible." };
      return { ...file, commitDate: date, commitModified: commits.length > 1 };
    } catch { return { ...file, commitNote: "Date du commit indisponible (erreur réseau)." }; }
  }));

  const sorted = sortRemoteFiles(files);
  const complete = sorted.find(f => f.kind === "complete" && sortDate(f));
  return {
    ok: true, repository: BACKUP_REPOSITORY, checkedAt, treeSha: tree.sha ?? null, empty: false,
    total: sorted.length, files: sorted,
    latestComplete: complete ? (complete.commitDate ? { path: complete.path, date: complete.commitDate, source: "commit" } : { path: complete.path, date: complete.nameDate as string, source: "nom" }) : null,
    truncated: tree.truncated ?? false,
  };
}

export type EncryptedUploadResult =
  | { ok: true; filename: string; path: string; size: number; sha256: string; verified: true; uploadedAt: string }
  | { ok: false; step: "contenu" | "authentification" | "envoi" | "verification"; message: string; filename: string; uploadedAt: string };

/** Contrôle avant tout appel à GitHub : seule une enveloppe chiffrée, jamais marquée « essai », peut rejoindre backups/. */
export function uploadContentProblem(content: string): string | null {
  try { encryptedBackupEnvelopeSchema.parse(JSON.parse(content)); }
  catch { return "Le contenu envoyé n’est pas une enveloppe de sauvegarde chiffrée valide."; }
  return isTrialBackup(content) ? "Fichier d’essai : il ne peut pas être rangé avec les sauvegardes du dépôt privé." : null;
}

export type WriteFetch = (url: string, init: { method: "GET" | "PUT" | "DELETE"; headers: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<Response>;
export const sha256Hex = async (value: string) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))), byte => byte.toString(16).padStart(2, "0")).join("");
export const textToBase64 = (value: string) => {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary);
};
export async function providerError(response: Response) {
  const detail = await providerMessage(response);
  return detail ? `GitHub (${response.status}) : ${detail}` : `GitHub a répondu avec le statut ${response.status}.`;
}

/**
 * Envoi d'une sauvegarde chiffrée : création sans remplacement (aucun sha transmis, donc refus de GitHub si le
 * fichier existe), relecture du fichier créé et comparaison SHA-256. Uniquement PUT et GET, jamais de suppression.
 */
export async function storeEncryptedBackup(fetchImpl: WriteFetch, token: string, data: { filename: string; content: string; origin?: BackupOrigin }, now: () => Date = () => new Date()): Promise<EncryptedUploadResult> {
  const uploadedAt = now().toISOString();
  const fail = (step: Extract<EncryptedUploadResult, { ok: false }>["step"], message: string): EncryptedUploadResult => ({ ok: false, step, message, filename: data.filename, uploadedAt });
  const path = backupPath(data.origin ?? "manuelle", data.filename);
  if (backupLocation(path)?.name !== data.filename) return fail("contenu", "Nom de sauvegarde non conforme : envoi refusé.");
  const problem = uploadContentProblem(data.content);
  if (problem) return fail("contenu", problem);

  const url = `${API_ROOT}/contents/${path}`;
  const writeHeaders = (accept = "application/vnd.github+json") => ({ ...githubHeaders(token), Accept: accept, "Content-Type": "application/json", "User-Agent": "Equilibre-GitHub-App-Test" });
  const raw = () => fetchImpl(url, { method: "GET", headers: writeHeaders("application/vnd.github.raw+json"), signal: AbortSignal.timeout(20000) });
  try {
    const response = await fetchImpl(url, {
      method: "PUT",
      headers: writeHeaders(),
      body: JSON.stringify({ message: `Sauvegarde chiffrée Equilibre ${data.origin && data.origin !== "manuelle" ? `(${ORIGIN_LABEL[data.origin].toLowerCase()}) ` : ""}${data.filename}`, content: textToBase64(data.content) }),
      signal: AbortSignal.timeout(20000),
    });
    if (response.status !== 201) {
      const detail = await providerError(response);
      if (response.status === 401 || response.status === 403 || response.status === 404) return fail("envoi", `Droits insuffisants de l’application GitHub sur le dépôt privé : ${detail}`);
      if (response.status === 409 || response.status === 422) {
        // GitHub refuse sans sha un fichier existant ; une lecture confirme que c'est bien la cause.
        let present = false;
        try { present = (await raw()).ok; } catch { /* cause non confirmée */ }
        if (present) return fail("envoi", `Un fichier porte déjà ce nom dans le dépôt privé ; aucune sauvegarde n’est jamais remplacée. ${detail}`);
      }
      return fail("envoi", detail);
    }
  } catch (error) {
    return fail("envoi", error instanceof Error ? `Envoi échoué : ${error.message}` : "Envoi échoué.");
  }

  try {
    const response = await raw();
    if (!response.ok) return fail("verification", `Fichier créé, mais relecture impossible : ${await providerError(response)}. Aucune suppression effectuée.`);
    const readback = await response.text();
    const [sentHash, readHash] = await Promise.all([sha256Hex(data.content), sha256Hex(readback)]);
    if (!readback.length || readback !== data.content || sentHash !== readHash) return fail("verification", "Fichier créé, mais son identité cryptographique diffère du contenu envoyé. Aucune suppression effectuée.");
    return { ok: true, filename: data.filename, path, size: new TextEncoder().encode(readback).length, sha256: readHash, verified: true, uploadedAt };
  } catch (error) {
    return fail("verification", error instanceof Error ? `Fichier créé, mais vérification impossible : ${error.message}. Aucune suppression effectuée.` : "Fichier créé, mais vérification impossible. Aucune suppression effectuée.");
  }
}
