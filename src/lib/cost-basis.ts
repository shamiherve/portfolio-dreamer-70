import type { LedgerEvent } from "./ledger";
import { existingEtf } from "./ledger";
import type { Portfolio } from "./portfolio";
import { ACCOUNTS, MAX_CARRY_DAYS, type AccountId, type BreakdownLine, type PricePoint } from "./performance";

/**
 * Read-only cost basis of PEA/CTO lines from the ledger (and ETF transactions, counted once): weighted average cost,
 * trade costs included, splits changing the quantity only. Nothing is written and nothing is inferred: an operation
 * the ledger cannot explain (sale above the held quantity, non-euro amount) makes the cost of that line unavailable.
 */
export interface CostLot { date: string; cost: number }
export interface CostLine {
  account: AccountId; isin: string; name: string; quantity: number;
  /** Remaining cost in EUR, trade costs included; null when the ledger cannot establish it. */
  cost: number | null; realized: number | null;
  /** Dividends received, net of the costs recorded on the dividend itself. */
  dividends: number;
  /** Costs recorded on buys and sells: already inside the cost and the realized gain, shown for information only. */
  tradeCosts: number;
  /** Separate fee / tax operations naming this instrument: never added to its cost, counted once at account level. */
  separateCosts: number;
  trades: number; tradesWithoutCosts: number; sold: boolean;
  /** Remaining purchases (scaled down by later sales), kept to date the purchase exchange rate. */
  lots: CostLot[]; notes: string[];
}
export interface AccountCosts {
  account: AccountId; lines: CostLine[]; deposits: number;
  /** Fee and tax operations (and costs on cash movements), each counted once. `withholding` is the part withheld on dividends, already deducted from them. */
  separateFees: number; separateTaxes: number; withholding: number; tradeCosts: number; dividends: number; notes: string[];
}
const isAccount = (a: string): a is AccountId => (ACCOUNTS as readonly string[]).includes(a);
const EPS = 1e-9;
const q8 = (n: number) => Math.round(n * 1e8) / 1e8;
const ORDER: Record<string, number> = { buy: 0, split: 1, sell: 2 };

interface Op { date: string; time: string | null; type: "buy" | "sell" | "split" | "dividend" | "fee" | "tax" | "cash"; account: AccountId; isin: string | null; name: string; quantity: number; amount: number; fees: number; taxes: number; withholding: number; eur: boolean; seq: number }

