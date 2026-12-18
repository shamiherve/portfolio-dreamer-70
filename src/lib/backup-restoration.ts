import { z } from "zod";
import { parseFullBackup, readFullBackup, THEME_STORAGE_KEY, type FullBackup } from "./full-backup";
import { parseBackup, PORTFOLIO_KEY, SIMULATIONS_KEY, type Backup } from "./portfolio";
import { WEALTH_KEY } from "./wealth";
import { ledgerSchema, readLedger, LEDGER_KEY, eventKey, referenceKey, existingEtf, instruments, splitCheck, type Ledger, type LedgerEvent } from "./ledger";
import type { Portfolio } from "./portfolio";
import { atomicLocalWrite, snapshot, type LocalStorageAccess } from "./local-transaction";
import { readRegistry, validateRegistry, REGISTRY_KEY, type FinancialRegistry } from "./financial-registry";
import { snapshotsSchema, SNAPSHOTS_KEY, type Snapshots } from "./performance";
import { migrateBackup } from "./backup-migrations";
import { classifyBackupError } from "./backup-compatibility";

export type CompleteBackup = Omit<FullBackup, "version"> & { version: 2; ledger: Ledger; financialRegistry?: FinancialRegistry; snapshots?: Snapshots };
export function generateCompleteBackup(base: FullBackup, ledger: Ledger, extras: { financialRegistry?: FinancialRegistry; snapshots?: Snapshots } = {}) {
  const backup: CompleteBackup = { ...base, ...extras, version: 2, ledger: ledgerSchema.parse(ledger) };
  const content = JSON.stringify(backup, null, 2);
  parseCurrent(JSON.parse(content));
  return { backup, content, filename: `equilibre-patrimoine-complet-v2-${base.exportedAt.replace(/[:.]/g, "-")}.json` };
}
export function readCompleteBackup(storage: Pick<Storage, "getItem">) {
  const old = readFullBackup(storage);
  const extras: { financialRegistry?: FinancialRegistry; snapshots?: Snapshots } = {};
  if (storage.getItem(REGISTRY_KEY) !== null) extras.financialRegistry = readRegistry(storage);
  const rawSnapshots = storage.getItem(SNAPSHOTS_KEY);
  if (rawSnapshots !== null) extras.snapshots = snapshotsSchema.parse(JSON.parse(rawSnapshots));
  return { ...generateCompleteBackup(old.backup, readLedger(storage), extras), warnings: old.warnings };
}
export type Restoration = { kind: "complete-v2"; backup: CompleteBackup } | { kind: "etf-v1"; backup: Backup };
/**
 * Règle explicite des sections que le format v2 n'écrit que si le navigateur d'origine les contenait :
 * absente du fichier, la section est restaurée absente. Elle n'est jamais complétée par les données actuelles.
 */
export const OPTIONAL_SECTION_RULES = [
  { field: "financialRegistry", label: "Gestion financière", key: REGISTRY_KEY, whenAbsent: "restaurée absente" },
  { field: "snapshots", label: "Instantanés quotidiens", key: SNAPSHOTS_KEY, whenAbsent: "restaurée absente" },
] as const;
/** Validation du format actuel, sans migration ni classement : sert aussi aux contrôles d'écriture ordinaires. */
function parseCurrent(b: unknown): { kind: "complete-v2"; backup: CompleteBackup } {
  const header = z.object({ format: z.string(), version: z.number() }).parse(b);
  if (header.format !== "equilibre-full-backup") throw new Error("Format non reconnu.");
  if (header.version !== 2 || !b || typeof b !== "object") throw new Error("Version non compatible.");
  const { ledger, financialRegistry, snapshots, ...base } = b as Record<string, unknown>;
  const checked = ledgerSchema.parse(ledger);
  const previous = parseFullBackup(JSON.stringify({ ...base, version: 1 }));
  const extras: { financialRegistry?: FinancialRegistry; snapshots?: Snapshots } = {};
  if (financialRegistry !== undefined) extras.financialRegistry = validateRegistry(financialRegistry, previous.portfolio, previous.wealth, true);
  const accounts = new Set([...previous.wealth.accounts.map(a => a.id), ...(extras.financialRegistry?.accounts.map(a => a.id) ?? [])]);
  if (checked.events.some(e => !accounts.has(e.accountId))) throw new Error("Grand livre : compte inconnu.");
  // Historical ISINs/instrument ids are independent and may refer to sold/deleted positions.
  if (snapshots !== undefined) extras.snapshots = snapshotsSchema.parse(snapshots);
  return { kind: "complete-v2", backup: { ...previous, ...extras, version: 2, ledger: checked } };
}
/**
 * Lecture d'un fichier à restaurer : migration en mémoire vers le format actuel, puis validation.
 * Tout refus est rangé dans sa famille (version plus récente, ancienne sans migration fiable, corrompue).
 */
