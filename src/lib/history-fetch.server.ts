/** Public provider responses only; no portfolio, credentials or durable financial state. */
type HttpCache = Pick<Cache, "match" | "put">;
export interface HistoryFetchOptions {
  fetcher?: typeof fetch;
  cache?: HttpCache | null;
  timeoutMs?: number;
  pause?: (ms: number) => Promise<void>;
}
class ProviderError extends Error {
  constructor(message: string, readonly retryable: boolean) { super(message); }
}

export async function readHistoryProvider<T>(url: string, parse: (text: string) => T, ttl: number, options: HistoryFetchOptions = {}): Promise<T> {
  const cache = options.cache === undefined ? (globalThis as typeof globalThis & { caches?: { default?: HttpCache } }).caches?.default : options.cache;
  // Cache keys include the complete bounded period; failures are never cached.
  const key = new Request(url);
  try { const hit = await cache?.match(key); if (hit) return parse(await hit.text()); } catch { /* cache is optional */ }
  const pause = options.pause ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await (options.fetcher ?? fetch)(url, {
        headers: { "User-Agent": "Mozilla/5.0 (equilibre personal portfolio)", Accept: "application/json,text/csv" },
        signal: AbortSignal.timeout(options.timeoutMs ?? (url.includes("ecb.europa.eu") ? 30000 : 20000)),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new ProviderError(response.status === 429 ? "Limite temporaire du fournisseur (429)" : `Erreur fournisseur HTTP ${response.status}`, response.status === 429 || response.status >= 500);
      }
      // Reading the body stays under the same deadline and inside the retry boundary.
      const text = await response.text();
      const value = parse(text);
      try { await cache?.put(key, new Response(text, { headers: { "Cache-Control": `public, max-age=${ttl}` } })); } catch { /* cache failure never loses valid data */ }
      return value;
    } catch (error) {
      if (error instanceof ProviderError && !error.retryable) throw error;
      if (attempt === 2) {
        if (error instanceof ProviderError) throw error;
        if (error instanceof Error && ["TimeoutError", "AbortError"].includes(error.name)) throw new Error("Délai réseau dépassé après 3 tentatives ; période à reprendre.");
        throw new Error("Échec réseau ou réponse fournisseur illisible après 3 tentatives ; période à reprendre.");
      }
      await pause(800 * 2 ** attempt);
    }
  }
  throw new Error("Historique indisponible");
}

export function parseHistoryFx(csv: string) {
  const [header, ...rows] = csv.trim().split(/\r?\n/);
  const cols = (header ?? "").split(",").map(c => c.replace(/^"|"$/g, ""));
  const ti = cols.indexOf("TIME_PERIOD"), vi = cols.indexOf("OBS_VALUE");
  if (ti < 0 || vi < 0) throw new Error("Réponse BCE illisible : colonnes TIME_PERIOD / OBS_VALUE absentes.");
  const points = new Map<string, { date: string; close: number }>();
  for (const row of rows) {
    const fields = row.split(",").map(c => c.replace(/^"|"$/g, ""));
    const date = fields[ti], close = Number(fields[vi]);
    if (date && /^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(close) && close > 0) points.set(date, { date, close });
  }
  if (!points.size) throw new Error("Aucun taux historique BCE disponible sur cette période.");
  return [...points.values()].sort((a, b) => a.date.localeCompare(b.date));
}