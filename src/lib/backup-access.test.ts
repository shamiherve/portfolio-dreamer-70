import { describe, expect, it } from "vitest";
import { accessCodeHash, codeMatches, decideAccess } from "./backup-access";

// Valeurs exclusivement fictives.
const CODE = "code-fictif-du-coffre", SECRET = "s".repeat(64);
describe("protection des actions GitHub côté serveur", () => {
  it("bloque tout tant que le code d'accès ou la clé de session manquent, ou que le code est trop court", async () => {
    for (const input of [{ code: undefined, sessionSecret: SECRET }, { code: "court", sessionSecret: SECRET }, { code: CODE, sessionSecret: undefined }, { code: CODE, sessionSecret: "trop-courte" }]) {
      expect(await decideAccess({ ...input, fetchSite: "same-origin", sessionCodeHash: await accessCodeHash(CODE) })).toMatchObject({ ok: false, reason: "configuration" });
    }
  });
  it("refuse un appel sans session, avec la session d'un ancien code, ou venu d'une autre page web", async () => {
    const base = { code: CODE, sessionSecret: SECRET };
    expect(await decideAccess({ ...base, fetchSite: undefined, sessionCodeHash: undefined })).toMatchObject({ ok: false, reason: "session" });
    expect(await decideAccess({ ...base, fetchSite: "same-origin", sessionCodeHash: await accessCodeHash("ancien-code-fictif") })).toMatchObject({ ok: false, reason: "session" });
    for (const fetchSite of ["cross-site", "same-site", "none"]) expect(await decideAccess({ ...base, fetchSite, sessionCodeHash: await accessCodeHash(CODE) })).toMatchObject({ ok: false, reason: "origine" });
  });
  it("autorise la session ouverte avec le code en vigueur, depuis l'application", async () => {
    expect(await decideAccess({ code: CODE, sessionSecret: SECRET, fetchSite: "same-origin", sessionCodeHash: await accessCodeHash(CODE) })).toEqual({ ok: true });
  });
  it("compare le code saisi sans égalité partielle", async () => {
    expect(await codeMatches(CODE, CODE)).toBe(true);
    for (const wrong of ["", "code-fictif-du-coffr", `${CODE} `, CODE.toUpperCase()]) expect(await codeMatches(wrong, CODE)).toBe(false);
  });
});
