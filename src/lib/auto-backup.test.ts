import { readFileSync } from "node:fs";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AUTO_BACKUP, AUTO_BACKUP_KEY, AutoBackupEngine, changePassphrase, dataFingerprint, openBackupSession, readAutoState, runSessionBackup, unlockWithRepository, UnlockError, type BackupSession } from "./auto-backup";
import { checkBackupReadiness } from "./backup-guard";
import { parseRestoration, restoreBackup } from "./backup-restoration";
import { decryptCompleteBackup, encryptCompleteBackup } from "./encrypted-backup";
import { snapshot } from "./local-transaction";
import { LEDGER_KEY } from "./ledger";
import { PORTFOLIO_KEY, SIMULATIONS_KEY } from "./portfolio";
import { REGISTRY_KEY } from "./financial-registry";
import { THEME_STORAGE_KEY } from "./full-backup";
import { backupPath, type EncryptedDownloadResult, type RemoteBackupList } from "./remote-backups";
import { CONFIRMATION_WORD, executeRemoteRestoration, prepareRemoteRestoration } from "./remote-restoration";
import { WEALTH_KEY } from "./wealth";

// Données exclusivement fictives, dépôt simulé en mémoire, horloge simulée : aucun appel réseau, aucune phrase réelle.
const PHRASE = "phrase-fictive-de-test";
const FULL = readFileSync(new URL("./__fixtures__/equilibre-v2-complet-fictif.json", import.meta.url), "utf8");
const START = Date.parse("2027-01-10T08:00:00.000Z");
const MIN = 60_000;
const sha = async (text: string) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))), b => b.toString(16).padStart(2, "0")).join("");

function store(filled = true) {
  const map = new Map<string, string>();
  const storage = {
    get length() { return map.size; }, key: (i: number) => [...map.keys()][i] ?? null,
    getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => { map.set(k, v); }, removeItem: (k: string) => { map.delete(k); },
  };
  if (filled) restoreBackup(storage, parseRestoration(FULL), snapshot(storage));
  const edit = (key: string, change: (value: any) => void) => { const value = JSON.parse(map.get(key) as string); change(value); map.set(key, JSON.stringify(value)); };
  return {
    storage, map, edit,
    /** Modification réelle : une simulation renommée. */
    change: (label: string) => edit(SIMULATIONS_KEY, s => { s[0].name = label; }),
    /** Tout ce qu'une actualisation des cours réécrit, plus le thème. */
    refreshQuotes: (price: number) => {
      edit(PORTFOLIO_KEY, p => {
        p.positions = p.positions.map((x: any) => ({ ...x, price, priceDate: "2027-01-09", quoteUpdatedAt: "2027-01-10T07:00:00.000Z", tradeTimestamp: "2027-01-09T16:35:00.000Z", priceSource: "euronext" }));
        p.updatedAt = p.feedUpdatedAt = p.quotesCheckedAt = "2027-01-10T07:00:00.000Z";
        p.quoteHistory = [...(p.quoteHistory ?? []), { isin: "FR0011550185", price, currency: "EUR", tradeTimestamp: "2027-01-09T16:35:00.000Z", updateTimestamp: "2027-01-10T07:00:00.000Z" }];
      });
      edit(WEALTH_KEY, w => {
        w.holdings = w.holdings.map((h: any) => h.kind === "quantity" ? { ...h, price: price * 3, priceDate: "2027-01-09" } : h);
        w.updatedAt = "2027-01-10T07:00:00.000Z";
        w.marketMeta = { lastSuccess: "2027-01-10T07:00:00.000Z", lastFailure: null, lastError: null, lastAttempt: "2027-01-10T07:00:00.000Z", fxDate: "2027-01-09" };
      });
      edit(REGISTRY_KEY, r => { r.valuations.push({ id: `val-cours-${price}`, accountId: "contrat-fictif", instrumentId: "fonds-fictif", date: `2027-01-${String(r.valuations.length + 1).padStart(2, "0")}`, value: 500 + price, at: "2027-01-10T07:00:00.000Z", comment: "Cours vérifié", supersedes: null, origin: "quote", externalFlow: null, quote: { price, currency: "EUR", symbol: "FICTIF.PA", exchange: "Paris", fxRate: 1, fxDate: "2027-01-09" } }); });
      map.set(THEME_STORAGE_KEY, map.get(THEME_STORAGE_KEY) === "dark" ? "light" : "dark");
    },
  };
}

