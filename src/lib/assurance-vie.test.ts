import { describe, it, expect } from "vitest";
import { initialPortfolio, PORTFOLIO_KEY } from "./portfolio";
import { initialWealth, WEALTH_KEY, analyse } from "./wealth";
import { emptyLedger, LEDGER_KEY, eventSchema, type LedgerEvent } from "./ledger";
import { UNINVESTED_CLASS, REGISTRY_KEY, emptyRegistry, saveAccount, saveInstrument, appendValuation, registryTotal, supportValue, envelopeLinks, withLinkedSupports, contractCash, visibleAccounts, deletionBlockers, deleteAccount, deleteInstrument, registrySchema, type FinancialAccount, type FinancialInstrument } from "./financial-registry";
import { financialSummary } from "./financial-summary";
import { buildDraft } from "./manual-entry";
import { writeRegistry } from "./financial-storage";
import { snapshot } from "./local-transaction";

const now = "2026-12-03T10:00:00.000Z";
const linxea: FinancialAccount = { id: "c2bfe3ea-a1a4-4e94-a57f-7353136c2c4a", legacyId: null, name: "Linxea Spirit 2", type: "assurance", institution: "Linxea", currency: "EUR", openedAt: "2026-12-02", mode: "manual", active: true, targetAccountId: "av" };
const fonds: FinancialInstrument = { id: "792e1bbc-09a2-4c9d-998a-1751ab6547b6", legacyRef: null, accountId: linxea.id, name: "Fonds Euro Nouvelle Génération", isin: "", ticker: "", exchange: "", currency: "EUR", type: "fund", mode: "manual", active: true, classId: "bonds", quantity: 0 };
const reg = () => saveInstrument(saveAccount(emptyRegistry(), linxea), fonds);
const ev = (id: string, type: "deposit" | "withdrawal", date: string, amount: number): LedgerEvent => eventSchema.parse({ id, accountId: linxea.id, type, operationDate: date, settlementDate: null, timestamp: null, isin: null, instrumentId: null, instrumentName: "", quantity: null, executionPrice: null, amount, fees: 0, taxes: 0, withholding: 0, currency: "EUR", fxRate: 1, splitRatio: null, transferId: null, source: { broker: "manual", file: "saisie-manuelle", sheet: "Saisie manuelle", row: 1, reference: `manual:${id}`, importedAt: now, origin: "manual" } });
const alloc = (id: string, type: "buy" | "sell", date: string, amount: number): LedgerEvent => eventSchema.parse({ ...ev(id, "deposit", date, amount), type, instrumentId: fonds.id });
const val = (id: string, date: string, value: number) => ({ id, instrumentId: fonds.id, accountId: linxea.id, date, value, comment: "", at: now, supersedes: null, origin: "manual" as const, externalFlow: null, quote: null });

describe("Assurance-vie : Linxea rattaché à l'enveloppe AV", () => {
  it("Linxea est visible et reste rattaché à AV, objectif 10 % inchangé", () => {
    const w = initialWealth(), r = reg();
    expect(visibleAccounts(r, w).find(a => a.id === linxea.id)?.targetAccountId).toBe("av");
    expect(w.accounts.find(a => a.id === "av")?.target).toBe(10);
  });
  it("un versement de 500 € augmente le contrat et AV mais reste en liquidités : fonds euro à 0", () => {
    const w = initialWealth(), p = initialPortfolio(), r = reg(), events = [ev("d1", "deposit", "2026-12-02", 500)];
    expect(supportValue(r, fonds, events, "2026-12-03").value).toBeNull();
    expect(contractCash(r, linxea.id, events, "2026-12-03")).toBe(500);
    const link = envelopeLinks(r, w, "2026-12-03", events)[0]?.linked[0];
    expect(link?.value).toBe(500); expect(link?.invested).toBe(0); expect(link?.cash).toBe(500);
    const s = financialSummary(p, w, r, { ...emptyLedger(), events }, "2026-12-03");
    expect(s.additionalValue).toBe(0); expect(s.accounts.find(a => a.account.id === linxea.id)?.cash).toBe(500);
    expect(s.total).toBeCloseTo(s.allocationValue + 500 + s.accounts.filter(a => a.account.id !== linxea.id).reduce((t, a) => t + (a.cash ?? 0), 0), 6);
  });
  it("une affectation distincte déplace l'argent des liquidités vers le fonds, sans double comptage", () => {
    const r = reg(), events = [ev("d1", "deposit", "2026-12-01", 1000), alloc("b1", "buy", "2026-12-02", 600)];
    expect(supportValue(r, fonds, events, "2026-12-03").value).toBe(600);
    expect(contractCash(r, linxea.id, events, "2026-12-03")).toBe(400);
    expect(envelopeLinks(r, initialWealth(), "2026-12-03", events)[0]?.linked[0]?.value).toBe(1000);
  });
  it("une valeur manuelle remplace la base ; seules les affectations postérieures s'y ajoutent", () => {
    const r = appendValuation(reg(), val("v1", "2026-12-02", 1012.5), now);
    const events = [alloc("b1", "buy", "2026-12-02", 1000), alloc("b2", "buy", "2026-12-03", 200)];
    expect(supportValue(r, fonds, events, "2026-12-03").value).toBe(1212.5);
  });
  it("le moteur d'allocation figé ignore le registre", () => {
    const w = initialWealth(), p = initialPortfolio();
    expect(financialSummary(p, w, reg(), { ...emptyLedger(), events: [ev("d1", "deposit", "2026-12-02", 1000)] }, "2026-12-03").allocationValue).toBe(analyse(p, w).total);
  });
});

