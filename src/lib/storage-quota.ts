/**
 * Erreurs d'espace et verrou d'écriture du navigateur. Aucun import : ce module sert aux écritures les plus basses.
 * Rien ici ne supprime ni ne remplace une donnée pour faire passer une écriture.
 */
export const QUOTA_MESSAGE = "Espace de stockage du navigateur insuffisant : l’enregistrement n’a pas pu être effectué. Les données déjà enregistrées sont conservées telles quelles ; rien n’a été effacé pour libérer de la place.";

export class StorageQuotaError extends Error {
  constructor() { super(QUOTA_MESSAGE); this.name = "StorageQuotaError"; }
}

/** Reconnaît le refus d'écriture faute d'espace, quel que soit le navigateur. */
export function isQuotaError(error: unknown): boolean {
  if (error instanceof StorageQuotaError) return true;
  if (typeof error !== "object" || error === null) return false;
  const { name, code } = error as { name?: unknown; code?: unknown };
  return name === "QuotaExceededError" || name === "NS_ERROR_DOM_QUOTA_REACHED" || code === 22 || code === 1014;
}

/** Écrit une valeur ; un refus faute d'espace devient un message compréhensible, toute autre erreur est transmise telle quelle. */
export function writeItem(storage: Pick<Storage, "setItem">, key: string, value: string) {
  try { storage.setItem(key, value); }
  catch (error) { if (isQuotaError(error)) throw new StorageQuotaError(); throw error; }
}

// Verrou posé par le navigateur seulement (storage-guard.tsx) : jamais actif côté serveur ni dans les essais qui ne le posent pas.
let block: string | null = null;
export function setWriteBlock(reason: string | null) { block = reason; }
export function writeBlock() { return block; }
/** Refuse une écriture patrimoniale tant que l'utilisateur n'a pas choisi entre restaurer et repartir de zéro. */
export function assertWritesAllowed() { if (block !== null) throw new Error(block); }