function hub(initial: Record<string, string> = {}) {
  const files = new Map(Object.entries(initial));
  const o = { files, network: true, refuse: "", corruptRead: false, wrongSha: false, hideOnRead: false, uploads: 0, payloads: [] as string[] };
  const upload = async ({ data }: { data: { filename: string; content: string; origin?: "manuelle" | "automatique" | "securite" } }) => {
    o.uploads += 1; o.payloads.push(JSON.stringify(data));
    if (!o.network) throw new Error("Failed to fetch");
    if (o.refuse) return { ok: false as const, message: o.refuse };
    const path = backupPath(data.origin ?? "manuelle", data.filename);
    if (files.has(path)) return { ok: false as const, message: "Un fichier porte déjà ce nom dans le dépôt privé ; aucune sauvegarde n’est jamais remplacée." };
    files.set(path, data.content);
    return { ok: true as const, path, size: data.content.length, sha256: o.wrongSha ? "0".repeat(64) : await sha(data.content) };
  };
  const download = async ({ data }: { data: { path: string } }): Promise<EncryptedDownloadResult> => {
    const downloadedAt = new Date().toISOString();
    if (!o.network) throw new Error("Failed to fetch");
    const stored = files.get(data.path);
    if (stored === undefined || o.hideOnRead) return { ok: false, message: `Fichier absent du dépôt privé : ${data.path} (GitHub 404)`, downloadedAt };
    const content = o.corruptRead ? stored.replace(/"ciphertext":"../, '"ciphertext":"zz') : stored;
    return { ok: true, path: data.path, filename: data.path.slice(data.path.lastIndexOf("/") + 1), content, size: content.length, sha256: await sha(content), downloadedAt };
  };
  return Object.assign(o, { upload, download, auto: () => [...files.keys()].filter(p => p.startsWith("backups/auto/")) });
}

function setup(local = store(), remote = hub(), exclusive?: <T>(run: () => Promise<T>) => Promise<T | null>) {
  let id = 0;
  const timers = new Map<number, { at: number; run: () => void }>();
  const engine = new AutoBackupEngine({
    storage: local.storage, upload: remote.upload, download: remote.download, now: () => Date.now(),
    setTimer: (run, ms) => { timers.set(++id, { at: Date.now() + ms, run }); return id; },
    clearTimer: timer => { timers.delete(timer as number); },
    ...(exclusive ? { exclusive } : {}),
  });
  /** Avance l'horloge en exécutant chaque minuterie à son heure, sauvegardes comprises. */
  const advance = async (ms: number) => {
    const target = Date.now() + ms;
    for (;;) {
      const next = [...timers.entries()].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      timers.delete(next[0]);
      vi.setSystemTime(Math.max(Date.now(), next[1].at));
      next[1].run();
      await engine.idle();
    }
    vi.setSystemTime(target);
  };
  const changed = async () => { await engine.dataChanged(); await engine.idle(); };
  return { engine, local, remote, advance, changed, phase: () => engine.getStatus().phase };
}

let session: BackupSession;
/** Session fictive déverrouillée : la clé dérivée est partagée entre les essais, son heure de fin est propre à chacun. */
const unlocked = (ms = AUTO_BACKUP.sessionMs): BackupSession => ({ key: session.key, unlockedAt: Date.now(), expiresAt: Date.now() + ms });
/** Moteur activé, déverrouillé, dont l'état de départ est déjà sauvegardé. */
async function ready(local = store(), remote = hub()) {
  const t = setup(local, remote);
  await t.engine.setEnabled(true);
  await t.engine.start();
  await t.engine.unlock(unlocked());
  await t.advance(1);
  expect(t.remote.auto()).toHaveLength(1);
  expect(t.phase()).toBe("a-jour");
  await t.advance(AUTO_BACKUP.minIntervalMs);
  return t;
}

beforeAll(async () => { session = await openBackupSession({ passphrase: PHRASE, confirmation: PHRASE, reference: null, now: START }); });
beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(START); });
afterEach(() => { vi.useRealTimers(); });

