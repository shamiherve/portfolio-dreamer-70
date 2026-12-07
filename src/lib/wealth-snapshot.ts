import type { Portfolio } from "./portfolio";
import { analyse, holdingValue, type Wealth, type Holding } from "./wealth";
import { buildMoves } from "./performance";
import { type Ledger, type LedgerEvent } from "./ledger";
import { scoreCoverage } from "./score-coverage";
import { visibleAccounts, registryLines, contractCash, effectiveValuations, supportValue, withLinkedSupports, withAccountObjectives, UNINVESTED_CLASS, type FinancialRegistry, type FinancialInstrument } from "./financial-registry";

const cents = (n: number) => Math.round(n * 100) / 100;
export interface SnapshotLine {
  id: string; name: string; accountId: string; classId: string | null; value: number | null; date: string | null;
  source: "etf" | "holding" | "support" | "cash"; holding?: Holding; instrument?: FinancialInstrument;
}

/** Read-only current snapshot: saved quantities are authoritative, never replayed from incomplete history. */
export function buildWealthSnapshot(p: Portfolio, w: Wealth, r: FinancialRegistry, ledger: Ledger, date: string) {
  const events = ledger.events.filter(e => e.operationDate <= date);
  const { moves, issues: moveIssues } = buildMoves(events, { ...p, transactions: p.transactions.filter(t => t.date <= date) });
  const issues = [...moveIssues];
  const supports = registryLines(r, w, date, events, { inactiveAccounts: true });
  // A deactivated account stays in the real wealth while it still holds a value; an empty one is simply not listed.
  const held = (id: string) => supports.some(s => s.instrument.accountId === id && (s.value ?? 0) > 0) || (contractCash(r, id, events, date) ?? 0) !== 0;
  const lines: SnapshotLine[] = [
    ...p.positions.map(x => ({ id: `etf:${x.id}`, name: x.name, accountId: "pea", classId: "etf", value: x.quantity > 0 && x.price === null ? null : x.quantity * (x.price ?? 0), date: x.priceDate, source: "etf" as const })),
    ...w.holdings.filter(h => h.accountId === "pea" || h.accountId === "cto" || holdingValue(h) > 0).map(h => ({ id: `w:${h.id}`, name: h.name, accountId: h.accountId, classId: h.classId, value: h.kind === "quantity" && h.quantity > 0 && h.price === null ? null : holdingValue(h), date: h.priceDate, source: "holding" as const, holding: h })),
    ...supports.map(l => ({ id: l.instrument.id, name: l.instrument.name, accountId: l.instrument.accountId, classId: l.instrument.classId, value: l.value, date: [l.valuation?.date, ...l.flows.map(e => e.operationDate)].filter((d): d is string => Boolean(d)).sort().at(-1) ?? null, source: "support" as const, instrument: l.instrument })),
  ];
  const accounts = visibleAccounts(r, w).filter(a => a.legacyId || a.active || held(a.id)).map(account => {
    const own = lines.filter(l => l.accountId === account.id);
    const accountEvents = events.filter(e => e.accountId === account.id);
    const selected = moves.filter(m => m.account === account.id);
    const cash = account.id === "pea" || account.id === "cto"
      ? (selected.length && !accountEvents.some(e => e.currency !== "EUR") ? cents(selected.reduce((s, m) => s + m.cash, 0)) : null)
      : contractCash(r, account.id, events, date);
    // An empty, never-valued support is unreported, not an invented investment. A failed valued support is incomplete.
    const incomplete = own.some(l => l.value === null && (l.source !== "support" || supports.some(s => s.instrument.id === l.id && (s.valuation || s.flows.length))));
    const invested = incomplete ? null : own.reduce((s, l) => s + (l.value ?? 0), 0);
    const knownInvested = own.reduce((s, l) => s + (l.value ?? 0), 0);
    if (cash === null) issues.push(`${account.name} : liquidités indisponibles.`);
    if (cash !== null && cash < 0) issues.push(`${account.name} : liquidités négatives (${cash.toFixed(2)} €), mouvements à vérifier.`);
    if (incomplete) issues.push(`${account.name} : support ou cours indisponible.`);
    if (cash !== null) lines.push({ id: `cash:${account.id}`, name: `Liquidités non investies — ${account.name}`, accountId: account.id, classId: UNINVESTED_CLASS, value: cash, date: accountEvents.map(e => e.operationDate).sort().at(-1) ?? null, source: "cash" });
    return { account, invested, knownInvested, cash, total: invested === null || cash === null ? null : invested + cash };
  });
  const seen = new Set<string>();
  for (const l of lines.filter(l => l.source !== "cash")) {
    const isin = l.source === "etf" ? p.positions.find(x => `etf:${x.id}` === l.id)?.isin : l.holding?.isin ?? l.instrument?.isin;
    if (!isin) continue;
    const key = `${l.accountId}|${isin}`;
    if (seen.has(key)) issues.push(`Identité dupliquée : ${isin} dans ${l.accountId}. Aucune fusion appliquée.`);
    seen.add(key);
  }
  for (const a of accounts.filter(a => !a.account.legacyId && a.account.targetAccountId)) {
    if (lines.some(l => l.accountId === a.account.targetAccountId && l.source === "holding" && (l.value ?? 0) > 0) && (a.total ?? 0) > 0) issues.push(`Enveloppe et contrat rattaché : double comptage possible pour ${a.account.name}.`);
  }
  const knownTotal = accounts.reduce((s, a) => s + a.knownInvested + (a.cash ?? 0), 0);
  const unresolvedIdentity = issues.some(s => s.startsWith("Identité dupliquée") || s.startsWith("Enveloppe et contrat"));
  const total = unresolvedIdentity || accounts.some(a => a.total === null) ? null : knownTotal;
  const envelopeId = (id: string) => accounts.find(a => a.account.id === id)?.account.targetAccountId ?? id;
  const displayHoldings: Holding[] = lines.filter(l => l.source !== "etf").map(l => ({ id: `snapshot:${l.id}`, name: l.name, accountId: envelopeId(l.accountId), classId: l.classId ?? "unclassified", kind: "value", currency: "EUR", value: l.value ?? 0, quantity: 0, price: null, fxRate: 1, fractional: false, isin: "", ticker: "", exchange: "", priceDate: l.date }));
  // Every account receives a row: its own objective, the objective it is attached to, or « Objectif non défini » (never an invented 0 %).
  const objectives = withAccountObjectives(w, r);
  const extraAccounts = accounts.filter(a => !objectives.accounts.some(x => x.id === envelopeId(a.account.id))).map(a => ({ id: a.account.id, name: a.account.name, target: 0, fractionalAllowed: false, targetDefined: false }));
  const allocation = analyse(p, { ...objectives, accounts: [...objectives.accounts, ...extraAccounts], holdings: displayHoldings });
  const coverage = scoreCoverage(lines, accounts.map(a => a.account), objectives);
  // Compatibility input is intentionally separate: no change to score denominators, recommendations or simulations.
  const scoreWealth = withLinkedSupports(r, w, date, events);
  const scoreAnalysis = analyse(p, scoreWealth);
  const legacyInvested = lines.filter(l => l.source === "etf" || l.source === "holding").reduce((s, l) => s + (l.value ?? 0), 0);
  const additionalInvested = supports.reduce((s, l) => s + (l.value ?? 0), 0);
  return { date, lines, supports, accounts, issues, total, knownTotal, legacyInvested, additionalInvested, invested: accounts.reduce((s, a) => s + a.knownInvested, 0), cash: accounts.reduce((s, a) => s + (a.cash ?? 0), 0), allocation, scoreAnalysis, scoreWealth, coverage, objectives };
}

