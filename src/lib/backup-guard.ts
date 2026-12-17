import { z } from "zod";
import { portfolioSchema, simulationsSchema, PORTFOLIO_KEY, SIMULATIONS_KEY } from "./portfolio";
import { wealthSchema, WEALTH_KEY } from "./wealth";
import { ledgerSchema, LEDGER_KEY } from "./ledger";
import { registrySchema, REGISTRY_KEY } from "./financial-registry";
import { snapshotsSchema, SNAPSHOTS_KEY } from "./performance";
import { THEME_STORAGE_KEY } from "./full-backup";
import { JOURNAL_KEY } from "./local-transaction";
import { readCompleteBackup } from "./backup-restoration";
import { decryptCompleteBackup, encryptCompleteBackup, encryptedBackupFilename } from "./encrypted-backup";

/**
 * Garde-fou avant toute sauvegarde distante : lecture seule, aucun chiffrement, aucun appel réseau.
 * Une section absente n'est jamais remplacée par l'état initial pour un envoi.
 */
export type BackupBlock = {
  ok: false;
  /** vide : rien à sauvegarder · incomplete : une section attendue manque · invalide : contenu illisible ou incohérent. */
  kind: "vide" | "incomplete" | "invalide";
  section: string;
  message: string;
};
export type BackupReady = { ok: true; state: "complet" | "sans-position"; backup: ReturnType<typeof readCompleteBackup> };
export type BackupReadiness = BackupReady | BackupBlock;

const themeSchema = z.enum(["light", "dark"]);
const SECTIONS = [
  { key: PORTFOLIO_KEY, label: "Portefeuille ETF", required: true, schema: portfolioSchema },
  { key: WEALTH_KEY, label: "Patrimoine", required: true, schema: wealthSchema },
  { key: LEDGER_KEY, label: "Grand livre", required: true, schema: ledgerSchema },
  { key: SIMULATIONS_KEY, label: "Simulations", required: false, schema: simulationsSchema },
  { key: THEME_STORAGE_KEY, label: "Thème", required: false, schema: themeSchema, text: true },
  { key: REGISTRY_KEY, label: "Gestion financière", required: false, schema: registrySchema },
  { key: SNAPSHOTS_KEY, label: "Instantanés", required: false, schema: snapshotsSchema },
] as const;

const block = (kind: BackupBlock["kind"], section: string, reason: string): BackupBlock => ({
  ok: false, kind, section,
  message: `Sauvegarde bloquée · ${section} : ${reason} Aucun chiffrement ni envoi vers GitHub n’a été effectué.`,
});
const reasonOf = (error: unknown) => {
  if (error instanceof z.ZodError) {
    const issue = error.issues[0];
    return issue ? `${issue.path.length ? `${issue.path.join(".")} : ` : ""}${issue.message}` : "structure invalide";
  }
  return error instanceof Error ? error.message : "contenu invalide";
};

