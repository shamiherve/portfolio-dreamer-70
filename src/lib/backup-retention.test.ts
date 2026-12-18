import { describe, expect, it } from "vitest";
import { isoWeekKey, planRetention, RETENTION } from "./backup-retention";

const stamp = (date: Date) => date.toISOString().slice(0, 19).replace("T", "-").replace(/:/g, "-");
const auto = (iso: string) => ({ path: `backups/auto/equilibre-v2-${stamp(new Date(iso))}.json.enc` });
const day = (n: number, hour = 9) => new Date(Date.UTC(2027, 5, 30, hour) - n * 86_400_000).toISOString();

describe("politique de conservation des sauvegardes automatiques", () => {
  it("une sauvegarde par jour pendant 400 jours : 14 quotidiennes, 8 hebdomadaires, 12 mensuelles, le reste hors politique", () => {
    const files = Array.from({ length: 400 }, (_, n) => auto(day(n)));
    const plan = planRetention(files);
    const count = (label: string) => plan.kept.filter(e => e.reasons.some(r => r.startsWith(label))).length;
    expect(count("quotidienne")).toBe(RETENTION.daily);
    expect(count("hebdomadaire")).toBe(RETENTION.weekly);
    expect(count("mensuelle")).toBe(RETENTION.monthly);
    expect(plan.kept.length + plan.removable.length).toBe(400);
    // Les 14 plus récentes sont toutes conservées ; la plus ancienne conservée est la dernière d'un mois, il y a moins d'un an.
    expect(plan.kept.slice(0, 14).map(e => e.path)).toEqual(files.slice(0, 14).map(f => f.path));
    const oldest = plan.kept.at(-1);
    expect(oldest?.reasons).toEqual(["mensuelle 12/12"]);
    expect(oldest?.date.slice(0, 10)).toBe("2026-07-31");
    expect(plan.removable.every(e => e.reasons.length === 0)).toBe(true);
  });

  it("plusieurs sauvegardes le même jour : seule la dernière du jour est retenue", () => {
    const files = [auto(day(0, 8)), auto(day(0, 12)), auto(day(0, 18)), auto(day(1, 10)), auto(day(1, 20))];
    const plan = planRetention(files);
    expect(plan.kept.map(e => e.path)).toEqual([auto(day(0, 18)).path, auto(day(1, 20)).path]);
    expect(plan.removable).toHaveLength(3);
  });

  it("ne propose jamais une sauvegarde manuelle, de sécurité, protégée, ni un fichier non reconnu", () => {
    const others = [
      { path: "backups/equilibre-v2-2020-01-01-00-00-00.json.enc" },
      { path: "backups/securite/equilibre-v2-2020-01-02-00-00-00.json.enc" },
      { path: "backups/protegees/equilibre-v2-2020-01-03-00-00-00.json.enc" },
      { path: "backups/auto/notes.txt" },
      { path: "backups/auto/archives/equilibre-v2-2020-01-04-00-00-00.json.enc" },
      { path: "tests/connection-test.json" },
      { path: "backups/auto/equilibre-v2-2020-02-30-00-00-00.json.enc" },
    ];
    const plan = planRetention([...Array.from({ length: 400 }, (_, n) => auto(day(n))), ...others]);
    const removable = new Set(plan.removable.map(e => e.path));
    for (const file of others) expect(removable.has(file.path), file.path).toBe(false);
    expect(plan.removable.every(e => e.path.startsWith("backups/auto/equilibre-v2-"))).toBe(true);
    expect(plan.untouched).toEqual({ manuelle: 1, securite: 1, protegee: 1, autres: 4 });
  });

  it("protège la dernière sauvegarde du dépôt et la dernière vérifiée par ce navigateur", () => {
    const files = Array.from({ length: 400 }, (_, n) => auto(day(n)));
    const verified = files[200]?.path as string;
    expect(planRetention(files).removable.some(e => e.path === verified)).toBe(true);
    const plan = planRetention(files, [verified]);
    expect(plan.removable.some(e => e.path === verified)).toBe(false);
    expect(plan.kept.find(e => e.path === verified)?.reasons).toEqual(["dernière sauvegarde vérifiée par ce navigateur"]);
    // Une seule sauvegarde automatique : elle est à la fois quotidienne et la plus récente, donc jamais supprimable.
    expect(planRetention([auto(day(0))]).removable).toEqual([]);
    expect(planRetention([]).kept).toEqual([]);
  });

  it("numérote les semaines selon ISO 8601, y compris au changement d'année", () => {
    expect(isoWeekKey("2026-12-31T10:00:00.000Z")).toBe("2026-S53");
    expect(isoWeekKey("2027-01-03T10:00:00.000Z")).toBe("2026-S53");
    expect(isoWeekKey("2027-01-04T10:00:00.000Z")).toBe("2027-S01");
    expect(isoWeekKey("2024-12-30T10:00:00.000Z")).toBe("2025-S01");
  });
});
