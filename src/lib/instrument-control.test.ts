import { describe, it, expect } from "vitest";
import reference from "./__fixtures__/wealth-reference.json";
import { parseRestoration } from "./backup-restoration";
import { registrySchema, registryChanges, saveInstrument, type FinancialInstrument, type FinancialRegistry, type Valuation } from "./financial-registry";
import type { LedgerEvent } from "./ledger";
import { buildWealthSnapshot } from "./wealth-snapshot";
import { resolveHistoryInstruments } from "./history-instruments";
import { buildMoves } from "./performance";
import { controlSheet } from "./instrument-control";

const TODAY = "2026-12-07", AT = "2026-12-07T10:00:00.000Z";
/** Isolated in-memory copy of the 03/12 reference backup; nothing here names a real, hard-coded instrument. */
function fixture() {
  const parsed = parseRestoration(JSON.stringify(reference));
  if (parsed.kind !== "complete-v2" || !parsed.backup.financialRegistry || !parsed.backup.ledger) throw new Error("Reference v2 required");
  return { portfolio: parsed.backup.portfolio, wealth: parsed.backup.wealth, registry: parsed.backup.financialRegistry, ledger: parsed.backup.ledger };
}
const inst = (o: Partial<FinancialInstrument> & Pick<FinancialInstrument, "id" | "name">): FinancialInstrument => ({ legacyRef: null, accountId: "cto", isin: "", ticker: "", exchange: "", currency: "USD", type: "stock", mode: "auto", active: true, classId: "stocks", quantity: 0, ...o });
/** Creation through the same journal function Gestion uses. */
function create(r: FinancialRegistry, i: FinancialInstrument, at = AT): FinancialRegistry {
  const next = saveInstrument(r, i);
  return registrySchema.parse({ ...next, journal: [...(next.journal ?? []), ...registryChanges(r, next, at)] });
}
const quote = (i: FinancialInstrument, value: number, q: Partial<NonNullable<Valuation["quote"]>> = {}): Valuation => ({ id: `v-${i.id}`, instrumentId: i.id, accountId: i.accountId, date: TODAY, value, comment: "Cours vérifié", at: "2026-12-07T20:00:00.000Z", supersedes: null, origin: "quote", externalFlow: null,
  quote: { price: 250, currency: "USD", symbol: "ZZT", exchange: "NYSE", fxRate: 0.92, fxDate: TODAY, ...q } });
const NEW = inst({ id: "zz-new", name: "Titre futur quelconque", isin: "US0000000002", quantity: 0.2 });

