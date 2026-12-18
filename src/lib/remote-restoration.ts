import { z } from "zod";
import { checkBackupReadiness, createGuardedEncryptedBackup } from "./backup-guard";
import { OPTIONAL_SECTION_RULES, parseRestoration, restoreBackup, snapshot, type CompleteBackup } from "./backup-restoration";
import { BackupCompatibilityError, classifyBackupError } from "./backup-compatibility";
import { migrateBackup } from "./backup-migrations";
import { decryptCompleteBackup, isTrialBackup } from "./encrypted-backup";
import { atomicLocalWrite, DATA_KEYS, type LocalStorageAccess } from "./local-transaction";
import { backupPath, knownTestContent, testableBackupName, type EncryptedDownloadResult } from "./remote-backups";
import { compareWithCurrentData, runRemoteRestorationTest, type RemoteRestorationResult } from "./remote-restoration-test";

/**
 * Restauration réelle d'une sauvegarde chiffrée du dépôt privé. Ce module n'ajoute aucun mécanisme :
 * il enchaîne le test isolé, le garde-fou, la sauvegarde chiffrée et restoreBackup existants, dans un
 * ordre où rien n'est écrit tant que la sauvegarde de sécurité de l'état actuel n'est pas vérifiée.
 */
export const CONFIRMATION_WORD = "RESTAURER";
/** Mémo du navigateur, hors données et hors sauvegardes : il permet de retrouver la sauvegarde de sécurité. */
export const LAST_RESTORATION_KEY = "equilibre.last-restoration.v1";

type Values = Record<string, string | null>;
type Download = (request: { data: { path: string } }) => Promise<EncryptedDownloadResult>;
type UploadResponse = { ok: true; path: string; size: number; sha256: string } | { ok: false; message: string };
type Upload = (input: { data: { filename: string; content: string; origin?: "manuelle" | "automatique" | "securite" } }) => Promise<UploadResponse>;
type ReadableStorage = Pick<Storage, "getItem" | "key" | "length">;

export type SafetyPlan =
  | { status: "requise" }
  | { status: "sans-objet"; reason: string }
  | { status: "bloquee"; message: string };
export type SafetyBackup = { path: string; size: number; sha256: string };
type SafetyOutcome = { status: "creee"; backup: SafetyBackup } | Exclude<SafetyPlan, { status: "requise" }>;

export type PreparedRestoration = {
  path: string;
  /** Résultat du test isolé existant : déchiffrement, validation v2, simulation, comparaison. */
  test: RemoteRestorationResult;
  exportedAt: string;
  contents: { label: string; value: number }[];
  /** Sections facultatives absentes de la sauvegarde : elles seront absentes après restauration. */
  absent: string[];
  /** Parmi elles, celles que ce navigateur contient aujourd'hui : elles seront retirées, jamais conservées. */
  removed: string[];
  safety: SafetyPlan;
  /** Gardés en mémoire seulement, jamais affichés ni enregistrés. */
  plainJson: string;
  expected: Values;
  planned: Values;
};

const countRow = z.object({ label: z.string(), backup: z.number(), restored: z.number() }).strict();
const reportSchema = z.object({
  version: z.literal(1),
  restoredAt: z.string(),
  path: z.string(),
  sha256: z.string(),
  backupExportedAt: z.string(),
  counts: z.array(countRow),
  preserved: z.array(z.string()),
  /** Sections absentes de la sauvegarde, donc absentes après restauration ; facultatif pour les bilans antérieurs. */
  absent: z.array(z.string()).optional(),
  removed: z.array(z.string()).optional(),
  safety: z.object({ path: z.string(), size: z.number(), sha256: z.string() }).strict().nullable(),
  safetyNote: z.string().nullable(),
}).strict();
export type RestorationReport = z.infer<typeof reportSchema>;

