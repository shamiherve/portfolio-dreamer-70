import { describe, expect, it, vi } from "vitest";
import { initialPortfolio, PORTFOLIO_KEY, SIMULATIONS_KEY } from "./portfolio";
import { initialWealth, WEALTH_KEY } from "./wealth";
import { emptyLedger, eventSchema, LEDGER_KEY } from "./ledger";
import { SNAPSHOTS_KEY } from "./performance";
import { emptyRegistry, REGISTRY_KEY } from "./financial-registry";
import { parseRestoration, readCompleteBackup } from "./backup-restoration";
import { generateFullBackup } from "./full-backup";
import { decryptCompleteBackup, encryptCompleteBackup } from "./encrypted-backup";
import { DATA_KEYS, JOURNAL_KEY, SAFETY_KEY } from "./local-transaction";
import { storeEncryptedBackup, type EncryptedDownloadResult } from "./remote-backups";
import { assertRestorableContent, CONFIRMATION_WORD, LAST_RESTORATION_KEY, executeRemoteRestoration, gitBlobSha, planRestoration, prepareRemoteRestoration, readLastRestoration, safetyPlan } from "./remote-restoration";

// Données exclusivement fictives ; aucun appel réseau : GitHub est remplacé par une table en mémoire.
const CHOSEN = "backups/equilibre-v2-2026-12-14-15-35-27.json.enc";
const PHRASE = "phrase-fictive-de-test";
const at = "2026-11-24T12:00:00.000Z";
const deposit = (id: string, amount: number, accountId = "pea") => eventSchema.parse({ id, accountId, type: "deposit", operationDate: "2026-01-05", settlementDate: "2026-01-05", timestamp: null, isin: null, instrumentId: null, instrumentName: "", quantity: null, executionPrice: null, amount, fees: 0, taxes: 0, withholding: 0, currency: "EUR", fxRate: 1, splitRatio: null, transferId: null, source: { broker: "fortuneo", file: "essai-fictif.csv", sheet: "CSV", row: 2, reference: id, importedAt: at } });

/** État fictif complet ; `events` distingue la sauvegarde choisie (1) des données actuelles (2). */
function entries(events = 1, quantity = 3): Record<string, string> {
  const portfolio = initialPortfolio();
  portfolio.positions = portfolio.positions.map(p => ({ ...p, quantity, price: 25, priceDate: "2026-11-23" }));
  const ledger = emptyLedger();
  for (let i = 0; i < events; i++) ledger.events.push(deposit(`depot-fictif-${i}`, 1000 + i));
  return { [PORTFOLIO_KEY]: JSON.stringify(portfolio), [WEALTH_KEY]: JSON.stringify(initialWealth()), [LEDGER_KEY]: JSON.stringify(ledger) };
}
const plain = (values: Record<string, string>) => readCompleteBackup({ getItem: k => values[k] ?? null }).content;
const sealed = async (values: Record<string, string>) => (await encryptCompleteBackup(plain(values), PHRASE)).content;

type Fault = (op: "set" | "remove", key: string, map: Map<string, string>) => void;
function store(values: Record<string, string>, fault: Fault = () => {}) {
  const map = new Map(Object.entries(values));
  const storage = {
    get length() { return map.size; }, key: (i: number) => [...map.keys()][i] ?? null,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => { fault("set", k, map); map.set(k, v); },
    removeItem: (k: string) => { map.delete(k); fault("remove", k, map); },
  };
  const data = () => JSON.stringify(DATA_KEYS.map(k => [k, map.get(k) ?? null]));
  return { storage, map, data };
}
const sha256 = async (text: string) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))), b => b.toString(16).padStart(2, "0")).join("");

