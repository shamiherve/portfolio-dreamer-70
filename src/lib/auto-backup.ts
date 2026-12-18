import { z } from "zod";
import { checkBackupReadiness } from "./backup-guard";
import type { CompleteBackup } from "./backup-restoration";
import { decryptCompleteBackup, decryptWithSessionKey, deriveSessionKey, encryptWithSessionKey, encryptedBackupFilename, type BackupSessionKey } from "./encrypted-backup";
import { snapshot } from "./local-transaction";
import { backupLocation, backupPath, nameDate, type EncryptedDownloadResult, type RemoteBackupList } from "./remote-backups";

/**
 * Sauvegarde automatique : décision, empreinte, session déverrouillée et envoi vérifié. Aucun mécanisme de
 * chiffrement, de garde-fou ou d'envoi n'est réécrit ici : ce module enchaîne ceux qui existent.
 * Rien ne tourne quand l'application est fermée : il n'existe ni serveur ni tâche de fond qui connaisse les données.
 */
export const AUTO_BACKUP = {
  /** Calme exigé après la dernière modification. */
  stabilityMs: 2 * 60_000,
  /** Des modifications qui se suivent sans calme sont tout de même sauvegardées au bout de ce délai. */
  maxGroupMs: 10 * 60_000,
  /** Écart minimal entre deux sauvegardes automatiques. */
  minIntervalMs: 30 * 60_000,
  /** Vérification périodique tant que l'application reste ouverte. */
  dailyMs: 24 * 3_600_000,
  /** Durée d'une session déverrouillée ; fermer ou recharger l'onglet la termine aussi. */
  sessionMs: 12 * 3_600_000,
  /** Nouvel essai après un échec d'envoi ou de vérification. */
  retryMs: 5 * 60_000,
  /** Relecture légère du stockage, pour ne dépendre d'aucun signal d'écriture. */
  pollMs: 60_000,
} as const;
export type AutoBackupConfig = { [K in keyof typeof AUTO_BACKUP]: number };

/** Réglages et dernier résultat : clé du navigateur hors données et hors sauvegardes. Jamais de phrase ni de clé. */
export const AUTO_BACKUP_KEY = "equilibre.auto-backup.v1";
const stateSchema = z.object({
  version: z.literal(1),
  enabled: z.boolean(),
  lastSuccess: z.object({ at: z.string(), path: z.string(), sha256: z.string(), size: z.number(), fingerprint: z.string(), origin: z.enum(["manuelle", "automatique"]) }).strict().nullable(),
  lastError: z.object({ at: z.string(), message: z.string() }).strict().nullable(),
  lastCheckAt: z.string().nullable(),
}).strict();
export type AutoBackupState = z.infer<typeof stateSchema>;
const INITIAL_STATE: AutoBackupState = { version: 1, enabled: false, lastSuccess: null, lastError: null, lastCheckAt: null };
type StateStorage = Pick<Storage, "getItem" | "setItem">;

export function readAutoState(storage: Pick<Storage, "getItem">): AutoBackupState {
  try { const raw = storage.getItem(AUTO_BACKUP_KEY); return raw === null ? INITIAL_STATE : stateSchema.parse(JSON.parse(raw)); }
  catch { return INITIAL_STATE; }
}
function writeAutoState(storage: StateStorage, patch: Partial<AutoBackupState>) {
  const next = stateSchema.parse({ ...readAutoState(storage), ...patch });
  try { storage.setItem(AUTO_BACKUP_KEY, JSON.stringify(next)); } catch { /* le résultat reste affiché pour cette session */ }
  return next;
}

const omit = <T extends Record<string, unknown>>(value: T, keys: readonly string[]) => Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key)));
/**
 * Données utiles d'une sauvegarde : tout, sauf ce que l'actualisation des cours et l'affichage réécrivent
 * (cours, dates de cours, taux de change, source et historique des cotations, valorisations automatiques
 * issues d'un cours, horodatages techniques, thème). Toute section inconnue de cette liste reste comptée.
 */