export type RestorationOutcome =
  | { ok: true; report: RestorationReport; reportSaved: boolean }
  | {
    ok: false;
    stage: "confirmation" | "donnees-modifiees" | "sauvegarde-securite" | "ecriture" | "verification";
    message: string;
    /** Vrai si les données de ce navigateur sont identiques, au caractère près, à celles d'avant. */
    dataIntact: boolean;
    /** Sauvegarde de sécurité déjà créée sur GitHub avant l'échec : elle n'est jamais supprimée. */
    safety: SafetyBackup | null;
  };

const same = (a: Values, b: Values) => DATA_KEYS.every(key => (a[key] ?? null) === (b[key] ?? null));
const reason = (cause: unknown, fallback: string) => {
  if (cause instanceof z.ZodError) { const issue = cause.issues[0]; return issue ? `structure invalide (${issue.path.length ? `${issue.path.join(".")} : ` : ""}${issue.message})` : fallback; }
  return (cause instanceof Error ? cause.message : fallback).replace(/\.$/, "");
};
const hex = (buffer: ArrayBuffer) => Array.from(new Uint8Array(buffer), b => b.toString(16).padStart(2, "0")).join("");
const sha256Hex = async (text: string) => hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
/** Identité Git d'un contenu, pour reconnaître un fichier d'essai établi sans se fier à la liste affichée. */
export async function gitBlobSha(content: string) {
  const body = new TextEncoder().encode(content);
  const head = new TextEncoder().encode(`blob ${body.length}\0`);
  const all = new Uint8Array(head.length + body.length);
  all.set(head); all.set(body, head.length);
  return hex(await crypto.subtle.digest("SHA-1", all));
}

function memory(values: Values): LocalStorageAccess {
  const entries = new Map<string, string>();
  for (const [key, value] of Object.entries(values)) if (value !== null) entries.set(key, value);
  return { getItem: key => entries.get(key) ?? null, setItem: (key, value) => { entries.set(key, value); }, removeItem: key => { entries.delete(key); } };
}
const KIND = { vide: "vide", incomplete: "incomplète", invalide: "invalide" } as const;

function contentsOf(backup: CompleteBackup) {
  return [
    { label: "Positions ETF", value: backup.portfolio.positions.length },
    { label: "Positions non-ETF", value: backup.wealth.holdings.length },
    { label: "Comptes", value: backup.wealth.accounts.length },
    { label: "Événements du grand livre", value: backup.ledger.events.length },
    { label: "Simulations", value: backup.simulations.length },
    { label: "Instantanés quotidiens", value: backup.snapshots?.items.length ?? 0 },
  ];
}

/** Sections que toute sauvegarde complète v2 contient, même vides (une liste de simulations vide reste une section présente). */
const REQUIRED_SECTIONS = [["portfolio", "Portefeuille ETF"], ["wealth", "Patrimoine"], ["ledger", "Grand livre"], ["simulations", "Simulations"]] as const;
const refused = (failure: BackupCompatibilityError) => new BackupCompatibilityError(failure.family, `${failure.detail}. Restauration refusée`);

/** Migration en mémoire, puis contrôle : une section obligatoire absente ou invalide est nommée et bloque, avant toute préparation. */
export function assertRestorableContent(plainJson: string) {
  try {
    const migrated = migrateBackup(plainJson);
    if (!migrated.legacyEtf) {
      const record = JSON.parse(migrated.json) as Record<string, unknown>;
      const missing = REQUIRED_SECTIONS.filter(([key]) => record[key] === undefined || record[key] === null).map(([, label]) => label);
      if (missing.length) throw new BackupCompatibilityError("corrompue", `section${missing.length > 1 ? "s" : ""} obligatoire${missing.length > 1 ? "s" : ""} absente${missing.length > 1 ? "s" : ""} (${missing.join(", ")})`);
    }
    return parseRestoration(migrated.json);
  } catch (cause) { throw refused(classifyBackupError(cause)); }
}

