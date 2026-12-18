import { describe, expect, it, vi } from "vitest";
import { initialPortfolio, PORTFOLIO_KEY } from "./portfolio";
import { initialWealth, WEALTH_KEY } from "./wealth";
import { emptyLedger, eventSchema, LEDGER_KEY } from "./ledger";
import { readCompleteBackup } from "./backup-restoration";
import { generateFullBackup } from "./full-backup";
import { encryptCompleteBackup } from "./encrypted-backup";
import { testableBackupName, testableBackupPathSchema, type EncryptedDownloadResult } from "./remote-backups";
import { runRemoteRestorationTest } from "./remote-restoration-test";

// Données exclusivement fictives ; les deux chemins sont ceux des fichiers réellement présents dans la liste.
const COMPLETE = "backups/equilibre-v2-2026-12-14-15-35-27.json.enc";
const ESSAI = "backups/equilibre-v2-2026-12-14-15-29-28.json.enc";
const PHRASE = "phrase-fictive-de-test";
const at = "2026-11-24T12:00:00.000Z";
const deposit = (id: string, amount: number) => eventSchema.parse({ id, accountId: "pea", type: "deposit", operationDate: "2026-01-05", settlementDate: "2026-01-05", timestamp: null, isin: null, instrumentId: null, instrumentName: "", quantity: null, executionPrice: null, amount, fees: 0, taxes: 0, withholding: 0, currency: "EUR", fxRate: 1, splitRatio: null, transferId: null, source: { broker: "fortuneo", file: "essai-fictif.csv", sheet: "CSV", row: 2, reference: id, importedAt: at } });

function entries(extraEvent = false): Record<string, string> {
  const portfolio = initialPortfolio();
  portfolio.positions = portfolio.positions.map(p => ({ ...p, quantity: 3, price: 25, priceDate: "2026-11-23" }));
  const ledger = emptyLedger(); ledger.events.push(deposit("depot-fictif", 1000));
  if (extraEvent) ledger.events.push(deposit("depot-fictif-2", 250));
  return { [PORTFOLIO_KEY]: JSON.stringify(portfolio), [WEALTH_KEY]: JSON.stringify(initialWealth()), [LEDGER_KEY]: JSON.stringify(ledger) };
}
/** Stockage en lecture seule : toute tentative d'écriture ferait échouer l'essai. */
function store(values: Record<string, string>) {
  const map = new Map(Object.entries(values));
  const writes = vi.fn(() => { throw new Error("écriture interdite"); });
  const storage = { get length() { return map.size; }, key: (i: number) => [...map.keys()][i] ?? null, getItem: (k: string) => map.get(k) ?? null, setItem: writes, removeItem: writes, clear: writes };
  return { storage, writes, dump: () => JSON.stringify([...map.entries()]) };
}
const plain = (values: Record<string, string>) => readCompleteBackup({ getItem: k => values[k] ?? null }).content;
const served = (path: string, content: string): EncryptedDownloadResult => ({ ok: true, path, filename: path.slice("backups/".length), content, size: content.length, sha256: "empreinte-fictive", downloadedAt: at });
const github = (files: Record<string, string>) => vi.fn(async ({ data }: { data: { path: string } }): Promise<EncryptedDownloadResult> => {
  const content = files[data.path];
  return content === undefined ? { ok: false, message: `Fichier absent du dépôt privé : ${data.path} (GitHub 404)`, downloadedAt: at } : served(data.path, content);
});

