import { afterEach, describe, expect, it, vi } from "vitest";
import { initialPortfolio, PORTFOLIO_KEY, SIMULATIONS_KEY } from "./portfolio";
import { initialWealth, WEALTH_KEY } from "./wealth";
import { emptyLedger, eventSchema, LEDGER_KEY } from "./ledger";
import { SNAPSHOTS_KEY } from "./performance";
import { JOURNAL_KEY } from "./local-transaction";
import { parseRestoration, readCompleteBackup } from "./backup-restoration";
import { decryptCompleteBackup } from "./encrypted-backup";
import { checkBackupReadiness, createGuardedEncryptedBackup } from "./backup-guard";

// Données exclusivement fictives.
const at = "2026-11-24T12:00:00.000Z";
const deposit = () => eventSchema.parse({ id: "depot-fictif", accountId: "pea", type: "deposit", operationDate: "2026-01-05", settlementDate: "2026-01-05", timestamp: null, isin: null, instrumentId: null, instrumentName: "", quantity: null, executionPrice: null, amount: 1000, fees: 0, taxes: 0, withholding: 0, currency: "EUR", fxRate: 1, splitRatio: null, transferId: null, source: { broker: "fortuneo", file: "essai-fictif.csv", sheet: "CSV", row: 2, reference: "essai", importedAt: at } });
function store(entries: Record<string, string>) {
  const map = new Map(Object.entries(entries));
  return { map, getItem: (key: string) => map.get(key) ?? null };
}
function complete() {
  const portfolio = initialPortfolio();
  portfolio.positions = portfolio.positions.map(p => ({ ...p, quantity: 3, price: 25, priceDate: "2026-11-23" }));
  const wealth = initialWealth();
  const ledger = emptyLedger(); ledger.events.push(deposit());
  return { portfolio, wealth, ledger };
}
const entries = (d: ReturnType<typeof complete>): Record<string, string> => ({ [PORTFOLIO_KEY]: JSON.stringify(d.portfolio), [WEALTH_KEY]: JSON.stringify(d.wealth), [LEDGER_KEY]: JSON.stringify(d.ledger) });
const blocked = (s: Pick<Storage, "getItem">) => { const r = checkBackupReadiness(s); if (r.ok) throw new Error("envoi autorisé à tort"); return r; };

afterEach(() => vi.restoreAllMocks());