export function usefulData(backup: CompleteBackup): unknown {
  const { theme: _theme, exportedAt: _exportedAt, format: _format, version: _version, portfolio, wealth, financialRegistry, ...rest } = backup;
  return {
    ...rest,
    portfolio: {
      ...omit(portfolio, ["updatedAt", "feedUpdatedAt", "quotesCheckedAt", "quoteHistory"]),
      positions: portfolio.positions.map(position => omit(position, ["price", "priceDate", "tradeTimestamp", "quoteUpdatedAt", "priceSource"])),
    },
    wealth: {
      ...omit(wealth, ["updatedAt", "marketMeta"]),
      // Une ligne suivie en quantité tire sa valeur d'un cours ; une ligne en valeur porte un montant saisi.
      holdings: wealth.holdings.map(holding => omit(holding, holding.kind === "quantity" ? ["price", "priceDate", "fxRate", "value", "market"] : ["price", "fxRate", "market"])),
    },
    ...(financialRegistry ? { financialRegistry: { ...financialRegistry, valuations: financialRegistry.valuations.filter(valuation => valuation.origin !== "quote") } } : {}),
  };
}
const canonical = (value: unknown): string => JSON.stringify(value, (_, v: unknown) =>
  v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : v);
const sha256Hex = async (text: string) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))), b => b.toString(16).padStart(2, "0")).join("");
/** Empreinte calculée dans le navigateur, indépendante du chiffrement (sel et IV aléatoires) et de l'ordre des clés. */
export const dataFingerprint = (backup: CompleteBackup) => sha256Hex(canonical(usefulData(backup)));

/** Session déverrouillée : la clé dérivée seulement, en mémoire, avec son heure de fin. La phrase n'y figure pas. */
export type BackupSession = { readonly key: BackupSessionKey; readonly unlockedAt: number; readonly expiresAt: number };
export const sessionActive = (session: BackupSession | null, now: number): session is BackupSession => session !== null && now < session.expiresAt;

export class UnlockError extends Error {
  readonly needsConfirmation: boolean;
  constructor(message: string, needsConfirmation = false) { super(message); this.name = "UnlockError"; this.needsConfirmation = needsConfirmation; }
}
/**
 * Ouvre une session. Une phrase mal saisie rendrait toutes les sauvegardes suivantes illisibles : elle doit donc
 * déchiffrer la sauvegarde de référence du dépôt, ou, en l'absence de toute sauvegarde, être saisie deux fois.
 */
export async function openBackupSession(input: { passphrase: string; confirmation?: string; reference: string | null; now: number; sessionMs?: number }): Promise<BackupSession> {
  const { passphrase, reference, now } = input;
  if (passphrase.length < 12) throw new UnlockError("La phrase secrète doit contenir au moins 12 caractères.");
  if (reference !== null) {
    try { await decryptCompleteBackup(reference, passphrase); }
    catch { throw new UnlockError("Cette phrase secrète ne déchiffre pas la sauvegarde la plus récente du dépôt : déverrouillage refusé, pour ne jamais créer de sauvegarde illisible avec votre phrase habituelle."); }
  } else if (input.confirmation !== passphrase) {
    throw new UnlockError("Le dépôt ne contient aucune sauvegarde permettant de vérifier la phrase : saisissez-la une seconde fois pour la confirmer.", true);
  }
  return { key: await deriveSessionKey(passphrase), unlockedAt: now, expiresAt: now + (input.sessionMs ?? AUTO_BACKUP.sessionMs) };
}

type Download = (request: { data: { path: string } }) => Promise<EncryptedDownloadResult>;
type UploadResponse = { ok: true; path: string; size: number; sha256: string } | { ok: false; message: string };
type Upload = (input: { data: { filename: string; content: string; origin: "manuelle" | "automatique" } }) => Promise<UploadResponse>;