describe("test isolé d'une sauvegarde choisie dans la liste distante", () => {
  it("1. fichier complet connu : téléchargé par son chemin exact, déchiffré, validé v2, simulé, comparé — rien n'est écrit", async () => {
    const local = store(entries());
    const before = local.dump();
    const download = github({ [COMPLETE]: (await encryptCompleteBackup(plain(entries()), PHRASE)).content });
    const result = await runRemoteRestorationTest({ path: COMPLETE, passphrase: PHRASE, download, storage: local.storage });
    expect(download).toHaveBeenCalledTimes(1);
    expect(download).toHaveBeenCalledWith({ data: { path: COMPLETE } });
    expect(JSON.stringify(download.mock.calls)).not.toContain(PHRASE);
    expect(result).toMatchObject({ path: COMPLETE, filename: "equilibre-v2-2026-12-14-15-35-27.json.enc", events: 1, localUnchanged: true });
    expect(result.sections).toContain("Grand livre");
    if (!result.comparison.available) throw new Error("comparaison attendue");
    expect(result.comparison.sections.every(s => s.identical)).toBe(true);
    expect(result.comparison.counts.find(c => c.label === "Événements du grand livre")).toEqual({ label: "Événements du grand livre", backup: 1, current: 1 });
    expect(local.dump()).toBe(before);
    expect(local.writes).not.toHaveBeenCalled();
  });

  it("2. la comparaison signale ce qui diffère des données actuelles, sans les modifier", async () => {
    const local = store(entries(true));
    const before = local.dump();
    const download = github({ [COMPLETE]: (await encryptCompleteBackup(plain(entries()), PHRASE)).content });
    const result = await runRemoteRestorationTest({ path: COMPLETE, passphrase: PHRASE, download, storage: local.storage });
    if (!result.comparison.available) throw new Error("comparaison attendue");
    expect(result.comparison.sections.find(s => s.label === "Grand livre")?.identical).toBe(false);
    expect(result.comparison.sections.find(s => s.label === "Portefeuille ETF")?.identical).toBe(true);
    expect(result.comparison.counts.find(c => c.label === "Événements du grand livre")).toMatchObject({ backup: 1, current: 2 });
    expect(local.dump()).toBe(before);
    expect(local.writes).not.toHaveBeenCalled();
  });

  it("3. fichier d'essai : admissible par son nom, mais jamais tenu pour valide — son contenu décide", async () => {
    expect(testableBackupName(ESSAI)).toBe("equilibre-v2-2026-12-14-15-29-28.json.enc");
    const local = store(entries());
    const before = local.dump();
    // Enveloppe authentique dont le contenu n'est pas une sauvegarde complète.
    const horsFormat = github({ [ESSAI]: (await encryptCompleteBackup(JSON.stringify({ essai: true }), PHRASE)).content });
    await expect(runRemoteRestorationTest({ path: ESSAI, passphrase: PHRASE, download: horsFormat, storage: local.storage })).rejects.toThrow();
    // Enveloppe authentique d'un ancien format v1 : refusée par le contrôle existant.
    const v1 = generateFullBackup({ portfolio: initialPortfolio(), wealth: initialWealth(), simulations: [], theme: null }).content;
    const ancien = github({ [ESSAI]: (await encryptCompleteBackup(v1, PHRASE)).content });
    await expect(runRemoteRestorationTest({ path: ESSAI, passphrase: PHRASE, download: ancien, storage: local.storage })).rejects.toThrow("sans migration fiable");
    // Contenu qui n'est pas une enveloppe chiffrée.
    const clair = github({ [ESSAI]: JSON.stringify({ test: "connexion" }) });
    await expect(runRemoteRestorationTest({ path: ESSAI, passphrase: PHRASE, download: clair, storage: local.storage })).rejects.toThrow();
    // Un essai qui contient une vraie sauvegarde v2 fictive passe, avec des données actuelles différentes signalées.
    const autre = entries(true);
    const valide = github({ [ESSAI]: (await encryptCompleteBackup(plain(autre), PHRASE)).content });
    const result = await runRemoteRestorationTest({ path: ESSAI, passphrase: PHRASE, download: valide, storage: local.storage });
    expect(result.events).toBe(2);
    expect(local.dump()).toBe(before);
    expect(local.writes).not.toHaveBeenCalled();
  });

  it("4. fichier absent du dépôt : message explicite, aucune donnée touchée", async () => {
    const local = store(entries());
    const before = local.dump();
    const download = github({});
    const absent = "backups/equilibre-v2-2026-12-16-10-00-00.json.enc";
    await expect(runRemoteRestorationTest({ path: absent, passphrase: PHRASE, download, storage: local.storage })).rejects.toThrow(`Fichier absent du dépôt privé : ${absent}`);
    expect(download).toHaveBeenCalledTimes(1);
    expect(local.dump()).toBe(before);
    expect(local.writes).not.toHaveBeenCalled();
  });

  it.each([
    "equilibre-v2-2026-12-14-15-35-27.json.enc",
    "/backups/equilibre-v2-2026-12-14-15-35-27.json.enc",
    "tests/equilibre-v2-2026-12-14-15-35-27.json.enc",
    "backups/archives/equilibre-v2-2026-12-14-15-35-27.json.enc",
    "backups/../backups/equilibre-v2-2026-12-14-15-35-27.json.enc",
    "backups/equilibre-v2-2026-12-14-15-35-27.json",
    "backups/equilibre-v2-2026-12-14-15-35-27.json.enc ",
    "backups/equilibre-v2-2026-12-14-15-35-27.json.enc?ref=autre",
    "backups/Equilibre-v2-2026-12-14-15-35-27.json.enc",
    "backups/equilibre-v1-2026-12-14-15-35-27.json.enc",
    "backups/equilibre-v2-2026-13-14-15-35-27.json.enc",
    "backups/equilibre-v2-2026-02-30-15-35-27.json.enc",
    "backups/equilibre-v2-2026-12-14-25-35-27.json.enc",
    "backups/equilibre-v2-2026-12-14.json.enc",
    "backups/connection-test.json",
    "https://api.github.com/repos/autre/depot/contents/backups/equilibre-v2-2026-12-14-15-35-27.json.enc",
    "",
  ])("5. nom ou emplacement invalide refusé avant tout téléchargement (%s)", async path => {
    const local = store(entries());
    const download = github({});
    expect(testableBackupName(path)).toBeNull();
    // Même règle côté serveur : la demande est rejetée à la validation de l'entrée.
    expect(testableBackupPathSchema.safeParse(path).success).toBe(false);
    await expect(runRemoteRestorationTest({ path, passphrase: PHRASE, download, storage: local.storage })).rejects.toThrow("non admissible");
    expect(download).not.toHaveBeenCalled();
    expect(local.writes).not.toHaveBeenCalled();
  });

  it("5 bis. le serveur accepte les deux fichiers de la liste et refuse tout champ supplémentaire implicite", () => {
    expect(testableBackupPathSchema.safeParse(COMPLETE).success).toBe(true);
    expect(testableBackupPathSchema.safeParse(ESSAI).success).toBe(true);
    expect(testableBackupPathSchema.safeParse(42).success).toBe(false);
  });

  it("6. échec de déchiffrement : mauvaise phrase secrète ou fichier altéré, aucune donnée touchée", async () => {
    const local = store(entries());
    const before = local.dump();
    const { content, envelope } = await encryptCompleteBackup(plain(entries()), PHRASE);
    const download = github({ [COMPLETE]: content });
    await expect(runRemoteRestorationTest({ path: COMPLETE, passphrase: "une-autre-phrase-secrete", download, storage: local.storage })).rejects.toThrow("Phrase secrète incorrecte ou sauvegarde chiffrée altérée");
    const flipped = envelope.ciphertext.slice(0, -4) + (envelope.ciphertext.slice(-4, -3) === "A" ? "B" : "A") + envelope.ciphertext.slice(-3);
    const altere = github({ [COMPLETE]: JSON.stringify({ ...envelope, ciphertext: flipped }) });
    await expect(runRemoteRestorationTest({ path: COMPLETE, passphrase: PHRASE, download: altere, storage: local.storage })).rejects.toThrow("Phrase secrète incorrecte ou sauvegarde chiffrée altérée");
    expect(local.dump()).toBe(before);
    expect(local.writes).not.toHaveBeenCalled();
  });

  it("7. un fichier reçu sous un autre chemin que celui demandé est refusé", async () => {
    const local = store(entries());
    const content = (await encryptCompleteBackup(plain(entries()), PHRASE)).content;
    const download = vi.fn(async () => served(ESSAI, content));
    await expect(runRemoteRestorationTest({ path: COMPLETE, passphrase: PHRASE, download, storage: local.storage })).rejects.toThrow("pas celui qui a été demandé");
  });

  it("8. navigateur sans données : le test aboutit, la comparaison est annoncée indisponible plutôt qu'inventée", async () => {
    const local = store({});
    const download = github({ [COMPLETE]: (await encryptCompleteBackup(plain(entries()), PHRASE)).content });
    const result = await runRemoteRestorationTest({ path: COMPLETE, passphrase: PHRASE, download, storage: local.storage });
    expect(result.comparison.available).toBe(false);
    if (result.comparison.available) throw new Error("comparaison indisponible attendue");
    expect(result.comparison.reason).toContain("non comparables");
    expect(local.dump()).toBe("[]");
    expect(local.writes).not.toHaveBeenCalled();
  });
});
