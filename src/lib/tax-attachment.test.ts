import { describe, expect, it } from "vitest";
import { generateFullBackup } from "./full-backup";
import { initialPortfolio, PORTFOLIO_KEY, SIMULATIONS_KEY } from "./portfolio";
import { initialWealth, WEALTH_KEY } from "./wealth";
import { LEDGER_KEY, emptyLedger, eventSchema, readLedger, cashSummary, type LedgerEvent } from "./ledger";
import { parseRestoration, readCompleteBackup, restoreBackup, snapshot } from "./backup-restoration";
import type { LocalStorageAccess } from "./local-transaction";
import { buildDraft, emptyInput, writeManualChange, type ManualInput } from "./manual-entry";
import { costBasis } from "./cost-basis";
import { SNAPSHOTS_KEY } from "./performance";

/** Fictitious data only: two PEA securities and three imported taxes shaped like the historical ones. */
const now = "2026-12-17T12:00:00.000Z";
const portfolio = initialPortfolio(); portfolio.transactions = [];
const wealth = initialWealth();
const a = portfolio.positions[0]!, b = portfolio.positions[1]!;
const idA = `etf:${a.id}`, idB = `etf:${b.id}`;
const base = { settlementDate: null, timestamp: null, isin: null, instrumentId: null, instrumentName: "", quantity: null, executionPrice: null, fees: 0, taxes: 0, withholding: 0, currency: "EUR", fxRate: 1, splitRatio: null, transferId: null };
const src = (row: number, reference: string) => ({ broker: "fortuneo" as const, file: "Portefeuille_Consolide_2026.xlsx", sheet: "PEA", row, reference, importedAt: "2026-11-24T10:00:00.000Z" });
const importedTax = (id: string, date: string, isin: string, name: string, amount: number, row: number) => eventSchema.parse({ ...base, id, accountId: "pea", type: "tax", operationDate: date, settlementDate: date, isin, instrumentId: `w:${id}`, instrumentName: name, quantity: 1, executionPrice: 0, amount, source: src(row, `ttf-${row}`) });
const historical = [
  importedTax("ttf-total", "2026-02-27", "FR0000120271", "TotalEnergies SE", 0.27, 48),
  importedTax("ttf-veolia", "2026-02-27", "FR0000124141", "Veolia Environnement SA", 0.14, 51),
  importedTax("ttf-air", "2026-07-27", "FR0000120073", "L'Air Liquide S.A.", 0.71, 40),
];
const seed: LedgerEvent[] = [
  eventSchema.parse({ ...base, id: "dep", accountId: "pea", type: "deposit", operationDate: "2026-01-05", amount: 1000, source: src(2, "dep") }),
  eventSchema.parse({ ...base, id: "buy-a", accountId: "pea", type: "buy", operationDate: "2026-03-02", isin: a.isin, instrumentId: idA, instrumentName: a.name, quantity: 2, executionPrice: 50, amount: 100, fees: 1, source: src(3, "buy-a") }),
  eventSchema.parse({ ...base, id: "buy-b", accountId: "pea", type: "buy", operationDate: "2026-03-02", isin: b.isin, instrumentId: idB, instrumentName: b.name, quantity: 1, executionPrice: 80, amount: 80, source: src(4, "buy-b") }),
  ...historical,
];
function store(events = seed) {
  const m = new Map<string, string>(); const full = generateFullBackup({ portfolio, wealth, simulations: [], theme: null }, now).backup;
  m.set(PORTFOLIO_KEY, JSON.stringify(full.portfolio)); m.set(WEALTH_KEY, JSON.stringify(full.wealth)); m.set(SIMULATIONS_KEY, "[]");
  const l = emptyLedger(); l.events.push(...events); m.set(LEDGER_KEY, JSON.stringify(l));
  const s: LocalStorageAccess = { getItem: k => m.get(k) ?? null, setItem: (k, v) => { m.set(k, v); }, removeItem: k => { m.delete(k); } };
  return s;
}
const tax = (p: Partial<ManualInput>): ManualInput => ({ ...emptyInput(), type: "tax", date: "2026-03-03", gross: "0.4", net: "0.4", ...p });
let n = 0;
const draft = (s: LocalStorageAccess, p: Partial<ManualInput>, replacing?: string) => buildDraft(tax(p), { portfolio, wealth, events: readLedger(s).events, id: replacing ?? `t-${++n}`, now, ...(replacing ? { replacing } : {}) });
function add(s: LocalStorageAccess, p: Partial<ManualInput>) {
  const d = draft(s, p); if (!d.event) throw new Error(d.errors.join(" | "));
  writeManualChange(s, { add: d.event }, snapshot(s)); return d.event;
}
const costs = (s: LocalStorageAccess) => costBasis(readLedger(s).events, portfolio).pea;
const line = (s: LocalStorageAccess, isin: string) => costs(s).lines.find(l => l.isin === isin)!;
const kept = (s: LocalStorageAccess) => JSON.stringify(readLedger(s).events.filter(e => e.id.startsWith("ttf-")));
const cash = (s: LocalStorageAccess) => cashSummary(readLedger(s).events, "pea")[0]!.balance;