/**
 * Prépare toutes les sections en mémoire avec le restoreBackup existant, sans rien écrire dans le navigateur :
 * la sauvegarde seule doit former un portefeuille complet et cohérent, puis l'état final prévu aussi.
 * Les données actuelles ne servent qu'à dire ce qui sera remplacé : leur contenu ne motive jamais un refus de la sauvegarde.
 */
export function planRestoration(plainJson: string, current: Values) {
  const restoration = assertRestorableContent(plainJson);
  if (restoration.kind !== "complete-v2") throw new Error("Version non prise en charge : seule une sauvegarde complète v2 peut être restaurée");
  // Règle explicite : une section absente de la sauvegarde reste absente, même si ce navigateur en contient une.
  const without = OPTIONAL_SECTION_RULES.filter(rule => restoration.backup[rule.field] === undefined);
  const alone = memory({});
  restoreBackup(alone, restoration, snapshot(alone));
  const own = checkBackupReadiness(alone);
  if (!own.ok) throw new Error(`Sauvegarde ${KIND[own.kind]}, non restaurable (${own.section})`);
  const target = memory(current);
  try { restoreBackup(target, restoration, snapshot(target)); }
  catch (cause) { throw new Error(`Préparation en mémoire refusée : ${reason(cause, "données incohérentes")}`); }
  const final = checkBackupReadiness(target);
  if (!final.ok) throw new Error(`L’état restauré serait ${KIND[final.kind]} (${final.section}) : restauration refusée`);
  return { backup: restoration.backup, planned: snapshot(target), absent: without.map(rule => rule.label), removed: without.filter(rule => (current[rule.key] ?? null) !== null).map(rule => rule.label) };
}

/** Ce qu'exige la sauvegarde de sécurité pour l'état actuel, sans rien chiffrer ni envoyer. */
export function safetyPlan(storage: Pick<Storage, "getItem">): SafetyPlan {
  const readiness = checkBackupReadiness(storage);
  if (readiness.ok) return { status: "requise" };
  if (readiness.kind === "vide") return { status: "sans-objet", reason: `Aucune donnée à protéger dans ce navigateur (${readiness.section}) : il n’y a rien à sauvegarder avant la restauration.` };
  return { status: "bloquee", message: `Les données actuelles de ce navigateur ne peuvent pas être sauvegardées (${readiness.section} : ${KIND[readiness.kind]}). La restauration est bloquée tant que la sauvegarde de sécurité est impossible.` };
}

/** Étapes 1 à 5 du parcours : sélection, déchiffrement local, validation, récapitulatif et comparaison. Lecture seule. */
export async function prepareRemoteRestoration(input: { path: string; passphrase: string; download: Download; storage: ReadableStorage }): Promise<PreparedRestoration> {
  const { path, passphrase, download, storage } = input;
  if (!testableBackupName(path)) throw new Error("Fichier non admissible : seuls les fichiers du dossier backups/ nommés equilibre-v2-AAAA-MM-JJ-HH-MM-SS.json.enc peuvent être restaurés");
  const file = await download({ data: { path } });
  if (!file.ok) throw new Error(file.message);
  if (file.path !== path) throw new Error("Le fichier reçu n’est pas celui qui a été demandé");
  // Fichiers d'essai écartés avant même la phrase secrète : marque inscrite dans le fichier, puis identité Git connue.
  if (isTrialBackup(file.content)) throw new Error("Fichier d’essai (marque d’essai inscrite dans le fichier) : il ne peut jamais être restauré");
  if (knownTestContent(await gitBlobSha(file.content))) throw new Error("Fichier d’essai identifié : il ne peut pas être restauré");
  const plainJson = await decryptCompleteBackup(file.content, passphrase);
  assertRestorableContent(plainJson);
  const test = await runRemoteRestorationTest({ path, passphrase, storage, download: async () => file });
  const expected = snapshot(storage);
  const plan = planRestoration(plainJson, expected);
  return { path, test, exportedAt: plan.backup.exportedAt, contents: contentsOf(plan.backup), absent: plan.absent, removed: plan.removed, safety: safetyPlan(storage), plainJson, expected, planned: plan.planned };
}