describe("empreinte des données utiles", () => {
  it("ignore cours, change, historique de cotations, valorisations issues d'un cours, horodatages et thème", async () => {
    const local = store();
    const before = checkBackupReadiness(local.storage);
    local.refreshQuotes(41.5); local.refreshQuotes(42.25);
    const after = checkBackupReadiness(local.storage);
    if (!before.ok || !after.ok) throw new Error("données fictives refusées");
    expect(after.backup.content).not.toBe(before.backup.content);
    expect(await dataFingerprint(after.backup.backup)).toBe(await dataFingerprint(before.backup.backup));
  });

  it("change pour chaque modification réelle : simulation, quantité, opération, valorisation saisie, instantané", async () => {
    const reference = store();
    const base = checkBackupReadiness(reference.storage);
    if (!base.ok) throw new Error("données fictives refusées");
    const fingerprint = await dataFingerprint(base.backup.backup);
    const edits: [string, (s: ReturnType<typeof store>) => void][] = [
      ["simulation", s => s.change("Autre nom")],
      ["quantité ETF", s => s.edit(PORTFOLIO_KEY, p => { p.positions[0].quantity += 1; })],
      ["quantité hors ETF", s => s.edit(WEALTH_KEY, w => { w.holdings[0].quantity += 1; })],
      ["montant saisi", s => s.edit(WEALTH_KEY, w => { w.holdings[1].value += 10; })],
      ["opération du grand livre", s => s.edit(LEDGER_KEY, l => { l.events[0].amount += 1; })],
      ["valorisation manuelle", s => s.edit(REGISTRY_KEY, r => { r.valuations[0].value += 1; })],
      ["instantané", s => s.edit("equilibre.snapshots.v1", n => { n.items.push({ ...n.items[0], date: "2026-11-24" }); })],
    ];
    for (const [label, apply] of edits) {
      const local = store(); apply(local);
      const next = checkBackupReadiness(local.storage);
      if (!next.ok) throw new Error(`${label} : ${next.message}`);
      expect(await dataFingerprint(next.backup.backup), label).not.toBe(fingerprint);
    }
  });

  it("est indépendante du chiffrement : deux sauvegardes du même état ont des contenus chiffrés différents", async () => {
    const local = store(), remote = hub();
    const run = () => runSessionBackup({ storage: local.storage, session: unlocked(), origin: "manuelle", upload: remote.upload, download: remote.download, now: () => Date.now() });
    const first = await run(); vi.setSystemTime(START + 5_000); const second = await run();
    if (first.status !== "creee" || second.status !== "creee") throw new Error("sauvegarde fictive refusée");
    expect(second.fingerprint).toBe(first.fingerprint);
    expect(second.sha256).not.toBe(first.sha256);
  });
});