describe("garde-fou avant sauvegarde chiffrée GitHub", () => {
  it("1. refuse un navigateur sans données initialisées, alors que l'export local y verrait un état initial valide", () => {
    const s = store({});
    expect(() => readCompleteBackup(s)).not.toThrow();
    const r = blocked(s);
    expect(r.kind).toBe("vide"); expect(r.section).toBe("Données locales"); expect(r.message).toContain("aucune donnée Équilibre");
  });

  it.each([[PORTFOLIO_KEY, "Portefeuille ETF"], [WEALTH_KEY, "Patrimoine"], [LEDGER_KEY, "Grand livre"]])("2. refuse une section obligatoire absente (%s)", (key, label) => {
    const all = entries(complete()); delete all[key];
    const r = blocked(store(all));
    expect(r.kind).toBe("incomplete"); expect(r.section).toBe(label); expect(r.message).toContain("obligatoire");
  });

  it("2 bis. accepte l'absence des sections facultatives et bloque une écriture interrompue", () => {
    const all = entries(complete());
    expect(checkBackupReadiness(store(all)).ok).toBe(true);
    expect(blocked(store({ ...all, [JOURNAL_KEY]: "{}" })).kind).toBe("incomplete");
  });

  it("3. refuse une section vide alors qu'elle devrait contenir des données", () => {
    const d = complete(); d.ledger.events = [];
    const snapshots = { version: 1, enabledAt: at, backupAt: at, items: [{ date: "2026-11-23", at, total: 300, pea: 300, cto: 0, perfPea: null, perfCto: null, perfGlobal: null }] };
    const r = blocked(store({ ...entries(d), [SNAPSHOTS_KEY]: JSON.stringify(snapshots) }));
    expect(r.kind).toBe("incomplete"); expect(r.section).toBe("Grand livre"); expect(r.message).toContain("1 instantané");
  });

  it("3 bis. refuse un portefeuille enregistré mais jamais constitué (état initial, aucune opération)", () => {
    const r = blocked(store({ [PORTFOLIO_KEY]: JSON.stringify(initialPortfolio()), [WEALTH_KEY]: JSON.stringify(initialWealth()), [LEDGER_KEY]: JSON.stringify(emptyLedger()) }));
    expect(r.kind).toBe("vide"); expect(r.section).toBe("Portefeuille");
  });

  it("4. accepte un portefeuille valide sans position investie (liquidités seules)", () => {
    const d = complete(); d.portfolio = initialPortfolio();
    const r = checkBackupReadiness(store(entries(d)));
    expect(r.ok && r.state).toBe("sans-position");
  });

  it("5. accepte un portefeuille normal complet et produit exactement la sauvegarde v2 habituelle", () => {
    const s = store({ ...entries(complete()), [SIMULATIONS_KEY]: "[]", "equilibre.theme.v1": "dark" });
    const r = checkBackupReadiness(s);
    if (!r.ok) throw new Error(r.message);
    expect(r.state).toBe("complet");
    const direct = readCompleteBackup(s);
    expect({ ...r.backup.backup, exportedAt: "" }).toEqual({ ...direct.backup, exportedAt: "" });
    expect(parseRestoration(r.backup.content).kind).toBe("complete-v2");
  });

  it("6. refuse des références invalides entre comptes, positions et événements", () => {
    const a = complete(); a.wealth.holdings = a.wealth.holdings.map((h, i) => i === 0 ? { ...h, accountId: "compte-inconnu" } : h);
    const first = blocked(store(entries(a)));
    expect(first.kind).toBe("invalide"); expect(first.section).toBe("Patrimoine"); expect(first.message).toContain("compte inconnu");
    const b = complete(); b.wealth.holdings = b.wealth.holdings.map((h, i) => i === 0 ? { ...h, classId: "classe-inconnue" } : h);
    expect(blocked(store(entries(b))).message).toContain("classe inconnue");
    const c = complete(); c.ledger.events = [{ ...deposit(), accountId: "compte-inconnu" }];
    const third = blocked(store(entries(c)));
    expect(third.kind).toBe("invalide"); expect(third.section).toBe("Grand livre");
  });

  it("7. refuse des données corrompues ou mal formées en nommant la section", () => {
    const all = entries(complete());
    const cases: [Record<string, string>, string][] = [
      [{ ...all, [LEDGER_KEY]: "{\"version\":1,\"events\":[" }, "Grand livre"],
      [{ ...all, [PORTFOLIO_KEY]: JSON.stringify({ positions: "x" }) }, "Portefeuille ETF"],
      [{ ...all, [WEALTH_KEY]: JSON.stringify({ ...initialWealth(), accounts: [] }) }, "Patrimoine"],
      [{ ...all, [SIMULATIONS_KEY]: "{}" }, "Simulations"],
      [{ ...all, "equilibre.theme.v1": "violet" }, "Thème"],
      [{ ...all, [SNAPSHOTS_KEY]: JSON.stringify({ version: 2 }) }, "Instantanés"],
      [{ ...all, "equilibre.financial-registry.v1": "null" }, "Gestion financière"],
    ];
    for (const [data, section] of cases) { const r = blocked(store(data)); expect(r.kind).toBe("invalide"); expect(r.section).toBe(section); }
  });

  it("ne lit que le stockage : aucune écriture possible pendant le contrôle", () => {
    const s = store({ ...entries(complete()) }); const before = JSON.stringify([...s.map]);
    checkBackupReadiness(s); checkBackupReadiness(store({}));
    expect(JSON.stringify([...s.map])).toBe(before);
  });
});

describe("envoi protégé", () => {
  const passphrase = "phrase fictive assez longue";
  it("ne chiffre rien et n'appelle jamais GitHub quand le contrôle échoue", async () => {
    const importKey = vi.spyOn(crypto.subtle, "importKey"); const encrypt = vi.spyOn(crypto.subtle, "encrypt");
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const corrupted = { ...entries(complete()), [LEDGER_KEY]: "illisible" };
    const partial = entries(complete()); delete partial[WEALTH_KEY];
    for (const data of [{}, partial, corrupted]) {
      const upload = vi.fn();
      const outcome = await createGuardedEncryptedBackup(store(data), passphrase, upload);
      expect(outcome.status).toBe("blocked");
      expect(upload).not.toHaveBeenCalled();
    }
    expect(importKey).not.toHaveBeenCalled(); expect(encrypt).not.toHaveBeenCalled(); expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("conserve le mécanisme actuel en cas de succès : même nom, même enveloppe déchiffrable, un seul envoi", async () => {
    const s = store(entries(complete()));
    const upload = vi.fn(async (input: { data: { filename: string; content: string } }) => ({ ok: true as const, received: input.data }));
    const outcome = await createGuardedEncryptedBackup(s, passphrase, upload);
    if (outcome.status !== "sent") throw new Error("envoi bloqué à tort");
    expect(upload).toHaveBeenCalledTimes(1);
    const { filename, content } = outcome.response.received;
    expect(filename).toMatch(/^equilibre-v2-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}\.json\.enc$/);
    const plain = await decryptCompleteBackup(content, passphrase);
    const restored = parseRestoration(plain);
    expect(restored.kind).toBe("complete-v2");
    expect(JSON.parse(plain).ledger.events).toHaveLength(1);
    expect(content).not.toContain("depot-fictif");
  }, 30000);
});
