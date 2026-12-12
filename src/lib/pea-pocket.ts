import { extraTargetWeights, type Portfolio, type Position } from "./portfolio";
import { latestValuation, supportValue, type FinancialInstrument, type FinancialRegistry, type FlowEvent } from "./financial-registry";
import { ETF_ACCOUNT } from "./wealth";

/**
 * PEA ETF pocket = the four reference ETF of the ETF portfolio plus any ETF created in Gestion on the PEA that the
 * user gave a weight to. Their weights live together in the dated PEA target versions (total 100 %). The unchanged
 * buy-only, whole-unit engine simply receives this longer list; without extra weights it receives the same four.
 */
export const peaExtraEtfs = (r: FinancialRegistry): FinancialInstrument[] => r.instruments.filter(i => !i.legacyRef && i.type === "etf" && i.accountId === ETF_ACCOUNT);
/** Unit price of a support created in Gestion: its quote, else recorded value ÷ quantity; never guessed. */
export const unit = (r: FinancialRegistry, i: FinancialInstrument, events: readonly FlowEvent[], date: string): { price: number | null; priceDate: string | null } => {
  const v = latestValuation(r, i.id, date);
  if (v?.quote) return { price: v.quote.price * v.quote.fxRate, priceDate: v.date };
  const s = supportValue(r, i, events, date);
  // Without a unit quote, a price exists only when a held quantity has a recorded value; never guessed otherwise.
  if (i.quantity > 0 && s.value !== null && s.value > 0) return { price: s.value / i.quantity, priceDate: [v?.date, ...s.flows.map(e => e.operationDate)].filter((d): d is string => Boolean(d)).sort().at(-1) ?? date };
  return { price: null, priceDate: null };
};
export function peaPositions(p: Portfolio, r: FinancialRegistry, events: readonly FlowEvent[], date: string): Position[] {
  const extras = extraTargetWeights(p);
  if (!extras.length) return p.positions;
  const eligible = peaExtraEtfs(r);
  return [...p.positions, ...extras.map(w => {
    const i = eligible.find(x => x.id === w.id && x.active);
    return i ? { id: i.id, name: i.name, isin: i.isin, quantity: i.quantity, ...unit(r, i, events, date), target: w.weight } : { id: w.id, name: w.name, isin: "", quantity: 0, price: null, priceDate: null, target: w.weight };
  })];
}
/** Problems are reported, never corrected: a weighted ETF that is gone, deactivated or no longer an ETF, and an active one without weight. */
export function peaPocketIssues(p: Portfolio, r: FinancialRegistry): string[] {
  const extras = extraTargetWeights(p), eligible = peaExtraEtfs(r), out: string[] = [];
  for (const w of extras) if (!eligible.some(i => i.id === w.id && i.active)) out.push(`${w.name} est désactivé ou n’est plus un ETF du PEA mais conserve un objectif de ${w.weight} % : modifiez les pondérations du PEA.`);
  for (const i of eligible.filter(x => x.active && !extras.some(w => w.id === x.id))) out.push(`${i.name} n’a pas d’objectif ETF : il reste compté dans le patrimoine et le score.`);
  return out;
}