describe("déclenchement", () => {
  it("désactivée : rien n'est envoyé, quelles que soient les modifications", async () => {
    const t = setup();
    await t.engine.start(); await t.engine.unlock(unlocked());
    t.local.change("A"); await t.changed(); await t.advance(26 * 60 * MIN);
    expect(t.remote.uploads).toBe(0);
    expect(t.phase()).toBe("desactivee");
    expect(t.local.map.has(AUTO_BACKUP_KEY)).toBe(false);
  });

  it("plusieurs modifications rapprochées : une seule sauvegarde, après la période de calme, avec le dernier état", async () => {
    const t = await ready();
    t.local.change("A"); await t.changed();
    await t.advance(MIN); t.local.change("B"); await t.changed();
    await t.advance(MIN); t.local.change("C"); await t.changed();
    expect(t.phase()).toBe("modifications-en-attente");
    await t.advance(AUTO_BACKUP.stabilityMs - 1_000);
    expect(t.remote.auto()).toHaveLength(1);
    await t.advance(1_000);
    expect(t.remote.auto()).toHaveLength(2);
    expect(t.phase()).toBe("a-jour");
    const newest = t.remote.auto().sort().at(-1) as string;
    expect(await decryptCompleteBackup(t.remote.files.get(newest) as string, PHRASE)).toContain('"name": "C"');
  });

  it("modifications continues : sauvegarde au plus tard après le délai maximal de regroupement", async () => {
    const t = await ready();
    for (let i = 0; i < 9; i++) { t.local.change(`Étape ${i}`); await t.changed(); await t.advance(MIN); }
    expect(t.remote.auto()).toHaveLength(1);
    t.local.change("Étape 9"); await t.changed();
    await t.advance(MIN);
    expect(t.remote.auto()).toHaveLength(2);
  });

  it("limite de fréquence : jamais deux sauvegardes automatiques à moins de l'écart minimal", async () => {
    const t = await ready();
    t.local.change("A"); await t.changed(); await t.advance(AUTO_BACKUP.stabilityMs);
    expect(t.remote.auto()).toHaveLength(2);
    t.local.change("B"); await t.changed();
    await t.advance(AUTO_BACKUP.minIntervalMs - MIN);
    expect(t.remote.auto()).toHaveLength(2);
    expect(t.engine.getStatus().dueAt).toBe(Date.parse(readAutoState(t.local.storage).lastSuccess?.at as string) + AUTO_BACKUP.minIntervalMs);
    await t.advance(MIN);
    expect(t.remote.auto()).toHaveLength(3);
  });

  it("actualisation des cours seule : aucune sauvegarde, état « à jour »", async () => {
    const t = await ready();
    const calls = t.remote.uploads;
    for (const price of [31, 32, 33]) { t.local.refreshQuotes(price); await t.changed(); await t.advance(10 * MIN); }
    await t.advance(3 * 60 * MIN);
    expect(t.engine.getStatus().blockMessage).toBeNull();
    expect(t.remote.uploads).toBe(calls);
    expect(t.phase()).toBe("a-jour");
  });

  it("absence de modification réelle : ni la relecture périodique ni la vérification quotidienne ne créent de fichier", async () => {
    const t = await ready();
    const calls = t.remote.uploads, checked = readAutoState(t.local.storage).lastCheckAt;
    await t.changed(); await t.changed();
    await t.advance(AUTO_BACKUP.dailyMs + MIN);
    expect(t.remote.uploads).toBe(calls);
    expect(readAutoState(t.local.storage).lastCheckAt).not.toBe(checked);
    expect(t.phase()).toBe("a-jour");
  });

  it("modification sans signal d'écriture : la relecture périodique la détecte", async () => {
    const t = await ready();
    t.local.change("Sans signal");
    await t.advance(AUTO_BACKUP.pollMs + AUTO_BACKUP.stabilityMs);
    expect(t.remote.auto()).toHaveLength(2);
  });
});

