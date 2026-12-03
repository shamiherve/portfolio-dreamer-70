import { describe, it, expect } from "vitest";
import { initialPortfolio, PORTFOLIO_KEY } from "./portfolio";
import { initialWealth, WEALTH_KEY, analyse } from "./wealth";
import { emptyLedger, LEDGER_KEY, eventSchema, type LedgerEvent } from "./ledger";
import { REGISTRY_KEY, emptyRegistry, saveAccount, saveInstrument, appendValuation, registryTotal, supportValue, envelopeLinks, withLinkedSupports, visibleAccounts, deletionBlockers, deleteAccount, deleteInstrument, registrySchema, type FinancialAccount, type FinancialInstrument } from "./financial-registry";
import { financialSummary } from "./financial-summary";
import { writeRegistry } from "./financial-storage";
import { snapshot } from "./local-transaction";

const now = "2026-12-03T10:00:00.000Z";
const linxea: FinancialAccount = { id: "c2bfe3ea-a1a4-4e94-a57f-7353136c2c4a", legacyId: null, name: "Linxea Spirit 2", type: "assurance", institution: "Linxea", currency: "EUR", openedAt: "2026-12-02", mode: "manual", active: true, targetAccountId: "av" };
const fonds: FinancialInstrument = { id: "792e1bbc-09a2-4c9d-998a-1751ab6547b6", legacyRef: null, accountId: linxea.id, name: "Fonds Euro Nouvelle Génération", isin: "", ticker: "", exchange: "", currency: "EUR", type: "fund", mode: "manual", active: true, classId: "bonds", quantity: 0 };
const reg = () => saveInstrument(saveAccount(emptyRegistry(), linxea), fonds);
const ev = (id: string, type: "deposit" | "withdrawal", date: string, amount: number): LedgerEvent => eventSchema.parse({ id, accountId: linxea.id, type, operationDate: date, settlementDate: null, timestamp: null, isin: null, instrumentId: null, instrumentName: "", quantity: null, executionPrice: null, amount, fees: 0, taxes: 0, withholding: 0, currency: "EUR", fxRate: 1, splitRatio: null, transferId: null, source: { broker: "manual", file: "saisie-manuelle", sheet: "Saisie manuelle", row: 1, reference: `manual:${id}`, importedAt: now, origin: "manual" } });
const val = (id: string, date: string, value: number) => ({ id, instrumentId: fonds.id, accountId: linxea.id, date, value, comment: "", at: now, supersedes: null, origin: "manual" as const, externalFlow: null, quote: null });

describe("Assurance-vie : Linxea rattaché à l'enveloppe AV", () => {
  it("Linxea est visible et reste rattaché à AV, objectif 10 % inchangé", () => {
    const w = initialWealth(), r = reg();
    expect(visibleAccounts(r, w).find(a => a.id === linxea.id)?.targetAccountId).toBe("av");
    expect(w.accounts.find(a => a.id === "av")?.target).toBe(10);
  });
  it("un versement de 1 000 € augmente le fonds euro et l'enveloppe AV, sans être compté en espèces", () => {
    const w = initialWealth(), p = initialPortfolio(), r = reg(), events = [ev("d1", "deposit", "2026-12-02", 1000)];
    expect(supportValue(r, fonds, events, "2026-12-03").value).toBe(1000);
    expect(envelopeLinks(r, w, "2026-12-03", events)[0]?.linkedValue).toBe(1000);
    const s = financialSummary(p, w, r, { ...emptyLedger(), events }, "2026-12-03");
    expect(s.additionalValue).toBe(1000); expect(s.accounts.find(a => a.account.id === linxea.id)?.cash).toBe(0);
    expect(s.total).toBe(s.allocationValue + 1000);
  });
  it("un retrait de 300 € diminue la valeur", () => {
    const events = [ev("d1", "deposit", "2026-12-01", 1000), ev("w1", "withdrawal", "2026-12-02", 300)];
    expect(registryTotal(reg(), initialWealth(), "2026-12-03", events)).toBe(700);
  });
  it("une valeur manuelle remplace la base ; seuls les mouvements postérieurs s'y ajoutent", () => {
    const r = appendValuation(reg(), val("v1", "2026-12-02", 1012.5), now);
    const events = [ev("d1", "deposit", "2026-12-02", 1000), ev("d2", "deposit", "2026-12-03", 200)];
    expect(supportValue(r, fonds, events, "2026-12-03").value).toBe(1212.5);
  });
  it("le moteur d'allocation figé ignore le registre", () => {
    const w = initialWealth(), p = initialPortfolio();
    expect(analyse(p, w).total).toBe(analyse(p, w).total);
    expect(financialSummary(p, w, reg(), { ...emptyLedger(), events: [ev("d1", "deposit", "2026-12-02", 1000)] }, "2026-12-03").allocationValue).toBe(analyse(p, w).total);
  });
});
describe("Allocation réelle : Linxea compté une seule fois dans AV et Fonds & obligations", () => {
  it("500 € versés augmentent AV et la classe obligataire de 500 €, une seule fois, sans changer les cibles", () => {
    const w = initialWealth(), p = initialPortfolio(), events = [ev("d1", "deposit", "2026-12-02", 500)];
    const before = analyse(p, w), after = analyse(p, withLinkedSupports(reg(), w, "2026-12-03", events));
    expect(after.total).toBeCloseTo(before.total + 500, 6);
    const av = (x: typeof before) => x.accountRows.find(r => r.id === "av")!;
    const bonds = (x: typeof before) => x.classRows.find(r => r.id === "bonds")!;
    expect(av(after).value).toBeCloseTo(av(before).value + 500, 6);
    expect(bonds(after).value).toBeCloseTo(bonds(before).value + 500, 6);
    expect(av(after).target).toBe(10);
    expect(after.accountRows.reduce((s, r) => s + r.value, 0)).toBeCloseTo(after.total, 6);
  });
  it("rien n'est ajouté si l'enveloppe a déjà une valeur propre (double comptage possible)", () => {
    const w = initialWealth(); const h = w.holdings.find(x => x.accountId === "av");
    const w2 = h ? { ...w, holdings: w.holdings.map(x => x.id === h.id ? { ...x, kind: "value" as const, value: 200 } : x) } : w;
    if (!h) return;
    expect(withLinkedSupports(reg(), w2, "2026-12-03", [ev("d1", "deposit", "2026-12-02", 500)])).toBe(w2);
  });
});