export function costBasis(events: readonly LedgerEvent[], portfolio: Portfolio, names: ReadonlyMap<string, string> = new Map()): Record<AccountId, AccountCosts> {
  const ops: Op[] = []; let seq = 0;
  for (const e of events) {
    if (!isAccount(e.accountId) || existingEtf(e, portfolio)) continue;
    const base = { date: e.operationDate, time: e.timestamp, account: e.accountId, isin: e.isin, name: e.instrumentName, quantity: e.quantity ?? 0, amount: e.amount, fees: e.fees, taxes: e.taxes, withholding: e.withholding, eur: e.currency === "EUR", seq: seq++ };
    if (e.type === "buy" || e.type === "sell" || e.type === "split" || e.type === "dividend" || e.type === "fee" || e.type === "tax") ops.push({ ...base, type: e.type });
    else if (["deposit", "withdrawal", "transfer_in", "transfer_out"].includes(e.type)) ops.push({ ...base, type: "cash", amount: e.type === "deposit" || e.type === "transfer_in" ? e.amount : -e.amount });
  }
  for (const t of portfolio.transactions) {
    const p = portfolio.positions.find(x => x.id === t.positionId); if (!p?.isin) continue;
    ops.push({ date: t.date, time: null, type: t.type, account: "pea", isin: p.isin, name: p.name, quantity: t.quantity, amount: t.price * t.quantity, fees: 0, taxes: 0, withholding: 0, eur: true, seq: seq++ });
  }
  // Recorded times order a day when both are known; otherwise purchases and splits are read before sales of the same day.
  ops.sort((a, b) => a.date.localeCompare(b.date) || (a.time && b.time ? a.time.localeCompare(b.time) : 0) || (ORDER[a.type] ?? 0) - (ORDER[b.type] ?? 0) || a.seq - b.seq);
  const empty = (account: AccountId): AccountCosts => ({ account, lines: [], deposits: 0, separateFees: 0, separateTaxes: 0, withholding: 0, tradeCosts: 0, dividends: 0, notes: [] });
  const out: Record<AccountId, AccountCosts> = { pea: empty("pea"), cto: empty("cto") };
  const lineOf = (o: Op) => {
    const acc = out[o.account]; let l = acc.lines.find(x => x.isin === o.isin);
    if (!l) { l = { account: o.account, isin: o.isin!, name: names.get(o.isin!) ?? (o.name || o.isin!), quantity: 0, cost: 0, realized: 0, dividends: 0, tradeCosts: 0, separateCosts: 0, trades: 0, tradesWithoutCosts: 0, sold: false, lots: [], notes: [] }; acc.lines.push(l); }
    return l;
  };
  const note = (list: string[], text: string) => { if (!list.includes(text)) list.push(text); };
  const lastTrade = new Map<string, { date: string; type: string; timed: boolean }>();
  for (const o of ops) {
    const acc = out[o.account]; const costs = o.fees + o.taxes + o.withholding;
    if (o.type === "cash") { if (o.eur) { acc.deposits += o.amount; acc.separateFees += o.fees; acc.separateTaxes += o.taxes + o.withholding; } else note(acc.notes, "Mouvement d’espèces hors euro : non pris en compte."); continue; }
    if (!o.eur) { if (o.isin) { const l = lineOf(o); l.cost = null; l.realized = null; note(l.notes, "Opération enregistrée dans une autre devise que l’euro : prix de revient non établi."); } else note(acc.notes, "Opération hors euro sans instrument : non prise en compte."); continue; }
    if (o.type === "fee" || o.type === "tax") {
      const total = o.amount + costs;
      acc.separateFees += o.fees + (o.type === "fee" ? o.amount : 0);
      acc.separateTaxes += o.taxes + o.withholding + (o.type === "tax" ? o.amount : 0);
      if (o.isin) lineOf(o).separateCosts += total;
      continue;
    }
    if (o.type === "dividend") {
      acc.dividends += o.amount - costs; acc.withholding += o.withholding;
      if (o.isin) lineOf(o).dividends += o.amount - costs; else note(acc.notes, "Dividende sans instrument identifié : compté au niveau du compte seulement.");
      continue;
    }
    if (!o.isin) { note(acc.notes, "Achat ou vente sans ISIN : prix de revient non établi pour cette opération."); continue; }
    const l = lineOf(o); const key = `${o.account}|${o.isin}`;
    if (o.type === "split") { l.quantity = q8(l.quantity + o.quantity); continue; }
    const prev = lastTrade.get(key);
    if (prev && prev.date === o.date && prev.type !== o.type && !(prev.timed && o.time)) note(l.notes, `Achat et vente le ${o.date} sans heure enregistrée : l’achat est lu avant la vente, ordre réel inconnu.`);
    lastTrade.set(key, { date: o.date, type: o.type, timed: Boolean(o.time) });
    l.trades++; if (costs === 0) l.tradesWithoutCosts++;
    l.tradeCosts += costs; acc.tradeCosts += costs;
    if (o.type === "buy") {
      if (o.quantity <= 0) { l.cost = null; l.realized = null; note(l.notes, "Achat sans quantité : prix de revient non établi."); continue; }
      l.quantity = q8(l.quantity + o.quantity);
      if (l.cost !== null) { l.cost += o.amount + costs; l.lots.push({ date: o.date, cost: o.amount + costs }); }
      continue;
    }
    l.sold = true;
    if (o.quantity <= 0 || o.quantity > l.quantity + 1e-6 || l.cost === null) {
      if (l.cost !== null) note(l.notes, "Vente supérieure à la quantité achetée dans le grand livre : prix de revient et plus-value réalisée non établis.");
      l.cost = null; l.realized = null; l.quantity = q8(Math.max(0, l.quantity - o.quantity)); l.lots = []; continue;
    }
    const share = o.quantity / l.quantity; const costOut = l.cost * share;
    l.realized = (l.realized ?? 0) + o.amount - costs - costOut;
    l.quantity = q8(l.quantity - o.quantity);
    if (l.quantity < EPS) { l.cost = 0; l.lots = []; } else { l.cost -= costOut; l.lots = l.lots.map(x => ({ date: x.date, cost: x.cost * (1 - share) })); }
  }
  return out;
}

export interface FxSplit {
  currency: string; localCost: number; localValue: number;
  /** Return of the instrument in its own currency, purchase costs included. */
  localReturn: number;
  /** EUR gain had the exchange rate stayed at the average purchase rate, and the remainder due to the rate change. */
  priceEffect: number; fxEffect: number;
  purchaseRate: number; currentRate: number; currentRateDate: string;
  /** True when a purchase or the valuation used the last published ECB rate because none exists on that very day. */
  carriedRate: boolean;
}
export interface GainLine extends CostLine { currency: string; value: number | null; priceDate: string | null; averageCost: number | null; latent: number | null; latentPct: number | null; fx: FxSplit | null; fxReason: string | null }