/** Déverrouillage contre le dépôt : la référence est la sauvegarde la plus récente qui n'est pas un fichier d'essai. */
export async function unlockWithRepository(input: { passphrase: string; confirmation?: string; list: () => Promise<RemoteBackupList>; download: Download; now: number }): Promise<{ session: BackupSession; reference: string | null }> {
  let listing: RemoteBackupList;
  try { listing = await input.list(); } catch { throw new UnlockError("Le dépôt n’a pas pu être lu (erreur réseau) : la phrase secrète n’a pas pu être vérifiée."); }
  if (!listing.ok) throw new UnlockError(`Le dépôt n’a pas pu être lu : ${listing.message}`);
  const reference = listing.files
    .filter(file => file.kind !== "essai" && backupLocation(file.path) !== null)
    .map(file => ({ path: file.path, date: nameDate(file.name) ?? "" }))
    .sort((a, b) => a.date < b.date ? 1 : -1)[0];
  let content: string | null = null;
  if (reference) {
    let file: EncryptedDownloadResult;
    try { file = await input.download({ data: { path: reference.path } }); } catch { throw new UnlockError("La sauvegarde de référence n’a pas pu être téléchargée (erreur réseau)."); }
    if (!file.ok) throw new UnlockError(`La sauvegarde de référence n’a pas pu être lue : ${file.message}`);
    content = file.content;
  }
  const session = await openBackupSession({ passphrase: input.passphrase, reference: content, now: input.now, ...(input.confirmation !== undefined ? { confirmation: input.confirmation } : {}) });
  return { session, reference: reference?.path ?? null };
}

/**
 * Changement de phrase secrète. L'ancienne phrase doit déchiffrer la sauvegarde de référence ; la nouvelle est
 * saisie deux fois. Aucune archive existante n'est réécrite : elles restent lisibles avec leur phrase d'origine.
 * La session rendue ne devient la référence qu'après une première sauvegarde réussie et relue avec la nouvelle phrase.
 */
export async function changePassphrase(input: { current: string; next: string; confirmation: string; list: () => Promise<RemoteBackupList>; download: Download; now: number }): Promise<{ session: BackupSession; reference: string }> {
  if (input.next.length < 12) throw new UnlockError("La nouvelle phrase secrète doit contenir au moins 12 caractères.");
  if (input.next !== input.confirmation) throw new UnlockError("Les deux saisies de la nouvelle phrase secrète ne correspondent pas.");
  if (input.next === input.current) throw new UnlockError("La nouvelle phrase secrète est identique à l’actuelle.");
  const { reference } = await unlockWithRepository({ passphrase: input.current, confirmation: input.current, list: input.list, download: input.download, now: input.now });
  if (reference === null) throw new UnlockError("Le dépôt ne contient encore aucune sauvegarde : il n’y a aucune phrase à changer. Déverrouillez directement avec la phrase voulue.");
  return { session: await openBackupSession({ passphrase: input.next, confirmation: input.confirmation, reference: null, now: input.now }), reference };
}

export type BackupRunOutcome =
  | { status: "creee"; path: string; sha256: string; size: number; at: string; fingerprint: string }
  | { status: "inchangee" }
  | { status: "bloquee"; message: string }
  | { status: "verrouillee" }
  /** `created` : fichier déjà présent dans le dépôt malgré l'échec ; il n'est jamais supprimé ni remplacé. */
  | { status: "erreur"; step: "chiffrement" | "envoi" | "verification"; message: string; created: string | null };

/**
 * Une sauvegarde de la session : garde-fou, doublon écarté par l'empreinte (automatique seulement), chiffrement
 * local avec la clé de session, envoi sans remplacement, puis relecture du dépôt, SHA-256 et déchiffrement.
 */
