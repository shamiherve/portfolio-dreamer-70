import { afterEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { atomicLocalWrite, DATA_KEYS, SAFETY_KEY, snapshot } from "./local-transaction";
import { parseRestoration, restoreBackup } from "./backup-restoration";
import { QUOTA_MESSAGE, StorageQuotaError, assertWritesAllowed, isQuotaError, setWriteBlock, writeItem } from "./storage-quota";
import { LOCAL_LIMIT_CHARS, STORAGE_CHOICE_KEY, WRITE_BLOCK_MESSAGE, assessEstimate, decideGate, localPresence, localUsage, readPersistence, readStorageChoice, recordStorageChoice, remoteVerdict, requestPersistence } from "./storage-health";
import type { RemoteBackupFile, RemoteBackupList } from "./remote-backups";

const PORTFOLIO = "equilibre.portfolio.v1", WEALTH = "equilibre.wealth.v1", LEDGER = "equilibre.ledger.v1";
function memory(initial: Record<string, string> = {}, limit = Infinity) {
  const entries = new Map(Object.entries(initial));
  const size = () => [...entries].reduce((n, [k, v]) => n + k.length + v.length, 0);
  const storage = {
    get length() { return entries.size; },
    key: (i: number) => [...entries.keys()][i] ?? null,
    getItem: (k: string) => entries.get(k) ?? null,
    removeItem: (k: string) => { entries.delete(k); },
    setItem: (k: string, v: string) => {
      if (size() - (entries.get(k)?.length ?? -k.length) + v.length > limit) throw Object.assign(new Error("full"), { name: "QuotaExceededError" });
      entries.set(k, v);
    },
  };
  return { storage, entries };
}
const file = (path: string, kind: RemoteBackupFile["kind"], origin: RemoteBackupFile["origin"]) => ({ path, kind, origin }) as RemoteBackupFile;
const listing = (files: RemoteBackupFile[], truncated = false): RemoteBackupList => ({ ok: true, repository: "x/y", checkedAt: "2026-12-18T10:00:00.000Z", treeSha: null, empty: files.length === 0, total: files.length, files, latestComplete: null, truncated }) as RemoteBackupList;
const fixture = readFileSync(new URL("./__fixtures__/equilibre-v2-complet-fictif.json", import.meta.url), "utf8");

afterEach(() => setWriteBlock(null));

describe("présence des données patrimoniales locales", () => {
  it("distingue un stockage vide, incomplet et présent", () => {
    expect(localPresence(memory().storage)).toEqual({ state: "vide" });
    expect(localPresence(memory({ [PORTFOLIO]: "{}" }).storage)).toEqual({ state: "incomplet", missing: ["Patrimoine", "Grand livre"] });
    expect(localPresence(memory({ [PORTFOLIO]: "{}", [WEALTH]: "{}", [LEDGER]: "{}" }).storage)).toEqual({ state: "present" });
  });
  it("ne prend pas un thème, un réglage ou un cache pour des données patrimoniales", () => {
    expect(localPresence(memory({ "equilibre.theme.v1": "dark", "equilibre.auto-backup.v1": "{}", "equilibre.benchmarks.v1": "{}" }).storage)).toEqual({ state: "vide" });
  });
});

describe("sauvegardes établies par la liste du dépôt", () => {
  it("ne compte ni les fichiers d'essai ni les fichiers inattendus", () => {
    expect(remoteVerdict(listing([file("backups/a.enc", "essai", "manuelle"), file("notes.txt", "inattendu", null)]))).toEqual({ state: "aucune" });
    expect(remoteVerdict(listing([file("backups/a.enc", "complete", "manuelle"), file("backups/auto/b.enc", "chiffree", "automatique")]))).toEqual({ state: "existent", count: 2, latest: null });
  });
  it("reste inconnue quand l'accès est fermé ou la liste tronquée, jamais « aucune »", () => {
    expect(remoteVerdict({ ok: false, kind: "acces", message: "Accès au coffre fermé.", checkedAt: "x" } as RemoteBackupList)).toEqual({ state: "inconnue", reason: "Accès au coffre fermé." });
    expect(remoteVerdict(listing([], true)).state).toBe("inconnue");
  });
});

describe("blocage tant qu'aucun choix n'est fait", () => {
  const vide = { state: "vide" } as const, existent = { state: "existent", count: 3, latest: null } as const;
  it("première utilisation sans sauvegarde : comportement normal", () => {
    expect(decideGate(vide, null, { state: "aucune" })).toEqual({ blocked: false, notice: null });
  });
  it("stockage vide ou incomplet avec sauvegardes : avertissement et blocage", () => {
    expect(decideGate(vide, null, existent)).toEqual({ blocked: true, notice: "sauvegardes" });
    expect(decideGate({ state: "incomplet", missing: ["Grand livre"] }, null, existent)).toEqual({ blocked: true, notice: "sauvegardes" });
  });
  it("bloque pendant la vérification et quand elle est impossible", () => {
    expect(decideGate(vide, null, { state: "verification" })).toEqual({ blocked: true, notice: null });
    expect(decideGate(vide, null, { state: "inconnue", reason: "x" })).toEqual({ blocked: true, notice: "inconnue" });
  });
  it("des données présentes ne sont jamais bloquées, même si des sauvegardes existent", () => {
    expect(decideGate({ state: "present" }, null, existent).blocked).toBe(false);
  });
  it("le choix de repartir de zéro lève le blocage sans créer ni effacer de donnée", () => {
    const { storage, entries } = memory({ "equilibre.theme.v1": "dark" });
    const choice = recordStorageChoice(storage, vide, "2026-12-18T10:00:00.000Z");
    expect(choice.choice).toBe("nouveau");
    expect([...entries.keys()].sort()).toEqual(["equilibre.storage-choice.v1", "equilibre.theme.v1"]);
    expect(decideGate(vide, readStorageChoice(storage), existent)).toEqual({ blocked: false, notice: null });
  });
  it("continuer avec un stockage incomplet laisse les données présentes strictement identiques", () => {
    const { storage } = memory({ [PORTFOLIO]: "{\"a\":1}" });
    const before = snapshot(storage);
    expect(recordStorageChoice(storage, { state: "incomplet", missing: ["Patrimoine"] }, "2026-12-18T10:00:00.000Z").choice).toBe("continuer");
    expect(snapshot(storage)).toEqual(before);
    expect((DATA_KEYS as readonly string[]).includes(STORAGE_CHOICE_KEY)).toBe(false);
  });
  it("un choix illisible n'est pas pris pour un choix", () => {
    expect(readStorageChoice(memory({ [STORAGE_CHOICE_KEY]: "{\"choice\":\"oui\"}" }).storage)).toBeNull();
    expect(readStorageChoice(memory({ [STORAGE_CHOICE_KEY]: "pas du json" }).storage)).toBeNull();
  });
  it("le verrou refuse une écriture ordinaire mais laisse passer la restauration", () => {
    const { storage } = memory();
    setWriteBlock(WRITE_BLOCK_MESSAGE);
    expect(() => assertWritesAllowed()).toThrow(WRITE_BLOCK_MESSAGE);
    expect(() => atomicLocalWrite(storage, { [PORTFOLIO]: "{}" }, "copie")).toThrow(WRITE_BLOCK_MESSAGE);
    expect(storage.getItem(PORTFOLIO)).toBeNull();
    expect(storage.getItem(SAFETY_KEY)).toBeNull();
    restoreBackup(storage, parseRestoration(fixture));
    expect(localPresence(storage)).toEqual({ state: "present" });
  });
});

describe("conservation durable", () => {
  it("rapporte l'accord, le refus et l'absence de la fonction sans jamais lever d'erreur", async () => {
    expect(await requestPersistence({ persist: async () => true })).toBe("accordee");
    expect(await requestPersistence({ persist: async () => false })).toBe("refusee");
    expect(await requestPersistence({ persist: async () => { throw new Error("x"); } })).toBe("indisponible");
    expect(await requestPersistence(undefined)).toBe("indisponible");
    expect(await readPersistence({ persisted: async () => false })).toBe("refusee");
    expect(await readPersistence({})).toBe("indisponible");
  });
});

describe("espace de stockage", () => {
  it("signale un espace faible et reste muet quand le navigateur ne fournit rien", () => {
    expect(assessEstimate({ usage: 1_000_000, quota: 2_000_000_000 })).toMatchObject({ remaining: 1_999_000_000, low: false });
    expect(assessEstimate({ usage: 95, quota: 100 }).low).toBe(true);
    expect(assessEstimate({ usage: 1_000_000_000, quota: 1_020_000_000 }).low).toBe(true);
    expect(assessEstimate(null)).toEqual({ usage: null, quota: null, remaining: null, low: false });
    expect(assessEstimate({ usage: 10 })).toMatchObject({ quota: null, low: false });
  });
  it("mesure seulement les rubriques d'Équilibre et ne modifie rien", () => {
    const { storage, entries } = memory({ [PORTFOLIO]: "x".repeat(100), autre: "y".repeat(1000) });
    const before = new Map(entries);
    expect(localUsage(storage)).toMatchObject({ chars: PORTFOLIO.length + 100, keys: 1, low: false });
    expect(entries).toEqual(before);
    expect(localUsage(memory({ [PORTFOLIO]: "x".repeat(LOCAL_LIMIT_CHARS * 0.8) }).storage).low).toBe(true);
  });
});

describe("erreur d'espace à l'écriture", () => {
  it("reconnaît le refus d'espace des différents navigateurs et rien d'autre", () => {
    expect(isQuotaError(Object.assign(new Error("x"), { name: "QuotaExceededError" }))).toBe(true);
    expect(isQuotaError(Object.assign(new Error("x"), { name: "NS_ERROR_DOM_QUOTA_REACHED", code: 1014 }))).toBe(true);
    expect(isQuotaError({ code: 22 })).toBe(true);
    expect(isQuotaError(new Error("autre"))).toBe(false);
    expect(isQuotaError(null)).toBe(false);
  });
  it("donne un message compréhensible et conserve l'ancienne valeur", () => {
    const { storage } = memory({ [PORTFOLIO]: "ancien" }, 60);
    expect(() => writeItem(storage, PORTFOLIO, "x".repeat(500))).toThrow(StorageQuotaError);
    expect(() => writeItem(storage, PORTFOLIO, "x".repeat(500))).toThrow(QUOTA_MESSAGE);
    expect(storage.getItem(PORTFOLIO)).toBe("ancien");
    const failing = { setItem: () => { throw new Error("autre panne"); } };
    expect(() => writeItem(failing, "k", "v")).toThrow("autre panne");
  });
  it("écriture protégée : retour intégral, message d'espace, aucune donnée existante effacée", () => {
    const initial = { [PORTFOLIO]: "p".repeat(200), [WEALTH]: "w".repeat(200), [LEDGER]: "l".repeat(200) };
    // Assez de place pour la copie de sécurité et le journal, pas pour la nouvelle valeur.
    const { storage } = memory(initial, 2600);
    const before = snapshot(storage);
    expect(() => atomicLocalWrite(storage, { [WEALTH]: "n".repeat(2000) }, "copie de sécurité")).toThrow(/Espace de stockage du navigateur insuffisant.*aucune donnée n’a été effacée/);
    expect(snapshot(storage)).toEqual(before);
    expect(storage.getItem("equilibre.restore-journal.v1")).toBeNull();
    expect(storage.getItem(SAFETY_KEY)).toBe("copie de sécurité");
  });
  it("copie de sécurité impossible faute d'espace : rien n'est écrit", () => {
    const initial = { [PORTFOLIO]: "p".repeat(200) };
    const { storage } = memory(initial, 250);
    const before = snapshot(storage);
    expect(() => atomicLocalWrite(storage, { [PORTFOLIO]: "n" }, "c".repeat(500))).toThrow(QUOTA_MESSAGE);
    expect(snapshot(storage)).toEqual(before);
  });
});
