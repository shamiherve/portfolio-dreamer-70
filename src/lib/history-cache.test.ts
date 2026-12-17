import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it } from "vitest";
import { HISTORY_CACHE_DB, HISTORY_CACHE_VERSION, checkCached, indexedDbHistoryStore, type CachedHistory } from "./history-cache";

const AT = "2026-12-17T10:00:00.000Z";
const entry = (id: string, kind: "price" | "fx", n = 3): CachedHistory => ({
  series: { version: 1, id, kind, isin: kind === "price" ? "US29082A1079" : null, symbol: kind === "price" ? "EMBJ" : null, exchange: null, currency: "USD", provider: kind === "price" ? "yahoo" : "ecb", coveredFrom: "2026-12-01", coveredTo: "2026-12-17", checkedAt: AT, splitEvents: [], stale: false, invalidatedAt: null, invalidReason: null },
  observations: Array.from({ length: n }, (_, i) => ({ seriesId: id, date: `2026-12-0${i + 1}`, close: 10 + i, currency: "USD", provider: kind === "price" ? "yahoo" as const : "ecb" as const, retrievedAt: AT, provisional: false })),
});
const raw = (factory: IDBFactory) => new Promise<IDBDatabase>((resolve, reject) => { const r = factory.open(HISTORY_CACHE_DB); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
const settle = (tx: IDBTransaction) => new Promise<void>(resolve => { tx.oncomplete = () => resolve(); });

describe("conservation locale IndexedDB", () => {
  it("conserve les observations entre deux ouvertures, cours et taux dans des emplacements séparés et versionnés", async () => {
    const factory = new IDBFactory();
    const first = indexedDbHistoryStore(factory);
    await first.write(entry("px|US29082A1079|EMBJ|USD", "price")); await first.write(entry("fx|USD", "fx", 2));
    const reopened = indexedDbHistoryStore(factory); // a new store = the application opened again
    expect(await reopened.read("px|US29082A1079|EMBJ|USD")).toEqual(entry("px|US29082A1079|EMBJ|USD", "price"));
    expect((await reopened.read("fx|USD"))!.observations).toHaveLength(2);
    expect(await reopened.read("px|absent")).toBeNull(); expect(reopened.problems()).toEqual([]);
    const db = await raw(factory);
    expect(db.version).toBe(HISTORY_CACHE_VERSION); expect([...db.objectStoreNames].sort()).toEqual(["prices", "rates", "series"]);
    const tx = db.transaction(["prices", "rates"], "readonly"); const counts: number[] = [];
    for (const name of ["prices", "rates"]) tx.objectStore(name).count().onsuccess = e => counts.push((e.target as IDBRequest<number>).result);
    await settle(tx); db.close();
    expect(counts).toEqual([3, 2]);
  });
  it("une écriture remplace la série d'un seul instrument, sans doublon ni effet sur les autres", async () => {
    const factory = new IDBFactory(); const store = indexedDbHistoryStore(factory);
    await store.write(entry("px|A|A|USD", "price", 3)); await store.write(entry("px|B|B|USD", "price", 3));
    await store.write(entry("px|A|A|USD", "price", 2));
    expect((await store.read("px|A|A|USD"))!.observations).toHaveLength(2);
    expect((await store.read("px|B|B|USD"))!.observations).toHaveLength(3);
  });
  it("refuse d'enregistrer une observation invalide", async () => {
    const store = indexedDbHistoryStore(new IDBFactory()); const bad = entry("px|A|A|USD", "price");
    bad.observations[0]!.close = -1;
    await expect(store.write(bad)).rejects.toThrow("invalide");
    expect(await store.read("px|A|A|USD")).toBeNull();
  });
  it("lignes corrompues : les observations valides sont gardées et la série est marquée à recharger", async () => {
    const factory = new IDBFactory(); const store = indexedDbHistoryStore(factory); const id = "px|A|A|USD";
    await store.write(entry(id, "price"));
    const db = await raw(factory); const tx = db.transaction("prices", "readwrite");
    tx.objectStore("prices").put({ seriesId: id, date: "2026-12-02", close: "abc" }); await settle(tx); db.close();
    const read = await indexedDbHistoryStore(factory).read(id);
    expect(read!.observations.map(o => o.date)).toEqual(["2026-12-01", "2026-12-03"]);
    expect(read!.series.stale).toBe(true); expect(read!.series.invalidReason).toContain("illisibles");
  });
  it("série illisible ou d'une autre version : ignorée et signalée, jamais interprétée", async () => {
    const factory = new IDBFactory(); const id = "px|A|A|USD";
    await indexedDbHistoryStore(factory).write(entry(id, "price"));
    const db = await raw(factory); const tx = db.transaction("series", "readwrite");
    tx.objectStore("series").put({ ...entry(id, "price").series, version: 99 }); await settle(tx); db.close();
    const store = indexedDbHistoryStore(factory);
    expect(await store.read(id)).toBeNull(); expect(store.problems().join()).toContain("illisible");
    expect(checkCached(id, { nope: true }, [])).toBeNull();
  });
  it("stockage indisponible ou quota dépassé : aucune exception, données gardées pour la session et problème signalé", async () => {
    const quota = { open: () => { throw new DOMException("full", "QuotaExceededError"); } } as unknown as IDBFactory;
    const store = indexedDbHistoryStore(quota); const id = "px|A|A|USD";
    await store.write(entry(id, "price"));
    expect((await store.read(id))!.observations).toHaveLength(3);
    expect(store.problems().join()).toContain("Espace de stockage du navigateur insuffisant");
    expect(store.problems().join()).toContain("données financières ne sont pas concernées");
    const none = indexedDbHistoryStore(undefined as unknown as IDBFactory);
    await none.write(entry(id, "price")); expect(await none.read(id)).not.toBeNull();
  });
});