export async function runSessionBackup(input: { storage: StateStorage; session: BackupSession | null; origin: "manuelle" | "automatique"; upload: Upload; download: Download; now: () => number }): Promise<BackupRunOutcome> {
  const { storage, session, origin, upload, download } = input;
  const readiness = checkBackupReadiness(storage);
  if (!readiness.ok) return { status: "bloquee", message: readiness.message };
  const fingerprint = await dataFingerprint(readiness.backup.backup);
  if (origin === "automatique" && readAutoState(storage).lastSuccess?.fingerprint === fingerprint) return { status: "inchangee" };
  if (!sessionActive(session, input.now())) return { status: "verrouillee" };

  const fail = (step: "chiffrement" | "envoi" | "verification", message: string, created: string | null = null): BackupRunOutcome => {
    writeAutoState(storage, { lastError: { at: new Date(input.now()).toISOString(), message } });
    return { status: "erreur", step, message, created };
  };
  const plain = readiness.backup.content;
  let content: string;
  try {
    content = (await encryptWithSessionKey(plain, session.key)).content;
    if (await decryptWithSessionKey(content, session.key) !== plain) return fail("chiffrement", "Le contrôle local du chiffrement a échoué. Rien n’a été envoyé.");
  } catch (cause) { return fail("chiffrement", `Chiffrement impossible : ${cause instanceof Error ? cause.message : "erreur"}. Rien n’a été envoyé.`); }

  const filename = encryptedBackupFilename(readiness.backup.backup.exportedAt);
  const expectedPath = backupPath(origin, filename);
  let response: UploadResponse;
  try { response = await upload({ data: { filename, content, origin } }); }
  catch (cause) { return fail("envoi", `Envoi impossible (${cause instanceof Error ? cause.message : "erreur réseau"}). Aucune donnée locale n’a été modifiée.`); }
  if (!response.ok) return fail("envoi", `${response.message.replace(/\.?$/, ".")} Aucune donnée locale n’a été modifiée.`);

  const sentHash = await sha256Hex(content);
  if (response.path !== expectedPath) return fail("verification", "Le fichier créé n’est pas celui qui a été envoyé.", response.path);
  if (response.sha256 !== sentHash) return fail("verification", "L’identité SHA-256 relue par GitHub diffère du contenu envoyé. Le fichier créé est conservé, mais il n’est pas compté comme une sauvegarde réussie.", expectedPath);
  let back: EncryptedDownloadResult;
  try { back = await download({ data: { path: expectedPath } }); }
  catch (cause) { return fail("verification", `Relecture du dépôt impossible (${cause instanceof Error ? cause.message : "erreur réseau"}). Le fichier créé n’est pas compté comme une sauvegarde réussie.`, expectedPath); }
  if (!back.ok) return fail("verification", `Relecture du dépôt refusée : ${back.message.replace(/\.?$/, ".")} Le fichier créé n’est pas compté comme une sauvegarde réussie.`, expectedPath);
  try {
    if (back.content !== content || await sha256Hex(back.content) !== sentHash || await decryptWithSessionKey(back.content, session.key) !== plain) throw new Error("différent");
  } catch { return fail("verification", "Le fichier relu dans le dépôt diffère du contenu envoyé. Il est conservé, mais n’est pas compté comme une sauvegarde réussie.", expectedPath); }

  const at = new Date(input.now()).toISOString();
  writeAutoState(storage, { lastSuccess: { at, path: expectedPath, sha256: sentHash, size: back.size, fingerprint, origin }, lastError: null });
  return { status: "creee", path: expectedPath, sha256: sentHash, size: back.size, at, fingerprint };
}

export type AutoBackupPhase = "desactivee" | "a-jour" | "modifications-en-attente" | "attente-deverrouillage" | "en-cours" | "erreur" | "bloquee";
export type AutoBackupStatus = {
  enabled: boolean;
  phase: AutoBackupPhase;
  /** Vrai si les données utiles diffèrent de la dernière sauvegarde réussie. */
  pending: boolean;
  unlocked: boolean;
  sessionExpiresAt: number | null;
  /** Heure prévue de la prochaine sauvegarde ou du prochain essai. */
  dueAt: number | null;
  blockMessage: string | null;
  lastSuccess: AutoBackupState["lastSuccess"];
  lastError: AutoBackupState["lastError"];
  lastCheckAt: string | null;
};

type Timer = unknown;
export type AutoBackupDeps = {
  storage: StateStorage;
  upload: Upload;
  download: Download;
  now: () => number;
  setTimer: (run: () => void, ms: number) => Timer;
  clearTimer: (timer: Timer) => void;
  /** Un seul onglet envoie à la fois ; rend null si un autre onglet tient déjà la main. */
  exclusive?: <T>(run: () => Promise<T>) => Promise<T | null>;
  config?: Partial<AutoBackupConfig>;
};

/** Planificateur : il décide quand sauvegarder, jamais comment. Toute sauvegarde passe par runSessionBackup. */
export class AutoBackupEngine {
  private readonly deps: AutoBackupDeps;
  private readonly config: AutoBackupConfig;
  private readonly listeners = new Set<(status: AutoBackupStatus) => void>();
  private session: BackupSession | null = null;
  private started = false;
  private running = false;
  private lastRaw: string | null = null;
  private fingerprint: string | null = null;
  private block: string | null = null;
  private firstChangeAt: number | null = null;
  private lastChangeAt: number | null = null;
  private retryAt: number | null = null;
  private failed = false;
  private dueAt: number | null = null;
  private timer: Timer | null = null;
  private pollTimer: Timer | null = null;
  private dailyTimer: Timer | null = null;
  private sessionTimer: Timer | null = null;
  private queue: Promise<void> = Promise.resolve();
  private status: AutoBackupStatus;
  private readonly work = new Set<Promise<unknown>>();