const dayMs = (s: string) => Date.parse(`${s}T00:00:00Z`);
function onOrBefore(points: readonly PricePoint[] | undefined, date: string): PricePoint | null {
  let best: PricePoint | null = null;
  for (const p of points ?? []) { if (p.date <= date) best = p; else break; }
  return best && (dayMs(date) - dayMs(best.date)) / 864e5 <= MAX_CARRY_DAYS ? best : null;
}

/**
 * Latent gain = value of the curve's own day (same quantities and closes) − remaining cost. For a foreign listing the gain is
 * split with ECB reference rates: the rate of each purchase day and the rate of the valuation day. The broker's real rate
 * is not recorded and the ECB rate is fixed before the American close, so the split is an estimate; its two parts always
 * add up to the latent gain in euros.
 */
export function gainLines(costs: AccountCosts, day: readonly BreakdownLine[], currencies: ReadonlyMap<string, string>, native: ReadonlyMap<string, readonly PricePoint[]>, fx: Readonly<Record<string, readonly PricePoint[]>>): GainLine[] {
  return costs.lines.map(l => {
    const currency = currencies.get(l.isin) ?? "EUR"; const held = l.quantity > EPS;
    const b = day.find(x => x.account === l.account && x.isin === l.isin);
    // Unrounded quantity × close of the curve's day, so the lines add up to the curve value.
    const value = !held ? 0 : b && b.close !== null ? b.quantity * b.close : null; const priceDate = held ? b?.priceDate ?? null : null;
    const latent = !held ? 0 : value === null || l.cost === null ? null : value - l.cost;
    const line: GainLine = { ...l, currency, value, priceDate, averageCost: held && l.cost !== null ? l.cost / l.quantity : null, latent, latentPct: latent !== null && held && l.cost ? latent / l.cost : null, fx: null, fxReason: null };
    if (currency === "EUR" || !held) return line;
    if (latent === null || value === null || l.cost === null || !priceDate || !b) return { ...line, fxReason: "Valeur ou prix de revient indisponible." };
    const close = native.get(l.isin)?.find(p => p.date === priceDate); const rateNow = onOrBefore(fx[currency], priceDate);
    if (!close || !rateNow) return { ...line, fxReason: `Cours en ${currency} ou taux BCE du ${priceDate} indisponible.` };
    let localCost = 0, carried = rateNow.date !== priceDate;
    for (const lot of l.lots) {
      const r = onOrBefore(fx[currency], lot.date);
      if (!r) return { ...line, fxReason: `Taux BCE ${currency} du ${lot.date} (jour d’achat) indisponible.` };
      if (r.date !== lot.date) carried = true;
      localCost += lot.cost * r.close;
    }
    if (localCost <= 0) return { ...line, fxReason: "Prix de revient nul." };
    const localValue = l.quantity * close.close; const purchaseRate = localCost / l.cost;
    const priceEffect = (localValue - localCost) / purchaseRate;
    return { ...line, fx: { currency, localCost, localValue, localReturn: localValue / localCost - 1, priceEffect, fxEffect: latent - priceEffect, purchaseRate, currentRate: rateNow.close, currentRateDate: rateNow.date, carriedRate: carried } };
  });
}

export interface GainTotals {
  /** Null when at least one held line has no value or no established cost: a partial sum is never shown as complete. */
  latent: number | null; realized: number | null; dividends: number;
  /** Fee and tax operations counted once, outside the cost of the lines. */
  separateCosts: number;
  /** Costs on buys and sells, already inside latent and realized gains. */
  tradeCosts: number; fxEffect: number | null; priceEffect: number | null; hasForeign: boolean;
  /** Total gain of the curve minus the sum of the components; null when a component is unknown. */
  residual: number | null;
}
export function gainTotals(costs: readonly AccountCosts[], lines: readonly GainLine[], totalGain: number | null): GainTotals {
  const sum = (xs: (number | null)[]) => xs.some(x => x === null) ? null : xs.reduce<number>((s, x) => s + (x ?? 0), 0);
  const latent = sum(lines.map(l => l.latent)); const realized = sum(lines.map(l => l.realized));
  const foreign = lines.filter(l => l.currency !== "EUR" && l.quantity > EPS);
  const dividends = costs.reduce((s, c) => s + c.dividends, 0);
  const separateCosts = costs.reduce((s, c) => s + c.separateFees + c.separateTaxes, 0);
  const components = latent === null || realized === null ? null : latent + realized + dividends - separateCosts;
  return { latent, realized, dividends, separateCosts, tradeCosts: costs.reduce((s, c) => s + c.tradeCosts, 0), hasForeign: foreign.length > 0, fxEffect: sum(foreign.map(l => l.fx?.fxEffect ?? null)), priceEffect: sum(foreign.map(l => l.fx?.priceEffect ?? null)), residual: components === null || totalGain === null ? null : totalGain - components };
}
