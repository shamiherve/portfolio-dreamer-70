import { describe, expect, it } from "vitest";
import fullV2 from "./__fixtures__/equilibre-v2-complet-fictif.json?raw";
import bareV2 from "./__fixtures__/equilibre-v2-sans-sections-facultatives-fictif.json?raw";
import sealedV2 from "./__fixtures__/equilibre-v2-complet-fictif.json.enc?raw";
import sealedTrial from "./__fixtures__/equilibre-v2-essai-fictif.json.enc?raw";
import { BackupCompatibilityError, classifyBackupError, type BackupFamily } from "./backup-compatibility";
import { CURRENT_BACKUP_VERSION, MIGRATIONS, migrateBackup, type Migration } from "./backup-migrations";
import { OPTIONAL_SECTION_RULES, parseRestoration, readCompleteBackup, restoreBackup, snapshot } from "./backup-restoration";
import { decryptCompleteBackup, encryptCompleteBackup, encryptedBackupEnvelopeSchema, isTrialBackup, PBKDF2_ITERATIONS, READABLE_ITERATIONS, readEncryptedEnvelope } from "./encrypted-backup";
import { generateFullBackup } from "./full-backup";
import { REGISTRY_KEY } from "./financial-registry";
import { DATA_KEYS, SAFETY_KEY, type LocalStorageAccess } from "./local-transaction";
import { SNAPSHOTS_KEY } from "./performance";
import { initialPortfolio, PORTFOLIO_KEY } from "./portfolio";
import { initialWealth, WEALTH_KEY } from "./wealth";
import { LEDGER_KEY } from "./ledger";
import { assertRestorableContent, planRestoration } from "./remote-restoration";
import { simulateEncryptedRestoration } from "./encrypted-restoration-test";

// Fichiers figés, entièrement fictifs, écrits par la version de l'application du 18/12/2026. Ils ne doivent jamais
// être régénérés : toute évolution du modèle doit continuer à les restaurer, au besoin par une migration.
const PHRASE = "phrase-fictive-figee-2026";
const at = "2026-11-24T12:00:00.000Z";

function memory(values: Record<string, string | null> = {}): LocalStorageAccess & { map: Map<string, string> } {
  const map = new Map<string, string>();
  for (const [key, value] of Object.entries(values)) if (value !== null) map.set(key, value);
  return { map, getItem: key => map.get(key) ?? null, setItem: (key, value) => { map.set(key, value); }, removeItem: key => { map.delete(key); } };
}
const family = (run: () => unknown): BackupFamily | "aucune" => {
  try { run(); return "aucune"; } catch (cause) { return cause instanceof BackupCompatibilityError ? cause.family : classifyBackupError(cause).family; }
};
const familyAsync = async (run: () => Promise<unknown>): Promise<BackupFamily | "aucune" | "autre"> => {
  try { await run(); return "aucune"; } catch (cause) { return cause instanceof BackupCompatibilityError ? cause.family : "autre"; }
};
const edit = (json: string, change: (backup: Record<string, any>) => void) => { const backup = JSON.parse(json) as Record<string, any>; change(backup); return JSON.stringify(backup); };
/** État actuel d'un navigateur, bâti à partir d'une sauvegarde modifiée : le portefeuille a évolué depuis. */
function browser(json: string, change: (backup: Record<string, any>) => void = () => {}): Record<string, string | null> {
  const scratch = memory();
  restoreBackup(scratch, parseRestoration(edit(json, change)));
  return snapshot(scratch);
}

