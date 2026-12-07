import type { Portfolio } from "./portfolio";
import type { Wealth } from "./wealth";
import type { Move } from "./performance";
import { CONFIRMED_HISTORY_SYMBOLS } from "./performance";
import { HISTORICAL_INSTRUMENTS } from "./ledger";
import { ISIN_PATTERN, knownListings, tickerSymbol } from "./instrument-mapping";
import { effectiveValuations, type FinancialInstrument, type FinancialRegistry } from "./financial-registry";

/**
 * Listing used to fetch the daily history of every instrument held on PEA/CTO, read-only.
 * ETF and older holdings keep their existing resolution; any other instrument is resolved from its registry sheet
 * (same ISIN and account), so an instrument created in Gestion needs no code change. Nothing is guessed:
 * without a confirmed provider symbol or a known venue the symbol stays null and the provider reports the anomaly.
 */
export interface HistoryInstrument { key: string; isin: string; symbol: string | null; currency: string; name: string; account: string }
type FlowLike = { accountId: string; type: string; operationDate: string; isin: string | null; instrumentId: string | null; instrumentName?: string };

/** Listing confirmed by the latest automatic valuation, else the sheet's ticker + known venue. Never a point-in-time price. */
export function registryListing(r: FinancialRegistry, i: FinancialInstrument): { symbol: string | null; currency: string } {
  const q = effectiveValuations(r).filter(v => v.instrumentId === i.id && v.origin === "quote" && v.quote).at(-1)?.quote;
  // The Euronext feed stores a bare ticker, not a chart symbol: such records fall back to the ISIN's single Paris listing.
  const feed = q ? q.provider === "euronext" || (q.provider === undefined && q.currency === "EUR" && !q.symbol.includes(".")) : false;
  if (q && !feed && q.symbol && !ISIN_PATTERN.test(q.symbol)) return { symbol: q.symbol, currency: q.currency };
  if (q && feed) return { symbol: null, currency: q.currency };
  return { symbol: tickerSymbol({ id: i.id, name: i.name, isin: i.isin, ticker: i.ticker, exchange: i.exchange, currency: i.currency, kind: "quantity", userSymbol: null }), currency: i.currency };
}

export function resolveHistoryInstruments(moves: readonly Move[], portfolio: Portfolio, wealth: Wealth, registry: FinancialRegistry): HistoryInstrument[] {
  const seen = new Map<string, HistoryInstrument>();
  for (const m of moves) {
    if (!m.isin || seen.has(m.isin)) continue;
    const etf = portfolio.positions.find(p => p.isin === m.isin);
    const h = wealth.holdings.find(x => x.isin === m.isin && x.accountId === m.account);
    const hist = HISTORICAL_INSTRUMENTS.find(x => x.isin === m.isin);
    const reg = !etf && !h ? registry.instruments.find(i => !i.legacyRef && i.isin === m.isin && i.accountId === m.account) : undefined;
    if (reg && !CONFIRMED_HISTORY_SYMBOLS[m.isin]) {
      const l = registryListing(registry, reg);
      seen.set(m.isin, { key: m.isin, isin: m.isin, symbol: l.symbol, currency: l.currency, name: reg.name, account: m.account });
      continue;
    }
    const verifiedYahoo = h?.market && ["verified", "corrected"].includes(h.market.status) && h.market.provider === "yahoo" ? (h.market.userSymbol ?? h.market.symbol) : null;
    // Never send a bare ISIN as a chart symbol; reuse the instrument mapping's Euronext Paris listing when one exists.
    const yahoo = verifiedYahoo && !ISIN_PATTERN.test(verifiedYahoo) ? verifiedYahoo : null;
    const mappedParis = knownListings(m.isin).find(c => c.exchange === "PAR")?.symbol ?? null;
    seen.set(m.isin, { key: m.isin, isin: m.isin, symbol: CONFIRMED_HISTORY_SYMBOLS[m.isin] ?? (etf ? null : m.account === "pea" ? (mappedParis ?? yahoo) : (yahoo ?? mappedParis)), currency: etf || hist ? "EUR" : (h?.market?.verified?.currency ?? h?.currency ?? "EUR"), name: etf?.name ?? h?.name ?? hist?.name ?? reg?.name ?? m.isin, account: m.account });
  }
  return [...seen.values()];
}

/** PEA/CTO trades on a registry instrument without ISIN cannot be priced daily: reported, never valued from a point-in-time valuation. */
export function unpricedRegistryTrades(events: readonly FlowLike[], registry: FinancialRegistry): string[] {
  const out = new Set<string>();
  for (const e of events) {
    if ((e.accountId !== "pea" && e.accountId !== "cto") || e.isin || !e.instrumentId || !["buy", "sell"].includes(e.type)) continue;
    const name = registry.instruments.find(i => i.id === e.instrumentId)?.name ?? e.instrumentName ?? e.instrumentId;
    out.add(`${name} (${e.accountId.toUpperCase()}) : sans ISIN, aucun historique quotidien possible — ses titres ne sont pas valorisés dans la courbe.`);
  }
  return [...out];
}
