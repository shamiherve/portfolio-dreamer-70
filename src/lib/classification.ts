import { readCompleteBackup } from "./backup-restoration";
import { atomicLocalWrite, snapshot, type LocalStorageAccess } from "./local-transaction";
import { readRegistry, withAccountObjectives } from "./financial-registry";
import { WEALTH_KEY, wealthSchema, initialWealth, categoriesOf, classCategory, targetIssues, ETF_CLASS, type Wealth, type AssetClass, type Category } from "./wealth";

/**
 * User-managed classification: categories → classes → instruments. Only labels, attachments, account
 * authorisations and active flags change here; percentages change only through target-change.ts.
 * Nothing is ever deleted, so operations, valuations and histories keep their references.
 */
const clean = (s: string) => s.trim().replace(/\s+/g, " ");
const same = (a: string, b: string) => clean(a).toLocaleLowerCase("fr") === clean(b).toLocaleLowerCase("fr");
const slug = (s: string) => clean(s).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "element";
function freshId(prefix: string, name: string, taken: string[]) {
  const base = `${prefix}-${slug(name)}`;
  let id = base, n = 2;
  while (taken.includes(id)) id = `${base}-${n++}`;
  return id;
}
const log = (w: Wealth, at: string, labels: string[]): Wealth => labels.length ? { ...w, classificationHistory: [...(w.classificationHistory ?? []), ...labels.map((label, k) => ({ id: `classification:${at}:${(w.classificationHistory?.length ?? 0) + k}`, at, label }))], updatedAt: at } : w;
const accountName = (w: Wealth, id: string) => w.accounts.find(a => a.id === id)?.name ?? id;
const categoryName = (w: Wealth, id: string | null) => categoriesOf(w).find(g => g.id === id)?.name ?? "Sans catégorie";

export function saveCategory(w: Wealth, input: { id: string | null; name: string }, at: string): Wealth {
  const name = clean(input.name), cats = categoriesOf(w);
  if (!name) throw new Error("Indiquez le nom de la catégorie.");
  if (cats.some(g => g.id !== input.id && same(g.name, name))) throw new Error("Une catégorie porte déjà ce nom.");
  if (input.id === null) return log({ ...w, categories: [...cats, { id: freshId("cat", name, [...cats.map(g => g.id), ...w.classes.map(c => c.id)]), name, active: true }] }, at, [`Catégorie « ${name} » créée.`]);
  const old = cats.find(g => g.id === input.id);
  if (!old) throw new Error("Catégorie inconnue.");
  if (old.name === name) throw new Error("Aucune modification.");
  return log({ ...w, categories: cats.map(g => g.id === old.id ? { ...g, name } : g) }, at, [`Catégorie renommée : « ${old.name} » → « ${name} ».`]);
}
export function setCategoryActive(w: Wealth, id: string, active: boolean, at: string): Wealth {
  const cats = categoriesOf(w), old = cats.find(g => g.id === id);
  if (!old) throw new Error("Catégorie inconnue.");
  if (old.active === active) throw new Error("Aucune modification.");
  const used = w.classes.filter(c => c.active !== false && classCategory(c) === id);
  if (!active && used.length) throw new Error(`Catégorie encore utilisée par : ${used.map(c => c.name).join(", ")}. Rattachez ou désactivez d’abord ces classes.`);
  return log({ ...w, categories: cats.map(g => g.id === id ? { ...g, active } : g) }, at, [`Catégorie « ${old.name} » ${active ? "réactivée" : "désactivée"}.`]);
}
export interface ClassInput { id: string | null; name: string; categoryId: string; accountIds: string[] }
/** Creates or edits a class. A new class has no objective; existing objectives are never touched here. */
export function saveClass(w: Wealth, input: ClassInput, at: string): Wealth {
  const name = clean(input.name), cats = categoriesOf(w);
  if (!name) throw new Error("Indiquez le nom de la classe.");
  if (w.classes.some(c => c.id !== input.id && same(c.name, name))) throw new Error("Une classe porte déjà ce nom.");
  const category = cats.find(g => g.id === input.categoryId);
  if (!category) throw new Error("Choisissez une grande catégorie.");
  const accountIds = [...new Set(input.accountIds)];
  if (accountIds.some(a => !w.accounts.some(x => x.id === a))) throw new Error("Compte inconnu.");
  const list = (ids: string[]) => ids.length ? ids.map(a => accountName(w, a)).join(", ") : "aucun compte";
  if (input.id === null) {
    if (!category.active) throw new Error("Cette catégorie est désactivée.");
    const id = freshId("cls", name, [...w.classes.map(c => c.id), ...cats.map(g => g.id)]);
    const created: AssetClass = { id, name, parent: category.id, target: 0, active: true, targetDefined: false };
    return log({ ...w, categories: w.categories ?? cats, classes: [...w.classes, created], mapping: [...w.mapping, ...accountIds.map(accountId => ({ accountId, classId: id, target: 0 }))] }, at, [`Classe « ${name} » créée dans « ${category.name} » ; comptes autorisés : ${list(accountIds)} ; objectif non défini.`]);
  }
  const old = w.classes.find(c => c.id === input.id);
  if (!old) throw new Error("Classe inconnue.");
  const labels: string[] = [];
  if (old.name !== name) labels.push(`Classe renommée : « ${old.name} » → « ${name} ».`);
  const recategorised = classCategory(old) !== category.id;
  if (recategorised) {
    if (!category.active) throw new Error("Cette catégorie est désactivée.");
    labels.push(`Classe « ${name} » : catégorie « ${categoryName(w, classCategory(old))} » → « ${category.name} ».`);
  }
  const current = w.mapping.filter(m => m.classId === old.id);
  const removed = current.filter(m => !accountIds.includes(m.accountId)), added = accountIds.filter(a => !current.some(m => m.accountId === a));
  const kept = removed.filter(m => m.target !== 0);
  if (kept.length) throw new Error(`${kept.map(m => accountName(w, m.accountId)).join(", ")} : un objectif est défini pour cette classe. Ramenez-le d’abord à 0 % dans « Modifier les objectifs ».`);
  if (added.length || removed.length) labels.push(`Classe « ${name} » : comptes autorisés ${list(current.map(m => m.accountId))} → ${list(accountIds)}.`);
  if (!labels.length) throw new Error("Aucune modification.");
  return log({
    ...w, categories: recategorised ? w.categories ?? cats : w.categories,
    classes: w.classes.map(c => c.id === old.id ? { ...c, name, parent: recategorised ? category.id : c.parent } : c),
    mapping: [...w.mapping.filter(m => !removed.includes(m)), ...added.map(accountId => ({ accountId, classId: old.id, target: 0 }))],
  }, at, labels);
}
export function setClassActive(w: Wealth, id: string, active: boolean, at: string): Wealth {
  const old = w.classes.find(c => c.id === id);
  if (!old) throw new Error("Classe inconnue.");
  if ((old.active !== false) === active) throw new Error("Aucune modification.");
  if (!active && id === ETF_CLASS) throw new Error("La classe ETF alimente le portefeuille ETF : elle ne peut pas être désactivée.");
  if (!active && (old.target !== 0 || w.mapping.some(m => m.classId === id && m.target !== 0))) throw new Error("Un objectif est défini pour cette classe. Ramenez-le d’abord à 0 % dans « Modifier les objectifs » : aucun objectif n’est modifié automatiquement.");
  return log({ ...w, classes: w.classes.map(c => c.id === id ? { ...c, active } : c) }, at, [`Classe « ${old.name} » ${active ? "réactivée" : "désactivée"} ; opérations, valorisations et historiques conservés.`]);
}