/** Sauvegarde de l'état actuel : garde-fou, chiffrement local, envoi, puis présence et intégrité contrôlées deux fois. */
async function createSafetyBackup(storage: Pick<Storage, "getItem">, passphrase: string, upload: Upload, download: Download): Promise<SafetyOutcome> {
  const refused = (message: string): SafetyOutcome => ({ status: "bloquee", message: `Sauvegarde de sécurité impossible : ${message}. La restauration est bloquée.` });
  try {
    let sent = null as { filename: string; content: string } | null;
    const outcome = await createGuardedEncryptedBackup(storage, passphrase, input => { sent = input.data; return upload({ data: { ...input.data, origin: "securite" } }); });
    if (outcome.status === "blocked") { const plan = safetyPlan(storage); return plan.status === "requise" ? refused("données actuelles refusées par le garde-fou") : plan; }
    const response = outcome.response;
    if (!response.ok) return refused(reason(new Error(response.message), "envoi refusé"));
    if (!sent || response.path !== backupPath("securite", sent.filename)) return refused("le fichier créé n’est pas celui qui a été envoyé");
    const sentHash = await sha256Hex(sent.content);
    if (response.sha256 !== sentHash) return refused("l’identité SHA-256 relue par GitHub diffère du contenu envoyé");
    const back = await download({ data: { path: response.path } });
    if (!back.ok) return refused(`présence dans le dépôt non confirmée (${reason(new Error(back.message), "lecture impossible")})`);
    if (back.content !== sent.content || await sha256Hex(back.content) !== sentHash) return refused("le fichier relu dans le dépôt diffère du contenu envoyé");
    if (parseRestoration(await decryptCompleteBackup(back.content, passphrase)).kind !== "complete-v2") return refused("le fichier relu n’est pas une sauvegarde complète v2");
    return { status: "creee", backup: { path: response.path, size: back.size, sha256: sentHash } };
  } catch (cause) {
    return refused(reason(cause, "erreur réseau ou chiffrement"));
  }
}

/** Relit ce qui vient d'être écrit ; renvoie les lignes du bilan, ou le premier écart constaté. */
function verifyRestored(storage: Pick<Storage, "getItem">, prepared: PreparedRestoration): { problem: string } | { counts: RestorationReport["counts"] } {
  const after = snapshot(storage);
  const drift = DATA_KEYS.find(key => (after[key] ?? null) !== (prepared.planned[key] ?? null));
  if (drift) return { problem: `la section enregistrée sous ${drift} diffère de l’état préparé` };
  const readiness = checkBackupReadiness(storage);
  if (!readiness.ok) return { problem: `les données relues sont ${KIND[readiness.kind]}s (${readiness.section})` };
  const comparison = compareWithCurrentData(prepared.plainJson, storage);
  if (!comparison.available) return { problem: comparison.reason };
  const different = comparison.sections.find(section => !section.identical);
  if (different) return { problem: `la section « ${different.label} » relue diffère de la sauvegarde` };
  const wrong = comparison.counts.find(row => row.backup !== row.current);
  if (wrong) return { problem: `${wrong.label} : ${wrong.current} relus pour ${wrong.backup} attendus` };
  return { counts: comparison.counts.map(row => ({ label: row.label, backup: row.backup, restored: row.current })) };
}

/**
 * Étapes 6 à 9 : confirmation volontaire, sauvegarde de sécurité vérifiée, écriture atomique, relecture.
 * Tout échec avant l'écriture ne touche à rien ; tout échec pendant ou après rétablit l'état précédent.
 */