describe("déverrouillage", () => {
  it("absent : la sauvegarde reste en attente, puis part dès le déverrouillage", async () => {
    const t = setup();
    await t.engine.setEnabled(true); await t.engine.start();
    expect(t.phase()).toBe("attente-deverrouillage");
    t.local.change("A"); await t.changed(); await t.advance(5 * 60 * MIN);
    expect(t.remote.uploads).toBe(0);
    expect(t.engine.getStatus()).toMatchObject({ phase: "attente-deverrouillage", pending: true, unlocked: false });
    await t.engine.unlock(unlocked()); await t.advance(AUTO_BACKUP.stabilityMs);
    expect(t.remote.auto()).toHaveLength(1);
    expect(t.phase()).toBe("a-jour");
  });

  it("expiré : la clé est oubliée à l'heure dite et la modification suivante attend", async () => {
    const t = setup();
    await t.engine.setEnabled(true); await t.engine.start();
    await t.engine.unlock(unlocked(60 * MIN)); await t.advance(1);
    expect(t.remote.auto()).toHaveLength(1);
    await t.advance(61 * MIN);
    expect(t.engine.getStatus().unlocked).toBe(false);
    t.local.change("Après expiration"); await t.changed(); await t.advance(3 * 60 * MIN);
    expect(t.remote.auto()).toHaveLength(1);
    expect(t.phase()).toBe("attente-deverrouillage");
    expect(await t.engine.backupNow()).toEqual({ status: "verrouillee" });
  });

  it("la phrase doit déchiffrer la sauvegarde de référence ; un fichier d'essai n'est jamais la référence", async () => {
    const content = (await encryptCompleteBackup(FULL, PHRASE)).content;
    const listing = (paths: [string, "chiffree" | "essai"][]): RemoteBackupList => ({ ok: true, repository: "fictif", checkedAt: "", treeSha: null, empty: false, total: paths.length, latestComplete: null, truncated: false,
      files: paths.map(([path, kind]) => ({ name: path.slice(path.lastIndexOf("/") + 1), path, size: 1, blobSha: "x", fileType: "", kind, kindLabel: "", kindBasis: "", origin: null, nameDate: null, commitDate: null, commitModified: false, commitNote: null })) });
    const older = "backups/equilibre-v2-2026-12-14-15-35-27.json.enc", newer = "backups/auto/equilibre-v2-2027-01-05-10-00-00.json.enc", trial = "backups/equilibre-v2-2027-01-09-10-00-00.json.enc";
    const remote = hub({ [older]: "inutilisé", [newer]: content, [trial]: "inutilisé" });
    const list = async () => listing([[older, "chiffree"], [newer, "chiffree"], [trial, "essai"]]);
    await expect(unlockWithRepository({ passphrase: "une-autre-phrase-fictive", list, download: remote.download, now: START })).rejects.toThrow("ne déchiffre pas");
    const opened = await unlockWithRepository({ passphrase: PHRASE, list, download: remote.download, now: START });
    expect(opened.reference).toBe(newer);
    expect(opened.session.expiresAt).toBe(START + AUTO_BACKUP.sessionMs);
    // Dépôt sans sauvegarde : double saisie exigée.
    const empty = async () => listing([]);
    await expect(unlockWithRepository({ passphrase: PHRASE, list: empty, download: remote.download, now: START })).rejects.toMatchObject({ needsConfirmation: true });
    await expect(unlockWithRepository({ passphrase: PHRASE, confirmation: "phrase-fictive-de-tesT", list: empty, download: remote.download, now: START })).rejects.toBeInstanceOf(UnlockError);
    expect((await unlockWithRepository({ passphrase: PHRASE, confirmation: PHRASE, list: empty, download: remote.download, now: START })).reference).toBeNull();
    // Dépôt illisible : pas de déverrouillage sans vérification.
    await expect(unlockWithRepository({ passphrase: PHRASE, list: async () => ({ ok: false, kind: "reseau", message: "GitHub injoignable.", checkedAt: "" }), download: remote.download, now: START })).rejects.toThrow("n’a pas pu être lu");
  });

  it("ni la phrase ni la clé ne sont enregistrées ou transmises", async () => {
    const t = await ready();
    t.local.change("A"); await t.changed(); await t.advance(AUTO_BACKUP.stabilityMs);
    const stored = [...t.local.map.entries()].map(([k, v]) => k + v).join("\n");
    expect(stored).not.toContain(PHRASE);
    expect(Object.keys(JSON.parse(t.local.map.get(AUTO_BACKUP_KEY) as string)).sort()).toEqual(["enabled", "lastCheckAt", "lastError", "lastSuccess", "version"]);
    expect(session.key.key.extractable).toBe(false);
    for (const payload of t.remote.payloads) {
      expect(payload).not.toContain(PHRASE);
      expect(payload).not.toContain("Simulation fictive");
      expect(Object.keys(JSON.parse(payload)).sort()).toEqual(["content", "filename", "origin"]);
    }
  });
});

