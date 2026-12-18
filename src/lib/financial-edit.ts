import { REGISTRY_KEY, readRegistry, registrySchema } from "./financial-registry";
import { assertWritesAllowed, writeItem } from "./storage-quota";

export interface FieldChange { field: string; label: string; before: unknown; after: unknown }

/** Financial fields that differ between two versions of a position (labels for the confirmation). */
export function financialChanges<T extends object>(before: T, after: T, labels: Partial<Record<keyof T & string, string>>): FieldChange[] {
  return (Object.keys(labels) as (keyof T & string)[])
    .filter(k => !Object.is(before[k], after[k]) && !(Number.isNaN(before[k]) && Number.isNaN(after[k])))
    .map(k => ({ field: k, label: labels[k] ?? k, before: before[k], after: after[k] }));
}

/** Append one dated line to the existing append-only registry journal; no ledger operation is created. */
export function journalPositionEdit(storage: Pick<Storage, "getItem" | "setItem">, itemId: string, name: string, changes: FieldChange[], at = new Date().toISOString()) {
  if (!changes.length) return;
  const r = readRegistry(storage);
  const pick = (side: "before" | "after") => Object.fromEntries([["name", name], ["source", "saisie manuelle de position"], ...changes.map(c => [c.field, c[side]])]);
  const next = registrySchema.parse({ ...r, journal: [...(r.journal ?? []), { id: `${at}:instrument:${itemId}:edit`, at, kind: "instrument", itemId, action: "modification", before: pick("before"), after: pick("after") }] });
  writeItem(storage, REGISTRY_KEY, JSON.stringify(next));
}

/**
 * Journal-first write with rollback: the journal line is written, then the position change;
 * if either step throws, both keys are restored to their exact previous raw content.
 */
export function atomicFinancialEdit(storage: Pick<Storage, "getItem" | "setItem" | "removeItem">, dataKey: string, writeJournal: () => void, applyChange: () => void) {
  assertWritesAllowed();
  const saved = [REGISTRY_KEY, dataKey].map(k => [k, storage.getItem(k)] as const);
  try { writeJournal(); applyChange(); }
  catch (e) {
    let restored = true;
    for (const [k, v] of saved) { if (storage.getItem(k) === v) continue; try { if (v === null) storage.removeItem(k); else storage.setItem(k, v); } catch { restored = false; } }
    const reason = e instanceof Error ? e.message : "erreur inconnue";
    throw new Error(restored ? `Modification annulée : la trace dans le journal n’a pas pu être garantie (${reason}). Aucune donnée n’a été changée.` : `Échec de l’enregistrement et du retour arrière (${reason}). Restaurez votre dernière sauvegarde complète.`);
  }
}
