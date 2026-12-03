import { describe, it, expect } from "vitest";
import reference from "./__fixtures__/wealth-reference.json";
import { parseRestoration, assertIncoming, potentialDuplicate } from "./backup-restoration";
import { buildWealthSnapshot, buildAccountHistory } from "./wealth-snapshot";
import { buildMoves, ledgerSplits, finalQuantities } from "./performance";
import { instruments, eventKey, type LedgerEvent } from "./ledger";
import { buildDraft } from "./manual-entry";
import type { Valuation } from "./financial-registry";

function fixture() {
  const parsed = parseRestoration(JSON.stringify(reference));
  if (parsed.kind !== "complete-v2" || !parsed.backup.financialRegistry) throw new Error("Reference v2 required");
  return { ...parsed.backup, financialRegistry: parsed.backup.financialRegistry };
}
const snap = (b: ReturnType<typeof fixture>) => buildWealthSnapshot(b.portfolio, b.wealth, b.financialRegistry, b.ledger, "2026-12-03");
function account(b: ReturnType<typeof fixture>) {
  const a = b.financialRegistry.accounts.find(a => !a.legacyId);
  const i = b.financialRegistry.instruments.find(i => !i.legacyRef);
  const buy = b.ledger.events.find(e => e.accountId === a?.id && e.type === "buy");
  if (!a || !i || !buy) throw new Error("Missing reference contract");
  return { a, i, buy };
}
function event(b: ReturnType<typeof fixture>, type: LedgerEvent["type"], amount: number): LedgerEvent {
  const { buy } = account(b);
  return { ...buy, id: `test-${type}`, type, amount, operationDate: "2026-12-03", instrumentId: type === "withdrawal" ? null : buy.instrumentId };
}
function valuation(b: ReturnType<typeof fixture>, value: number): Valuation {
  const { a, i } = account(b);
  return { id: "test-value", instrumentId: i.id, accountId: a.id, date: "2026-12-02", value, comment: "", at: "2026-12-03T10:48:40.023Z", supersedes: null, origin: "manual", externalFlow: 0, quote: null };
}
describe("Approved 03/12 reference", () => {
  it("values PEA with its documented 14.40 cash", () => {
    const s = snap(fixture()), a = s.accounts.find(a => a.account.id === "pea");
    expect(a?.invested).toBeCloseTo(1940.2697, 6); expect(a?.cash).toBe(14.4); expect(a?.total).toBeCloseTo(1954.6697, 6);
  });
  it("values CTO with its documented 0.34 cash", () => {
    const a = snap(fixture()).accounts.find(a => a.account.id === "cto");
    expect(a?.invested).toBeCloseTo(645.45205236, 6); expect(a?.cash).toBe(0.34); expect(a?.total).toBeCloseTo(645.79205236, 6);
  });
  it("counts Linxea and its envelope once", () => {
    const s = snap(fixture()); expect(s.total).toBeCloseTo(3100.46175236, 6);
    expect(s.allocation.accountRows.find(a => a.id === "av")?.value).toBe(500);
    expect(s.cash).toBe(14.74); expect(s.invested).toBeCloseTo(3085.72175236, 6);
  });
  it("keeps cash outside target asset classes", () => {
    const s = snap(fixture()); expect(s.lines.filter(l => l.source === "cash").reduce((n, l) => n + (l.value ?? 0), 0)).toBe(14.74);
    expect(s.allocation.classRows.map(r => [r.id, Math.round(r.value * 100) / 100, r.target])).toEqual([["etf",1611.05,70],["stocks",841.72,15],["bonds",500,10],["gold",132.95,5]]);
    expect(s.allocation.accountRows.map(r => Math.round(r.actual * 100) / 100)).toEqual([63.04,20.83,16.13]);
  });
  it("preserves scores and their previous denominator", () => {
    const s = snap(fixture()); expect(s.scoreAnalysis.total).toBeCloseTo(3085.72175236,6);
    expect(s.scoreAnalysis.accountScore).toBeCloseTo(87.878958497,8); expect(s.scoreAnalysis.classScore).toBeCloseTo(81.518372036,8); expect(s.scoreAnalysis.score).toBeCloseTo(84.698665267,8);
    expect(s.scoreWealth.accounts.map(a => a.target)).toEqual([75,15,10]); expect(s.scoreWealth.classes.map(c => c.target)).toEqual([70,15,10,5]);
  });
  it("keeps a deposit in cash until distinct allocation", () => {
    const b=fixture(), {buy,a}=account(b); b.ledger.events=b.ledger.events.filter(e=>e.id!==buy.id);
    const s=snap(b), row=s.accounts.find(x=>x.account.id===a.id);
    expect(row?.invested).toBe(0);expect(row?.cash).toBe(500);expect(s.total).toBeCloseTo(3100.46175236,6);expect(s.supports[0]?.value).toBeNull();
  });
  it("redeems 200 into the same account without creating a loss", () => {
    const b=fixture(),{a}=account(b);b.ledger.events.push(event(b,"sell",200));const s=snap(b),row=s.accounts.find(x=>x.account.id===a.id);
    expect(row?.invested).toBe(300);expect(row?.cash).toBe(200);expect(row?.total).toBe(500);expect(s.total).toBeCloseTo(3100.46175236,6);
  });
  it("external withdrawal decreases wealth by 100", () => {
    const b=fixture(),{a}=account(b);b.ledger.events.push(event(b,"sell",200),event(b,"withdrawal",100));const s=snap(b),row=s.accounts.find(x=>x.account.id===a.id);
    expect(row?.invested).toBe(300);expect(row?.cash).toBe(100);expect(row?.total).toBe(400);expect(s.total).toBeCloseTo(3000.46175236,6);
  });
  it("end-of-day manual value includes the same-day buy", () => {
    const b=fixture(),{a}=account(b);b.financialRegistry.valuations.push(valuation(b,510));const s=snap(b);
    expect(s.accounts.find(x=>x.account.id===a.id)?.invested).toBe(510);expect(s.total).toBeCloseTo(3110.46175236,6);
    expect(buildAccountHistory(b.financialRegistry,a.id,b.ledger.events)[0]?.value).toBe(510);
  });
  it("applies only later allocations after a manual value", () => {
    const b=fixture(),{a}=account(b);b.financialRegistry.valuations.push(valuation(b,510));b.ledger.events.push(event(b,"sell",200));const s=snap(b);
    expect(s.accounts.find(x=>x.account.id===a.id)?.invested).toBe(310);expect(s.accounts.find(x=>x.account.id===a.id)?.cash).toBe(200);expect(s.total).toBeCloseTo(3110.46175236,6);
  });
  it("retains signed negative cash and signals the anomaly", () => {
    const b=fixture(),{a}=account(b);b.ledger.events.push(event(b,"sell",500),event(b,"withdrawal",600));const s=snap(b);
    expect(s.accounts.find(x=>x.account.id===a.id)?.cash).toBe(-100);expect(s.allocation.accountRows.find(x=>x.id==="av")?.value).toBe(-100);expect(s.total).toBeCloseTo(2500.46175236,6);expect(s.issues.some(x=>x.includes("négatives"))).toBe(true);
  });
  it("history includes ledger-only contract days", () => {
    const b=fixture(),{a}=account(b),rows=buildAccountHistory(b.financialRegistry,a.id,b.ledger.events);
    expect(rows).toHaveLength(1);expect(rows[0]).toMatchObject({date:"2026-12-02",invested:500,cash:0,value:500,flow:500});
  });
  it("does not invent missing quotes or cash", () => {
    const b=fixture();const p=b.portfolio.positions[0];if(!p)throw new Error("Missing ETF");p.price=null;
    expect(snap(b).total).toBeNull();expect(snap(b).lines.find(l=>l.id===`etf:${p.id}`)?.value).toBeNull();
    b.ledger.events=b.ledger.events.filter(e=>e.accountId!=="cto");expect(snap(b).accounts.find(a=>a.account.id==="cto")?.cash).toBeNull();
  });
  it("keeps Embraer split as units only", () => {
    const b=fixture(),{moves}=buildMoves(b.ledger.events,b.portfolio);
    expect(ledgerSplits(moves)).toEqual([{isin:"US29082A1079",date:"2026-11-16",ratio:4}]);expect(finalQuantities(moves).get("cto|US29082A1079")).toBe(4);
    expect(moves.find(m=>m.label==="split")).toMatchObject({cash:0,external:0,dq:3});
  });
  it("reads the compatible v2 reference without mutating any section", () => {
    const b=fixture(),before=JSON.stringify(b);snap(b);buildAccountHistory(b.financialRegistry,account(b).a.id,b.ledger.events);
    expect(JSON.stringify(b)).toBe(before);expect(b.ledger.events).toHaveLength(68);expect(b.portfolio.positions).toHaveLength(4);expect(b.wealth.holdings).toHaveLength(10);expect(b.financialRegistry.valuations).toHaveLength(0);
  });
  it("refuses amount-only securities trades at both review and write boundaries", () => {
    const b=fixture(),{i,buy}=account(b);b.financialRegistry.instruments.push({...i,id:"test-cto-support",accountId:"cto"});
    const draft=buildDraft({accountId:"cto",type:"buy",date:"2026-12-03",instrumentId:"test-cto-support",quantity:"",price:"",gross:"100",fees:"0",net:"100",splitRatio:""},{portfolio:b.portfolio,wealth:b.wealth,registry:b.financialRegistry,events:b.ledger.events,id:"test-buy",now:"2026-12-03T10:48:40.023Z"});
    expect(draft.event).toBeNull();expect(draft.errors.some(e=>e.includes("PEA/CTO"))).toBe(true);
    expect(()=>assertIncoming({...buy,accountId:"cto",instrumentId:"test-cto-support"},[],instruments(b.portfolio,b.wealth,b.financialRegistry),b.portfolio)).toThrow("hors PEA/CTO");
  });
  it("never treats a support-linked withdrawal as a redemption", () => {
    const b=fixture(),{buy}=account(b);
    expect(()=>assertIncoming({...buy,type:"withdrawal"},[],instruments(b.portfolio,b.wealth,b.financialRegistry),b.portfolio)).toThrow("Retrait externe");
    expect(()=>assertIncoming(event(b,"withdrawal",100),[],instruments(b.portfolio,b.wealth,b.financialRegistry),b.portfolio)).not.toThrow();
  });
  it("preserves fees as a genuine cost of redemption, not an external flow", () => {
    const b=fixture(),{a}=account(b);b.ledger.events.push({...event(b,"sell",200),fees:2});const s=snap(b),row=s.accounts.find(x=>x.account.id===a.id);
    expect(row?.invested).toBe(300);expect(row?.cash).toBe(198);expect(row?.total).toBe(498);
    expect(buildAccountHistory(b.financialRegistry,a.id,b.ledger.events).at(-1)).toMatchObject({value:498,flow:0});
  });
  it("does not certify duplicate identities or overlapping envelope values", () => {
    const b=fixture(),first=b.portfolio.positions[0];if(!first)throw new Error("Missing ETF");
    b.wealth.holdings.push({id:"duplicate",name:first.name,isin:first.isin,ticker:"",exchange:"",accountId:"pea",classId:"etf",kind:"quantity",currency:"EUR",quantity:1,price:10,fxRate:1,fractional:false,value:0,priceDate:"2026-12-03"});
    expect(snap(b).total).toBeNull();expect(snap(b).issues.some(s=>s.includes("Identité dupliquée"))).toBe(true);
    const c=fixture();c.wealth.holdings.push({id:"envelope-value",name:"Enveloppe",isin:"",ticker:"",exchange:"",accountId:"av",classId:"bonds",kind:"value",currency:"EUR",quantity:0,price:null,fxRate:1,fractional:false,value:500,priceDate:"2026-12-03"});
    expect(snap(c).total).toBeNull();expect(snap(c).issues.some(s=>s.includes("double comptage"))).toBe(true);
  });
  it("distinguishes equal same-day allocations to separate ISIN-less supports", () => {
    const b=fixture(),{buy}=account(b);
    const second={...buy,id:"test-other-support",instrumentId:"support-2"};
    expect(eventKey(second)).not.toBe(eventKey(buy));expect(potentialDuplicate(second,[buy])).toBeNull();
    expect(potentialDuplicate({...buy,id:"retry"},[buy])?.id).toBe(buy.id);
  });
});