export function parseRestoration(raw: string): Restoration {
  const migrated = migrateBackup(raw);
  // L'export ETF seul est un autre format, au périmètre explicite : il garde sa validation d'origine.
  if (migrated.legacyEtf) return { kind: "etf-v1", backup: parseBackup(raw) };
  try { return parseCurrent(JSON.parse(migrated.json)); }
  catch (cause) { throw classifyBackupError(cause); }
}
/** Une seule règle quelle que soit la provenance du fichier : l'état restauré est celui de la sauvegarde, sans reste des données actuelles. */
export function restoreBackup(storage: LocalStorageAccess, pending: Restoration, expected?: Record<string, string | null>) {
  // Revalidate at the write boundary, even when called without the file chooser.
  const checked = parseRestoration(JSON.stringify(pending.backup));
  const safety = readCompleteBackup(storage);
  const b = checked.backup;
  const values: Record<string, string | null> = { [PORTFOLIO_KEY]: JSON.stringify(b.portfolio), [SIMULATIONS_KEY]: JSON.stringify(b.simulations) };
  if (checked.kind === "etf-v1") {
    // Import ETF seul, périmètre explicite : les autres sections ne sont ni lues dans le fichier ni réécrites.
    validateRegistry(readRegistry(storage), b.portfolio, safety.backup.wealth, true);
  } else {
    values[WEALTH_KEY] = JSON.stringify(checked.backup.wealth); values[THEME_STORAGE_KEY] = checked.backup.theme;
    values[LEDGER_KEY] = JSON.stringify(checked.backup.ledger);
    for (const rule of OPTIONAL_SECTION_RULES) { const section = checked.backup[rule.field]; values[rule.key] = section === undefined ? null : JSON.stringify(section); }
  }
  atomicLocalWrite(storage, values, safety.content, expected, { restoration: true });
  return safety;
}
export function appendLedger(storage: LocalStorageAccess, ledger: Ledger, expected: Record<string, string | null>) {
  const safety = readCompleteBackup(storage);
  const next = ledgerSchema.parse(ledger);
  generateCompleteBackup({ ...safety.backup, version: 1 }, next, { ...(safety.backup.financialRegistry ? { financialRegistry: safety.backup.financialRegistry } : {}) });
  const keys = next.events.map(eventKey);
  const refs = next.events.flatMap(e => { const key = referenceKey(e); return key ? [key] : []; });
  if (new Set(keys).size !== keys.length || new Set(refs).size !== refs.length) throw new Error("Doublons dans le grand livre : enregistrement refusé.");
  const before = readLedger(storage);
  if (before.events.some(e => !next.events.some(n => JSON.stringify(n) === JSON.stringify(e)))) throw new Error("Import refusé : un événement existant serait modifié ou supprimé.");
  const known = instruments(safety.backup.portfolio, safety.backup.wealth, safety.backup.financialRegistry);
  const incoming = next.events.filter(e => !before.events.some(old => old.id === e.id));
  for (const e of incoming) assertIncoming(e, before.events, known, safety.backup.portfolio);
  if (incoming.some(e => e.type === "split" && e.isin === "US29082A1079") && splitCheck(next.events).issues.length) throw new Error("Split Embraer incohérent ou répété : écriture refusée.");
  atomicLocalWrite(storage, { [LEDGER_KEY]: JSON.stringify(next) }, safety.content, expected);
}
/** A tax is identified by its account, date, amount and the instrument it names (imports record a unit quantity, manual entry none): two instruments never collide. */
export function potentialDuplicate(e: LedgerEvent, others: LedgerEvent[]) {
  return others.find(old => old.id !== e.id && old.accountId === e.accountId && old.type === e.type && old.isin === e.isin && (e.isin || !old.instrumentId || !e.instrumentId || old.instrumentId === e.instrumentId) && old.operationDate === e.operationDate && (e.type === "tax" || old.quantity === e.quantity) && Math.abs(old.amount - e.amount) <= 0.02 && (old.timestamp === e.timestamp || old.timestamp === null || e.timestamp === null)) ?? null;
}
/** Shared write-boundary checks for imported and manual events. */
export function assertIncoming(e: LedgerEvent, others: LedgerEvent[], known: ReturnType<typeof instruments>, portfolio: Portfolio) {
  if ((e.type === "buy" || e.type === "sell") && !e.isin && (e.accountId === "pea" || e.accountId === "cto" || !known.some(k => k.accountId === e.accountId && k.id === e.instrumentId && !k.isin))) throw new Error("Affectation par montant : support du compte requis, hors PEA/CTO.");
  if (e.type === "interest" && (e.isin || e.accountId === "pea" || e.accountId === "cto" || !known.some(k => k.accountId === e.accountId && k.id === e.instrumentId && !k.isin))) throw new Error("Intérêts / revalorisation : support manuel du compte requis, hors PEA/CTO.");
  if (e.type === "withdrawal" && e.instrumentId && known.some(k => k.id === e.instrumentId && !k.isin)) throw new Error("Retrait externe : utilisez les liquidités du compte. Pour racheter un support, saisissez d’abord une vente vers ces liquidités.");
  if (e.accountId === "pea" && ["buy", "sell", "dividend", "split"].includes(e.type) && known.filter(k => k.accountId === "pea" && k.isin === e.isin && k.id === e.instrumentId).length !== 1) throw new Error("PEA : instrument absent du référentiel local ; écriture refusée.");
  if (existingEtf(e, portfolio)) throw new Error("Transaction ETF déjà présente dans ce navigateur : écriture refusée.");
  if (potentialDuplicate(e, others)) throw new Error("Doublon potentiel dans le grand livre local : écriture refusée.");
}
export { snapshot };