describe("fiche de contrôle générée depuis le registre, pour tout instrument", () => {
  it("instrument créé sans ticker ni place puis coté : fiche complète, fournisseur et heures réellement enregistrés", () => {
    const f = fixture();
    const r = registrySchema.parse({ ...create(f.registry, NEW), valuations: [...f.registry.valuations, quote(NEW, 46, { provider: "yahoo", fetchedAt: "2026-12-07T20:00:00.000Z", marketAt: "2026-12-07T19:59:00.000Z" })] });
    const c = controlSheet(JSON.parse(JSON.stringify(r)) as FinancialRegistry, NEW, TODAY); // survives a backup round-trip
    expect(c.status).toBe("verified"); expect(c.valuation).toBe("auto"); expect(c.source).toBe("Cours automatique — Yahoo Finance"); expect(c.symbol).toBe("ZZT");
    expect(c.original).toEqual({ name: NEW.name, isin: NEW.isin, ticker: "", exchange: "", currency: "USD" }); expect(c.originalAt).toBe(AT);
    expect(c.verified).toEqual({ isin: NEW.isin, symbol: "ZZT", exchange: "NYSE", currency: "USD" });
    expect(c.quote).toEqual({ price: 250, currency: "USD", date: TODAY, marketAt: "2026-12-07T19:59:00.000Z" });
    expect(c.fetchedAt).toBe("2026-12-07T20:00:00.000Z"); expect(c.fx).toEqual({ rate: 0.92, currency: "USD", date: TODAY }); expect(c.corrections).toEqual([]);
  });
  it("n’invente ni fournisseur, ni heure, ni données d’origine quand ils n’ont pas été enregistrés", () => {
    const f = fixture();
    const r = registrySchema.parse({ ...saveInstrument(f.registry, NEW), valuations: [...f.registry.valuations, quote(NEW, 46)] });
    const c = controlSheet(r, NEW, TODAY);
    expect(c.status).toBe("review"); expect(c.source).toBe("Automatique — fournisseur non enregistré"); expect(c.fetchedAt).toBeNull(); expect(c.quote?.marketAt).toBeNull(); expect(c.original).toBeNull();
  });
  it("statuts explicites : sans cours, valorisation manuelle, désactivé, cotation en euros", () => {
    const f = fixture();
    const auto = controlSheet(create(f.registry, NEW), NEW, TODAY);
    expect(auto.status).toBe("unavailable"); expect(auto.valuation).toBe("none"); expect(auto.quote).toBeNull(); expect(auto.value).toBeNull();
    const manual = inst({ id: "zz-man", name: "Support manuel", mode: "manual", currency: "EUR", type: "fund" });
    expect(controlSheet(create(f.registry, manual), manual, TODAY).status).toBe("manual");
    const valued = registrySchema.parse({ ...create(f.registry, manual), valuations: [...f.registry.valuations, { ...quote(manual, 80), origin: "manual", quote: null }] });
    const m = controlSheet(valued, manual, TODAY); expect(m.status).toBe("manual"); expect(m.valuation).toBe("manual"); expect(m.source).toBe("Valorisation manuelle"); expect(m.verified).toBeNull(); expect(m.fx).toBeNull(); expect(m.value).toBe(80);
    const off = { ...NEW, active: false };
    expect(controlSheet(create(f.registry, off), off, TODAY).active).toBe(false);
    const eurQuote = registrySchema.parse({ ...create(f.registry, NEW), valuations: [...f.registry.valuations, quote(NEW, 50, { currency: "EUR", fxRate: 1, provider: "euronext" })] });
    const e = controlSheet(eurQuote, NEW, TODAY); expect(e.fx).toBeNull(); expect(e.source).toBe("Cours automatique — Euronext");
  });
  it("corrections datées avec anciennes et nouvelles valeurs (fiche et valorisation)", () => {
    const f = fixture(); const created = create(f.registry, NEW);
    const edited = { ...NEW, ticker: "ZZT", exchange: "NYSE" };
    const r1 = create(created, edited, "2026-12-07T11:00:00.000Z");
    const v1: Valuation = { ...quote(NEW, 40), id: "m1", origin: "manual", quote: null, at: "2026-12-07T12:00:00.000Z" };
    const r = registrySchema.parse({ ...r1, valuations: [...r1.valuations, v1, { ...v1, id: "m2", value: 45, supersedes: "m1", at: "2026-12-07T13:00:00.000Z" }] });
    const c = controlSheet(r, edited, TODAY);
    expect(c.corrections).toEqual([
      { at: "2026-12-07T11:00:00.000Z", label: "Modification de la fiche", changes: [{ field: "Ticker", from: "vide", to: "ZZT" }, { field: "Place", from: "vide", to: "NYSE" }] },
      { at: "2026-12-07T13:00:00.000Z", label: `Correction de la valorisation du ${TODAY}`, changes: [{ field: "Valeur (EUR)", from: "40", to: "45" }] },
    ]);
    expect(c.original?.ticker).toBe(""); expect(c.current.ticker).toBe("ZZT"); expect(c.value).toBe(45);
  });
  it("le même instrument rejoint une seule fois le compte, le total et la courbe, sans code spécifique", () => {
    const f = fixture(); const base = f.ledger.events.find(e => e.accountId === "cto" && e.type === "buy")!;
    const event: LedgerEvent = { ...base, id: "e-zz", type: "buy", operationDate: TODAY, settlementDate: null, timestamp: null, isin: NEW.isin, instrumentId: NEW.id, instrumentName: NEW.name, quantity: 0.2, executionPrice: null, amount: 46, fees: 0, taxes: 0, withholding: 0, currency: "EUR", fxRate: 1, splitRatio: null, transferId: null };
    const r = registrySchema.parse({ ...create(f.registry, NEW), valuations: [...f.registry.valuations, quote(NEW, 46, { provider: "yahoo" })] });
    const ledger = { ...f.ledger, events: [...f.ledger.events, event] };
    const before = buildWealthSnapshot(f.portfolio, f.wealth, f.registry, f.ledger, TODAY), after = buildWealthSnapshot(f.portfolio, f.wealth, r, ledger, TODAY);
    expect(after.lines.filter(l => l.name === NEW.name)).toHaveLength(1);
    const cto = (s: typeof after) => s.accounts.find(a => a.account.id === "cto")!;
    expect(cto(after).knownInvested - cto(before).knownInvested).toBeCloseTo(46, 6); // invested once
    expect((cto(after).cash ?? 0) - (cto(before).cash ?? 0)).toBeCloseTo(-46, 6);   // paid from the account's cash
    expect(after.accounts.find(a => a.account.id === "pea")).toEqual(before.accounts.find(a => a.account.id === "pea"));
    const resolved = resolveHistoryInstruments(buildMoves(ledger.events, f.portfolio).moves, f.portfolio, f.wealth, r).filter(i => i.isin === NEW.isin);
    expect(resolved).toHaveLength(1); expect(resolved[0]?.symbol).toBe("ZZT"); expect(resolved[0]?.currency).toBe("USD");
  });
});
