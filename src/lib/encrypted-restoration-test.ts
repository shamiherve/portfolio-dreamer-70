import { parseRestoration, readCompleteBackup, restoreBackup, snapshot } from "./backup-restoration";
import type { LocalStorageAccess } from "./local-transaction";

export type RestorationTestSummary = {
  sections: string[];
  positionsEtf: number;
  holdings: number;
  accounts: number;
  events: number;
  simulations: number;
  registry: boolean;
  snapshots: boolean;
};

/** Exécute la restauration existante dans une Map volatile, jamais dans le stockage du navigateur. */
export function simulateEncryptedRestoration(plainJson: string): RestorationTestSummary {
  const restoration = parseRestoration(plainJson);
  if (restoration.kind !== "complete-v2") throw new Error("La sauvegarde déchiffrée n’est pas une sauvegarde complète v2.");
  const entries = new Map<string, string>();
  const isolated: LocalStorageAccess = {
    getItem: key => entries.get(key) ?? null,
    setItem: (key, value) => { entries.set(key, value); },
    removeItem: key => { entries.delete(key); },
  };
  restoreBackup(isolated, restoration, snapshot(isolated));
  const restored = readCompleteBackup(isolated).backup;
  const expected = restoration.backup;
  const comparisons = [
    ["Portefeuille ETF", expected.portfolio, restored.portfolio],
    ["Patrimoine, comptes et classes", expected.wealth, restored.wealth],
    ["Simulations", expected.simulations, restored.simulations],
    ["Grand livre", expected.ledger, restored.ledger],
    ["Thème", expected.theme, restored.theme],
    ["Références historiques", expected.detachedTransactionPositionIds, restored.detachedTransactionPositionIds],
    ["Gestion financière", expected.financialRegistry ?? null, restored.financialRegistry ?? null],
    ["Instantanés quotidiens", expected.snapshots ?? null, restored.snapshots ?? null],
  ] as const;
  const mismatch = comparisons.find(([, before, after]) => JSON.stringify(before) !== JSON.stringify(after));
  if (mismatch) throw new Error(`Restauration simulée incohérente : ${mismatch[0]}.`);
  const sections = comparisons.filter(([label]) => !(label === "Gestion financière" && !expected.financialRegistry) && !(label === "Instantanés quotidiens" && !expected.snapshots)).map(([label]) => label);
  return {
    sections,
    positionsEtf: expected.portfolio.positions.length,
    holdings: expected.wealth.holdings.length,
    accounts: expected.wealth.accounts.length,
    events: expected.ledger.events.length,
    simulations: expected.simulations.length,
    registry: expected.financialRegistry !== undefined,
    snapshots: expected.snapshots !== undefined,
  };
}