describe("échecs : jamais comptés comme une sauvegarde réussie, données locales intactes", () => {
  const failing = async (arrange: (remote: ReturnType<typeof hub>) => void, expected: RegExp) => {
    const t = await ready();
    const success = readAutoState(t.local.storage).lastSuccess;
    arrange(t.remote);
    t.local.change("A"); await t.changed();
    const data = JSON.stringify(snapshot(t.local.storage));
    await t.advance(AUTO_BACKUP.stabilityMs);
    expect(t.phase()).toBe("erreur");
    expect(t.engine.getStatus().lastError?.message).toMatch(expected);
    expect(readAutoState(t.local.storage).lastSuccess).toEqual(success);
    expect(t.engine.getStatus().pending).toBe(true);
    expect(JSON.stringify(snapshot(t.local.storage))).toBe(data);
    return t;
  };

  it("réseau indisponible, puis nouvel essai réussi au retour du réseau", async () => {
    const t = await failing(remote => { remote.network = false; }, /Envoi impossible/);
    expect(t.remote.auto()).toHaveLength(1);
    t.remote.network = true;
    await t.advance(AUTO_BACKUP.retryMs);
    expect(t.remote.auto()).toHaveLength(2);
    expect(t.engine.getStatus()).toMatchObject({ phase: "a-jour", lastError: null });
  });

  it("refus GitHub", async () => {
    const t = await failing(remote => { remote.refuse = "Droits insuffisants de l’application GitHub sur le dépôt privé : GitHub (403)"; }, /Droits insuffisants/);
    expect(t.remote.auto()).toHaveLength(1);
  });

  it("relecture impossible : le fichier créé est conservé mais n'est pas compté", async () => {
    const t = await failing(remote => { remote.hideOnRead = true; }, /Relecture du dépôt refusée/);
    expect(t.remote.auto()).toHaveLength(2);
  });

  it("contenu relu différent", async () => { await failing(remote => { remote.corruptRead = true; }, /diffère du contenu envoyé/); });
  it("SHA-256 incorrect", async () => { await failing(remote => { remote.wrongSha = true; }, /SHA-256/); });

  it("nom déjà pris : aucune sauvegarde existante n'est remplacée", async () => {
    const local = store(), remote = hub();
    const run = () => runSessionBackup({ storage: local.storage, session: unlocked(), origin: "manuelle", upload: remote.upload, download: remote.download, now: () => Date.now() });
    const first = await run();
    if (first.status !== "creee") throw new Error("sauvegarde fictive refusée");
    const kept = remote.files.get(first.path);
    local.change("Même seconde");
    expect(await run()).toMatchObject({ status: "erreur", step: "envoi" });
    expect(remote.files.get(first.path)).toBe(kept);
    expect(remote.files.size).toBe(1);
  });

  it("un autre onglet envoie déjà : celui-ci n'envoie rien et réessaie", async () => {
    let busy = true;
    const t = setup(store(), hub(), async run => busy ? null : run());
    await t.engine.setEnabled(true); await t.engine.start(); await t.engine.unlock(unlocked()); await t.advance(1);
    expect(t.remote.uploads).toBe(0);
    busy = false;
    await t.advance(AUTO_BACKUP.pollMs);
    expect(t.remote.auto()).toHaveLength(1);
  });
});