describe("Allocation réelle : versement AV hors classes, affectation dans la classe du support", () => {
  const av = (x: ReturnType<typeof analyse>) => x.accountRows.find(r => r.id === "av")!;
  const bonds = (x: ReturnType<typeof analyse>) => x.classRows.find(r => r.id === "bonds")!;
  it("500 € versés : AV +500, Fonds & obligations inchangé, ligne de liquidités distincte, cibles inchangées", () => {
    const w = initialWealth(), p = initialPortfolio(), events = [ev("d1", "deposit", "2026-12-02", 500)];
    const before = analyse(p, w), after = analyse(p, withLinkedSupports(reg(), w, "2026-12-03", events));
    expect(after.total).toBeCloseTo(before.total + 500, 6);
    expect(av(after).value).toBeCloseTo(av(before).value + 500, 6);
    expect(bonds(after).value).toBeCloseTo(bonds(before).value, 6);
    expect(after.lines.filter(l => l.classId === UNINVESTED_CLASS).map(l => l.value)).toEqual([500]);
    expect(av(after).target).toBe(10); expect(bonds(after).target).toBe(bonds(before).target);
  });
  it("après affectation de 300 € au fonds euro : 300 € en obligations, 200 € de liquidités", () => {
    const w = initialWealth(), p = initialPortfolio(), events = [ev("d1", "deposit", "2026-12-01", 500), alloc("b1", "buy", "2026-12-02", 300)];
    const before = analyse(p, w), after = analyse(p, withLinkedSupports(reg(), w, "2026-12-03", events));
    expect(after.total).toBeCloseTo(before.total + 500, 6);
    expect(bonds(after).value).toBeCloseTo(bonds(before).value + 300, 6);
    expect(after.lines.filter(l => l.classId === UNINVESTED_CLASS).map(l => l.value)).toEqual([200]);
  });
});

describe("Saisie d'une affectation", () => {
  it("un achat par montant seul sur le fonds euro est accepté, sans ISIN ni parts", () => {
    const d = buildDraft({ accountId: linxea.id, type: "buy", date: "2026-12-03", instrumentId: fonds.id, quantity: "", price: "", gross: "300", fees: "0", net: "300", splitRatio: "", note: "" } as never, { portfolio: initialPortfolio(), wealth: initialWealth(), registry: reg(), events: [], id: "manual-a", now });
    expect(d.errors).toEqual([]); expect(d.event?.isin).toBeNull(); expect(d.event?.quantity).toBeNull(); expect(d.event?.amount).toBe(300);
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
    expect(() => deleteInstrument(reg(), fonds.id, [alloc("b1", "buy", "2026-12-02", 1000)])).toThrow(/Suppression impossible/);
    expect(() => deleteInstrument(appendValuation(reg(), val("v1", "2026-12-02", 10), now), fonds.id, [])).toThrow(/valorisation/);
  });
  it("le stockage refuse une suppression qui laisserait une opération orpheline et accepte la suppression libre", () => {
    const entries = new Map<string, string>([[PORTFOLIO_KEY, JSON.stringify(initialPortfolio())], [WEALTH_KEY, JSON.stringify(initialWealth())], [LEDGER_KEY, JSON.stringify({ ...emptyLedger(), events: [alloc("b1", "buy", "2026-12-02", 1000)] })], [REGISTRY_KEY, JSON.stringify(reg())]]);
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