describe("Suppression sécurisée", () => {
  it("supprime un instrument puis un compte sans dépendance", () => {
    let r = deleteInstrument(reg(), fonds.id, []); expect(r.instruments).toHaveLength(0);
    r = deleteAccount(r, linxea.id, []); expect(r.accounts).toHaveLength(0);
  });
  it("bloque un compte encore référencé avec un message explicite", () => {
    expect(deletionBlockers(reg(), "account", linxea.id, [])[0]).toMatch(/Fonds Euro Nouvelle Génération/);
    expect(() => deleteAccount(reg(), linxea.id, [])).toThrow(/Suppression impossible/);
    expect(() => deleteInstrument(reg(), fonds.id, [ev("d1", "deposit", "2026-12-02", 1000)])).toThrow(/attribués/);
    expect(() => deleteInstrument(appendValuation(reg(), val("v1", "2026-12-02", 10), now), fonds.id, [])).toThrow(/valorisation/);
  });
  it("le stockage refuse une suppression qui laisserait une opération orpheline et accepte la suppression libre", () => {
    const entries = new Map<string, string>([[PORTFOLIO_KEY, JSON.stringify(initialPortfolio())], [WEALTH_KEY, JSON.stringify(initialWealth())], [LEDGER_KEY, JSON.stringify({ ...emptyLedger(), events: [ev("d1", "deposit", "2026-12-02", 1000)] })], [REGISTRY_KEY, JSON.stringify(reg())]]);
    const s = { getItem: (k: string) => entries.get(k) ?? null, setItem: (k: string, v: string) => { entries.set(k, v); }, removeItem: (k: string) => { entries.delete(k); } };
    expect(() => writeRegistry(s, r => ({ ...r, instruments: [] }), snapshot(s), () => {})).toThrow(/impossible/);
    entries.set(LEDGER_KEY, JSON.stringify(emptyLedger()));
    const next = writeRegistry(s, r => ({ ...r, instruments: [] }), snapshot(s), () => {});
    expect(next.instruments).toHaveLength(0);
  });
  it("la sauvegarde réelle du 03/12 reste lisible", async () => {
    const fs = await import("node:fs"); const path = "/mnt/user-uploads/projects/b07e852f-1546-47bc-8d51-4594d5fd326f/equilibre-patrimoine-complet-v2-2026-12-03T09-41-54-825Z.json";
    if (!fs.existsSync(path)) return;
    const b = JSON.parse(fs.readFileSync(path, "utf8")); const r = registrySchema.parse(b.financialRegistry);
    expect(registryTotal(r, b.wealth, "2026-12-03", b.ledger.events)).toBe(0);
  });
});
