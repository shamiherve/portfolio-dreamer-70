import { describe, expect, it, vi } from "vitest";
import { parseHistoryFx, readHistoryProvider } from "./history-fetch.server";

const csv = "TIME_PERIOD,OBS_VALUE\n2026-12-15,1.17\n2026-12-16,1.18";
const url = "https://data-api.ecb.europa.eu/service/data/EXR/D.USD.EUR.SP00.A?startPeriod=2026-12-01&endPeriod=2026-12-16&format=csvdata";
const pause = async () => {};

describe("récupération historique réseau et cache", () => {
  it("reprend un timeout temporaire, au lieu de quitter à la première erreur", async () => {
    const fetcher = vi.fn<typeof fetch>().mockRejectedValueOnce(new DOMException("timeout", "TimeoutError")).mockResolvedValue(new Response(csv));
    expect(await readHistoryProvider(url, parseHistoryFx, 3600, { fetcher, cache: null, pause })).toHaveLength(2);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it("reprend aussi une interruption pendant la lecture du corps", async () => {
    const response = new Response(csv); vi.spyOn(response, "text").mockRejectedValueOnce(new TypeError("network"));
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(response).mockResolvedValueOnce(new Response(csv));
    expect(await readHistoryProvider(url, parseHistoryFx, 3600, { fetcher, cache: null, pause })).toHaveLength(2);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it("limite la reprise à trois essais et signale le timeout", async () => {
    const fetcher = vi.fn<typeof fetch>().mockRejectedValue(new DOMException("timeout", "TimeoutError"));
    await expect(readHistoryProvider(url, parseHistoryFx, 3600, { fetcher, cache: null, pause })).rejects.toThrow("Délai réseau dépassé après 3 tentatives");
    expect(fetcher).toHaveBeenCalledTimes(3);
  });
  it("retente 429/503 mais pas une erreur 404 permanente", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response("", { status: 429 })).mockResolvedValueOnce(new Response("", { status: 503 })).mockResolvedValueOnce(new Response(csv));
    expect(await readHistoryProvider(url, parseHistoryFx, 3600, { fetcher, cache: null, pause })).toHaveLength(2);
    const missing = vi.fn<typeof fetch>().mockResolvedValue(new Response("", { status: 404 }));
    await expect(readHistoryProvider(url, parseHistoryFx, 3600, { fetcher: missing, cache: null, pause })).rejects.toThrow("HTTP 404");
    expect(missing).toHaveBeenCalledTimes(1);
  });
  it("réutilise un taux validé sans nouveau téléchargement et ne cache pas les erreurs", async () => {
    const entries = new Map<string, Response>();
    const cache = { match: async (r: RequestInfo | URL) => entries.get((r as Request).url)?.clone(), put: async (r: RequestInfo | URL, response: Response) => { entries.set((r as Request).url, response); } };
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(csv));
    const first = await readHistoryProvider(url, parseHistoryFx, 3600, { fetcher, cache, pause });
    expect(await readHistoryProvider(url, parseHistoryFx, 3600, { fetcher, cache, pause })).toEqual(first);
    expect(fetcher).toHaveBeenCalledTimes(1);
    const failing = vi.fn<typeof fetch>().mockRejectedValue(new TypeError("network"));
    await expect(readHistoryProvider(url + "&test=other-period", parseHistoryFx, 3600, { fetcher: failing, cache, pause })).rejects.toThrow();
    expect(entries.size).toBe(1);
  });
  it("n'invente aucun taux face à des colonnes absentes ou des valeurs invalides", () => {
    expect(() => parseHistoryFx("oops\n2026-12-15,1.17")).toThrow("colonnes");
    expect(() => parseHistoryFx("TIME_PERIOD,OBS_VALUE\n2026-12-15,\n2026-12-16,Infinity")).toThrow("Aucun taux");
    expect(parseHistoryFx('"TIME_PERIOD","OBS_VALUE"\n"2026-12-16","1.18"\n"2026-12-16","1.18"')).toEqual([{ date: "2026-12-16", close: 1.18 }]);
  });
});