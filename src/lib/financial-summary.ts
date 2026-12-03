import { analyse, type Wealth } from "./wealth";
import type { Portfolio } from "./portfolio";
import { cashSummary, type Ledger } from "./ledger";
import { buildMoves } from "./performance";
import { directSupport, registryTotal, visibleAccounts, type FinancialRegistry } from "./financial-registry";

/** Current positions and reconstructed cash are distinct sources; never replace saved quantities with incomplete history. */
export function financialSummary(p: Portfolio, w: Wealth, r: FinancialRegistry, ledger: Ledger, date: string) {
  const { moves, issues } = buildMoves(ledger.events.filter(e => e.operationDate <= date), { ...p, transactions: p.transactions.filter(t => t.date <= date) });
  const accounts = visibleAccounts(r, w).map(a => {
    const supported = a.id === "pea" || a.id === "cto";
    const selected = moves.filter(m => m.account === a.id);
    const byCurrency = cashSummary(ledger.events.filter(e => e.operationDate <= date), a.id);
    const cash = supported ? (selected.length && !ledger.events.some(e => e.accountId === a.id && e.operationDate <= date && e.currency !== "EUR") ? selected.reduce((sum, m) => sum + m.cash, 0) : null) : (byCurrency.length === 1 && byCurrency[0]?.currency === "EUR" ? byCurrency[0].balance : null);
    // Contributions of an insurance contract are already inside its single support's value: counting them as cash too would double-count.
    if (directSupport(r, a.id)) return { account: a, cash: 0, attributed: true };
    return { account: a, cash: cash === null ? null : Math.round(cash * 100) / 100, attributed: false };
  });
  const allocationValue = analyse(p, w).total;
  const additionalValue = registryTotal(r, w, date, ledger.events);
  const knownCash = accounts.reduce((sum, a) => sum + (a.cash ?? 0), 0);
  return { accounts, allocationValue, additionalValue, knownCash, total: allocationValue + additionalValue + knownCash, issues };
}