const stable = (v: unknown): string => JSON.stringify(v, (_k, x) => x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b))) : x);
/** Refuses any classification change that would move a percentage, a holding, an account or a past history line. */
export function assertClassificationOnly(before: Wealth, next: Wealth) {
  const keep = (w: Wealth) => stable({ accounts: w.accounts, holdings: w.holdings, targetHistory: w.targetHistory ?? [], marketMeta: w.marketMeta ?? null, version: w.version });
  if (keep(before) !== keep(next)) throw new Error("Seule la classification peut changer : refusé.");
  for (const c of before.classes) {
    const n = next.classes.find(x => x.id === c.id);
    if (!n || n.target !== c.target || n.targetDefined !== c.targetDefined) throw new Error("Classes et objectifs existants protégés : refusé.");
  }
  for (const c of next.classes.filter(x => !before.classes.some(o => o.id === x.id))) if (c.target !== 0 || c.targetDefined !== false) throw new Error("Une nouvelle classe est créée sans objectif.");
  for (const m of before.mapping) if (m.target !== 0 && !next.mapping.some(x => x.accountId === m.accountId && x.classId === m.classId && x.target === m.target)) throw new Error("Répartition compte × classe protégée : refusé.");
  for (const m of next.mapping) { const o = before.mapping.find(x => x.accountId === m.accountId && x.classId === m.classId); if (o ? o.target !== m.target : m.target !== 0) throw new Error("Aucun pourcentage ne change ici."); }
  for (const g of categoriesOf(before)) if (!categoriesOf(next).some(x => x.id === g.id)) throw new Error("Une catégorie ne peut pas être supprimée.");
  const past = before.classificationHistory ?? [];
  if (past.some((h, k) => stable(next.classificationHistory?.[k]) !== stable(h))) throw new Error("L’historique de la classification serait altéré : refusé.");
  if (stable(targetIssues(before)) !== stable(targetIssues(next))) throw new Error("La cohérence des objectifs changerait : refusé.");
}
/** Same protections as the objectives form: unchanged-data check, complete backup downloaded first, atomic write. */
export function writeClassification(storage: LocalStorageAccess, update: (w: Wealth, at: string) => Wealth, expected: Record<string, string | null>, download: (content: string, name: string) => void) {
  if (JSON.stringify(snapshot(storage)) !== JSON.stringify(expected)) throw new Error("Les données ont changé : rechargez avant d’enregistrer.");
  const safety = readCompleteBackup(storage);
  const raw = storage.getItem(WEALTH_KEY);
  const before = withAccountObjectives(raw === null ? initialWealth() : wealthSchema.parse(JSON.parse(raw)), readRegistry(storage));
  const result = wealthSchema.parse(update(before, new Date().toISOString()));
  assertClassificationOnly(before, result);
  download(safety.content, safety.filename);
  atomicLocalWrite(storage, { [WEALTH_KEY]: JSON.stringify(result) }, safety.content, expected);
  return result;
}
export type { Category };
