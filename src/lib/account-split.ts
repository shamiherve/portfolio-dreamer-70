import type { buildWealthSnapshot } from "./wealth-snapshot";

type Snapshot = Pick<ReturnType<typeof buildWealthSnapshot>, "accounts">;
export interface AccountSplit { invested: number; investedComplete: boolean; cash: number | null; total: number }

const cents = (n: number) => Math.round(n * 100) / 100;

/** Display only: adds up amounts the shared snapshot already computed per account. No price, quantity or cash rule lives here. */
function sum(rows: Snapshot["accounts"]): AccountSplit | null {
  if (!rows.length) return null;
  const invested = cents(rows.reduce((s, a) => s + a.knownInvested, 0));
  const cash = rows.some(a => a.cash === null) ? null : cents(rows.reduce((s, a) => s + (a.cash ?? 0), 0));
  return { invested, investedComplete: rows.every(a => a.invested !== null), cash, total: cents(invested + rows.reduce((s, a) => s + (a.cash ?? 0), 0)) };
}

/** Exact accounts, e.g. the PEA and CTO curves of « Évolution du patrimoine ». */
export const accountsSplit = (s: Snapshot, ids: readonly string[]) => sum(s.accounts.filter(a => ids.includes(a.account.id)));

/** One allocation envelope: the account itself plus every contract attached to it, each counted once. */
export const envelopeSplit = (s: Snapshot, envelopeId: string) => sum(s.accounts.filter(a => (a.account.targetAccountId ?? a.account.id) === envelopeId));