describe("Taxe : rattachement facultatif à un instrument", () => {
  it("taxe rattachée : écriture séparée portant l'instrument, visible dans ses taxes isolées", () => {
    const s = store(); const e = add(s, { instrumentId: idA });
    expect(e).toMatchObject({ type: "tax", isin: a.isin, instrumentId: idA, instrumentName: a.name, amount: 0.4, fees: 0, taxes: 0, quantity: null });
    expect(line(s, a.isin).separateCosts).toBeCloseTo(0.4, 10); expect(line(s, b.isin).separateCosts).toBe(0);
  });
  it("taxe non rattachée : aucun instrument, comptée au niveau du compte seulement", () => {
    const s = store(); const before = costs(s).separateTaxes; const e = add(s, {});
    expect(e).toMatchObject({ isin: null, instrumentId: null, instrumentName: "" });
    expect(costs(s).separateTaxes - before).toBeCloseTo(0.4, 10);
    expect(costs(s).lines.reduce((t, l) => t + l.separateCosts, 0)).toBeCloseTo(1.12, 10);
  });
  it("deux taxes identiques le même jour sur deux instruments différents : toutes deux acceptées, identifiants distincts", () => {
    const s = store(); const x = add(s, { instrumentId: idA }); const y = add(s, { instrumentId: idB });
    expect(x.id).not.toBe(y.id); expect(readLedger(s).events.filter(e => e.source.origin === "manual")).toHaveLength(2);
    expect(line(s, a.isin).separateCosts).toBeCloseTo(0.4, 10); expect(line(s, b.isin).separateCosts).toBeCloseTo(0.4, 10);
  });
  it("une taxe rattachée et une taxe non affectée de même montant le même jour : toutes deux acceptées", () => {
    const s = store(); add(s, { instrumentId: idA }); add(s, {});
    expect(readLedger(s).events.filter(e => e.source.origin === "manual")).toHaveLength(2);
  });
  it("deux taxes distinctes sur le même instrument : additionnées ; une saisie strictement identique reste refusée", () => {
    const s = store(); add(s, { instrumentId: idA }); add(s, { instrumentId: idA, gross: "0.25", net: "0.25" }); add(s, { instrumentId: idA, date: "2026-03-04" });
    expect(line(s, a.isin).separateCosts).toBeCloseTo(1.05, 10);
    const again = draft(s, { instrumentId: idA });
    expect(again.event).toBeNull(); expect(again.errors.join()).toMatch(/Doublon potentiel/);
  });
  it("ressaisir à la main une taxe déjà importée pour le même instrument : refusé, jamais comptée deux fois", () => {
    const withRef = { ...wealth, holdings: [...wealth.holdings] };
    const d = buildDraft(tax({ date: "2026-03-03", instrumentId: idA }), { portfolio, wealth: withRef, events: [...seed, importedTax("ttf-x", "2026-03-03", a.isin, a.name, 0.4, 60)], id: "x", now });
    expect(d.event).toBeNull(); expect(d.errors.join()).toMatch(/Doublon potentiel : opération importée/);
  });
  it("gain total : la taxe est déduite une seule fois, des liquidités comme des frais et taxes isolés", () => {
    const s = store(); const c0 = costs(s), cash0 = cash(s);
    add(s, { instrumentId: idA }); add(s, { gross: "0.3", net: "0.3" });
    const c1 = costs(s);
    expect(cash(s) - cash0).toBeCloseTo(-0.7, 10);
    expect(c1.separateTaxes - c0.separateTaxes).toBeCloseTo(0.7, 10); expect(c1.separateFees).toBe(c0.separateFees);
    expect(c1.tradeCosts).toBe(c0.tradeCosts); expect(c1.dividends).toBe(c0.dividends);
    expect(c1.lines.reduce((t, l) => t + l.separateCosts, 0)).toBeCloseTo(1.12 + 0.4, 10); // 0,30 € stays unassigned
  });
  it("prix de revient inchangé par l'ajout d'une taxe, rattachée ou non", () => {
    const s = store(); const before = costs(s).lines.map(l => [l.isin, l.cost, l.quantity, l.realized, l.tradeCosts]);
    add(s, { instrumentId: idA }); add(s, {});
    expect(costs(s).lines.map(l => [l.isin, l.cost, l.quantity, l.realized, l.tradeCosts])).toEqual(before);
    expect(line(s, a.isin).cost).toBeCloseTo(101, 10);
  });
  it("les trois taxes importées restent strictement identiques après création, correction et suppression de taxes saisies", () => {
    const s = store(); const before = kept(s);
    const e = add(s, { instrumentId: idA }); add(s, {});
    const moved = draft(s, { instrumentId: idB }, e.id); writeManualChange(s, { remove: e.id, add: moved.event! }, snapshot(s));
    expect(line(s, b.isin).separateCosts).toBeCloseTo(0.4, 10); expect(line(s, a.isin).separateCosts).toBe(0);
    const freed = draft(s, { gross: "0.55", net: "0.55" }, e.id); writeManualChange(s, { remove: e.id, add: freed.event! }, snapshot(s));
    expect(readLedger(s).events.find(x => x.id === e.id)).toMatchObject({ isin: null, instrumentId: null });
    writeManualChange(s, { remove: e.id }, snapshot(s));
    expect(kept(s)).toBe(before);
    expect(() => writeManualChange(s, { remove: "ttf-total" }, snapshot(s))).toThrow(/importées sont protégées/);
    expect(JSON.parse(before).map((x: LedgerEvent) => [x.id, x.operationDate, x.amount, x.source.row])).toEqual([["ttf-total", "2026-02-27", 0.27, 48], ["ttf-veolia", "2026-02-27", 0.14, 51], ["ttf-air", "2026-07-27", 0.71, 40]]);
  });
  it("instrument d'un autre compte ou inconnu : refusé au brouillon et à l'écriture", () => {
    const s = store(); expect(draft(s, { instrumentId: "w:inconnu" }).errors.join()).toMatch(/introuvable dans ce compte/);
    const ok = draft(s, { instrumentId: idA }).event!;
    expect(() => writeManualChange(s, { add: { ...ok, isin: "FR0000120271" } }, snapshot(s))).toThrow(/absent de ce compte/);
  });
  it("sauvegarde ancienne (sans taxe saisie) et nouvelle (avec rattachement) : export, validation et restauration à l'identique", () => {
    const old = store(); const oldFile = readCompleteBackup(old).content;
    const s = store(); add(s, { instrumentId: idA }); add(s, {});
    const file = readCompleteBackup(s).content; const ledger = s.getItem(LEDGER_KEY);
    const fresh = store([]); restoreBackup(fresh, parseRestoration(file));
    expect(fresh.getItem(LEDGER_KEY)).toBe(ledger); expect(kept(fresh)).toBe(kept(old));
    restoreBackup(fresh, parseRestoration(oldFile));
    expect(readLedger(fresh).events).toEqual(readLedger(old).events);
    expect(Object.keys(JSON.parse(file).ledger.events.at(-1)).sort()).toEqual(Object.keys(JSON.parse(oldFile).ledger.events[0]).sort());
  });
  it("instantanés : une taxe antidatée n'en retire aucun, à la création, à la correction comme à la suppression ; les autres opérations gardent la règle", () => {
    const s = store();
    const snaps = JSON.stringify({ version: 1, enabledAt: now, backupAt: now, items: ["2026-01-10", "2026-03-10", "2026-12-17"].map(date => ({ date, at: now, total: 1, pea: 1, cto: 0, perfPea: null, perfCto: null, perfGlobal: null })) });
    s.setItem(SNAPSHOTS_KEY, snaps);
    const d = draft(s, { date: "2026-03-05", instrumentId: idA });
    expect(writeManualChange(s, { add: d.event! }, snapshot(s))).toMatchObject({ pruned: 0, preserved: 2 });
    expect(s.getItem(SNAPSHOTS_KEY)).toBe(snaps);
    const moved = draft(s, { date: "2026-01-06", instrumentId: "" }, d.event!.id);
    expect(writeManualChange(s, { remove: d.event!.id, add: moved.event! }, snapshot(s)).pruned).toBe(0);
    expect(writeManualChange(s, { remove: d.event!.id }, snapshot(s)).pruned).toBe(0);
    expect(s.getItem(SNAPSHOTS_KEY)).toBe(snaps);
    const t2 = add(s, { date: "2026-03-05" });
    const fee = buildDraft({ ...tax({ date: "2026-03-05" }), type: "fee" }, { portfolio, wealth, events: readLedger(s).events, id: t2.id, now, replacing: t2.id });
    expect(writeManualChange(s, { remove: t2.id, add: fee.event! }, snapshot(s))).toMatchObject({ pruned: 2, preserved: 0 });
    expect(JSON.parse(s.getItem(SNAPSHOTS_KEY)!).items.map((i: { date: string }) => i.date)).toEqual(["2026-01-10"]);
  });
});
