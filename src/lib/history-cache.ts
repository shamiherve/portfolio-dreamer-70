import { z } from "zod";

/**
 * Persistent browser cache of public historical observations (Yahoo closes, ECB rates), IndexedDB only.
 * Never authoritative: no position, ledger, target or backup reads it; a lost cache is simply fetched again.
 */
export const HISTORY_CACHE_DB = "equilibre-history-cache";
export const HISTORY_CACHE_VERSION = 1;
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const stamp = z.string().datetime();
const currency = z.string().regex(/^[A-Z]{3}$/);
const provider = z.enum(["yahoo", "ecb"]);
const observationSchema = z.object({ seriesId: z.string().min(1).max(120), date: day, close: z.number().finite().positive(), currency, provider, retrievedAt: stamp, provisional: z.boolean() }).strict();
const seriesSchema = z.object({
  version: z.literal(HISTORY_CACHE_VERSION), id: z.string().min(1).max(120), kind: z.enum(["price", "fx"]),
  isin: z.string().nullable(), symbol: z.string().nullable(), exchange: z.string().nullable(), currency, provider,
  coveredFrom: day, coveredTo: day, checkedAt: stamp,
  splitEvents: z.array(z.object({ date: day, numerator: z.number().finite().positive(), denominator: z.number().finite().positive() }).strict()),
  stale: z.boolean(), invalidatedAt: stamp.nullable(), invalidReason: z.string().nullable(),
}).strict();
export type CachedObservation = z.infer<typeof observationSchema>;
export type CachedSeries = z.infer<typeof seriesSchema>;
export interface CachedHistory { series: CachedSeries; observations: CachedObservation[] }
/** `problems` lists, in plain words, what could not be read or kept; it never concerns financial data. */
export interface HistoryStore { read(id: string): Promise<CachedHistory | null>; write(entry: CachedHistory): Promise<void>; problems(): string[] }

/** Controls a stored entry: an unreadable series is ignored, and unreadable rows mark it stale so it is reloaded, never patched. */
export function checkCached(id: string, series: unknown, rows: readonly unknown[]): CachedHistory | null {
  const s = seriesSchema.safeParse(series);
  if (!s.success || s.data.id !== id) return null;
  const byDate = new Map<string, CachedObservation>(); let rejected = false;
  for (const row of rows) {
    const o = observationSchema.safeParse(row);
    if (o.success && o.data.seriesId === id && o.data.currency === s.data.currency && o.data.provider === s.data.provider) byDate.set(o.data.date, o.data); else rejected = true;
  }
  return { series: rejected ? { ...s.data, stale: true, invalidReason: s.data.invalidReason ?? "Observations enregistrées illisibles : historique à recharger." } : s.data, observations: [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date)) };
}

export function memoryHistoryStore(): HistoryStore {
  const entries = new Map<string, CachedHistory>();
  return {
    read: async id => { const e = entries.get(id); return e ? structuredClone(e) : null; },
    write: async entry => { entries.set(entry.series.id, structuredClone(entry)); },
    problems: () => [],
  };
}

const done = <T>(r: IDBRequest<T>) => new Promise<T>((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error ?? new Error("IndexedDB")); });
function open(factory: IDBFactory) {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const r = factory.open(HISTORY_CACHE_DB, HISTORY_CACHE_VERSION);
    r.onupgradeneeded = () => {
      const db = r.result;
      if (!db.objectStoreNames.contains("series")) db.createObjectStore("series", { keyPath: "id" });
      // Yahoo closes and ECB rates live in separate stores.
      for (const name of ["prices", "rates"]) if (!db.objectStoreNames.contains(name)) db.createObjectStore(name, { keyPath: ["seriesId", "date"] });
    };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error ?? new Error("IndexedDB"));
    r.onblocked = () => reject(new Error("IndexedDB bloquée"));
  });
}
const rowsOf = (id: string) => IDBKeyRange.bound([id, ""], [id, "\uffff"]);
const rowStore = (id: string) => id.startsWith("fx|") ? "rates" : "prices";
const UNAVAILABLE = "Conservation locale des cours indisponible dans ce navigateur : ils restent utilisables tant que la page est ouverte et seront redemandés à la prochaine ouverture. Vos données financières ne sont pas concernées.";
const QUOTA = "Espace de stockage du navigateur insuffisant pour conserver les cours historiques : ils restent utilisables tant que la page est ouverte. Vos données financières ne sont pas concernées.";

/** IndexedDB store. Any read/write failure falls back to this session's memory copy: the curve keeps working, nothing else is touched. */
export function indexedDbHistoryStore(factory: IDBFactory | undefined = (globalThis as { indexedDB?: IDBFactory }).indexedDB): HistoryStore {
  const session = memoryHistoryStore(); const problems = new Set<string>();
  if (!factory) return { ...session, problems: () => [UNAVAILABLE] };
  const failed = (e: unknown) => { problems.add(e instanceof Error && e.name === "QuotaExceededError" ? QUOTA : UNAVAILABLE); };
  return {
    problems: () => [...problems],
    async read(id) {
      try {
        const db = await open(factory);
        try {
          const tx = db.transaction(["series", rowStore(id)], "readonly");
          const [series, rows] = await Promise.all([done(tx.objectStore("series").get(id)), done(tx.objectStore(rowStore(id)).getAll(rowsOf(id)))]);
          const checked = checkCached(id, series, rows as unknown[]);
          if (!checked && series !== undefined) problems.add(`Historique enregistré illisible (${id.split("|")[1] ?? id}) : ignoré et redemandé au fournisseur.`);
          return checked ?? await session.read(id);
        } finally { db.close(); }
      } catch (e) { failed(e); return session.read(id); }
    },
    async write(entry) {
      // Validate first: an invalid entry is never stored anywhere.
      const checked = checkCached(entry.series.id, entry.series, entry.observations);
      if (!checked || checked.observations.length !== entry.observations.length) throw new Error("Historique à enregistrer invalide.");
      await session.write(checked);
      try {
        const db = await open(factory);
        try {
          // One transaction: either the whole series is replaced or nothing changes.
          const tx = db.transaction(["series", rowStore(checked.series.id)], "readwrite");
          const finished = new Promise<void>((resolve, reject) => { tx.oncomplete = () => resolve(); tx.onerror = tx.onabort = () => reject(tx.error ?? new Error("IndexedDB")); });
          const rows = tx.objectStore(rowStore(checked.series.id));
          rows.delete(rowsOf(checked.series.id));
          for (const o of checked.observations) rows.put(o);
          tx.objectStore("series").put(checked.series);
          await finished;
        } finally { db.close(); }
      } catch (e) { failed(e); /* the session copy remains valid */ }
    },
  };
}
