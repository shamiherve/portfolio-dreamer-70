import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import type { PriceConvention, ProviderSplit } from "./performance";
import { parseHistoryFx, readHistoryProvider } from "./history-fetch.server";

/** Read-only historical closes (Yahoo) and ECB FX. Never substitutes another listing. */
export interface HistoryCheck { key: string; isin: string; symbol: string | null; exchange: string | null; currency: string | null; points: { date: string; close: number }[]; first: string | null; issues: string[]; /** Retrieval time of the latest stored closes (browser cache only); used to tell a final close from a provisional price. */ tail?: { date: string; retrievedAt: string }[]; providerSplits?: string[]; splitEvents?: ProviderSplit[]; priceConvention?: PriceConvention }

type ChartJson = { chart?: { result?: { meta?: { symbol?: string; currency?: string; exchangeName?: string; gmtoffset?: number }; timestamp?: number[]; indicators?: { quote?: { close?: (number | null)[] }[] }; events?: { splits?: Record<string, { date: number; numerator: number; denominator: number }> } }[] } };

/** Preserve Yahoo closes verbatim. A split event does not establish their adjustment convention. */
export function parseHistory(j: ChartJson) {
  const r = j.chart?.result?.[0]; const meta = r?.meta;
  if (!r || !meta) throw new Error("Historique introuvable");
  const off = meta.gmtoffset ?? 0; const closes = r.indicators?.quote?.[0]?.close ?? [];
  const splits = Object.values(r.events?.splits ?? {});
  const points = (r.timestamp ?? []).flatMap((t, i) => {
    const c = closes[i]; if (typeof c !== "number" || !Number.isFinite(c) || c <= 0) return [];
    return [{ date: new Date((t + off) * 1000).toISOString().slice(0, 10), close: c }];
  });
  const dedup = new Map(points.map(p => [p.date, p]));
  const splitEvents = splits.map(sp => ({ date: new Date((sp.date + off) * 1000).toISOString().slice(0, 10), numerator: sp.numerator, denominator: sp.denominator })).sort((a, b) => a.date.localeCompare(b.date));
  const providerSplits = splitEvents.map(sp => sp.date);
  return { providerSplits, splitEvents, priceConvention: "unknown" as const, symbol: meta.symbol ?? "", currency: meta.currency ?? "", exchange: meta.exchangeName ?? "", points: [...dedup.values()].sort((a, b) => a.date.localeCompare(b.date)) };
}

const item = z.object({ key: z.string().max(80), isin: z.string().regex(/^[A-Z]{2}[A-Z0-9]{9}\d$/), symbol: z.string().regex(/^[A-Za-z0-9.^=-]{1,20}$/).nullable(), currency: z.string().regex(/^[A-Z]{3}$/) });
export const fetchHistory = createServerFn({ method: "POST" })
  .inputValidator((d: unknown) => z.object({ items: z.array(item).max(30), from: z.iso.date(), to: z.iso.date().optional(), includeFx: z.boolean().optional(), currencies: z.array(z.string().regex(/^[A-Z]{3}$/)).max(10).optional() }).refine(d => !d.to || d.to >= d.from, "Période historique invalide").parse(d))
  .handler(async ({ data }) => {
    const to = data.to ?? new Date().toISOString().slice(0, 10);
    const p1 = Math.floor(Date.parse(`${data.from}T00:00:00Z`) / 1000) - 14 * 86400; const p2 = Math.floor(Date.parse(`${to}T00:00:00Z`) / 1000) + 86400;
    const ttl = Date.now() - Date.parse(`${to}T00:00:00Z`) > 7 * 864e5 ? 30 * 86400 : 3600;
    const checks: HistoryCheck[] = [];
    const loadItem = async (it: z.infer<typeof item>): Promise<HistoryCheck> => {
      const c: HistoryCheck = { key: it.key, isin: it.isin, symbol: it.symbol, exchange: null, currency: null, points: [], first: null, issues: [] };
      try {
        if (!c.symbol) {
          // ISIN-only instruments (PEA): accept only a single Euronext Paris EUR listing.
          const s = await readHistoryProvider(`https://query2.finance.yahoo.com/v1/finance/search?q=${it.isin}&quotesCount=10&newsCount=0`, text => JSON.parse(text) as { quotes?: { symbol?: string; exchange?: string }[] }, 86400);
          const paris = (s.quotes ?? []).filter(q => q.exchange === "PAR" && q.symbol);
          if (paris.length !== 1) { c.issues.push(paris.length ? `Plusieurs cotations Paris (${paris.map(q => q.symbol).join(", ")}) : aucune retenue.` : "Aucune cotation Euronext Paris trouvée pour cet ISIN."); return c; }
          c.symbol = paris[0]!.symbol!;
        }
        const h = await readHistoryProvider(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(c.symbol)}?period1=${p1}&period2=${p2}&interval=1d&events=split`, text => parseHistory(JSON.parse(text) as ChartJson), ttl);
        c.exchange = h.exchange; c.currency = h.currency;
        if (h.symbol.toUpperCase() !== c.symbol.toUpperCase()) c.issues.push("Le symbole renvoyé ne correspond pas au symbole demandé.");
        else if (h.currency !== it.currency) c.issues.push(`Devise de cotation ${h.currency} différente de la devise attendue ${it.currency}.`);
        else { c.points = h.points; c.providerSplits = h.providerSplits ?? []; c.splitEvents = h.splitEvents; c.priceConvention = h.priceConvention; c.first = h.points[0]?.date ?? null; if (!h.points.length) c.issues.push("Aucun cours historique disponible."); }
      } catch (e) { c.issues.push(e instanceof Error ? e.message : "Historique indisponible"); }
      return c;
    };
    for (let i = 0; i < data.items.length; i += 3) {
      checks.push(...await Promise.all(data.items.slice(i, i + 3).map(loadItem)));
    }
    const currencies = data.includeFx === false ? [] : [...new Set((data.currencies ?? data.items.map(i => i.currency)).filter(c => c !== "EUR"))];
    const fx: Record<string, { date: string; close: number }[]> = {}; const fxIssues: string[] = [];
    for (const cur of currencies) {
      try {
        fx[cur] = await readHistoryProvider(`https://data-api.ecb.europa.eu/service/data/EXR/D.${cur}.EUR.SP00.A?startPeriod=${addDaysIso(data.from, -14)}&endPeriod=${to}&format=csvdata`, parseHistoryFx, ttl);
        if (!fx[cur]!.length) fxIssues.push(`Taux BCE ${cur} indisponibles.`);
      } catch (e) { fxIssues.push(`Taux BCE ${cur} : ${e instanceof Error ? e.message : "indisponibles"}`); }
    }
    return { checks, fx, fxIssues, at: new Date().toISOString() };
  });
function addDaysIso(s: string, n: number) { return new Date(Date.parse(`${s}T00:00:00Z`) + n * 864e5).toISOString().slice(0, 10); }