export async function executeRemoteRestoration(input: {
  prepared: PreparedRestoration; confirmation: string; passphrase: string;
  storage: LocalStorageAccess; download: Download; upload: Upload; now?: () => Date;
}): Promise<RestorationOutcome> {
  const { prepared, confirmation, passphrase, storage, download, upload } = input;
  const before = prepared.expected;
  const untouched = (stage: Extract<RestorationOutcome, { ok: false }>["stage"], message: string, safety: SafetyBackup | null = null): RestorationOutcome =>
    ({ ok: false, stage, message, dataIntact: same(snapshot(storage), before), safety });

  if (confirmation !== CONFIRMATION_WORD) return untouched("confirmation", `Confirmation absente : saisissez ${CONFIRMATION_WORD} pour autoriser le remplacement. Aucune donnée n’a été modifiée.`);
  if (!same(snapshot(storage), before)) return untouched("donnees-modifiees", "Les données de ce navigateur ont changé depuis le récapitulatif. Recommencez la vérification ; aucune restauration n’a été effectuée.");
  let plan: ReturnType<typeof planRestoration>;
  try { plan = planRestoration(prepared.plainJson, before); }
  catch (cause) { return untouched("donnees-modifiees", `${reason(cause, "Préparation refusée")}. Aucune donnée n’a été modifiée.`); }
  if (!same(plan.planned, prepared.planned)) return untouched("donnees-modifiees", "L’état préparé ne correspond plus au récapitulatif. Recommencez la vérification ; aucune donnée n’a été modifiée.");

  const safety = await createSafetyBackup(storage, passphrase, upload, download);
  if (safety.status === "bloquee") return untouched("sauvegarde-securite", `${safety.message} Aucune donnée n’a été modifiée.`);
  const safetyBackup = safety.status === "creee" ? safety.backup : null;

  let localSafety: string;
  try { localSafety = restoreBackup(storage, parseRestoration(prepared.plainJson), before).content; }
  catch (cause) {
    const intact = same(snapshot(storage), before);
    return { ok: false, stage: "ecriture", dataIntact: intact, safety: safetyBackup, message: `${reason(cause, "Écriture impossible")}. ${intact ? "Les données précédentes sont intactes." : "Le retour à l’état précédent n’a pas pu être confirmé : rechargez la page avant toute autre action."}` };
  }

  const verified = verifyRestored(storage, prepared);
  if ("problem" in verified) {
    // La copie de sécurité locale reste celle de l'état précédent ; le retour arrière réécrit cet état tel quel.
    try { atomicLocalWrite(storage, before, localSafety, undefined, { restoration: true }); } catch { /* constaté juste après */ }
    const intact = same(snapshot(storage), before);
    return { ok: false, stage: "verification", dataIntact: intact, safety: safetyBackup, message: `Vérification après restauration en échec : ${verified.problem}. ${intact ? "L’état précédent a été rétabli intégralement." : "Le retour à l’état précédent n’a pas pu être confirmé : rechargez la page avant toute autre action."}` };
  }

  const report: RestorationReport = {
    version: 1, restoredAt: (input.now ?? (() => new Date()))().toISOString(), path: prepared.path, sha256: prepared.test.sha256,
    backupExportedAt: prepared.exportedAt, counts: verified.counts, preserved: [], absent: prepared.absent, removed: prepared.removed,
    safety: safetyBackup, safetyNote: safety.status === "sans-objet" ? safety.reason : null,
  };
  let reportSaved = true;
  try { storage.setItem(LAST_RESTORATION_KEY, JSON.stringify(report)); } catch { reportSaved = false; }
  return { ok: true, report, reportSaved };
}

/** Dernier bilan enregistré dans ce navigateur, ou null s'il est absent ou illisible. */
export function readLastRestoration(storage: Pick<Storage, "getItem">): RestorationReport | null {
  try { const raw = storage.getItem(LAST_RESTORATION_KEY); return raw === null ? null : reportSchema.parse(JSON.parse(raw)); }
  catch { return null; }
}