describe("fichiers figés : les sauvegardes v2 existantes restent restaurables", () => {
  it("1. sauvegarde v2 complète figée : lue sans migration, texte d'origine intact, restaurée à l'identique", () => {
    const before = fullV2;
    const migrated = migrateBackup(fullV2);
    expect(migrated).toEqual({ json: fullV2, from: 2, applied: [], legacyEtf: false });
    const plan = planRestoration(fullV2, {});
    expect(plan.absent).toEqual([]);
    const summary = simulateEncryptedRestoration(fullV2);
    expect(summary).toMatchObject({ positionsEtf: 4, accounts: 3, events: 3, simulations: 1, registry: true, snapshots: true });
    // Chaque section restaurée est exactement celle du fichier figé.
    const source = JSON.parse(fullV2) as Record<string, unknown>;
    expect(JSON.parse(plan.planned[PORTFOLIO_KEY] ?? "")).toEqual(source["portfolio"]);
    expect(JSON.parse(plan.planned[WEALTH_KEY] ?? "")).toEqual(source["wealth"]);
    expect(JSON.parse(plan.planned[LEDGER_KEY] ?? "")).toEqual(source["ledger"]);
    expect(JSON.parse(plan.planned[REGISTRY_KEY] ?? "")).toEqual(source["financialRegistry"]);
    expect(JSON.parse(plan.planned[SNAPSHOTS_KEY] ?? "")).toEqual(source["snapshots"]);
    expect(fullV2).toBe(before);
  });

  it("2. sauvegarde v2 figée sans Gestion financière ni Instantanés : restaurable, sections annoncées absentes", () => {
    const plan = planRestoration(bareV2, {});
    expect(plan.absent).toEqual(["Gestion financière", "Instantanés quotidiens"]);
    expect(plan.removed).toEqual([]);
    expect(plan.planned[REGISTRY_KEY]).toBeNull();
    expect(plan.planned[SNAPSHOTS_KEY]).toBeNull();
  });

  it("3. enveloppe chiffrée figée : toujours déchiffrable, contenu identique au fichier figé, puis restaurable", async () => {
    const envelope = readEncryptedEnvelope(sealedV2);
    expect(envelope).toMatchObject({ version: 1, backupVersion: 2, cipher: "AES-256-GCM", kdf: "PBKDF2-SHA-256", iterations: 600_000 });
    expect(await decryptCompleteBackup(sealedV2, PHRASE)).toBe(fullV2);
    await expect(decryptCompleteBackup(sealedV2, "une-autre-phrase-fictive")).rejects.toThrow("Phrase secrète incorrecte");
    expect(isTrialBackup(sealedV2)).toBe(false);
  });

  it("4. enveloppe d'essai figée : toujours reconnue par sa marque et déchiffrable seulement avec elle", async () => {
    expect(isTrialBackup(sealedTrial)).toBe(true);
    expect(await decryptCompleteBackup(sealedTrial, PHRASE)).toBe(bareV2);
    const stripped = edit(sealedTrial, e => { delete e["purpose"]; });
    await expect(decryptCompleteBackup(stripped, PHRASE)).rejects.toThrow("Phrase secrète incorrecte");
  });
});

