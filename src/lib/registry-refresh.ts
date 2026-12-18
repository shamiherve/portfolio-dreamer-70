import type { Portfolio } from "./portfolio";
import { ETF_ACCOUNT, type Wealth } from "./wealth";
import { MAX_VARIATION, type FxSnapshot, type IdentityInput, type MarketResult } from "./market";
import { readCompleteBackup } from "./backup-restoration";
import { writeRegistry } from "./financial-storage";
import { snapshot, type LocalStorageAccess } from "./local-transaction";
import { recordQuoteValuation, latestValuation, valuationFromQuote, visibleAccounts, type FinancialInstrument, type FinancialRegistry, type Valuation } from "./financial-registry";

/**
 * « Actualiser tous les cours » for instruments created in Gestion: the list is read from the registry at each click
 * (no per-instrument code), quotes go through the unchanged valuationFromQuote checks, and nothing is written before
 * the user confirms. Original positions keep their own circuit and are never quoted twice.
 */
export interface RefreshSkip { instrument: FinancialInstrument; reason: string }
export function refreshableInstruments(r: FinancialRegistry, p: Portfolio, w: Wealth): { items: FinancialInstrument[]; skipped: RefreshSkip[] } {
  const accounts = visibleAccounts(r, w); const items: FinancialInstrument[] = []; const skipped: RefreshSkip[] = [];
  for (const i of r.instruments) {
    // An entry that only references an original position is refreshed with that position.
    if (i.legacyRef || i.mode !== "auto" || !i.active || i.quantity <= 0 || !accounts.find(a => a.id === i.accountId)?.active) continue;
    const original = i.isin && ((i.accountId === ETF_ACCOUNT && p.positions.some(x => x.isin === i.isin)) || w.holdings.some(h => h.isin === i.isin && h.accountId === i.accountId));
    if (original) { skipped.push({ instrument: i, reason: "déjà actualisé avec la position d’origine du même compte ; aucun second cours demandé." }); continue; }
    items.push(i);
  }
  return { items, skipped };
}
export const marketItem = (i: FinancialInstrument): IdentityInput => ({ id: i.id, name: i.name, isin: i.isin, ticker: i.ticker, exchange: i.exchange, currency: i.currency, kind: "quantity", userSymbol: null });

export interface QuoteProposal { instrument: FinancialInstrument; valuation: Valuation; previous: Valuation | null; variation: number | null; flagged: boolean }
/** One proposal per instrument with a validated quote; an identical quote already recorded for that day is not proposed again. */
export function proposeValuations(r: FinancialRegistry, items: readonly FinancialInstrument[], results: readonly MarketResult[], fx: FxSnapshot | null, at: string, makeId: () => string) {
  const proposals: QuoteProposal[] = []; const failures: RefreshSkip[] = []; const unchanged: FinancialInstrument[] = []; const manual: RefreshSkip[] = [];
  for (const instrument of items) {
    const result = results.find(x => x.id === instrument.id);
    if (!result) { failures.push({ instrument, reason: "Aucun cours reçu ; dernière valeur conservée." }); continue; }
    try {
      const valuation = valuationFromQuote(instrument, result, fx, at, makeId());
      const previous = latestValuation(r, instrument.id, valuation.date);
      // A manual entry of the day stays the value of the day: no quote is proposed over it.
      if (previous?.date === valuation.date && previous.origin !== "quote") { manual.push({ instrument, reason: `valorisation manuelle déjà saisie au ${valuation.date} ; elle reste la valeur du jour, aucun cours proposé.` }); continue; }
      if (previous?.date === valuation.date && previous.origin === "quote" && previous.value === valuation.value && previous.quote?.price === valuation.quote?.price && previous.quote?.fxRate === valuation.quote?.fxRate) { unchanged.push(instrument); continue; }
      const before = previous?.origin === "quote" && previous.quote && previous.quote.currency === valuation.quote?.currency ? previous.quote.price : null;
      const variation = before && valuation.quote ? valuation.quote.price / before - 1 : null;
      proposals.push({ instrument, valuation, previous, variation, flagged: variation !== null && Math.abs(variation) > MAX_VARIATION });
    } catch (e) { failures.push({ instrument, reason: e instanceof Error ? e.message : "Cours indisponible ; dernière valeur conservée." }); }
  }
  return { proposals, failures, unchanged, manual };
}
/** Write boundary: rechecked against the registry as it is now; one automatic valuation per instrument and day (recordQuoteValuation). */
export function applyProposals(r: FinancialRegistry, confirmed: readonly QuoteProposal[], now: string): FinancialRegistry {
  let next = r;
  for (const { instrument, valuation } of confirmed) {
    const current = next.instruments.find(i => i.id === instrument.id);
    if (!current || !current.active || current.legacyRef || current.mode !== "auto") throw new Error(`${instrument.name} : instrument modifié depuis la proposition ; relancez l’actualisation.`);
    if (current.quantity !== instrument.quantity || current.currency !== instrument.currency || current.isin !== instrument.isin) throw new Error(`${instrument.name} : quantité ou identité modifiée depuis la proposition ; relancez l’actualisation.`);
    next = recordQuoteValuation(next, valuation, now);
  }
  return next;
}
/** Step 1: the complete backup of the data as they are is prepared and handed to the browser; nothing is written. */
export function prepareRefreshBackup(storage: Pick<Storage, "getItem">, download: (content: string, name: string) => void) {
  const expected = snapshot(storage); const safety = readCompleteBackup(storage);
  download(safety.content, safety.filename);
  return { expected, filename: safety.filename };
}
/**
 * Step 2, only after the user's explicit confirmation. The data must still be exactly those of the downloaded backup;
 * the internal safety copy and rollback of writeRegistry are kept, and the file is not downloaded a second time.
 */