describe("garde-fou", () => {
  it("navigateur vide : aucune sauvegarde, état bloqué", async () => {
    const t = setup(store(false));
    await t.engine.setEnabled(true); await t.engine.start(); await t.engine.unlock(unlocked()); await t.advance(26 * 60 * MIN);
    expect(t.remote.uploads).toBe(0);
    expect(t.engine.getStatus()).toMatchObject({ phase: "bloquee", pending: false });
    expect(t.engine.getStatus().blockMessage).toContain("Sauvegarde bloquée");
    await t.engine.unlock(unlocked());
    expect(await t.engine.backupNow()).toMatchObject({ status: "bloquee" });
    expect(t.remote.uploads).toBe(0);
  });

  it("données devenues incomplètes ou invalides : aucune sauvegarde, puis reprise quand elles redeviennent valides", async () => {
    const t = await ready();
    const calls = t.remote.uploads, ledger = t.local.map.get(LEDGER_KEY) as string;
    t.local.map.delete(LEDGER_KEY); await t.changed(); await t.advance(60 * MIN);
    expect(t.phase()).toBe("bloquee");
    t.local.map.set(LEDGER_KEY, "{ ceci n'est pas du JSON"); await t.changed(); await t.advance(60 * MIN);
    expect(t.phase()).toBe("bloquee");
    expect(t.remote.uploads).toBe(calls);
    t.local.map.set(LEDGER_KEY, ledger); t.local.change("Réparé"); await t.changed(); await t.advance(AUTO_BACKUP.stabilityMs);
    expect(t.remote.auto()).toHaveLength(2);
  });
});

describe("application fermée, sauvegarde manuelle et restauration", () => {
  it("application fermée avant le déclenchement : la modification est signalée à la réouverture et part après déverrouillage", async () => {
    const first = await ready();
    first.local.change("Juste avant fermeture"); await first.changed();
    await first.advance(MIN);
    first.engine.stop();
    await first.advance(3 * 60 * MIN);
    expect(first.remote.auto()).toHaveLength(1);
    // Réouverture : nouvel onglet, même navigateur, session verrouillée.
    const again = setup(first.local, first.remote);
    await again.engine.start();
    expect(again.engine.getStatus()).toMatchObject({ phase: "attente-deverrouillage", pending: true });
    await again.engine.unlock(unlocked()); await again.advance(1);
    expect(again.remote.auto()).toHaveLength(2);
    expect(again.phase()).toBe("a-jour");
  });

  it("« Sauvegarder maintenant » : rangée avec les manuelles, puis aucune sauvegarde automatique en double", async () => {
    const t = await ready();
    t.local.change("A"); await t.changed();
    const outcome = await t.engine.backupNow();
    expect(outcome).toMatchObject({ status: "creee" });
    if (outcome.status !== "creee") return;
    expect(outcome.path).toMatch(/^backups\/equilibre-v2-/);
    await t.advance(3 * 60 * MIN);
    expect(t.remote.auto()).toHaveLength(1);
    expect(t.phase()).toBe("a-jour");
  });

  it("une sauvegarde automatique se restaure avec la phrase seule, par le parcours de restauration existant", async () => {
    const t = await ready();
    t.local.change("État à retrouver"); await t.changed(); await t.advance(AUTO_BACKUP.stabilityMs);
    const path = t.remote.auto().sort().at(-1) as string;
    const blank = store(false);
    const prepared = await prepareRemoteRestoration({ path, passphrase: PHRASE, download: t.remote.download, storage: blank.storage });
    const outcome = await executeRemoteRestoration({ prepared, confirmation: CONFIRMATION_WORD, passphrase: PHRASE, storage: blank.storage, download: t.remote.download, upload: t.remote.upload });
    expect(outcome.ok).toBe(true);
    const restored = checkBackupReadiness(blank.storage), source = checkBackupReadiness(t.local.storage);
    if (!restored.ok || !source.ok) throw new Error("restauration fictive refusée");
    expect(await dataFingerprint(restored.backup.backup)).toBe(await dataFingerprint(source.backup.backup));
    expect(blank.map.get(SIMULATIONS_KEY)).toContain("État à retrouver");
    await expect(prepareRemoteRestoration({ path, passphrase: "une-autre-phrase-fictive", download: t.remote.download, storage: store(false).storage })).rejects.toThrow("Phrase secrète incorrecte");
  });
});

