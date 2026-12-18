import { describe, it, expect } from "vitest";
import { initialPortfolio, PORTFOLIO_KEY } from "./portfolio";
import { initialWealth, WEALTH_KEY } from "./wealth";
import { emptyLedger, LEDGER_KEY } from "./ledger";
import { snapshot } from "./local-transaction";
import { writeRegistry } from "./financial-storage";
import { appendValuation, emptyRegistry, effectiveValuations, registrySchema, saveInstrument, REGISTRY_KEY, type FinancialInstrument, type FinancialRegistry } from "./financial-registry";
import type { MarketResult } from "./market";
import { applyProposals, confirmRefresh, marketItem, prepareRefreshBackup, proposeValuations, refreshableInstruments } from "./registry-refresh";
import { SAFETY_KEY } from "./local-transaction";
import { parseRestoration, readCompleteBackup } from "./backup-restoration";
import { dataFingerprint } from "./auto-backup";

const now = "2026-12-17T20:00:00.000Z";
const base: FinancialInstrument = { id: "pg", legacyRef: null, accountId: "cto", name: "Procter & Gamble", isin: "US7427181091", ticker: "PG", exchange: "NYSE", currency: "USD", type: "stock", mode: "auto", active: true, classId: "stocks", quantity: 0.159842 };
const nestle: FinancialInstrument = { ...base, id: "nesn", name: "Nestle", isin: "CH0038863350", ticker: "NESN.SW", exchange: "", currency: "CHF", type: "etf", quantity: 0.170994 };
const result = (i: FinancialInstrument, price: number, exchange: string, patch: Partial<MarketResult> = {}): MarketResult => ({ id: i.id, error: null, quote: { price, currency: i.currency, timestamp: now }, resolution: { status: "verified", provider: "yahoo", symbol: i.ticker, verified: { name: i.name, isin: i.isin, ticker: i.ticker, exchange, currency: i.currency }, corrections: [], candidates: [], issues: [] }, ...patch });
const fx = { date: "2026-12-17", rates: { USD: 1.0711, CHF: 0.9302 } };
const registry = (...items: FinancialInstrument[]) => items.reduce<FinancialRegistry>((r, i) => saveInstrument(r, i), emptyRegistry());
let n = 0; const id = () => `v${++n}`;
function store(r: FinancialRegistry) {
  const entries = new Map<string, string>([[PORTFOLIO_KEY, JSON.stringify(initialPortfolio())], [WEALTH_KEY, JSON.stringify(initialWealth())], [LEDGER_KEY, JSON.stringify(emptyLedger())], [REGISTRY_KEY, JSON.stringify(r)]]);
  return { entries, getItem: (k: string) => entries.get(k) ?? null, setItem: (k: string, v: string) => { entries.set(k, v); }, removeItem: (k: string) => { entries.delete(k); } };
}

