import { accountHasTarget, classHasTarget, type Wealth } from "./wealth";

/**
 * Reliability of the complete score: every asset stays in the real wealth and in the score denominator; an
 * incomplete classification or objective is reported here, never resolved by an invented objective or an exclusion.
 */
export type AnomalyKind = "unclassified" | "class-no-target" | "class-inactive" | "account-no-target" | "account-inactive";
export interface ScoreAnomaly { id: string; kind: AnomalyKind; label: string; accountId: string; accountName: string; subject: string; value: number; problem: string; fix: string }
interface CoverageLine { id: string; name: string; accountId: string; classId: string | null; value: number | null; source: "etf" | "holding" | "support" | "cash" }
interface CoverageAccount { id: string; name: string; active: boolean; targetAccountId: string | null }
const cents = (n: number) => Math.round(n * 100) / 100;
export const ANOMALY_LABEL: Record<AnomalyKind, string> = { unclassified: "Classification manquante", "class-no-target": "Objectif non défini", "class-inactive": "Classe désactivée", "account-no-target": "Objectif du compte manquant", "account-inactive": "Compte désactivé" };

export function scoreCoverage(lines: readonly CoverageLine[], accounts: readonly CoverageAccount[], w: Pick<Wealth, "accounts" | "classes">) {
  const anomalies: ScoreAnomaly[] = [], flagged = new Set<string>();
  const accountName = (id: string) => accounts.find(a => a.id === id)?.name ?? w.accounts.find(a => a.id === id)?.name ?? id;
  const add = (kind: AnomalyKind, accountId: string, subject: string, value: number, problem: string, fix: string, ids: string[]) => {
    anomalies.push({ id: `${kind}:${accountId}:${subject}`, kind, label: ANOMALY_LABEL[kind], accountId, accountName: accountName(accountId), subject, value: cents(value), problem, fix });
    ids.forEach(id => flagged.add(id));
  };
  const valued = lines.filter(l => l.value !== null && l.value !== 0);
  for (const l of valued.filter(x => x.source !== "cash")) {
    const c = l.classId === null ? undefined : w.classes.find(x => x.id === l.classId), v = l.value ?? 0;
    if (!c) { add("unclassified", l.accountId, l.name, v, "Cet instrument n’est rattaché à aucune classe d’actifs : il compte dans le patrimoine et dans son compte, mais aucun objectif de classe ne peut lui être comparé.", "Dans Gestion → Instruments, choisissez sa classe d’actifs.", [l.id]); continue; }
    if (c.active === false) add("class-inactive", l.accountId, `${l.name} — ${c.name}`, v, `La classe « ${c.name} » est désactivée mais contient encore cet actif.`, "Réactivez la classe ou reclassez l’instrument dans Gestion.", [l.id]);
    if (!classHasTarget(c)) add("class-no-target", l.accountId, `${l.name} — ${c.name}`, v, `La classe « ${c.name} » n’a pas d’objectif : sa valeur est comptée, mais aucun écart ne peut être mesuré.`, "Définissez l’objectif de cette classe dans Allocation cible → Modifier les objectifs.", [l.id]);
  }
  for (const a of accounts) {
    const own = valued.filter(l => l.accountId === a.id), value = own.reduce((s, l) => s + (l.value ?? 0), 0);
    if (!own.length) continue; // An empty account never creates an anomaly.
    const objective = w.accounts.find(x => x.id === (a.targetAccountId ?? a.id));
    if (!a.active) add("account-inactive", a.id, a.name, value, "Ce compte est désactivé mais contient encore des actifs : ils restent comptés dans le patrimoine.", "Réactivez le compte, ou soldez-le par des opérations réelles s’il est réellement clôturé.", own.map(l => l.id));
    if (!objective || !accountHasTarget(objective)) add("account-no-target", a.id, a.name, value, "Ce compte n’a pas d’objectif de répartition : sa valeur est comptée, mais aucun écart ne peut être mesuré.", "Définissez son objectif dans Allocation cible → Modifier les objectifs.", own.map(l => l.id));
  }
  const total = cents(valued.reduce((s, l) => s + (l.value ?? 0), 0));
  const anomalyValue = cents(valued.filter(l => flagged.has(l.id)).reduce((s, l) => s + (l.value ?? 0), 0));
  const covered = cents(total - anomalyValue);
  return { total, covered, coveredPct: total > 0 ? covered / total * 100 : null, anomalyValue, anomalies, count: anomalies.length, reliable: anomalies.length === 0 };
}