describe("changement de phrase secrète", () => {
  const NEW = "nouvelle-phrase-fictive";
  const listing = (paths: string[]): RemoteBackupList => ({ ok: true, repository: "fictif", checkedAt: "", treeSha: null, empty: paths.length === 0, total: paths.length, latestComplete: null, truncated: false,
    files: paths.map(path => ({ name: path.slice(path.lastIndexOf("/") + 1), path, size: 1, blobSha: "x", fileType: "", kind: "chiffree" as const, kindLabel: "", kindBasis: "", origin: null, nameDate: null, commitDate: null, commitModified: false, commitNote: null })) });

  it("l'ancienne phrase est vérifiée, la nouvelle confirmée ; les anciennes archives restent intactes et lisibles avec leur phrase", async () => {
    const old = "backups/equilibre-v2-2027-01-05-10-00-00.json.enc";
    const archived = (await encryptCompleteBackup(FULL, PHRASE)).content;
    const remote = hub({ [old]: archived });
    const list = async () => listing([...remote.files.keys()]);
    const call = (patch: Partial<{ current: string; next: string; confirmation: string }>) => changePassphrase({ current: PHRASE, next: NEW, confirmation: NEW, list, download: remote.download, now: START, ...patch });
    await expect(call({ current: "une-autre-phrase-fictive" })).rejects.toThrow("ne déchiffre pas");
    await expect(call({ confirmation: "nouvelle-phrase-fictivE" })).rejects.toThrow("ne correspondent pas");
    await expect(call({ next: "court", confirmation: "court" })).rejects.toThrow("12 caractères");
    await expect(call({ next: PHRASE, confirmation: PHRASE })).rejects.toThrow("identique");
    await expect(changePassphrase({ current: PHRASE, next: NEW, confirmation: NEW, list: async () => listing([]), download: remote.download, now: START })).rejects.toThrow("aucune phrase à changer");
    expect(remote.uploads).toBe(0);

    const { session, reference } = await call({});
    expect(reference).toBe(old);
    const s = store();
    const outcome = await runSessionBackup({ storage: s.storage, session, origin: "manuelle", upload: remote.upload, download: remote.download, now: () => START });
    expect(outcome.status).toBe("creee");
    const created = outcome.status === "creee" ? outcome.path : "";
    // Ancienne archive : octets identiques, toujours lisible avec l'ancienne phrase, jamais avec la nouvelle.
    expect(remote.files.get(old)).toBe(archived); expect(remote.files.size).toBe(2);
    expect(await decryptCompleteBackup(archived, PHRASE)).toBe(FULL);
    await expect(decryptCompleteBackup(archived, NEW)).rejects.toThrow();
    // Nouvelle archive : lisible avec la nouvelle phrase seulement ; elle devient la référence du déverrouillage.
    const fresh = remote.files.get(created) as string;
    expect(parseRestoration(await decryptCompleteBackup(fresh, NEW)).kind).toBe("complete-v2");
    await expect(decryptCompleteBackup(fresh, PHRASE)).rejects.toThrow();
    expect((await unlockWithRepository({ passphrase: NEW, list, download: remote.download, now: START })).reference).toBe(created);
    await expect(unlockWithRepository({ passphrase: PHRASE, list, download: remote.download, now: START })).rejects.toThrow("ne déchiffre pas");
    // La phrase ne figure dans aucun envoi.
    expect(remote.payloads.join("")).not.toContain(NEW); expect(remote.payloads.join("")).not.toContain(PHRASE);
  });
});