  constructor(deps: AutoBackupDeps) {
    this.deps = deps;
    this.config = { ...AUTO_BACKUP, ...deps.config };
    this.status = this.compose();
  }

  getStatus() { return this.status; }
  private track<T>(job: Promise<T>) {
    this.work.add(job);
    void job.then(() => { this.work.delete(job); }, () => { this.work.delete(job); });
    return job;
  }
  /** Se résout quand aucune évaluation ni sauvegarde n'est en cours. */
  async idle() { while (this.work.size) await Promise.allSettled([...this.work]); }
  subscribe(listener: (status: AutoBackupStatus) => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }

  /** Démarre la surveillance : première vérification, relecture légère périodique et vérification quotidienne. */
  start() {
    if (this.started) return this.queue;
    this.started = true;
    const poll = () => { this.pollTimer = this.deps.setTimer(() => { void this.evaluate(false); poll(); }, this.config.pollMs); };
    const daily = () => { this.dailyTimer = this.deps.setTimer(() => { void this.evaluate(true); daily(); }, this.config.dailyMs); };
    poll(); daily();
    return this.evaluate(true, true);
  }
  stop() {
    this.started = false;
    for (const timer of [this.timer, this.pollTimer, this.dailyTimer, this.sessionTimer]) if (timer !== null) this.deps.clearTimer(timer);
    this.timer = this.pollTimer = this.dailyTimer = this.sessionTimer = null;
    this.session = null;
  }

  /** À appeler quand des données ont pu changer ; sans effet si les données utiles sont identiques. */
  dataChanged() { return this.evaluate(false); }
  /** Relit réglages et dernier résultat, par exemple après l'action d'un autre onglet. */
  refresh() { return this.evaluate(true); }

  setEnabled(enabled: boolean) {
    writeAutoState(this.deps.storage, { enabled });
    return this.evaluate(true, true);
  }
  unlock(session: BackupSession) {
    this.session = session;
    if (this.sessionTimer !== null) this.deps.clearTimer(this.sessionTimer);
    this.sessionTimer = this.deps.setTimer(() => { this.lock(); }, Math.max(0, session.expiresAt - this.deps.now()));
    return this.evaluate(true);
  }
  lock() {
    this.session = null;
    if (this.sessionTimer !== null) { this.deps.clearTimer(this.sessionTimer); this.sessionTimer = null; }
    return this.evaluate(false);
  }

  /** Sauvegarde manuelle immédiate, rangée avec les sauvegardes manuelles : jamais supprimée par un nettoyage. */
  async backupNow(): Promise<BackupRunOutcome | { status: "occupee" }> {
    if (this.running) return { status: "occupee" };
    if (!sessionActive(this.session, this.deps.now())) { await this.lock(); return { status: "verrouillee" }; }
    const outcome = await this.run("manuelle");
    await this.evaluate(true);
    return outcome ?? { status: "occupee" };
  }

  /**
   * Sauvegarde exigée avant une écriture sensible : rien n'est créé si les données utiles sont identiques à la
   * dernière sauvegarde réussie ; sinon chiffrement, envoi et relecture, ou « verrouillée » sans session ouverte.
   */
  async backupBeforeWrite(): Promise<BackupRunOutcome | { status: "occupee" }> {
    if (this.running) return { status: "occupee" };
    const outcome = await this.run("automatique");
    await this.evaluate(true);
    return outcome ?? { status: "occupee" };
  }

  private async run(origin: "manuelle" | "automatique") {
    this.running = true; this.emit();
    try {
      const job = () => runSessionBackup({ storage: this.deps.storage, session: this.session, origin, upload: this.deps.upload, download: this.deps.download, now: this.deps.now });
      return await (this.deps.exclusive ? this.deps.exclusive(job) : job());
    } finally { this.running = false; }
  }

