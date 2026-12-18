import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { openBackupSession, runSessionBackup, type BackupSession } from "./auto-backup";
import { parseRestoration, restoreBackup } from "./backup-restoration";
import { readRegistry, saveInstrument, REGISTRY_KEY, type FinancialInstrument } from "./financial-registry";
import { LEDGER_KEY } from "./ledger";
import { snapshot } from "./local-transaction";
import type { MarketResult } from "./market";
import { PORTFOLIO_KEY, SIMULATIONS_KEY } from "./portfolio";
import { proposeValuations, RefreshBlocked, saveRefreshAfterBackup } from "./registry-refresh";
import { backupPath, type EncryptedDownloadResult } from "./remote-backups";
import { WEALTH_KEY } from "./wealth";

// Données fictives, dépôt simulé en mémoire, phrase fictive : aucun appel réseau.
const FULL = readFileSync(new URL("./__fixtures__/equilibre-v2-complet-fictif.json", import.meta.url), "utf8");
const START = Date.parse("2027-01-10T08:00:00.000Z");
const at = "2027-01-10T08:00:00.000Z";
const pg: FinancialInstrument = { id: "pg", legacyRef: null, accountId: "cto", name: "Procter & Gamble", isin: "US7427181091", ticker: "PG", exchange: "NYSE", currency: "USD", type: "stock", mode: "auto", active: true, classId: "stocks", quantity: 0.159842 };
const quote = (price: number): MarketResult => ({ id: pg.id, error: null, quote: { price, currency: "USD", timestamp: at }, resolution: { status: "verified", provider: "yahoo", symbol: "PG", verified: { name: pg.name, isin: pg.isin, ticker: "PG", exchange: "NYSE", currency: "USD" }, corrections: [], candidates: [], issues: [] } });
const fx = { date: "2027-01-08", rates: { USD: 1.0711 } };
const sha = async (text: string) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))), b => b.toString(16).padStart(2, "0")).join("");

function setup() {
  const map = new Map<string, string>();
  const storage = { get length() { return map.size; }, key: (i: number) => [...map.keys()][i] ?? null, getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => { map.set(k, v); }, removeItem: (k: string) => { map.delete(k); } };
  restoreBackup(storage, parseRestoration(FULL), snapshot(storage));
  // Journal présent, comme dans un registre déjà utilisé : sa création à la première écriture n'est pas l'objet de ces essais.
  const registry = saveInstrument(readRegistry(storage), pg);
  map.set(REGISTRY_KEY, JSON.stringify({ ...registry, journal: registry.journal ?? [] }));
  const files = new Map<string, string>();
  const o = { network: true, wrongSha: false, uploads: 0, clock: START };
  const upload = async ({ data }: { data: { filename: string; content: string; origin: "manuelle" | "automatique" } }) => {
    o.uploads += 1;
    if (!o.network) throw new Error("Failed to fetch");
    const path = backupPath(data.origin, data.filename);
    files.set(path, data.content);
    return { ok: true as const, path, size: data.content.length, sha256: o.wrongSha ? "0".repeat(64) : await sha(data.content) };
  };
  const download = async ({ data }: { data: { path: string } }): Promise<EncryptedDownloadResult> => {
    const content = files.get(data.path);
    return content === undefined ? { ok: false, message: "absent", downloadedAt: at } : { ok: true, path: data.path, filename: data.path, content, size: content.length, sha256: await sha(content), downloadedAt: at };
  };
  let n = 0;
  const propose = (price: number) => proposeValuations(readRegistry(storage), [pg], [quote(price)], fx, at, () => `v${++n}`).proposals;
  const save = (price: number, session: BackupSession | null) => saveRefreshAfterBackup(storage, propose(price),
    () => runSessionBackup({ storage, session, origin: "automatique", upload, download, now: () => o.clock }), () => at);
  const quotes = () => readRegistry(storage).valuations.filter(v => v.instrumentId === pg.id).length;
  return { storage, map, files, o, save, quotes };
}

describe("valorisations des instruments ajoutés dans Gestion : sauvegarde GitHub exigée, sans téléchargement JSON", () => {
  let session: BackupSession;
  beforeAll(async () => { session = await openBackupSession({ passphrase: "phrase-fictive-de-test", confirmation: "phrase-fictive-de-test", reference: null, now: START }); });

  it("données modifiées : une sauvegarde est créée et vérifiée avant l'écriture ; cent actualisations suivantes n'en créent aucune", async () => {
    const t = setup();
    const untouched = [PORTFOLIO_KEY, WEALTH_KEY, LEDGER_KEY, SIMULATIONS_KEY].map(k => t.map.get(k));
    const first = await t.save(170, session);
    expect(first.created).toMatch(/^backups\/auto\/equilibre-v2-/); expect(t.o.uploads).toBe(1); expect(t.quotes()).toBe(1);
    for (let i = 1; i <= 100; i += 1) expect((await t.save(170 + i, null)).created).toBeNull();
    expect(t.o.uploads).toBe(1); expect(t.files.size).toBe(1); expect(t.quotes()).toBe(1); // même jour : la ligne automatique est remplacée, jamais accumulée
    expect([PORTFOLIO_KEY, WEALTH_KEY, LEDGER_KEY, SIMULATIONS_KEY].map(k => t.map.get(k))).toEqual(untouched);
  }, 60_000);

  it("modification réelle après la dernière sauvegarde : nouvelle sauvegarde, puis enregistrement", async () => {
    const t = setup();
    await t.save(170, session);
    const simulations = JSON.parse(t.map.get(SIMULATIONS_KEY) as string); simulations[0].name = "Renommée"; t.map.set(SIMULATIONS_KEY, JSON.stringify(simulations));
    t.o.clock += 60_000;
    expect((await t.save(171, session)).created).not.toBeNull();
    expect(t.o.uploads).toBe(2); expect(t.quotes()).toBe(1);
  });

  it("verrouillée, réseau coupé ou vérification en échec : aucune valorisation enregistrée", async () => {
    const locked = setup(); const before = new Map(locked.map);
    await expect(locked.save(170, null)).rejects.toMatchObject({ name: "RefreshBlocked", locked: true });
    expect(locked.o.uploads).toBe(0); expect(locked.map.get(REGISTRY_KEY)).toBe(before.get(REGISTRY_KEY));

    const offline = setup(); offline.o.network = false; const registry = offline.map.get(REGISTRY_KEY);
    await expect(offline.save(170, session)).rejects.toBeInstanceOf(RefreshBlocked);
    expect(offline.map.get(REGISTRY_KEY)).toBe(registry); expect(offline.quotes()).toBe(0);

    const unverified = setup(); unverified.o.wrongSha = true; const kept = unverified.map.get(REGISTRY_KEY);
    await expect(unverified.save(170, session)).rejects.toThrow(/SHA-256/);
    expect(unverified.map.get(REGISTRY_KEY)).toBe(kept); expect(unverified.quotes()).toBe(0);
    // L'échec n'est pas compté comme une sauvegarde : l'essai suivant en exige encore une.
    unverified.o.wrongSha = false; unverified.o.clock += 60_000;
    expect((await unverified.save(170, session)).created).not.toBeNull(); expect(unverified.quotes()).toBe(1);
  });
});