describe("« Actualiser tous les cours » for instruments created in Gestion", () => {
  it("lists every active automatic instrument of the registry, including ones added later, with their own configuration", () => {
    const w = initialWealth(), p = initialPortfolio();
    const r = registry(base, nestle, { ...base, id: "manual", name: "Fonds", isin: "", mode: "manual" }, { ...base, id: "off", name: "Inactif", isin: "US9311421039", active: false }, { ...base, id: "empty", name: "Sans titre détenu", isin: "US5949181045", quantity: 0 });
    expect(refreshableInstruments(r, p, w).items.map(i => i.id)).toEqual(["pg", "nesn"]);
    const later = saveInstrument(r, { ...base, id: "wmt", name: "Walmart", isin: "US9311421039", ticker: "WMT", exchange: "" });
    expect(refreshableInstruments(later, p, w).items.map(i => i.id)).toEqual(["pg", "nesn", "wmt"]);
    expect(marketItem(nestle)).toEqual({ id: "nesn", name: "Nestle", isin: "CH0038863350", ticker: "NESN.SW", exchange: "", currency: "CHF", kind: "quantity", userSymbol: null });
  });
  it("never quotes twice an instrument that is also an original position", () => {
    const w = initialWealth(), p = initialPortfolio();
    const holding = w.holdings.find(h => h.kind === "quantity" && h.isin)!; const etf = p.positions[0]!;
    const r = registry(base, { ...base, id: "dup-holding", name: "Doublon position", isin: holding.isin, accountId: holding.accountId, currency: holding.currency }, { ...base, id: "dup-etf", name: "Doublon ETF", isin: etf.isin, accountId: "pea", currency: "EUR" }, { ...base, id: "ref", legacyRef: `w:${holding.id}`, name: "Référence" });
    const out = refreshableInstruments(r, p, w);
    expect(out.items.map(i => i.id)).toEqual(["pg"]);
    expect(out.skipped.map(s => s.instrument.id)).toEqual(["dup-holding", "dup-etf"]); expect(out.skipped[0]?.reason).toMatch(/position d’origine/);
  });
  it("proposes quote, provenance and rate without writing anything", () => {
    const r = registry(base, nestle); const before = JSON.stringify(r);
    const out = proposeValuations(r, [base, nestle], [result(base, 171.79, "NYSE"), result(nestle, 84.5, "SIX Swiss Exchange")], fx, now, id);
    expect(JSON.stringify(r)).toBe(before); expect(out.failures).toEqual([]);
    const [pg, ch] = out.proposals;
    expect(pg?.valuation.value).toBe(Math.round(0.159842 * 171.79 / 1.0711 * 100) / 100);
    expect(pg?.valuation.quote).toMatchObject({ price: 171.79, currency: "USD", symbol: "PG", exchange: "NYSE", provider: "yahoo", fetchedAt: now, fxDate: "2026-12-17" });
    expect(ch?.valuation.value).toBe(Math.round(0.170994 * 84.5 / 0.9302 * 100) / 100);
    expect(ch?.valuation.quote).toMatchObject({ currency: "CHF", symbol: "NESN.SW", exchange: "SIX Swiss Exchange" });
    expect(pg?.previous).toBeNull(); expect(pg?.flagged).toBe(false);
  });
  it("keeps the existing protections: wrong currency, unverified identity, missing rate, missing answer", () => {
    const r = registry(base, nestle);
    const wrong = result(base, 171.79, "NYSE"); wrong.quote = { price: 171.79, currency: "EUR", timestamp: now };
    const unverified = result(nestle, 84.5, "SIX"); unverified.resolution = { ...unverified.resolution, status: "manual", verified: null, issues: ["Cotation incertaine."] };
    const out = proposeValuations(r, [base, nestle], [wrong, unverified], fx, now, id);
    expect(out.proposals).toEqual([]); expect(out.failures.map(f => f.instrument.id)).toEqual(["pg", "nesn"]); expect(out.failures[0]?.reason).toMatch(/Devise/);
    expect(proposeValuations(r, [base], [result(base, 171.79, "NYSE")], { date: "2026-12-17", rates: {} }, now, id).failures[0]?.reason).toMatch(/Taux BCE/);
    expect(proposeValuations(r, [base], [], fx, now, id).failures[0]?.reason).toMatch(/Aucun cours reçu/);
    expect(proposeValuations(r, [base], [result(base, 0, "NYSE")], fx, now, id).failures[0]?.reason).toMatch(/invalide/);
  });
  it("records only after confirmation, keeps the history and flags an abnormal variation", () => {
    const r0 = registry(base);
    const first = proposeValuations(r0, [base], [result(base, 176.955, "NYSE", { quote: { price: 176.955, currency: "USD", timestamp: "2026-12-07T20:53:00.000Z" } })], { date: "2026-12-07", rates: { USD: 1.0865 } }, "2026-12-07T20:53:51.000Z", id);
    const r1 = applyProposals(r0, first.proposals, "2026-12-07T20:54:00.000Z");
    expect(r0.valuations).toHaveLength(0); expect(r1.valuations).toHaveLength(1);
    const next = proposeValuations(r1, [base], [result(base, 171.79, "NYSE")], fx, now, id);
    expect(next.proposals[0]?.previous?.date).toBe("2026-12-07"); expect(next.proposals[0]?.variation).toBeCloseTo(171.79 / 176.955 - 1); expect(next.proposals[0]?.flagged).toBe(false);
    expect(proposeValuations(r1, [base], [result(base, 300, "NYSE")], fx, now, id).proposals[0]?.flagged).toBe(true);
    const r2 = applyProposals(r1, next.proposals, now);
    expect(r2.valuations.map(v => v.date)).toEqual(["2026-12-07", "2026-12-17"]); expect(r2.valuations[0]).toEqual(r1.valuations[0]);
    expect(r2.instruments).toEqual(r0.instruments);
  });
  it("creates no duplicate: an identical same-day quote is not proposed, a different one replaces the automatic line of that day", () => {
    const r0 = registry(base);
    const r1 = applyProposals(r0, proposeValuations(r0, [base], [result(base, 171.79, "NYSE")], fx, now, id).proposals, now);
    const same = proposeValuations(r1, [base], [result(base, 171.79, "NYSE")], fx, now, id);
    expect(same.proposals).toEqual([]); expect(same.unchanged.map(i => i.id)).toEqual(["pg"]);
    const later = "2026-12-17T21:40:00.000Z";
    const r2 = applyProposals(r1, proposeValuations(r1, [base], [result(base, 172.5, "NYSE", { quote: { price: 172.5, currency: "USD", timestamp: later } })], fx, later, id).proposals, later);
    expect(r2.valuations).toHaveLength(1); expect(effectiveValuations(r2).filter(v => v.instrumentId === "pg")).toHaveLength(1);
    expect(r2.valuations[0]?.quote?.price).toBe(172.5); expect(r2.valuations[0]?.supersedes).toBeNull();
  });
  it("refuses at the write boundary when the instrument changed since the proposal", () => {
    const r0 = registry(base); const { proposals } = proposeValuations(r0, [base], [result(base, 171.79, "NYSE")], fx, now, id);
    expect(() => applyProposals(saveInstrument(r0, { ...base, quantity: 1 }), proposals, now)).toThrow(/quantité ou identité modifiée/);
    expect(() => applyProposals(saveInstrument(r0, { ...base, active: false }), proposals, now)).toThrow(/instrument modifié/);
  });
  it("writes through the protected registry path only: backup first, positions, ledger and wealth untouched", () => {
    const r0 = registry(base, nestle); const s = store(r0); const downloads: string[] = [];
    const { proposals } = proposeValuations(r0, [base, nestle], [result(base, 171.79, "NYSE"), result(nestle, 84.5, "SIX Swiss Exchange")], fx, now, id);
    const untouched = [PORTFOLIO_KEY, WEALTH_KEY, LEDGER_KEY].map(k => s.getItem(k));
    expect(JSON.parse(s.getItem(REGISTRY_KEY)!).valuations).toHaveLength(0);
    const next = writeRegistry(s, r => applyProposals(r, proposals, new Date().toISOString()), snapshot(s), (content, name) => { downloads.push(name); expect(JSON.parse(content).financialRegistry.valuations).toHaveLength(0); });
    expect(downloads).toHaveLength(1); expect(next.valuations).toHaveLength(2);
    expect(JSON.parse(s.getItem(REGISTRY_KEY)!).valuations).toHaveLength(2);
    expect([PORTFOLIO_KEY, WEALTH_KEY, LEDGER_KEY].map(k => s.getItem(k))).toEqual(untouched);
    expect(next.instruments).toEqual(r0.instruments);
  });
  it("downloads the complete backup first and writes nothing until the explicit confirmation; a cancellation leaves everything as it was", () => {
    const r0 = registry(base); const s = store(r0); const downloads: { content: string; name: string }[] = [];
    const { proposals } = proposeValuations(r0, [base], [result(base, 171.79, "NYSE")], fx, now, id);
    const before = new Map(s.entries);
    const saved = prepareRefreshBackup(s, (content, name) => { downloads.push({ content, name }); });
    expect(downloads).toHaveLength(1); expect(saved.filename).toBe(downloads[0]?.name);
    const file = parseRestoration(downloads[0]!.content);
    expect(file.kind).toBe("complete-v2"); expect(file.kind === "complete-v2" && file.backup.financialRegistry?.valuations).toEqual([]);
    // Cancelling = never calling the confirmation: no key was written, not even the safety copy.
    expect(new Map(s.entries)).toEqual(before);
    const next = confirmRefresh(s, proposals, saved.expected, now);
    expect(next.valuations).toHaveLength(1); expect(JSON.parse(s.getItem(REGISTRY_KEY)!).valuations).toHaveLength(1);
    expect(downloads).toHaveLength(1); // no second download
    expect(parseRestoration(s.getItem(SAFETY_KEY)!).kind).toBe("complete-v2"); // internal safety copy kept
    expect([PORTFOLIO_KEY, WEALTH_KEY, LEDGER_KEY].map(k => s.getItem(k))).toEqual([PORTFOLIO_KEY, WEALTH_KEY, LEDGER_KEY].map(k => before.get(k)));
  });
  it("refuses the confirmation when the data changed after the backup was downloaded, or when the backup cannot be prepared", () => {
    const r0 = registry(base); const s = store(r0);
    const { proposals } = proposeValuations(r0, [base], [result(base, 171.79, "NYSE")], fx, now, id);
    const saved = prepareRefreshBackup(s, () => {});
    s.setItem(REGISTRY_KEY, JSON.stringify(saveInstrument(r0, { ...base, quantity: 1 })));
    expect(() => confirmRefresh(s, proposals, saved.expected, now)).toThrow();
    expect(JSON.parse(s.getItem(REGISTRY_KEY)!).valuations).toHaveLength(0);
    const broken = store(r0); broken.setItem(LEDGER_KEY, "{oops"); let called = 0;
    expect(() => prepareRefreshBackup(broken, () => { called++; })).toThrow(); expect(called).toBe(0);
    const failing = store(r0);
    expect(() => prepareRefreshBackup(failing, () => { throw new Error("téléchargement impossible"); })).toThrow(/téléchargement impossible/);
    expect(JSON.parse(failing.getItem(REGISTRY_KEY)!).valuations).toHaveLength(0);
  });
});