/** Dépôt privé simulé : téléchargement par chemin, envoi sans remplacement avec relecture, comme le serveur réel. */
function github(initial: Record<string, string>, options: { uploadFails?: string; corruptStored?: boolean; hideUploaded?: boolean } = {}) {
  const files = new Map(Object.entries(initial));
  const download = vi.fn(async ({ data }: { data: { path: string } }): Promise<EncryptedDownloadResult> => {
    const content = files.get(data.path);
    if (content === undefined) return { ok: false, message: `Fichier absent du dépôt privé : ${data.path} (GitHub 404)`, downloadedAt: at };
    return { ok: true, path: data.path, filename: data.path.slice("backups/".length), content, size: content.length, sha256: await sha256(content), downloadedAt: at };
  });
  const upload = vi.fn(async ({ data }: { data: { filename: string; content: string; origin?: string } }) => {
    if (options.uploadFails) return { ok: false as const, message: options.uploadFails };
    const path = `backups/${data.origin === "securite" ? "securite/" : ""}${data.filename}`;
    if (files.has(path)) return { ok: false as const, message: "GitHub 422 : fichier déjà présent" };
    if (!options.hideUploaded) files.set(path, options.corruptStored ? data.content.replace(/"ciphertext":"../, '"ciphertext":"zz') : data.content);
    return { ok: true as const, path, size: data.content.length, sha256: await sha256(data.content) };
  });
  return { files, download, upload };
}
const prepare = (path: string, local: ReturnType<typeof store>, hub: ReturnType<typeof github>, passphrase = PHRASE) =>
  prepareRemoteRestoration({ path, passphrase, download: hub.download, storage: local.storage });
const execute = (prepared: Awaited<ReturnType<typeof prepare>>, local: ReturnType<typeof store>, hub: ReturnType<typeof github>, confirmation = CONFIRMATION_WORD) =>
  executeRemoteRestoration({ prepared, confirmation, passphrase: PHRASE, storage: local.storage, download: hub.download, upload: hub.upload, now: () => new Date("2026-12-18T10:00:00.000Z") });

describe("restauration sécurisée d'une sauvegarde chiffrée du dépôt privé", () => {
  it("1. restauration complète réussie : récapitulatif, sauvegarde de sécurité vérifiée, écriture, relecture et bilan", async () => {
    const local = store(entries(2, 5));
    const beforeData = local.data();
    const hub = github({ [CHOSEN]: await sealed(entries(1)) });
    const prepared = await prepare(CHOSEN, local, hub);
    expect(prepared.exportedAt).toMatch(/^\d{4}-/);
    expect(prepared.contents.find(c => c.label === "Événements du grand livre")?.value).toBe(1);
    expect(prepared.safety).toEqual({ status: "requise" });
    // Sections facultatives absentes des deux côtés : annoncées, rien à mélanger. Simulations présentes, même vides.
    expect(prepared.absent).toEqual(["Gestion financière", "Instantanés quotidiens"]);
    expect(prepared.contents.find(c => c.label === "Simulations")?.value).toBe(0);
    if (!prepared.test.comparison.available) throw new Error("comparaison attendue");
    expect(prepared.test.comparison.sections.find(s => s.label === "Grand livre")?.identical).toBe(false);
    // La préparation est en lecture seule.
    expect(local.data()).toBe(beforeData);
    expect(hub.upload).not.toHaveBeenCalled();

    const outcome = await execute(prepared, local, hub);
    if (!outcome.ok) throw new Error(outcome.message);
    expect(hub.upload).toHaveBeenCalledTimes(1);
    // Rien d'autre que l'enveloppe chiffrée ne part ; la phrase secrète n'est transmise à aucun appel.
    const calls = JSON.stringify([hub.upload.mock.calls, hub.download.mock.calls]);
    expect(calls).not.toContain(PHRASE);
    expect(calls).not.toContain("depot-fictif");
    // La sauvegarde de sécurité contient l'état précédent (2 événements) et se déchiffre avec la même phrase.
    const safety = outcome.report.safety;
    if (!safety) throw new Error("sauvegarde de sécurité attendue");
    const kept = parseRestoration(await decryptCompleteBackup(hub.files.get(safety.path) as string, PHRASE));
    if (kept.kind !== "complete-v2") throw new Error("v2 attendue");
    expect(kept.backup.ledger.events).toHaveLength(2);
    expect(safety.sha256).toBe(await sha256(hub.files.get(safety.path) as string));
    // Données relues : celles de la sauvegarde choisie.
    expect(readCompleteBackup(local.storage).backup.ledger.events).toHaveLength(1);
    expect(readCompleteBackup(local.storage).backup.portfolio.positions.every(p => p.quantity === 3)).toBe(true);
    expect(outcome.report.counts.every(row => row.backup === row.restored)).toBe(true);
    expect(outcome.report.counts.find(row => row.label === "Événements du grand livre")).toEqual({ label: "Événements du grand livre", backup: 1, restored: 1 });
    expect(local.map.has(JOURNAL_KEY)).toBe(false);
    expect(readLastRestoration(local.storage)).toEqual(outcome.report);
    // Aucun fichier distant n'a été supprimé ni remplacé.
    expect(hub.files.has(CHOSEN)).toBe(true);
    expect(hub.files.size).toBe(2);
  });

  it("2. retour arrière explicite : restaurer la sauvegarde de sécurité rétablit le contenu précédent", async () => {
    const local = store(entries(2, 5));
    const beforeData = local.data();
    const hub = github({ [CHOSEN]: await sealed(entries(1)) });
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-18T10:00:00.000Z") });
    try {
    const first = await execute(await prepare(CHOSEN, local, hub), local, hub);
    if (!first.ok || !first.report.safety) throw new Error("première restauration attendue");
    expect(local.data()).not.toBe(beforeData);
    const restoredData = local.data();
    // Dans la même seconde, la sauvegarde de sécurité porterait un nom déjà pris : jamais de remplacement, donc blocage.
    expect(await execute(await prepare(first.report.safety.path, local, hub), local, hub)).toMatchObject({ ok: false, stage: "sauvegarde-securite", dataIntact: true });
    expect(local.data()).toBe(restoredData);
    vi.setSystemTime(new Date("2026-12-18T10:05:00.000Z"));
    const back = await execute(await prepare(first.report.safety.path, local, hub), local, hub);
    if (!back.ok) throw new Error(back.message);
    } finally { vi.useRealTimers(); }
    const restored = readCompleteBackup(local.storage).backup;
    expect(restored.ledger.events).toHaveLength(2);
    expect(restored.portfolio.positions.every(p => p.quantity === 5)).toBe(true);
    for (const key of [PORTFOLIO_KEY, WEALTH_KEY, LEDGER_KEY]) expect(JSON.parse(local.map.get(key) as string)).toEqual(JSON.parse(entries(2, 5)[key] as string));
    // Chaque restauration a laissé sa propre sauvegarde de sécurité ; rien n'a été supprimé.
    expect(hub.files.size).toBe(3);
  });

  it("3. mauvaise phrase secrète : refus dès la préparation, aucune donnée touchée, aucun envoi", async () => {
    const local = store(entries(2));
    const beforeData = local.data();
    const hub = github({ [CHOSEN]: await sealed(entries(1)) });
    await expect(prepare(CHOSEN, local, hub, "une-autre-phrase-secrete")).rejects.toThrow("Phrase secrète incorrecte ou sauvegarde chiffrée altérée");
    expect(local.data()).toBe(beforeData);
    expect(hub.upload).not.toHaveBeenCalled();
  });

  it("4. fichier altéré, incomplet, vide, d'essai ou de version non prise en charge : jamais restaurable", async () => {
    const local = store(entries(2));
    const beforeData = local.data();
    const good = await sealed(entries(1));
    const envelope = JSON.parse(good) as { ciphertext: string };
    const flipped = JSON.stringify({ ...envelope, ciphertext: envelope.ciphertext.slice(0, -4) + (envelope.ciphertext.slice(-4, -3) === "A" ? "B" : "A") + envelope.ciphertext.slice(-3) });
    await expect(prepare(CHOSEN, local, github({ [CHOSEN]: flipped }))).rejects.toThrow("Phrase secrète incorrecte ou sauvegarde chiffrée altérée");
    // Section obligatoire absente du contenu déchiffré.
    const partial = JSON.parse(plain(entries(1))) as Record<string, unknown>; delete partial["ledger"];
    await expect(prepare(CHOSEN, local, github({ [CHOSEN]: (await encryptCompleteBackup(JSON.stringify(partial), PHRASE)).content }))).rejects.toThrow();
    // Ancienne version v1 authentique.
    const v1 = generateFullBackup({ portfolio: initialPortfolio(), wealth: initialWealth(), simulations: [], theme: null }).content;
    await expect(prepare(CHOSEN, local, github({ [CHOSEN]: (await encryptCompleteBackup(v1, PHRASE)).content }))).rejects.toThrow("Ancienne sauvegarde sans migration fiable");
    // Sauvegarde v2 valide en apparence mais d'un portefeuille jamais constitué.
    const empty = plain({});
    await expect(prepare(CHOSEN, local, github({ [CHOSEN]: (await encryptCompleteBackup(empty, PHRASE)).content }))).rejects.toThrow("Sauvegarde vide, non restaurable");
    // Fichier absent et chemin non admissible.
    await expect(prepare(CHOSEN, local, github({}))).rejects.toThrow("Fichier absent du dépôt privé");
    const hub = github({});
    await expect(prepare("tests/equilibre-v2-2026-12-14-15-35-27.json.enc", local, hub)).rejects.toThrow("non admissible");
    expect(hub.download).not.toHaveBeenCalled();
    expect(local.data()).toBe(beforeData);
  });

  it("4 bis. le fichier d'essai établi est reconnu par l'identité Git de son contenu, pas par la liste affichée", async () => {
    // Identité Git d'un contenu connu (valeur de référence de Git pour « hello\n »).
    expect(await gitBlobSha("hello\n")).toBe("ce013625030ba8dba906f756967f9e9ca394464a");
    const { knownTestContent } = await import("./remote-backups");
    expect(knownTestContent("df91f06c0c7870711061c7837630ebe8a2a3556b")).toBe(true);
    expect(knownTestContent("02f8b1a6a2ca8a6be0b170af4517a7287c7af7e8")).toBe(false);
  });

  it("5. sauvegarde de sécurité impossible : restauration bloquée, données strictement intactes", async () => {
    const chosen = await sealed(entries(1));
    for (const options of [{ uploadFails: "GitHub 503 : service indisponible" }, { corruptStored: true }, { hideUploaded: true }]) {
      const local = store(entries(2));
      const beforeAll = JSON.stringify([...local.map.entries()]);
      const hub = github({ [CHOSEN]: chosen }, options);
      const outcome = await execute(await prepare(CHOSEN, local, hub), local, hub);
      expect(outcome).toMatchObject({ ok: false, stage: "sauvegarde-securite", dataIntact: true });
      if (outcome.ok) throw new Error("blocage attendu");
      expect(outcome.message).toContain("La restauration est bloquée");
      // Rien n'a été écrit, pas même la copie de sécurité locale ni le journal.
      expect(JSON.stringify([...local.map.entries()])).toBe(beforeAll);
    }
  });

  it("5 bis. données actuelles incomplètes ou invalides : sauvegarde de sécurité impossible, donc restauration bloquée", async () => {
    const chosen = await sealed(entries(1));
    const partial = entries(2); delete partial[LEDGER_KEY];
    const corrupt = { ...entries(2), [WEALTH_KEY]: "{illisible" };
    for (const values of [partial, corrupt]) {
      const local = store(values);
      const beforeAll = JSON.stringify([...local.map.entries()]);
      const hub = github({ [CHOSEN]: chosen });
      expect(safetyPlan(local.storage).status).toBe("bloquee");
      let outcome: Awaited<ReturnType<typeof execute>> | null = null;
      try { outcome = await execute(await prepare(CHOSEN, local, hub), local, hub); } catch { /* refus dès la préparation : accepté */ }
      if (outcome) expect(outcome).toMatchObject({ ok: false, dataIntact: true });
      expect(hub.upload).not.toHaveBeenCalled();
      expect(JSON.stringify([...local.map.entries()])).toBe(beforeAll);
    }
  });

  it("6. erreur pendant l'écriture : aucune restauration partielle, état précédent rétabli", async () => {
    let armed = false;
    const local = store(entries(2, 5), (op, key) => { if (armed && op === "set" && key === LEDGER_KEY) { armed = false; throw new Error("quota dépassé"); } });
    const beforeData = local.data();
    const hub = github({ [CHOSEN]: await sealed(entries(1)) });
    const prepared = await prepare(CHOSEN, local, hub);
    armed = true;
    const outcome = await execute(prepared, local, hub);
    expect(outcome).toMatchObject({ ok: false, stage: "ecriture", dataIntact: true });
    expect(local.data()).toBe(beforeData);
    expect(local.map.has(JOURNAL_KEY)).toBe(false);
    expect(local.map.has(LAST_RESTORATION_KEY)).toBe(false);
    // La sauvegarde de sécurité déjà créée reste dans le dépôt et est signalée.
    if (outcome.ok || !outcome.safety) throw new Error("sauvegarde de sécurité signalée attendue");
    expect(hub.files.has(outcome.safety.path)).toBe(true);
    // La copie de sécurité locale est celle de l'état précédent.
    expect(parseRestoration(local.map.get(SAFETY_KEY) as string).backup.portfolio.positions.every(p => p.quantity === 5)).toBe(true);
  });

  it("7. erreur pendant la vérification finale : retour arrière intégral", async () => {
    // Un autre onglet modifie une section juste après la validation de l'écriture.
    let armed = false;
    const local = store(entries(2, 5), (op, key, map) => { if (armed && op === "remove" && key === JOURNAL_KEY) { armed = false; map.set(SIMULATIONS_KEY, JSON.stringify([])); map.set(LEDGER_KEY, JSON.stringify(emptyLedger())); } });
    const beforeData = local.data();
    const hub = github({ [CHOSEN]: await sealed(entries(1)) });
    const prepared = await prepare(CHOSEN, local, hub);
    armed = true;
    const outcome = await execute(prepared, local, hub);
    expect(outcome).toMatchObject({ ok: false, stage: "verification", dataIntact: true });
    if (outcome.ok) throw new Error("échec attendu");
    expect(outcome.message).toContain("L’état précédent a été rétabli intégralement");
    expect(local.data()).toBe(beforeData);
    expect(local.map.has(JOURNAL_KEY)).toBe(false);
    expect(local.map.has(LAST_RESTORATION_KEY)).toBe(false);
  });

  it("8. références croisées invalides : refus avant toute écriture", async () => {
    const local = store(entries(2));
    const beforeData = local.data();
    // Événement vers un compte inconnu.
    const strayLedger = JSON.parse(plain(entries(1))) as { ledger: { events: { accountId: string }[] } };
    (strayLedger.ledger.events[0] as { accountId: string }).accountId = "compte-inconnu";
    await expect(prepare(CHOSEN, local, github({ [CHOSEN]: (await encryptCompleteBackup(JSON.stringify(strayLedger), PHRASE)).content }))).rejects.toThrow();
    // Position vers un compte inconnu.
    const orphan = JSON.parse(plain(entries(1))) as { wealth: { holdings: unknown[]; accounts: { id: string }[]; classes: { id: string }[] } };
    orphan.wealth.holdings.push({ id: "fictive", name: "Fictive", accountId: "compte-inconnu", classId: orphan.wealth.classes[0]?.id, kind: "amount", quantity: 0, price: null, priceDate: null, value: 100, isin: null });
    await expect(prepare(CHOSEN, local, github({ [CHOSEN]: (await encryptCompleteBackup(JSON.stringify(orphan), PHRASE)).content }))).rejects.toThrow();
    expect(() => planRestoration(JSON.stringify(strayLedger), {})).toThrow();
    expect(local.data()).toBe(beforeData);
  });

  it("9. navigateur vierge (autre ordinateur) : restauration avec le seul dépôt et la phrase secrète, sans sauvegarde de sécurité sans objet", async () => {
    const local = store({});
    const hub = github({ [CHOSEN]: await sealed({ ...entries(1), [SNAPSHOTS_KEY]: JSON.stringify({ version: 1, enabledAt: at, backupAt: at, items: [] }) }) });
    const prepared = await prepare(CHOSEN, local, hub);
    expect(prepared.safety.status).toBe("sans-objet");
    expect(prepared.test.comparison.available).toBe(false);
    expect(local.map.size).toBe(0);
    const outcome = await execute(prepared, local, hub);
    if (!outcome.ok) throw new Error(outcome.message);
    expect(hub.upload).not.toHaveBeenCalled();
    expect(outcome.report.safety).toBeNull();
    expect(outcome.report.safetyNote).toContain("Aucune donnée à protéger");
    expect(readCompleteBackup(local.storage).backup.ledger.events).toHaveLength(1);
    expect(outcome.report.counts.every(row => row.backup === row.restored)).toBe(true);
    expect(hub.files.size).toBe(1);
  });

  it("10. confirmation absente ou données modifiées depuis le récapitulatif : rien n'est envoyé ni écrit", async () => {
    const local = store(entries(2));
    const hub = github({ [CHOSEN]: await sealed(entries(1)) });
    const prepared = await prepare(CHOSEN, local, hub);
    const beforeData = local.data();
    for (const word of ["", "restaurer", "RESTAURER ", "oui"]) expect(await execute(prepared, local, hub, word)).toMatchObject({ ok: false, stage: "confirmation", dataIntact: true });
    expect(hub.upload).not.toHaveBeenCalled();
    expect(local.data()).toBe(beforeData);
    // Une opération est enregistrée entre le récapitulatif et la confirmation.
    local.map.set(LEDGER_KEY, entries(3)[LEDGER_KEY] as string);
    const changed = local.data();
    expect(await execute(prepared, local, hub)).toMatchObject({ ok: false, stage: "donnees-modifiees" });
    expect(hub.upload).not.toHaveBeenCalled();
    expect(local.data()).toBe(changed);
  });

  it("11. jamais de mélange : une section absente de la sauvegarde est absente après restauration, même si ce navigateur en contient une", async () => {
    const snapshots = JSON.stringify({ version: 1, enabledAt: at, backupAt: at, items: [] });
    const registry = JSON.stringify(emptyRegistry());
    const bare = await sealed(entries(1));
    for (const [key, value, label] of [[SNAPSHOTS_KEY, snapshots, "Instantanés quotidiens"], [REGISTRY_KEY, registry, "Gestion financière"]] as const) {
      const local = store({ ...entries(2), [key]: value });
      const hub = github({ [CHOSEN]: bare });
      const prepared = await prepare(CHOSEN, local, hub);
      // Annoncé au récapitulatif : absentes du fichier, et celle de ce navigateur sera retirée.
      expect(prepared.absent).toEqual(["Gestion financière", "Instantanés quotidiens"]);
      expect(prepared.removed).toEqual([label]);
      expect(prepared.planned[key]).toBeNull();
      const outcome = await execute(prepared, local, hub);
      if (!outcome.ok) throw new Error(outcome.message);
      expect(local.map.has(key)).toBe(false);
      expect(outcome.report).toMatchObject({ preserved: [], absent: ["Gestion financière", "Instantanés quotidiens"], removed: [label] });
      // La sauvegarde de sécurité, elle, contient la section retirée : l'état remplacé reste récupérable.
      const safetyPath = outcome.report.safety?.path ?? "";
      const safety = JSON.parse(await decryptCompleteBackup(hub.files.get(safetyPath) ?? "", PHRASE)) as Record<string, unknown>;
      expect(safety[key === SNAPSHOTS_KEY ? "snapshots" : "financialRegistry"]).toEqual(JSON.parse(value));
    }
    // La section apparaît dans ce navigateur entre le récapitulatif et la confirmation : rien n'est envoyé ni écrit.
    const late = store(entries(2));
    const lateHub = github({ [CHOSEN]: bare });
    const prepared = await prepare(CHOSEN, late, lateHub);
    late.map.set(SNAPSHOTS_KEY, snapshots);
    const changed = late.data();
    expect(await execute(prepared, late, lateHub)).toMatchObject({ ok: false, stage: "donnees-modifiees" });
    expect(lateHub.upload).not.toHaveBeenCalled();
    expect(late.data()).toBe(changed);
    // Sauvegarde contenant toutes les sections : celles du navigateur sont remplacées par celles de la sauvegarde, sans reste.
    const full = { ...entries(1), [SNAPSHOTS_KEY]: JSON.stringify({ version: 1, enabledAt: "2026-10-01T08:00:00.000Z", backupAt: "2026-10-01T08:00:00.000Z", items: [] }), [REGISTRY_KEY]: registry };
    const local = store({ ...entries(2), [SNAPSHOTS_KEY]: snapshots, [REGISTRY_KEY]: registry });
    const hub = github({ [CHOSEN]: await sealed(full) });
    const whole = await prepare(CHOSEN, local, hub);
    expect(whole.absent).toEqual([]);
    const outcome = await execute(whole, local, hub);
    if (!outcome.ok) throw new Error(outcome.message);
    expect(JSON.parse(local.map.get(SNAPSHOTS_KEY) as string)).toEqual(JSON.parse(full[SNAPSHOTS_KEY] as string));
    expect(outcome.report.preserved).toEqual([]);
  });

  it("12. complétude : chaque section obligatoire absente ou invalide est nommée et bloque ; des simulations vides restent une section présente", async () => {
    const local = store(entries(2));
    const beforeAll = JSON.stringify([...local.map.entries()]);
    const seal = async (value: unknown) => (await encryptCompleteBackup(JSON.stringify(value), PHRASE)).content;
    for (const [field, label] of [["portfolio", "Portefeuille ETF"], ["wealth", "Patrimoine"], ["ledger", "Grand livre"], ["simulations", "Simulations"]] as const) {
      const partial = JSON.parse(plain(entries(1))) as Record<string, unknown>; delete partial[field];
      const hub = github({ [CHOSEN]: await seal(partial) });
      await expect(prepare(CHOSEN, local, hub)).rejects.toThrow(`section obligatoire absente (${label})`);
      expect(() => planRestoration(JSON.stringify(partial), {})).toThrow(`section obligatoire absente (${label})`);
      expect(hub.upload).not.toHaveBeenCalled();
    }
    const several = JSON.parse(plain(entries(1))) as Record<string, unknown>; delete several["ledger"]; several["simulations"] = null;
    expect(() => assertRestorableContent(JSON.stringify(several))).toThrow("sections obligatoires absentes (Grand livre, Simulations)");
    // Section présente mais invalide : le chemin fautif est nommé.
    const invalid = JSON.parse(plain(entries(1))) as Record<string, unknown>; invalid["simulations"] = [{ id: "" }];
    await expect(prepare(CHOSEN, local, github({ [CHOSEN]: await seal(invalid) }))).rejects.toThrow(/Sauvegarde corrompue ou incohérente : .*simulations/);
    const badRegistry = { ...(JSON.parse(plain(entries(1))) as Record<string, unknown>), financialRegistry: { version: 9 } };
    await expect(prepare(CHOSEN, local, github({ [CHOSEN]: await seal(badRegistry) }))).rejects.toThrow("Sauvegarde plus récente que cette application : section Gestion financière en version 9");
    expect(() => assertRestorableContent("{tronqué")).toThrow("Sauvegarde corrompue ou incohérente : contenu illisible");
    expect(assertRestorableContent(plain(entries(1))).kind).toBe("complete-v2");
    expect(JSON.stringify([...local.map.entries()])).toBe(beforeAll);
  });

  it("13. fichier d'essai : la marque inscrite dans le fichier l'exclut, quels que soient son nom, son empreinte et la phrase saisie", async () => {
    const OTHER = "backups/equilibre-v2-2026-12-17-09-00-00.json.enc";
    const local = store(entries(2));
    const beforeAll = JSON.stringify([...local.map.entries()]);
    const trialPlain = plain(entries(1));
    const trial = (await encryptCompleteBackup(trialPlain, PHRASE, { trial: true })).content;
    expect((JSON.parse(trial) as { purpose?: string }).purpose).toBe("essai");
    for (const phrase of [PHRASE, "une-autre-phrase-secrete"]) {
      const hub = github({ [OTHER]: trial });
      await expect(prepare(OTHER, local, hub, phrase)).rejects.toThrow("marque d’essai");
      expect(hub.upload).not.toHaveBeenCalled();
    }
    // La marque est liée au chiffrement : la retirer rend le fichier indéchiffrable, il ne devient pas une sauvegarde.
    const stripped = JSON.parse(trial) as Record<string, unknown>; delete stripped["purpose"];
    await expect(prepare(OTHER, local, github({ [OTHER]: JSON.stringify(stripped) }))).rejects.toThrow("Phrase secrète incorrecte ou sauvegarde chiffrée altérée");
    // L'ajouter à une vraie sauvegarde ne la transforme pas davantage.
    const forged = JSON.stringify({ ...(JSON.parse(await sealed(entries(1))) as Record<string, unknown>), purpose: "essai" });
    await expect(decryptCompleteBackup(forged, PHRASE)).rejects.toThrow("Phrase secrète incorrecte");
    // Le test isolé d'un fichier d'essai reste possible ; une sauvegarde normale garde son enveloppe d'origine, sans marque.
    expect(await decryptCompleteBackup(trial, PHRASE)).toBe(trialPlain);
    expect(Object.keys(JSON.parse(await sealed(entries(1))) as object)).not.toContain("purpose");
    // Le dépôt privé refuse de ranger un fichier d'essai avec les sauvegardes, avant tout appel à GitHub.
    const fetchSpy = vi.fn();
    expect(await storeEncryptedBackup(fetchSpy, "jeton-fictif", { filename: OTHER.slice("backups/".length), content: trial })).toMatchObject({ ok: false, step: "contenu" });
    expect(await storeEncryptedBackup(fetchSpy, "jeton-fictif", { filename: "../autre.json.enc", content: await sealed(entries(1)) })).toMatchObject({ ok: false, step: "contenu" });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(JSON.stringify([...local.map.entries()])).toBe(beforeAll);
  });

  it("14. envoi réel de la sauvegarde de sécurité (GitHub simulé) : création chiffrée, dépôt privé, relecture, SHA-256 ; tout échec bloque la restauration", async () => {
    type Mode = "ok" | "reseau" | "droits" | "deja-present" | "relecture-differente" | "relecture-refusee" | "relecture-reseau";
    const ROOT = "https://api.github.com/repos/shamiherve/equilibre-data/contents/";
    const chosen = await sealed(entries(1));
    // GitHub simulé au niveau HTTP : la fonction d'envoi exécutée est celle du serveur réel.
    const api = (mode: Mode) => {
      const files = new Map([[CHOSEN, chosen]]);
      const calls: { method: string; url: string; body: string }[] = [];
      const reply = (status: number, body: unknown) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
      const fetchImpl = async (url: string, init: { method: "GET" | "PUT"; headers: Record<string, string>; body?: string }) => {
        calls.push({ method: init.method, url, body: init.body ?? "" });
        if (!url.startsWith(ROOT)) throw new Error("adresse inattendue");
        if (init.headers["Authorization"] !== "Bearer jeton-fictif") return reply(401, { message: "Bad credentials" });
        const path = url.slice(ROOT.length);
        if (init.method === "PUT") {
          if (mode === "reseau") throw new TypeError("fetch failed");
          if (mode === "droits") return reply(403, { message: "Resource not accessible by integration" });
          const body = JSON.parse(init.body ?? "{}") as { content: string; sha?: string };
          if (mode === "deja-present" && !files.has(path)) files.set(path, "contenu-deja-present");
          if (files.has(path) && body.sha === undefined) return reply(422, { message: "Invalid request.\n\n\"sha\" wasn't supplied." });
          files.set(path, new TextDecoder().decode(Uint8Array.from(atob(body.content), c => c.charCodeAt(0))));
          return reply(201, { content: { sha: "fictif" } });
        }
        if (mode === "relecture-reseau") throw new TypeError("fetch failed");
        if (mode === "relecture-refusee") return reply(500, { message: "Server Error" });
        const content = files.get(path);
        if (content === undefined) return reply(404, { message: "Not Found" });
        return reply(200, mode === "relecture-differente" ? content.replace(/"ciphertext":"../, '"ciphertext":"zz') : content);
      };
      const upload = vi.fn(({ data }: { data: { filename: string; content: string } }) => storeEncryptedBackup(fetchImpl, "jeton-fictif", data));
      const download = vi.fn(async ({ data }: { data: { path: string } }): Promise<EncryptedDownloadResult> => {
        const content = files.get(data.path);
        if (content === undefined) return { ok: false, message: `Fichier absent du dépôt privé : ${data.path} (GitHub 404)`, downloadedAt: at };
        return { ok: true, path: data.path, filename: data.path.slice("backups/".length), content, size: content.length, sha256: await sha256(content), downloadedAt: at };
      });
      return { files, calls, upload, download };
    };

    // Parcours complet réussi.
    const local = store(entries(2, 5));
    const hub = api("ok");
    const outcome = await execute(await prepare(CHOSEN, local, hub), local, hub);
    if (!outcome.ok || !outcome.report.safety) throw new Error("restauration avec sauvegarde de sécurité attendue");
    expect(hub.calls.map(c => c.method)).toEqual(["PUT", "GET"]);
    expect(hub.calls.every(c => c.url === `${ROOT}${outcome.report.safety?.path}`)).toBe(true);
    expect(outcome.report.safety.path).toMatch(/^backups\/securite\/equilibre-v2-\d{4}(-\d{2}){5}\.json\.enc$/);
    const put = JSON.parse(hub.calls[0]?.body ?? "{}") as Record<string, unknown>;
    // Aucun sha transmis : GitHub ne peut que créer, jamais remplacer. Seule l'enveloppe chiffrée part.
    expect(Object.keys(put).sort()).toEqual(["content", "message"]);
    const stored = hub.files.get(outcome.report.safety.path) as string;
    expect(outcome.report.safety.sha256).toBe(await sha256(stored));
    expect(JSON.stringify(hub.calls)).not.toContain(PHRASE);
    expect(stored).not.toContain("depot-fictif");
    const kept = parseRestoration(await decryptCompleteBackup(stored, PHRASE));
    if (kept.kind !== "complete-v2") throw new Error("v2 attendue");
    expect(kept.backup.ledger.events).toHaveLength(2);
    expect(hub.files.get(CHOSEN)).toBe(chosen);

    // Chaque échec de l'envoi ou de sa vérification : aucune restauration ne commence.
    const expected: Record<Exclude<Mode, "ok">, string> = {
      reseau: "Envoi échoué", droits: "Droits insuffisants", "deja-present": "Un fichier porte déjà ce nom",
      "relecture-differente": "identité cryptographique diffère", "relecture-refusee": "relecture impossible", "relecture-reseau": "vérification impossible",
    };
    for (const mode of Object.keys(expected) as Exclude<Mode, "ok">[]) {
      const browser = store(entries(2, 5));
      const beforeAll = JSON.stringify([...browser.map.entries()]);
      const failing = api(mode);
      const failed = await execute(await prepare(CHOSEN, browser, failing), browser, failing);
      expect(failed, mode).toMatchObject({ ok: false, stage: "sauvegarde-securite", dataIntact: true, safety: null });
      if (failed.ok) throw new Error("blocage attendu");
      expect(failed.message, mode).toContain(expected[mode]);
      expect(failed.message).toContain("La restauration est bloquée");
      // Rien n'a été écrit dans le navigateur, pas même le journal ni la copie de sécurité locale.
      expect(JSON.stringify([...browser.map.entries()]), mode).toBe(beforeAll);
      expect(failing.calls.every(c => c.method === "PUT" || c.method === "GET")).toBe(true);
      expect(failing.files.get(CHOSEN)).toBe(chosen);
      if (mode === "deja-present") expect([...failing.files.values()]).toContain("contenu-deja-present");
    }
  });
});