describe("paramètres de chiffrement : la lecture suit le fichier, pas le réglage d'écriture", () => {
  it("5. le plancher de lecture reste celui des premières sauvegardes, quel que soit le réglage d'écriture", () => {
    expect(READABLE_ITERATIONS.min).toBe(600_000);
    expect(PBKDF2_ITERATIONS).toBeGreaterThanOrEqual(READABLE_ITERATIONS.min);
    expect(PBKDF2_ITERATIONS).toBeLessThanOrEqual(READABLE_ITERATIONS.max);
  });

  it("6. une enveloppe chiffrée avec un autre nombre d'itérations est lue avec le paramètre qu'elle déclare", async () => {
    const iterations = 750_000;
    const bytes = (b64: string) => Uint8Array.from(atob(b64), c => c.charCodeAt(0));
    const b64 = (data: Uint8Array) => btoa(String.fromCharCode(...data));
    const salt = crypto.getRandomValues(new Uint8Array(32)); const iv = crypto.getRandomValues(new Uint8Array(12));
    const material = await crypto.subtle.importKey("raw", new TextEncoder().encode(PHRASE), "PBKDF2", false, ["deriveKey"]);
    const key = await crypto.subtle.deriveKey({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, material, { name: "AES-GCM", length: 256 }, false, ["encrypt"]);
    const cipher = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: new TextEncoder().encode("equilibre-full-backup-v2"), tagLength: 128 }, key, new TextEncoder().encode(bareV2));
    const other = JSON.stringify({ ...JSON.parse(sealedV2), iterations, salt: b64(salt), iv: b64(iv), ciphertext: b64(new Uint8Array(cipher)) });
    expect(bytes(b64(salt))).toEqual(salt);
    expect(await decryptCompleteBackup(other, PHRASE)).toBe(bareV2);
    // L'enveloppe écrite aujourd'hui garde son contrôle strict : ce fichier ne pourrait pas être envoyé comme une sauvegarde neuve.
    expect(encryptedBackupEnvelopeSchema.safeParse(JSON.parse(other)).success).toBe(false);
    expect(encryptedBackupEnvelopeSchema.safeParse(JSON.parse(sealedV2)).success).toBe(true);
  });

  it("7. enveloppes refusées, chacune dans sa famille, avec un message en français", async () => {
    const cases: [string, (e: Record<string, any>) => void, BackupFamily, RegExp][] = [
      ["version d'enveloppe future", e => { e["version"] = 2; }, "version-future", /enveloppe chiffrée en version 2/],
      ["version de sauvegarde future", e => { e["backupVersion"] = 3; }, "version-future", /sauvegarde chiffrée en version 3/],
      ["méthode de chiffrement inconnue", e => { e["cipher"] = "XChaCha20-Poly1305"; }, "version-future", /méthode de chiffrement inconnue/],
      ["champ inconnu", e => { e["compression"] = "gzip"; }, "version-future", /champ inconnu \(compression\)/],
      ["itérations sous le plancher", e => { e["iterations"] = 1000; }, "corrompue", /hors des bornes/],
      ["itérations démesurées", e => { e["iterations"] = 500_000_000; }, "corrompue", /hors des bornes/],
      ["champ obligatoire absent", e => { delete e["salt"]; }, "corrompue", /salt/],
      ["version de sauvegarde ancienne", e => { e["backupVersion"] = 1; }, "ancienne-non-migrable", /version 1/],
    ];
    for (const [label, change, expected, message] of cases) {
      const altered = edit(sealedV2, change);
      expect(await familyAsync(() => decryptCompleteBackup(altered, PHRASE)), label).toBe(expected);
      await expect(decryptCompleteBackup(altered, PHRASE), label).rejects.toThrow(message);
      await expect(decryptCompleteBackup(altered, PHRASE), label).rejects.not.toThrow(/Invalid input|expected/);
    }
    expect(await familyAsync(() => decryptCompleteBackup("{tronqué", PHRASE))).toBe("corrompue");
    expect(await familyAsync(() => decryptCompleteBackup(JSON.stringify({ test: "connexion" }), PHRASE))).toBe("corrompue");
  });
});