  private async fire() {
    this.timer = null;
    if (this.running || !this.started) return;
    if (!readAutoState(this.deps.storage).enabled) { await this.evaluate(false); return; }
    if (!sessionActive(this.session, this.deps.now())) { this.session = null; await this.evaluate(false); return; }
    const outcome = await this.run("automatique");
    if (outcome === null) { this.retryAt = this.deps.now() + this.config.pollMs; }
    else if (outcome.status === "erreur") { this.failed = true; this.retryAt = this.deps.now() + this.config.retryMs; }
    else { this.failed = false; this.retryAt = null; if (outcome.status !== "verrouillee") { this.firstChangeAt = null; this.lastChangeAt = null; } }
    await this.evaluate(true);
  }

  /** Les évaluations se suivent sans se chevaucher, pour qu'un état ancien ne remplace jamais un état plus récent. */
  private evaluate(force: boolean, initial = false) {
    this.queue = this.track(this.queue.then(() => this.evaluateNow(force, initial)).catch(() => { /* l'état affiché reste le dernier connu */ }));
    return this.queue;
  }
  private async evaluateNow(force: boolean, initial: boolean) {
    const { storage, now } = this.deps;
    let state = readAutoState(storage);
    if (!state.enabled) {
      if (this.timer !== null) { this.deps.clearTimer(this.timer); this.timer = null; }
      this.dueAt = null; this.lastRaw = null; this.firstChangeAt = null; this.lastChangeAt = null; this.failed = false; this.retryAt = null;
      this.emit(); return;
    }
    const raw = JSON.stringify(snapshot(storage));
    const previous = this.fingerprint;
    if (force || raw !== this.lastRaw) {
      this.lastRaw = raw;
      const readiness = checkBackupReadiness(storage);
      if (!readiness.ok) { this.block = readiness.message; this.fingerprint = null; }
      else { this.block = null; this.fingerprint = await dataFingerprint(readiness.backup.backup); }
      if (force && this.started) state = writeAutoState(storage, { lastCheckAt: new Date(now()).toISOString() });
    }
    const pending = this.block === null && this.fingerprint !== null && this.fingerprint !== state.lastSuccess?.fingerprint;
    if (this.timer !== null) { this.deps.clearTimer(this.timer); this.timer = null; }
    this.dueAt = null;
    if (!pending) { this.firstChangeAt = null; this.lastChangeAt = null; this.failed = false; this.retryAt = null; this.emit(); return; }

    if (this.firstChangeAt === null) {
      this.firstChangeAt = now();
      // Modification déjà présente à l'ouverture (application fermée avant l'envoi) : le calme est acquis.
      this.lastChangeAt = initial ? now() - this.config.stabilityMs : now();
    } else if (this.fingerprint !== previous) {
      this.lastChangeAt = now();
    }
    const lastAuto = state.lastSuccess?.origin === "automatique" ? Date.parse(state.lastSuccess.at) : 0;
    this.dueAt = Math.max(
      Math.min((this.lastChangeAt ?? now()) + this.config.stabilityMs, this.firstChangeAt + this.config.maxGroupMs),
      lastAuto + this.config.minIntervalMs,
      this.retryAt ?? 0,
    );
    if (!sessionActive(this.session, now())) { this.session = null; this.emit(); return; }
    if (!this.running) this.timer = this.deps.setTimer(() => { void this.track(this.fire()); }, Math.min(Math.max(0, this.dueAt - now()), 2_000_000_000));
    this.emit();
  }

  private compose(): AutoBackupStatus {
    const state = readAutoState(this.deps.storage);
    const unlocked = sessionActive(this.session, this.deps.now());
    const pending = state.enabled && this.block === null && this.fingerprint !== null && this.fingerprint !== state.lastSuccess?.fingerprint;
    const phase: AutoBackupPhase = !state.enabled ? "desactivee"
      : this.running ? "en-cours"
      : this.block !== null ? "bloquee"
      : !pending ? "a-jour"
      : !unlocked ? "attente-deverrouillage"
      : this.failed ? "erreur" : "modifications-en-attente";
    return {
      enabled: state.enabled, phase, pending, unlocked, sessionExpiresAt: unlocked && this.session ? this.session.expiresAt : null,
      dueAt: pending && unlocked ? this.dueAt : null, blockMessage: state.enabled ? this.block : null,
      lastSuccess: state.lastSuccess, lastError: state.lastError, lastCheckAt: state.lastCheckAt,
    };
  }
  private emit() {
    this.status = this.compose();
    for (const listener of this.listeners) listener(this.status);
  }
}
