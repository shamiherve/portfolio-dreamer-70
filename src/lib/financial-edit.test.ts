import { describe, it, expect } from "vitest";
import { atomicFinancialEdit, financialChanges, journalPositionEdit } from "./financial-edit";
import { REGISTRY_KEY, emptyRegistry } from "./financial-registry";

const store = () => { const m = new Map<string, string>(); return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), m }; };

describe("modification manuelle d'une position", () => {
  it("ne liste que les champs financiers modifiés", () => {
    const c = financialChanges({ name: "A", quantity: 10, price: 5 }, { name: "B", quantity: 12, price: 5 }, { quantity: "Quantité", price: "Cours" });
    expect(c).toEqual([{ field: "quantity", label: "Quantité", before: 10, after: 12 }]);
  });
  it("ajoute une ligne datée au journal sans toucher aux entrées existantes", () => {
    const s = store(); s.setItem(REGISTRY_KEY, JSON.stringify(emptyRegistry()));
    journalPositionEdit(s, "w:x", "Xylem", [{ field: "quantity", label: "Quantité", before: 1, after: 2 }], "2026-12-03T14:00:00.000Z");
    journalPositionEdit(s, "w:x", "Xylem", [{ field: "quantity", label: "Quantité", before: 2, after: 3 }], "2026-12-03T15:00:00.000Z");
    const j = JSON.parse(s.m.get(REGISTRY_KEY)!).journal;
    expect(j).toHaveLength(2);
    expect(j[0]).toMatchObject({ at: "2026-12-03T14:00:00.000Z", itemId: "w:x", action: "modification", before: { quantity: 1 }, after: { quantity: 2 } });
  });
});

describe("enregistrement atomique", () => {
  const setup = () => { const s = { ...store(), removeItem: (k: string) => void 0 }; s.setItem(REGISTRY_KEY, JSON.stringify(emptyRegistry())); s.setItem("pos", "AVANT"); return s; };
  const ch = [{ field: "quantity", label: "Quantité", before: 1, after: 2 }];
  it("annule la trace si la modification financière échoue", () => {
    const s = setup(); const reg = s.getItem(REGISTRY_KEY);
    expect(() => atomicFinancialEdit(s, "pos", () => journalPositionEdit(s, "w:x", "X", ch), () => { s.setItem("pos", "APRÈS"); throw new Error("refus"); })).toThrow(/annulée/);
    expect(s.getItem(REGISTRY_KEY)).toBe(reg); expect(s.getItem("pos")).toBe("AVANT");
  });
  it("n'applique pas la modification si le journal échoue", () => {
    const s = setup(); let applied = false;
    expect(() => atomicFinancialEdit(s, "pos", () => { throw new Error("quota"); }, () => { applied = true; })).toThrow(/Aucune donnée/);
    expect(applied).toBe(false); expect(s.getItem("pos")).toBe("AVANT");
  });
  it("enregistre la modification et sa trace ensemble", () => {
    const s = setup();
    atomicFinancialEdit(s, "pos", () => journalPositionEdit(s, "w:x", "X", ch), () => s.setItem("pos", "APRÈS"));
    expect(s.getItem("pos")).toBe("APRÈS"); expect(JSON.parse(s.getItem(REGISTRY_KEY)!).journal).toHaveLength(1);
  });
});