describe("migrations ordonnées, en mémoire", () => {
  // Chaîne fictive : le format « actuel » de l'essai est la version 4.
  const chain: Migration[] = [
    { from: 3, to: 4, label: "v3 → v4 : champ note ajouté", apply: b => ({ ...b, version: 4, note: `${String(b["note"] ?? "")}|v4` }) },
    { from: 2, to: 3, label: "v2 → v3 : champ note ajouté", apply: b => { b["version"] = 3; b["note"] = "v3"; return b; } },
  ];

  it("8. le registre réel est cohérent : la version 2 est le format actuel, aucune étape n'est en attente", () => {
    expect(CURRENT_BACKUP_VERSION).toBe(2);
    expect(MIGRATIONS.every(m => m.to === m.from + 1 && m.to <= CURRENT_BACKUP_VERSION)).toBe(true);
    expect(new Set(MIGRATIONS.map(m => m.from)).size).toBe(MIGRATIONS.length);
  });

  it("9. les étapes s'appliquent dans l'ordre des versions, quel que soit l'ordre du registre, sans toucher au texte d'origine", () => {
    const original = fullV2;
    const result = migrateBackup(original, chain, 4);
    expect(result.applied).toEqual(["v2 → v3 : champ note ajouté", "v3 → v4 : champ note ajouté"]);
    expect(result.from).toBe(2);
    const migrated = JSON.parse(result.json) as Record<string, unknown>;
    expect(migrated["version"]).toBe(4);
    expect(migrated["note"]).toBe("v3|v4");
    // Le fichier d'origine est strictement inchangé et le reste du contenu est repris tel quel.
    expect(original).toBe(fullV2);
    expect((JSON.parse(original) as Record<string, unknown>)["version"]).toBe(2);
    expect(migrated["ledger"]).toEqual((JSON.parse(original) as Record<string, unknown>)["ledger"]);
    // Une sauvegarde déjà au format actuel n'est pas réécrite.
    expect(migrateBackup(result.json, chain, 4)).toMatchObject({ json: result.json, applied: [] });
  });

  it("10. une étape manquante, en échec ou un registre incohérent ne produit jamais une sauvegarde à moitié migrée", () => {
    expect(family(() => migrateBackup(fullV2, chain.slice(0, 1), 4))).toBe("ancienne-non-migrable");
    expect(() => migrateBackup(fullV2, chain.slice(0, 1), 4)).toThrow(/version 2 : aucune migration vers la version 4/);
    const failing: Migration[] = [{ from: 2, to: 3, label: "étape fictive", apply: () => { throw new Error("donnée ambiguë"); } }];
    expect(() => migrateBackup(fullV2, failing, 3)).toThrow(/Ancienne sauvegarde sans migration fiable : la migration « étape fictive » a échoué \(donnée ambiguë\)/);
    expect(() => migrateBackup(fullV2, [...chain, { ...chain[0] as Migration }], 4)).toThrow(/Registre des migrations incohérent/);
    expect(() => migrateBackup(fullV2, [{ from: 2, to: 4, label: "saut", apply: b => b }], 4)).toThrow(/Registre des migrations incohérent/);
    expect(() => migrateBackup(fullV2, [{ from: 2, to: 3, label: "oubli", apply: b => b }], 3)).toThrow(/incohérente : version 3 attendue/);
  });

  it("11. sauvegarde complète v1 : refusée avec son motif, sans grand livre vide inventé ; elle reste lisible", () => {
    const v1 = generateFullBackup({ portfolio: initialPortfolio(), wealth: initialWealth(), simulations: [], theme: null }, at);
    expect(family(() => parseRestoration(v1.content))).toBe("ancienne-non-migrable");
    expect(() => assertRestorableContent(v1.content)).toThrow(/Ancienne sauvegarde sans migration fiable : sauvegarde complète v1 : elle ne contient pas le grand livre.*Aucune migration fiable.*aucun grand livre vide.*consultable et téléchargeable.*Restauration refusée/);
    expect(() => planRestoration(v1.content, {})).toThrow(/sans migration fiable/);
    // Consultation inchangée : le fichier v1 se lit toujours, seul son usage comme sauvegarde complète est refusé.
    expect(v1.backup.portfolio.positions).toHaveLength(4);
  });
});

