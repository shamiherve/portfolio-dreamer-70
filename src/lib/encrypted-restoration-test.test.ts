import { describe, expect, it } from "vitest";
import { generateCompleteBackup, parseRestoration } from "./backup-restoration";
import { generateFullBackup } from "./full-backup";
import { initialPortfolio } from "./portfolio";
import { initialWealth } from "./wealth";
import { emptyLedger } from "./ledger";
import { emptyRegistry } from "./financial-registry";
import { simulateEncryptedRestoration } from "./encrypted-restoration-test";

const backup = () => generateCompleteBackup(
  generateFullBackup({ portfolio: initialPortfolio(), wealth: initialWealth(), simulations: [], theme: "dark" }, "2026-12-14T15:35:27.000Z").backup,
  emptyLedger(),
  { financialRegistry: emptyRegistry(), snapshots: { version: 1, enabledAt: "2026-12-14T15:35:27.000Z", backupAt: "2026-12-14T15:35:27.000Z", items: [] } },
);

describe("restauration chiffrée isolée", () => {
  it("valide la v2 et restitue chaque section à l’identique en mémoire", () => {
    const result = simulateEncryptedRestoration(backup().content);
    expect(result.sections).toContain("Portefeuille ETF");
    expect(result.sections).toContain("Grand livre");
    expect(result.sections).toContain("Gestion financière");
    expect(result.sections).toContain("Instantanés quotidiens");
    expect(result.registry).toBe(true);
    expect(result.snapshots).toBe(true);
  });

  it("refuse un ancien format au lieu de modifier sa restauration", () => {
    const legacy = generateFullBackup({ portfolio: initialPortfolio(), wealth: initialWealth(), simulations: [], theme: null }).content;
    expect(() => parseRestoration(legacy)).toThrow(/sans migration fiable.*grand livre/);
    expect(() => simulateEncryptedRestoration(legacy)).toThrow("sans migration fiable");
  });
});
