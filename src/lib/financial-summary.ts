import { type Wealth } from "./wealth";
import type { Portfolio } from "./portfolio";
import { type Ledger } from "./ledger";
import { type FinancialRegistry } from "./financial-registry";
import { buildWealthSnapshot } from "./wealth-snapshot";

/** Current positions and reconstructed cash are distinct sources; never replace saved quantities with incomplete history. */
export function financialSummary(p: Portfolio, w: Wealth, r: FinancialRegistry, ledger: Ledger, date: string) {
  const s = buildWealthSnapshot(p, w, r, ledger, date);
  const allocationValue = s.legacyInvested;
  const additionalValue = s.additionalInvested;
  // Legacy numeric total remains the known subtotal; consumers also receive completeTotal and explicit issues.
  return { accounts: s.accounts, allocationValue, additionalValue, knownCash: s.cash, total: s.knownTotal, completeTotal: s.total, issues: s.issues };
}