describe("classement des refus : version plus récente, ancienne non migrable, corrompue", () => {
  it("12. version future inconnue et champs inconnus : jamais ignorés, classés « plus récente »", () => {
    const cases: [string, (b: Record<string, any>) => void, RegExp][] = [
      ["version 3", b => { b["version"] = 3; }, /version 3, alors que cette application lit jusqu’à la version 2/],
      ["champ inconnu à la racine", b => { b["nouvelleSection"] = {}; }, /nouvelleSection : champ inconnu/],
      ["champ inconnu dans le portefeuille", b => { b["portfolio"]["nouveauChamp"] = 1; }, /portfolio\.nouveauChamp : champ inconnu/],
      ["champ inconnu dans le grand livre", b => { b["ledger"]["events"][0]["nouveauChamp"] = 1; }, /champ inconnu \(nouveauChamp\)/],
      ["champ inconnu dans la gestion financière", b => { b["financialRegistry"]["accounts"][0]["nouveauChamp"] = 1; }, /champ inconnu \(nouveauChamp\)/],
      ["champ inconnu dans les instantanés", b => { b["snapshots"]["nouveauChamp"] = 1; }, /champ inconnu \(nouveauChamp\)/],
      ["sous-version future du grand livre", b => { b["ledger"]["version"] = 2; }, /section Grand livre en version 2/],
      ["sous-version future du patrimoine", b => { b["wealth"]["version"] = 2; }, /section Patrimoine en version 2/],
      ["sous-version future des instantanés", b => { b["snapshots"]["version"] = 5; }, /section Instantanés quotidiens en version 5/],
    ];
    for (const [label, change, message] of cases) {
      const altered = edit(fullV2, change);
      expect(family(() => assertRestorableContent(altered)), label).toBe("version-future");
      expect(() => assertRestorableContent(altered), label).toThrow(message);
      expect(() => assertRestorableContent(altered), label).toThrow(/^Sauvegarde plus récente que cette application : .*Restauration refusée$/);
    }
  });

  it("13. référence interne invalide, structure abîmée, section obligatoire absente : classées « corrompue »", () => {
    const cases: [string, (b: Record<string, any>) => void, RegExp][] = [
      ["opération vers un compte inexistant", b => { b["ledger"]["events"][0]["accountId"] = "fantome"; }, /Grand livre : compte inconnu/],
      ["position vers un compte inexistant", b => { b["wealth"]["holdings"][0]["accountId"] = "fantome"; }, /Compte inconnu/],
      ["valorisation vers un instrument inexistant", b => { b["financialRegistry"]["valuations"][0]["instrumentId"] = "fantome"; }, /instrument\/compte incohérent/],
      ["champ obligatoire absent", b => { delete b["wealth"]["updatedAt"]; }, /wealth\.updatedAt : valeur absente ou de type inattendu/],
      ["type d'opération inconnu", b => { b["ledger"]["events"][0]["type"] = "coupon_futur"; }, /events\.0\.type : valeur non reconnue/],
      ["grand livre absent", b => { delete b["ledger"]; }, /section obligatoire absente \(Grand livre\)/],
      ["numéro de version invalide", b => { b["version"] = "2"; }, /numéro de version absent ou invalide/],
      ["format inconnu", b => { b["format"] = "autre-chose"; }, /format de sauvegarde non reconnu/],
    ];
    for (const [label, change, message] of cases) {
      const altered = edit(fullV2, change);
      expect(family(() => assertRestorableContent(altered)), label).toBe("corrompue");
      expect(() => assertRestorableContent(altered), label).toThrow(message);
      expect(() => assertRestorableContent(altered), label).not.toThrow(/Invalid input|Invalid option/);
    }
    expect(family(() => assertRestorableContent(fullV2.slice(0, 300)))).toBe("corrompue");
    expect(family(() => assertRestorableContent("[]"))).toBe("corrompue");
  });

  it("14. un champ facultatif absent n'est pas une incompatibilité", () => {
    const lighter = edit(fullV2, b => {
      delete b["portfolio"]["quoteHistory"]; delete b["portfolio"]["feedUpdatedAt"]; delete b["portfolio"]["quotesCheckedAt"];
      for (const position of b["portfolio"]["positions"]) { delete position["tradeTimestamp"]; delete position["quoteUpdatedAt"]; delete position["priceSource"]; }
      delete b["ledger"]["journal"]; delete b["wealth"]["categories"]; delete b["wealth"]["targetHistory"]; delete b["wealth"]["marketMeta"];
      delete b["financialRegistry"]["journal"]; delete b["financialRegistry"]["etfTargets"];
      for (const event of b["ledger"]["events"]) { delete event["source"]["origin"]; delete event["source"]["positionApplied"]; delete event["source"]["originalColumns"]; }
    });
    expect(family(() => planRestoration(lighter, {}))).toBe("aucune");
  });
});

