import { afterEach, describe, expect, it, vi } from "vitest";
import { initialPortfolio, PORTFOLIO_KEY } from "./portfolio";
import { fetchQuotes } from "./euronext-quotes";
import { useQuotes } from "./use-quotes";

const hooks = vi.hoisted(() => ({ effects: [] as Array<() => void | (() => void)> }));
vi.mock("react", () => ({
  useCallback: (fn: unknown) => fn,
  useEffect: (fn: () => void | (() => void)) => { hooks.effects.push(fn); },
  useRef: (current: unknown) => ({ current }),
  useState: (value: unknown) => [value, vi.fn()],
}));
vi.mock("./euronext-quotes", async (importOriginal) => ({ ...await importOriginal<typeof import("./euronext-quotes")>(), fetchQuotes: vi.fn() }));

function render() {
  const commit = vi.fn();
  useQuotes(true, false, commit);
  for (const effect of hooks.effects.splice(0)) effect();
  return commit;
}

afterEach(() => { hooks.effects.length = 0; vi.unstubAllGlobals(); vi.clearAllMocks(); });

describe("Automatic quote refresh storage guard", () => {
  it("does not fetch, commit or write an empty portfolio when its key is absent", async () => {
    const setItem = vi.fn();
    vi.stubGlobal("localStorage", { getItem: vi.fn(() => null), setItem });
    const commit = render();
    await Promise.resolve();
    expect(localStorage.getItem).toHaveBeenCalledWith(PORTFOLIO_KEY);
    expect(fetchQuotes).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
    expect(setItem).not.toHaveBeenCalled();
  });

  it("loads and refreshes an existing portfolio without changing it when no quote is returned", async () => {
    vi.stubGlobal("localStorage", { getItem: vi.fn(() => '{"existing":true}'), setItem: vi.fn() });
    vi.mocked(fetchQuotes).mockResolvedValue({ quotes: [], rejected: [] });
    const current = initialPortfolio();
    current.positions = current.positions.map(p => ({ ...p, quantity: 2, price: 30, priceDate: "2026-12-04", target: 25 }));
    const commit = render();
    await vi.waitFor(() => expect(commit).toHaveBeenCalledOnce());
    const update = commit.mock.calls[0]?.[0];
    expect(typeof update).toBe("function");
    if (typeof update !== "function") throw new Error("Expected functional update");
    expect(update(current)).toBe(current);
    expect(current.positions.map(p => p.quantity)).toEqual([2, 2, 2, 2]);
    expect(current.positions.map(p => p.target)).toEqual([25, 25, 25, 25]);
  });
});
