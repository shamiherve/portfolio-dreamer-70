import { PORTFOLIO_KEY } from "./portfolio";
import { WEALTH_KEY } from "./wealth";
import { LEDGER_KEY } from "./ledger";
import type { RemoteBackupList } from "./remote-backups";

/**
 * Protection du stockage local : présence des sections indispensables, choix explicite de l'utilisateur,
 * conservation durable et espace. Lecture seule, sauf l'enregistrement du choix dans sa propre clé technique
 * (hors sauvegardes). Rien ici ne restaure, ne télécharge ni ne supprime.
 */
export const STORAGE_CHOICE_KEY = "equilibre.storage-choice.v1";
const REQUIRED = [[PORTFOLIO_KEY, "Portefeuille ETF"], [WEALTH_KEY, "Patrimoine"], [LEDGER_KEY, "Grand livre"]] as const;
/** Écritures explicites de l'utilisateur qui justifient de demander la conservation durable. */
export const PERSIST_TRIGGER_KEYS: readonly string[] = [PORTFOLIO_KEY, WEALTH_KEY, LEDGER_KEY, "equilibre.financial-registry.v1", "equilibre.simulations.v1"];

export type LocalPresence = { state: "present" } | { state: "vide" } | { state: "incomplet"; missing: string[] };
/** Seules les sections patrimoniales comptent : un cache de cours, un thème ou un réglage ne sont pas des données. */
export function localPresence(storage: Pick<Storage, "getItem">): LocalPresence {
  const missing = REQUIRED.filter(([key]) => storage.getItem(key) === null).map(([, label]) => label);
  if (missing.length === 0) return { state: "present" };
  return missing.length === REQUIRED.length ? { state: "vide" } : { state: "incomplet", missing };
}

export type RemoteVerdict =
  | { state: "verification" }
  | { state: "aucune" }
  | { state: "existent"; count: number; latest: string | null }
  | { state: "inconnue"; reason: string };
/** Ce que la liste du dépôt privé établit, sans rien télécharger : les fichiers d'essai ou inattendus ne comptent pas. */
export function remoteVerdict(list: RemoteBackupList): RemoteVerdict {
  if (!list.ok) return { state: "inconnue", reason: list.message };
  const count = list.files.filter(f => f.origin !== null && (f.kind === "complete" || f.kind === "chiffree")).length;
  if (count > 0) return { state: "existent", count, latest: list.latestComplete?.date ?? null };
  return list.truncated ? { state: "inconnue", reason: "La liste du dépôt est incomplète." } : { state: "aucune" };
}

export type StorageChoice = { version: 1; choice: "nouveau" | "continuer"; at: string };
export function readStorageChoice(storage: Pick<Storage, "getItem">): StorageChoice | null {
  try {
    const value: unknown = JSON.parse(storage.getItem(STORAGE_CHOICE_KEY) ?? "null");
    if (typeof value !== "object" || value === null) return null;
    const { version, choice, at } = value as Record<string, unknown>;
    return version === 1 && (choice === "nouveau" || choice === "continuer") && typeof at === "string" ? { version, choice, at } : null;
  } catch { return null; }
}
/** N'écrit que le choix : aucune section patrimoniale n'est créée, modifiée ou effacée. */
export function recordStorageChoice(storage: Pick<Storage, "setItem">, presence: LocalPresence, at: string): StorageChoice {
  const choice: StorageChoice = { version: 1, choice: presence.state === "incomplet" ? "continuer" : "nouveau", at };
  storage.setItem(STORAGE_CHOICE_KEY, JSON.stringify(choice));
  return choice;
}