describe("évolution normale du portefeuille : jamais un motif de refus", () => {
  it("15. navigateur actuel avec des comptes, instruments, positions, opérations et cibles en plus, en moins ou modifiés", () => {
    const currents: [string, Record<string, string | null>][] = [
      ["navigateur vierge", {}],
      ["identique", browser(fullV2)],
      ["positions et opérations supprimées, quantités et cibles modifiées", browser(bareV2, b => {
        b["portfolio"]["positions"] = b["portfolio"]["positions"].slice(0, 2).map((p: Record<string, unknown>) => ({ ...p, quantity: 99 }));
        b["portfolio"]["budget"] = 4321;
        b["ledger"]["events"] = b["ledger"]["events"].slice(0, 1);
        b["ledger"]["journal"] = [];
        b["detachedTransactionPositionIds"] = ["etf-supprime"];
        b["portfolio"]["transactions"] = b["portfolio"]["transactions"].filter((t: Record<string, unknown>) => t["positionId"] === "etf-supprime");
      })],
      ["comptes, instruments et valorisations ajoutés", browser(fullV2, b => {
        b["wealth"]["accounts"].push({ id: "compte-ajoute", name: "Compte ajouté fictif", target: 0, fractionalAllowed: true });
        b["wealth"]["holdings"].push({ id: "ligne-ajoutee", name: "Ligne ajoutée fictive", isin: "", ticker: "", exchange: "", accountId: "compte-ajoute", classId: b["wealth"]["classes"][0]["id"], kind: "value", currency: "EUR", quantity: 0, price: null, fxRate: 1, fractional: false, value: 777, priceDate: "2026-12-01" });
        b["financialRegistry"]["instruments"].push({ ...b["financialRegistry"]["instruments"][0], id: "fonds-ajoute", name: "Fonds ajouté fictif" });
        b["snapshots"]["items"].push({ ...b["snapshots"]["items"][0], date: "2026-11-24", total: 2000 });
      })],
    ];
    const reference = planRestoration(fullV2, {}).planned;
    for (const [label, current] of currents) {
      const plan = planRestoration(fullV2, current);
      // Retour à l'état sauvegardé, pas une fusion : le résultat ne dépend pas de l'état actuel.
      expect(plan.planned, label).toEqual(reference);
    }
    // Sens inverse : une ancienne sauvegarde plus pauvre que le navigateur actuel.
    const rich = browser(fullV2);
    const plan = planRestoration(bareV2, rich);
    expect(plan.planned).toEqual(planRestoration(bareV2, {}).planned);
    expect(plan.removed).toEqual(["Gestion financière", "Instantanés quotidiens"]);
  });
});

describe("même règle quelle que soit la provenance du fichier", () => {
  it("16. restauration par fichier local : sections absentes retirées, jamais complétées ; identique au résultat préparé pour GitHub", () => {
    const current = browser(fullV2);
    const local = memory(current);
    expect(local.getItem(REGISTRY_KEY)).not.toBeNull();
    expect(local.getItem(SNAPSHOTS_KEY)).not.toBeNull();
    const planned = planRestoration(bareV2, current).planned;
    restoreBackup(local, parseRestoration(bareV2), snapshot(local));
    expect(snapshot(local)).toEqual(planned);
    for (const rule of OPTIONAL_SECTION_RULES) expect(local.getItem(rule.key), rule.label).toBeNull();
    // La copie de sécurité locale conserve l'état remplacé, sections retirées comprises ; elle le rétablit intégralement.
    const safety = local.getItem(SAFETY_KEY) ?? "";
    expect(Object.keys(JSON.parse(safety) as object)).toEqual(expect.arrayContaining(["financialRegistry", "snapshots"]));
    restoreBackup(local, parseRestoration(safety));
    const readable = (value: string | null) => { try { return JSON.parse(value ?? "null") as unknown; } catch { return value; } };
    for (const key of DATA_KEYS) expect(readable(local.getItem(key)), key).toEqual(readable(current[key] ?? null));
  });

  it("17. une sauvegarde produite aujourd'hui reste lisible par la même chaîne (aller-retour chiffré complet)", async () => {
    const today = readCompleteBackup(memory(browser(fullV2))).content;
    const sealed = await encryptCompleteBackup(today, PHRASE);
    expect(readEncryptedEnvelope(sealed.content).iterations).toBe(PBKDF2_ITERATIONS);
    expect(planRestoration(await decryptCompleteBackup(sealed.content, PHRASE), {}).absent).toEqual([]);
  });
});