export function checkBackupReadiness(storage: Pick<Storage, "getItem">): BackupReadiness {
  if (storage.getItem(JOURNAL_KEY) !== null) return block("incomplete", "Enregistrement local", "une écriture interrompue attend sa récupération ; rechargez la page avant de sauvegarder.");

  const required = SECTIONS.filter(s => s.required);
  const missing = required.filter(s => storage.getItem(s.key) === null);
  if (missing.length === required.length) return block("vide", "Données locales", "ce navigateur ne contient aucune donnée Équilibre enregistrée ; un état initial ne peut pas être envoyé comme une sauvegarde.");
  if (missing.length) return block("incomplete", missing.map(s => s.label).join(", "), `section${missing.length > 1 ? "s" : ""} obligatoire${missing.length > 1 ? "s" : ""} absente${missing.length > 1 ? "s" : ""} de ce navigateur.`);

  const parsed = new Map<string, unknown>();
  for (const s of SECTIONS) {
    const raw = storage.getItem(s.key);
    if (raw === null) continue;
    let value: unknown = raw;
    if (!("text" in s)) {
      try { value = JSON.parse(raw); } catch { return block("invalide", s.label, "données illisibles (JSON mal formé)."); }
    }
    const result = s.schema.safeParse(value);
    if (!result.success) return block("invalide", s.label, `structure invalide (${reasonOf(result.error)}).`);
    parsed.set(s.key, result.data);
  }
  const portfolio = parsed.get(PORTFOLIO_KEY) as z.infer<typeof portfolioSchema>;
  const wealth = parsed.get(WEALTH_KEY) as z.infer<typeof wealthSchema>;
  const ledger = parsed.get(LEDGER_KEY) as z.infer<typeof ledgerSchema>;
  const registry = parsed.get(REGISTRY_KEY) as z.infer<typeof registrySchema> | undefined;
  const snapshots = parsed.get(SNAPSHOTS_KEY) as z.infer<typeof snapshotsSchema> | undefined;

  // Références explicites entre comptes, classes, positions et événements.
  const accounts = new Set(wealth.accounts.map(a => a.id));
  const classes = new Set(wealth.classes.map(c => c.id));
  const orphan = wealth.holdings.find(h => !accounts.has(h.accountId) || !classes.has(h.classId));
  if (orphan) return block("invalide", "Patrimoine", `la position « ${orphan.name} » référence ${accounts.has(orphan.accountId) ? "une classe inconnue" : "un compte inconnu"}.`);
  const known = new Set([...accounts, ...(registry?.accounts.map(a => a.id) ?? [])]);
  const stray = ledger.events.find(e => !known.has(e.accountId));
  if (stray) return block("invalide", "Grand livre", `un événement du ${stray.operationDate} référence un compte inconnu.`);

  // Une section vide alors que d'autres données prouvent qu'elle devrait être remplie.
  if (snapshots?.items.length && ledger.events.length === 0 && portfolio.transactions.length === 0) {
    return block("incomplete", "Grand livre", `aucune opération enregistrée alors que ${snapshots.items.length} instantané${snapshots.items.length > 1 ? "s" : ""} en dépend${snapshots.items.length > 1 ? "ent" : ""}.`);
  }

  const invested = portfolio.positions.some(p => p.quantity > 0) || wealth.holdings.some(h => h.quantity > 0 || h.value > 0);
  const activity = ledger.events.length > 0 || portfolio.transactions.length > 0
    || (registry !== undefined && (registry.valuations.length > 0 || registry.instruments.length > 0 || registry.accounts.some(a => !a.legacyId)));
  if (!invested && !activity) return block("vide", "Portefeuille", "aucune position, aucune opération et aucune valorisation enregistrées ; ce portefeuille n’a pas encore été constitué.");

  // Contrôle d'ensemble existant, inchangé : relations entre sections et relecture du fichier produit.
  let backup: ReturnType<typeof readCompleteBackup>;
  try { backup = readCompleteBackup(storage); } catch (error) { return block("invalide", "Cohérence d’ensemble", `${reasonOf(error)}`.replace(/\.?$/, ".")); }
  return { ok: true, state: invested ? "complet" : "sans-position", backup };
}

type UploadInput = { data: { filename: string; content: string } };
export type GuardedBackupResult<R> = { status: "blocked"; block: BackupBlock } | { status: "sent"; response: R };

/** Le contrôle précède toujours le chiffrement et l'envoi ; en cas de blocage, `upload` n'est jamais appelé. */
export async function createGuardedEncryptedBackup<R>(storage: Pick<Storage, "getItem">, passphrase: string, upload: (input: UploadInput) => Promise<R>): Promise<GuardedBackupResult<R>> {
  const readiness = checkBackupReadiness(storage);
  if (!readiness.ok) return { status: "blocked", block: readiness };
  const { backup } = readiness;
  const encrypted = await encryptCompleteBackup(backup.content, passphrase);
  // Contrôle local avant envoi : seule cette enveloppe chiffrée quittera le navigateur.
  if (await decryptCompleteBackup(encrypted.content, passphrase) !== backup.content) throw new Error("Le contrôle local du chiffrement a échoué.");
  const filename = encryptedBackupFilename(backup.backup.exportedAt);
  return { status: "sent", response: await upload({ data: { filename, content: encrypted.content } }) };
}
