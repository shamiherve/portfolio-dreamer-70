import { latestValuation, valuationSourceLabel, type FinancialInstrument, type FinancialRegistry } from "./financial-registry";

/**
 * Control sheet of an instrument created in Gestion, built only from what the registry recorded (sheet, journal,
 * valuations). Read-only: anything that was never recorded is returned as null and shown as such, never deduced.
 */
export type ControlStatus = "verified" | "review" | "unavailable" | "manual";
export interface Identity { name: string; isin: string; ticker: string; exchange: string; currency: string }
export interface ControlSheet {
  id: string; name: string; active: boolean; status: ControlStatus; statusNote: string;
  original: Identity | null; originalAt: string | null; current: Identity;
  verified: { isin: string; symbol: string; exchange: string; currency: string } | null;
  source: string; symbol: string | null;
  quote: { price: number; currency: string; date: string; marketAt: string | null } | null;
  fetchedAt: string | null; recordedAt: string | null;
  fx: { rate: number; currency: string; date: string } | null;
  corrections: { at: string; label: string; changes: { field: string; from: string; to: string }[] }[];
  valuation: "auto" | "manual" | "none"; value: number | null; valueDate: string | null;
}
export const CONTROL_STATUS: Record<ControlStatus, string> = { verified: "Vérifié", review: "À vérifier", unavailable: "Indisponible", manual: "Valorisation manuelle" };
const FIELDS: Record<string, string> = { name: "Nom", isin: "ISIN", ticker: "Ticker", exchange: "Place", currency: "Devise", type: "Type", mode: "Mode de valorisation", active: "Actif", classId: "Classe d’actifs", quantity: "Quantité", accountId: "Compte" };
const ACTIONS = { modification: "Modification de la fiche", activation: "Réactivation", desactivation: "Désactivation", suppression: "Suppression", creation: "Création" } as const;
const text = (v: unknown) => v === null || v === undefined || v === "" ? "vide" : typeof v === "boolean" ? (v ? "oui" : "non") : String(v);
const identity = (o: Record<string, unknown>): Identity => ({ name: String(o["name"] ?? ""), isin: String(o["isin"] ?? ""), ticker: String(o["ticker"] ?? ""), exchange: String(o["exchange"] ?? ""), currency: String(o["currency"] ?? "") });

export function controlSheet(r: FinancialRegistry, i: FinancialInstrument, today: string): ControlSheet {
  const journal = (r.journal ?? []).filter(j => j.kind === "instrument" && j.itemId === i.id);
  const created = journal.find(j => j.action === "creation" && j.after);
  const v = latestValuation(r, i.id, today), q = v?.origin === "quote" ? v.quote : null;
  const corrections = [
    ...journal.filter(j => j.action !== "creation").map(j => ({ at: j.at, label: ACTIONS[j.action],
      changes: Object.keys({ ...j.before, ...j.after }).filter(k => JSON.stringify(j.before?.[k]) !== JSON.stringify(j.after?.[k])).map(k => ({ field: FIELDS[k] ?? k, from: text(j.before?.[k]), to: text(j.after?.[k]) })) })),
    ...r.valuations.filter(x => x.instrumentId === i.id && x.supersedes).flatMap(x => { const old = r.valuations.find(o => o.id === x.supersedes); return old ? [{ at: x.at, label: `Correction de la valorisation du ${old.date}`, changes: [{ field: "Valeur (EUR)", from: String(old.value), to: String(x.value) }, ...(old.date !== x.date ? [{ field: "Date", from: old.date, to: x.date }] : [])] }] : []; }),
  ].sort((a, b) => a.at.localeCompare(b.at));
  const [status, statusNote]: [ControlStatus, string] = q
    ? q.provider ? ["verified", "Cours automatique vérifié auprès du fournisseur enregistré."] : ["review", "Cours automatique dont le fournisseur n’a pas été enregistré : une nouvelle récupération depuis Gestion le renseignera."]
    : v ? ["manual", i.mode === "auto" ? "Fiche en mode automatique, mais la dernière valorisation a été saisie manuellement." : "Valeur saisie manuellement ; aucune donnée de marché utilisée."]
      : i.mode === "auto" ? ["unavailable", "Aucun cours n’a encore été récupéré pour cet instrument."] : ["manual", "Instrument à valorisation manuelle, sans valorisation datée enregistrée."];
  return {
    id: i.id, name: i.name, active: i.active, status, statusNote,
    original: created?.after ? identity(created.after) : null, originalAt: created?.at ?? null, current: identity(i),
    verified: q ? { isin: i.isin, symbol: q.symbol, exchange: q.exchange, currency: q.currency } : null,
    source: valuationSourceLabel(v), symbol: q?.symbol || null,
    quote: q && v ? { price: q.price, currency: q.currency, date: v.date, marketAt: q.marketAt ?? null } : null,
    fetchedAt: q?.fetchedAt ?? null, recordedAt: v?.at ?? null,
    fx: q && q.currency !== "EUR" ? { rate: q.fxRate, currency: q.currency, date: q.fxDate } : null,
    corrections, valuation: !v ? "none" : v.origin === "quote" ? "auto" : "manual", value: v?.value ?? null, valueDate: v?.date ?? null,
  };
}
