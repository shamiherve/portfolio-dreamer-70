import { REGISTRY_KEY, readRegistry, registrySchema } from "./financial-registry";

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
  storage.setItem(REGISTRY_KEY, JSON.stringify(next));
}