export type GateDecision = { blocked: boolean; notice: "sauvegardes" | "inconnue" | null };
/** Première utilisation sans sauvegarde : rien ne change. Sinon, écritures bloquées jusqu'au choix explicite. */
export function decideGate(presence: LocalPresence, choice: StorageChoice | null, verdict: RemoteVerdict): GateDecision {
  if (presence.state === "present" || choice !== null || verdict.state === "aucune") return { blocked: false, notice: null };
  if (verdict.state === "verification") return { blocked: true, notice: null };
  return { blocked: true, notice: verdict.state === "existent" ? "sauvegardes" : "inconnue" };
}
export const WRITE_BLOCK_MESSAGE = "Enregistrement bloqué : aucune donnée patrimoniale exploitable n’a été détectée dans ce navigateur. Choisissez d’abord, dans le bandeau en haut de page, de restaurer une sauvegarde ou de continuer sans restaurer.";

export type Persistence = "accordee" | "refusee" | "indisponible";
type Manager = { persist?: () => Promise<boolean>; persisted?: () => Promise<boolean>; estimate?: () => Promise<{ usage?: number; quota?: number }> };
const manager = (): Manager | undefined => (globalThis as { navigator?: { storage?: Manager } }).navigator?.storage;
export async function readPersistence(m: Manager | undefined = manager()): Promise<Persistence> {
  if (!m?.persisted) return "indisponible";
  try { return await m.persisted() ? "accordee" : "refusee"; } catch { return "indisponible"; }
}
/** Un refus n'est jamais une erreur : l'application continue de la même façon. */
export async function requestPersistence(m: Manager | undefined = manager()): Promise<Persistence> {
  if (!m?.persist) return "indisponible";
  try { return await m.persist() ? "accordee" : "refusee"; } catch { return "indisponible"; }
}

export const LOW_REMAINING_BYTES = 50 * 1024 * 1024;
export const LOW_USAGE_RATIO = 0.9;
export type EstimateView = { usage: number | null; quota: number | null; remaining: number | null; low: boolean };
/** Estimation du navigateur pour le site entier ; inconnue quand il ne la fournit pas. */
export function assessEstimate(estimate: { usage?: number; quota?: number } | null | undefined): EstimateView {
  const num = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
  const usage = num(estimate?.usage), quota = num(estimate?.quota);
  const remaining = usage !== null && quota !== null ? Math.max(0, quota - usage) : null;
  const low = remaining !== null && quota !== null && quota > 0 && (remaining < LOW_REMAINING_BYTES || (usage ?? 0) / quota >= LOW_USAGE_RATIO);
  return { usage, quota, remaining, low };
}
export async function readEstimate(m: Manager | undefined = manager()): Promise<EstimateView> {
  if (!m?.estimate) return assessEstimate(null);
  try { return assessEstimate(await m.estimate()); } catch { return assessEstimate(null); }
}

/** Limite habituelle de LocalStorage, en caractères ; les navigateurs ne la publient pas, c'est un repère. */
export const LOCAL_LIMIT_CHARS = 5_000_000;
export const LOCAL_LOW_RATIO = 0.7;
export type LocalUsage = { chars: number; keys: number; share: number; low: boolean };
/** Mesure exacte de ce qu'Équilibre a rangé dans LocalStorage (noms et contenus), en caractères. */
export function localUsage(storage: Pick<Storage, "length" | "key" | "getItem">): LocalUsage {
  let chars = 0, keys = 0;
  for (let i = 0; i < storage.length; i += 1) {
    const key = storage.key(i);
    if (key === null || !key.startsWith("equilibre.")) continue;
    chars += key.length + (storage.getItem(key)?.length ?? 0); keys += 1;
  }
  const share = chars / LOCAL_LIMIT_CHARS;
  return { chars, keys, share, low: share >= LOCAL_LOW_RATIO };
}

export function formatBytes(bytes: number): string {
  const fr = (v: number, digits: number) => v.toLocaleString("fr-FR", { maximumFractionDigits: digits });
  if (bytes >= 1024 ** 3) return `${fr(bytes / 1024 ** 3, 1)} Go`;
  if (bytes >= 1024 ** 2) return `${fr(bytes / 1024 ** 2, 1)} Mo`;
  return `${fr(bytes / 1024, 0)} Ko`;
}
