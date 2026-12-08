import { describe, expect, it } from "vitest";
import reference from "./__fixtures__/wealth-reference.json";
import { parseRestoration } from "./backup-restoration";
import { buildWealthSnapshot } from "./wealth-snapshot";
import { accountsSplit, envelopeSplit } from "./account-split";
import { saveAccount, saveInstrument, appendValuation, type FinancialRegistry } from "./financial-registry";

function fixture() {
  const parsed = parseRestoration(JSON.stringify(reference));
  if (parsed.kind !== "complete-v2" || !parsed.backup.financialRegistry) throw new Error("Reference v2 required");
  return { ...parsed.backup, financialRegistry: parsed.backup.financialRegistry };
}
const day = "2026-12-03", at = "2026-12-07T12:00:00.000Z";
const snap = (b: ReturnType<typeof fixture>, r: FinancialRegistry = b.financialRegistry) => buildWealthSnapshot(b.portfolio, b.wealth, r, b.ledger, day);

describe("Invested / cash line of the account boxes", () => {
  it("every account box: invested + cash equals the box value, amounts are the snapshot's own", () => {
    const s = snap(fixture());
    for (const row of s.allocation.accountRows) {
      const x = envelopeSplit(s, row.id);
      expect(x, row.name).not.toBeNull();
      expect(x!.invested + (x!.cash ?? 0)).toBeCloseTo(row.value, 2);
      expect(x!.total).toBeCloseTo(row.value, 2);
    }
    for (const id of ["pea", "cto"]) {
      const own = s.accounts.find(a => a.account.id === id)!;
      expect(accountsSplit(s, [id])).toMatchObject({ invested: Math.round(own.knownInvested * 100) / 100, cash: own.cash });
    }
  });

  it("no double counting: boxes add up to « Patrimoine total » and PEA + CTO is the sum of both", () => {
    const s = snap(fixture());
    const boxes = s.allocation.accountRows.map(r => envelopeSplit(s, r.id)!);
    expect(boxes.reduce((t, x) => t + x.invested, 0)).toBeCloseTo(s.allocation.total - s.cash, 2);
    expect(boxes.reduce((t, x) => t + (x.cash ?? 0), 0)).toBeCloseTo(s.cash, 2);
    expect(boxes.reduce((t, x) => t + x.total, 0)).toBeCloseTo(s.total!, 2);
    const pea = accountsSplit(s, ["pea"])!, cto = accountsSplit(s, ["cto"])!, both = accountsSplit(s, ["pea", "cto"])!;
    expect(both.invested).toBeCloseTo(pea.invested + cto.invested, 2);
    expect(both.cash).toBeCloseTo((pea.cash ?? 0) + (cto.cash ?? 0), 2);
  });

  it("a contract attached to an envelope is counted once, in that envelope only", () => {
    const b = fixture(), before = snap(b);
    const target = before.allocation.accountRows.find(r => r.id !== "pea" && r.id !== "cto")!.id;
    let r = saveAccount(b.financialRegistry, { id: "acc-test", legacyId: null, name: "Contrat fictif", type: "other", institution: "Test", currency: "EUR", openedAt: null, mode: "manual", active: true, targetAccountId: target });
    r = saveInstrument(r, { id: "ins-test", legacyRef: null, accountId: "acc-test", name: "Fonds fictif", isin: "", ticker: "", exchange: "", currency: "EUR", type: "fund", mode: "manual", active: true, classId: null, quantity: 0 });
    r = appendValuation(r, { id: "v-test", instrumentId: "ins-test", accountId: "acc-test", date: day, value: 250, origin: "manual", comment: "", externalFlow: null, at, supersedes: null, quote: null }, at);
    const s = snap(b, r);
    expect(envelopeSplit(s, target)!.invested).toBeCloseTo(envelopeSplit(before, target)!.invested + 250, 2);
    expect(envelopeSplit(s, "pea")).toEqual(envelopeSplit(before, "pea"));
    expect(envelopeSplit(s, "cto")).toEqual(envelopeSplit(before, "cto"));
    expect(s.allocation.accountRows.reduce((t, row) => t + envelopeSplit(s, row.id)!.total, 0)).toBeCloseTo(s.total!, 2);
  });

  it("unknown cash stays unavailable, never shown as zero", () => {
    const s = snap(fixture());
    const pea = s.accounts.find(a => a.account.id === "pea")!;
    const x = accountsSplit({ accounts: [{ ...pea, cash: null, total: null }] }, ["pea"])!;
    expect(x.cash).toBeNull();
    expect(accountsSplit(s, ["inconnu"])).toBeNull();
  });
});
