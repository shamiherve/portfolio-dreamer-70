import { describe, it, expect } from "vitest";
import reference from "./__fixtures__/wealth-reference.json";
import { parseRestoration, readCompleteBackup } from "./backup-restoration";
import { buildWealthSnapshot, buildAccountHistory } from "./wealth-snapshot";
import { buildMoves } from "./performance";
import { eventSchema, ledgerSchema, readLedger, LEDGER_KEY, type LedgerEvent } from "./ledger";
import { buildDraft, emptyInput, writeManualChange, journalChanges } from "./manual-entry";
import { snapshot } from "./local-transaction";
import { PORTFOLIO_KEY } from "./portfolio";
import { WEALTH_KEY } from "./wealth";
import { REGISTRY_KEY } from "./financial-registry";

function fixture() {
  const parsed = parseRestoration(JSON.stringify(reference));
  if (parsed.kind !== "complete-v2" || !parsed.backup.financialRegistry) throw new Error("Reference v2 required");
  return { ...parsed.backup, financialRegistry: parsed.backup.financialRegistry };
}
type B = ReturnType<typeof fixture>;
const contract = (b: B) => {
  const a = b.financialRegistry.accounts.find(a => !a.legacyId)!, i = b.financialRegistry.instruments.find(i => !i.legacyRef)!;
  const buy = b.ledger.events.find(e => e.accountId === a.id && e.type === "buy")!;
  return { a, i, buy };
};
const interest = (b: B, amount: number, date = "2026-12-03"): LedgerEvent => {
  const { buy } = contract(b);
  return eventSchema.parse({ ...buy, id: `test-interest-${date}`, type: "interest", amount, fees: 0, operationDate: date, source: { ...buy.source, reference: `manual:test-interest-${date}` } });
};
const total = (b: B, events = b.ledger.events, date = "2026-12-03") => buildWealthSnapshot(b.portfolio, b.wealth, b.financialRegistry, { ...b.ledger, events }, date).total;
/** Isolated in-memory copy of the reference data, never the user's browser storage. */
function memoryStorage(b: B) {
  const m = new Map<string, string>([[PORTFOLIO_KEY, JSON.stringify(b.portfolio)], [WEALTH_KEY, JSON.stringify(b.wealth)], [REGISTRY_KEY, JSON.stringify(b.financialRegistry)], [LEDGER_KEY, JSON.stringify(b.ledger)]]);
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k), get length() { return m.size; }, key: (n: number) => [...m.keys()][n] ?? null, clear: () => m.clear() } as unknown as Storage;
}

describe("Interest / revaluation", () => {
  it("raises the euro fund and the contract total, not its cash", () => {
    const b = fixture(), { a } = contract(b), events = [...b.ledger.events, interest(b, 5)];
    const acc = buildWealthSnapshot(b.portfolio, b.wealth, b.financialRegistry, { ...b.ledger, events }, "2026-12-03").accounts.find(x => x.account.id === a.id)!;
    expect(acc.invested).toBe(505); expect(acc.cash).toBe(0); expect(acc.total).toBe(505);
    expect(total(b, events)! - total(b)!).toBeCloseTo(5, 6);
  });
  it("is not an external flow: account performance rises by the interest", () => {
    const b = fixture(), { a } = contract(b);
    const h = buildAccountHistory(b.financialRegistry, a.id, [...b.ledger.events, interest(b, 5)]);
    const last = h.at(-1)!;
    expect(last.flow).toBe(0); expect(last.performance).toBeCloseTo(1, 6);
  });
  it("is already included in a valuation dated the same day", () => {
    const b = fixture(), { a, i } = contract(b);
    b.financialRegistry.valuations.push({ id: "v", instrumentId: i.id, accountId: a.id, date: "2026-12-03", value: 505, comment: "", at: "2026-12-03T11:00:00.000Z", supersedes: null, origin: "manual", externalFlow: 0, quote: null });
    expect(total(b, [...b.ledger.events, interest(b, 5)]) ).toBeCloseTo(total(b)!, 6);
  });
  it("is refused on PEA/CTO and with fees", () => {
    const b = fixture(), ctx = { portfolio: b.portfolio, wealth: b.wealth, registry: b.financialRegistry, events: b.ledger.events, id: "x", now: "2026-12-03T12:00:00.000Z" };
    expect(buildDraft({ ...emptyInput(), accountId: "pea", type: "interest", date: "2026-12-03", gross: "5", net: "5", fees: "0" }, ctx).event).toBeNull();
    const { a, i } = contract(b);
    expect(buildDraft({ ...emptyInput(), accountId: a.id, type: "interest", instrumentId: i.id, date: "2026-12-03", gross: "5", fees: "1", net: "5" }, ctx).event).toBeNull();
    expect(buildDraft({ ...emptyInput(), accountId: a.id, type: "interest", instrumentId: i.id, date: "2026-12-03", gross: "5", fees: "0", net: "5" }, ctx).event?.type).toBe("interest");
  });
  it("leaves PEA/CTO moves untouched", () => {
    const b = fixture();
    expect(buildMoves([...b.ledger.events, interest(b, 5)], b.portfolio)).toEqual(buildMoves(b.ledger.events, b.portfolio));
  });
});

describe("Correction journal (isolated copy)", () => {
  it("keeps the reference total and logs creation, modification and deletion with old and new values", () => {
    const b = fixture(), storage = memoryStorage(b);
    expect(total(b)).toBeCloseTo(3100.46, 2);
    const add = interest(b, 5);
    writeManualChange(storage, { add }, snapshot(storage));
    const edited = { ...add, amount: 6 };
    writeManualChange(storage, { remove: add.id, add: edited }, snapshot(storage));
    writeManualChange(storage, { remove: add.id }, snapshot(storage));
    const l = readLedger(storage);
    expect(l.journal?.map(j => j.action)).toEqual(["creation", "modification", "suppression"]);
    expect(journalChanges(l.journal![1]!)).toEqual([{ label: "Montant brut", before: 5, after: 6 }]);
    expect(l.journal![2]!.before?.amount).toBe(6); expect(l.journal![2]!.after).toBeNull();
    expect(l.events).toEqual(b.ledger.events);
    expect(total(b, l.events)).toBeCloseTo(3100.46, 2);
    expect(readCompleteBackup(storage).backup.ledger.journal).toHaveLength(3);
  });
  it("still refuses changes to imported operations", () => {
    const b = fixture(), storage = memoryStorage(b), imported = b.ledger.events.find(e => e.source.origin !== "manual")!;
    expect(() => writeManualChange(storage, { remove: imported.id }, snapshot(storage))).toThrow(/importées sont protégées/);
    expect(readLedger(storage).journal).toBeUndefined();
  });
  it("reads ledgers saved before the journal existed", () => {
    expect(ledgerSchema.parse(fixture().ledger).journal).toBeUndefined();
  });
});