describe("une seule valorisation automatique par instrument et par jour", () => {
  const at1 = "2026-12-17T15:00:00.000Z", at2 = "2026-12-17T15:15:00.000Z", at3 = "2026-12-17T15:30:00.000Z", next1 = "2026-12-18T15:00:00.000Z";
  const quote = (i: FinancialInstrument, price: number, at: string, exchange = "NYSE") => result(i, price, exchange, { quote: { price, currency: i.currency, timestamp: at } });
  const refresh = (r: FinancialRegistry, items: FinancialInstrument[], results: MarketResult[], at: string) => applyProposals(r, proposeValuations(r, items, results, { ...fx, date: at.slice(0, 10) }, at, id).proposals, at);
  const manual = (i: FinancialInstrument, date: string, value: number, at: string, vid: string) => ({ id: vid, instrumentId: i.id, accountId: i.accountId, date, value, comment: "Saisie", at, supersedes: null, origin: "manual" as const, externalFlow: null, quote: null });
  const euro: FinancialInstrument = { ...base, id: "fonds", name: "Fonds en euros fictif", isin: "", ticker: "", exchange: "", currency: "EUR", type: "euro", mode: "manual" };
  const of = (r: FinancialRegistry, i: string) => r.valuations.filter(v => v.instrumentId === i);

  it("deux actualisations le même jour : une seule ligne automatique, avec la dernière valeur", () => {
    const r1 = refresh(registry(base), [base], [quote(base, 171.79, at1)], at1);
    const r2 = refresh(r1, [base], [quote(base, 172.5, at2)], at2);
    const r3 = refresh(r2, [base], [quote(base, 173.1, at3)], at3);
    expect(r3.valuations).toHaveLength(1);
    expect(r3.valuations[0]).toMatchObject({ date: "2026-12-17", origin: "quote", supersedes: null, quote: { price: 173.1 } });
  });
  it("actualisation le lendemain : les deux jours sont conservés, la veille à l'identique", () => {
    const r1 = refresh(registry(base), [base], [quote(base, 171.79, at1)], at1);
    const r2 = refresh(r1, [base], [quote(base, 174, next1)], next1);
    expect(r2.valuations.map(v => v.date)).toEqual(["2026-12-17", "2026-12-18"]);
    expect(r2.valuations[0]).toEqual(r1.valuations[0]);
    const r3 = refresh(r2, [base], [quote(base, 175, "2026-12-18T15:20:00.000Z")], "2026-12-18T15:20:00.000Z");
    expect(r3.valuations.map(v => [v.date, v.quote?.price])).toEqual([["2026-12-17", 171.79], ["2026-12-18", 175]]);
    expect(r3.valuations[0]).toEqual(r1.valuations[0]);
  });
  it("valorisation manuelle le même jour : aucun cours proposé ni enregistré, la saisie reste la valeur du jour", () => {
    const m = manual(base, "2026-12-17", 25, "2026-12-17T09:00:00.000Z", "manuelle-1");
    let r = appendValuation(registry(base), m, at1);
    for (const [price, at] of [[171.79, at1], [172.5, at2], [173.1, at3]] as const) {
      const out = proposeValuations(r, [base], [quote(base, price, at)], fx, at, id);
      expect(out.proposals).toEqual([]); expect(out.failures).toEqual([]); expect(out.manual[0]?.reason).toMatch(/valorisation manuelle déjà saisie/);
      r = refresh(r, [base], [quote(base, price, at)], at);
    }
    expect(r.valuations).toEqual([m]); expect(effectiveValuations(r)).toEqual([m]);
    // Frontière d'écriture : une proposition préparée avant la saisie manuelle est refusée.
    const stale = proposeValuations(registry(base), [base], [quote(base, 171.79, at1)], fx, at1, id).proposals;
    expect(() => applyProposals(r, stale, at1)).toThrow(/valorisation manuelle existe déjà/);
    // Le lendemain, le cours est de nouveau proposé et la saisie de la veille reste intacte.
    const r2 = refresh(r, [base], [quote(base, 174, next1)], next1);
    expect(r2.valuations[0]).toEqual(m); expect(r2.valuations[1]).toMatchObject({ date: "2026-12-18", origin: "quote", supersedes: null });
  });
  it("support non coté : jamais proposé, historique inchangé", () => {
    let r = appendValuation(registry(base, euro), manual(euro, "2026-12-16", 1000, "2026-12-16T09:00:00.000Z", "e1"), at1);
    r = appendValuation(r, manual(euro, "2026-12-17", 1001, "2026-12-17T09:00:00.000Z", "e2"), at1);
    const before = of(r, "fonds");
    expect(refreshableInstruments(r, initialPortfolio(), initialWealth()).items.map(i => i.id)).not.toContain("fonds");
    r = refresh(refresh(r, [base], [quote(base, 171.79, at1)], at1), [base], [quote(base, 172.5, at2)], at2);
    expect(of(r, "fonds")).toEqual(before);
  });
  it("plusieurs instruments : aucune interaction entre leurs valorisations", () => {
    const r1 = refresh(registry(base, nestle), [base, nestle], [quote(base, 171.79, at1), quote(nestle, 84.5, at1, "SIX Swiss Exchange")], at1);
    const r2 = refresh(r1, [base], [quote(base, 172.5, at2)], at2);
    expect(of(r2, "nesn")).toEqual(of(r1, "nesn"));
    expect(of(r2, "pg")).toHaveLength(1); expect(of(r2, "pg")[0]?.quote?.price).toBe(172.5);
  });
  it("écriture protégée : le remplacement passe, toute autre disparition reste refusée", () => {
    const r1 = refresh(appendValuation(registry(base), manual(base, "2026-12-16", 25, "2026-12-16T09:00:00.000Z", "m0"), at1), [base], [quote(base, 171.79, at1)], at1);
    const s = store(r1); const { proposals } = proposeValuations(r1, [base], [quote(base, 172.5, at2)], fx, at2, id);
    const written = confirmRefresh(s, proposals, snapshot(s), new Date().toISOString());
    expect(written.valuations.map(v => [v.date, v.origin])).toEqual([["2026-12-16", "manual"], ["2026-12-17", "quote"]]);
    expect(JSON.parse(s.getItem(SAFETY_KEY)!).financialRegistry.valuations).toEqual(r1.valuations);
    const drop = (keep: (v: FinancialRegistry["valuations"][number]) => boolean) => () => writeRegistry(s, r => ({ ...r, valuations: r.valuations.filter(keep) }), snapshot(s), () => {});
    expect(drop(v => v.origin !== "quote")).toThrow(/ne peuvent pas être supprimées/);
    expect(drop(v => v.id !== "m0")).toThrow(/ne peuvent pas être supprimées/);
    const fake = { ...written.valuations[1]!, id: "autre-jour", date: "2026-12-16" };
    expect(() => writeRegistry(s, r => ({ ...r, valuations: [...r.valuations.filter(v => v.origin !== "quote"), fake] }), snapshot(s), () => {})).toThrow();
  });
  it("empreinte de sauvegarde inchangée après de simples actualisations automatiques", async () => {
    // Journal présent, comme dans un registre déjà utilisé.
    const s = store({ ...registry(base), journal: [] }); const before = await dataFingerprint(readCompleteBackup(s).backup);
    for (const [price, at] of [[171.79, at1], [172.5, at2]] as const) { const r = readCompleteBackup(s).backup.financialRegistry!; confirmRefresh(s, proposeValuations(r, [base], [quote(base, price, at)], fx, at, id).proposals, snapshot(s), new Date().toISOString()); }
    expect(JSON.parse(s.getItem(REGISTRY_KEY)!).valuations).toHaveLength(1);
    expect(await dataFingerprint(readCompleteBackup(s).backup)).toBe(before);
  });
  it("anciennes données : les lignes déjà corrigées le même jour restent, seule la ligne automatique en vigueur est remplacée, et la sauvegarde reste restaurable", () => {
    const r0 = refresh(registry(base), [base], [quote(base, 171.79, at1)], at1); const q1 = r0.valuations[0]!;
    // Format d'avant la règle : deux lignes automatiques le même jour, la seconde corrigeant la première.
    const legacy = registrySchema.parse({ ...r0, valuations: [q1, { ...q1, id: "ancienne-2", at: at2, value: q1.value + 1, supersedes: q1.id }] });
    const r1 = refresh(legacy, [base], [quote(base, 173.1, at3)], at3);
    expect(r1.valuations[0]).toEqual(q1); expect(r1.valuations).toHaveLength(2);
    expect(r1.valuations[1]).toMatchObject({ supersedes: q1.id, quote: { price: 173.1 } });
    const s = store(r1); expect(parseRestoration(readCompleteBackup(s).content).kind).toBe("complete-v2");
  });
});