/** Dated manual-account history uses the same support/cash rules; latest value includes same-day operations. */
export function buildAccountHistory(r: FinancialRegistry, accountId: string, events: readonly LedgerEvent[]) {
  const own = events.filter(e => e.accountId === accountId);
  const vals = effectiveValuations(r).filter(v => v.accountId === accountId);
  const dates = [...new Set([...own.map(e => e.operationDate), ...vals.map(v => v.date)])].sort();
  let previous: number | null = null, index: number | null = 1;
  return dates.map(date => {
    const instruments = r.instruments.filter(i => !i.legacyRef && i.accountId === accountId);
    const selected = instruments.map(i => supportValue(r, i, events, date));
    const cash = contractCash(r, accountId, events, date);
    const invalid = selected.some(s => s.value === null && (s.valuation || s.flows.length));
    const knownInvested = selected.reduce((s, x) => s + (x.value ?? 0), 0);
    const invested = invalid ? null : knownInvested;
    const value = invested === null || cash === null ? null : cents(invested + cash);
    const daily = own.filter(e => e.operationDate === date);
    const datedVals = vals.filter(v => v.date === date);
    // Ledger documents external flows. Legacy valuation-only history retains its explicit unknown-flow safeguard.
    const flow = daily.length ? daily.reduce((s, e) => s + (["deposit", "transfer_in"].includes(e.type) ? e.amount : ["withdrawal", "transfer_out"].includes(e.type) ? -e.amount : 0), 0)
      : datedVals.every(v => v.externalFlow !== null) ? datedVals.reduce((s, v) => s + (v.externalFlow ?? 0), 0) : null;
    if (value === null || flow === null) index = null;
    else if (previous !== null && previous > 0) index = index === null ? null : index * (value - flow) / previous;
    previous = value;
    return { date, value, invested, cash, flow, performance: index === null || value === null ? null : (index - 1) * 100 };
  });
}