export function confirmRefresh(storage: LocalStorageAccess, confirmed: readonly QuoteProposal[], expected: Record<string, string | null>, now: string): FinancialRegistry {
  return writeRegistry(storage, r => applyProposals(r, confirmed, now), expected, () => {});
}

/** Résultat de la sauvegarde GitHub demandée avant l'écriture (voir AutoBackupEngine.backupBeforeWrite). */
export type RefreshBackupOutcome =
  | { status: "creee"; path: string } | { status: "inchangee" } | { status: "verrouillee" } | { status: "occupee" }
  | { status: "bloquee"; message: string } | { status: "erreur"; message: string; created: string | null };
export class RefreshBlocked extends Error {
  readonly locked: boolean;
  constructor(message: string, locked = false) { super(message); this.name = "RefreshBlocked"; this.locked = locked; }
}
/**
 * Enregistrement des valorisations confirmées, précédé de la sauvegarde GitHub chiffrée quand les données à protéger
 * ont changé depuis la dernière sauvegarde réussie. Sans sauvegarde requise réussie, rien n'est écrit. L'écriture
 * elle-même reste confirmRefresh : mêmes contrôles, même copie de sécurité interne, même historique.
 */
export async function saveRefreshAfterBackup(storage: LocalStorageAccess, confirmed: readonly QuoteProposal[], backup: () => Promise<RefreshBackupOutcome>, now: () => string): Promise<{ registry: FinancialRegistry; created: string | null }> {
  const expected = snapshot(storage);
  let outcome: RefreshBackupOutcome;
  try { outcome = await backup(); }
  catch (cause) { throw new RefreshBlocked(`Sauvegarde GitHub impossible (${cause instanceof Error ? cause.message : "erreur réseau"}).`); }
  if (outcome.status === "verrouillee") throw new RefreshBlocked("Vos données ont changé depuis la dernière sauvegarde GitHub réussie et la sauvegarde est verrouillée : déverrouillez-la, puis enregistrez de nouveau.", true);
  if (outcome.status === "occupee") throw new RefreshBlocked("Une sauvegarde GitHub est déjà en cours : recommencez dans un instant.");
  if (outcome.status === "bloquee") throw new RefreshBlocked(`Sauvegarde GitHub refusée par le contrôle des données : ${outcome.message}`);
  if (outcome.status === "erreur") throw new RefreshBlocked(`La sauvegarde GitHub préalable a échoué : ${outcome.message}${outcome.created ? ` Fichier présent dans le dépôt : ${outcome.created}.` : ""}`);
  // Refusé si quoi que ce soit a changé pendant la sauvegarde : les données écrites sont celles qui viennent d'être protégées.
  return { registry: confirmRefresh(storage, confirmed, expected, now()), created: outcome.status === "creee" ? outcome.path : null };
}
