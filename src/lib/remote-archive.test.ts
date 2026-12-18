import { describe, expect, it } from "vitest";
import { planRetention } from "./backup-retention";
import { encryptCompleteBackup } from "./encrypted-backup";
import { cleanAutomaticBackups, protectBackup, protectedCopyPath, type ArchiveFetch } from "./remote-archive";

// GitHub simulé au niveau HTTP : aucun appel réseau, aucun fichier du dépôt réel.
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
function github(initial: Record<string, string>, options: { failDelete?: string; truncated?: boolean; ghostDelete?: boolean; offline?: boolean } = {}) {
  const files = new Map(Object.entries(initial));
  const calls: { method: string; path: string }[] = [];
  const fetchImpl: ArchiveFetch = async (url, init) => {
    if (options.offline) throw new Error("Failed to fetch");
    const path = decodeURIComponent(url.split("/contents/")[1] ?? "");
    calls.push({ method: init.method, path: path || "(arborescence)" });
    if (url.includes("/git/trees/")) return json(200, { truncated: options.truncated ?? false, tree: [...files.keys()].map(p => ({ path: p, type: "blob", sha: `sha-${p}` })) });
    if (init.method === "DELETE") {
      const body = JSON.parse(init.body ?? "{}") as { sha?: string };
      if (!files.has(path)) return json(404, { message: "Not Found" });
      if (body.sha !== `sha-${path}`) return json(409, { message: "does not match" });
      if (options.failDelete === path) return json(403, { message: "Resource not accessible by integration" });
      if (!options.ghostDelete) files.delete(path);
      return json(200, {});
    }
    if (init.method === "PUT") {
      if (files.has(path)) return json(422, { message: "Invalid request. \\"sha\\" wasn't supplied." });
      files.set(path, Buffer.from((JSON.parse(init.body ?? "{}") as { content: string }).content, "base64").toString("utf8"));
      return json(201, {});
    }
    const content = files.get(path);
    return content === undefined ? json(404, { message: "Not Found" }) : new Response(content, { status: 200 });
  };
  return { files, calls, fetchImpl, deletes: () => calls.filter(c => c.method === "DELETE").map(c => c.path) };
}
const stamp = (n: number) => new Date(Date.UTC(2027, 5, 30, 9) - n * 86_400_000).toISOString().slice(0, 19).replace("T", "-").replace(/:/g, "-");
const autoPath = (n: number) => `backups/auto/equilibre-v2-${stamp(n)}.json.enc`;
const MANUAL = "backups/equilibre-v2-2026-12-14-15-35-27.json.enc", SAFETY = "backups/securite/equilibre-v2-2026-12-20-10-00-00.json.enc", PROTECTED = "backups/protegees/equilibre-v2-2026-12-21-10-00-00.json.enc";
const repository = (days = 60) => ({ ...Object.fromEntries(Array.from({ length: days }, (_, n) => [autoPath(n), `auto-${n}`])), [MANUAL]: "manuelle", [SAFETY]: "securite", [PROTECTED]: "protegee", "tests/connection-test.json": "{}" });

describe("nettoyage confirmé des sauvegardes automatiques", () => {
  it("supprime exactement les fichiers hors politique, relit leur absence et ne touche à rien d'autre", async () => {
    const hub = github(repository());
    const plan = planRetention([...hub.files.keys()].map(path => ({ path })));
    const paths = plan.removable.map(e => e.path);
    expect(paths.length).toBeGreaterThan(0);
    const result = await cleanAutomaticBackups(hub.fetchImpl, "jeton-fictif", { paths, protectedPaths: [] });
    expect(result).toMatchObject({ ok: true, deleted: paths, failed: [], remaining: plan.kept.length });
    expect(hub.deletes().sort()).toEqual([...paths].sort());
    for (const kept of [...plan.kept.map(e => e.path), MANUAL, SAFETY, PROTECTED, "tests/connection-test.json"]) expect(hub.files.has(kept), kept).toBe(true);
    expect(hub.calls.every(c => c.method === "GET" || c.method === "DELETE")).toBe(true);
    // Rejouer la même demande : les fichiers n'existent plus, rien n'est supprimé.
    expect(await cleanAutomaticBackups(hub.fetchImpl, "jeton-fictif", { paths, protectedPaths: [] })).toMatchObject({ ok: false });
  });

  it("refuse en bloc toute demande visant un fichier conservé, manuel, de sécurité, protégé ou inconnu", async () => {
    const hub = github(repository());
    const plan = planRetention([...hub.files.keys()].map(path => ({ path })));
    const good = plan.removable[0]?.path as string;
    for (const bad of [plan.kept[0]?.path as string, plan.kept.at(-1)?.path as string, MANUAL, SAFETY, PROTECTED, "tests/connection-test.json", "backups/auto/equilibre-v2-2031-01-01-00-00-00.json.enc"]) {
      const result = await cleanAutomaticBackups(hub.fetchImpl, "jeton-fictif", { paths: [good, bad], protectedPaths: [] });
      expect(result, bad).toMatchObject({ ok: false });
      if (!result.ok) expect(result.message).toContain("Aucun fichier n’a été supprimé");
    }
    expect(hub.deletes()).toEqual([]);
    expect(hub.files.size).toBe(Object.keys(repository()).length);
    // La protection demandée par le navigateur est appliquée par le serveur.
    expect(await cleanAutomaticBackups(hub.fetchImpl, "jeton-fictif", { paths: [good], protectedPaths: [good] })).toMatchObject({ ok: false });
    expect(await cleanAutomaticBackups(hub.fetchImpl, "jeton-fictif", { paths: [], protectedPaths: [] })).toMatchObject({ ok: false });
    expect(hub.deletes()).toEqual([]);
  });

  it("liste partielle, dépôt injoignable, refus ou suppression non constatée : jamais annoncés comme réussis", async () => {
    const good = planRetention(Object.keys(repository()).map(path => ({ path }))).removable.map(e => e.path);
    const truncated = github(repository(), { truncated: true });
    expect(await cleanAutomaticBackups(truncated.fetchImpl, "jeton-fictif", { paths: good, protectedPaths: [] })).toMatchObject({ ok: false });
    expect(truncated.deletes()).toEqual([]);
    expect(await cleanAutomaticBackups(github(repository(), { offline: true }).fetchImpl, "jeton-fictif", { paths: good, protectedPaths: [] })).toMatchObject({ ok: false });
    const refused = github(repository(), { failDelete: good[0] as string });
    const partial = await cleanAutomaticBackups(refused.fetchImpl, "jeton-fictif", { paths: good, protectedPaths: [] });
    expect(partial).toMatchObject({ ok: true, deleted: good.slice(1) });
    if (partial.ok) expect(partial.failed).toEqual([{ path: good[0], message: expect.stringContaining("403") }]);
    expect(refused.files.has(good[0] as string)).toBe(true);
    const ghost = await cleanAutomaticBackups(github(repository(), { ghostDelete: true }).fetchImpl, "jeton-fictif", { paths: good, protectedPaths: [] });
    expect(ghost).toMatchObject({ ok: true, deleted: [] });
    if (ghost.ok) expect(ghost.failed).toHaveLength(good.length);
  });
});

describe("copie protégée", () => {
  it("recopie le contenu chiffré tel quel, sans modifier l'original, et ne remplace jamais une copie existante", async () => {
    const content = (await encryptCompleteBackup('{"fictif":true}', "phrase-fictive-de-test")).content;
    const source = autoPath(3);
    const hub = github({ [source]: content, [MANUAL]: "manuelle" });
    const result = await protectBackup(hub.fetchImpl, "jeton-fictif", source);
    const copy = protectedCopyPath(source) as string;
    expect(result).toMatchObject({ ok: true, path: copy, verified: true });
    expect(copy).toBe(source.replace("backups/auto/", "backups/protegees/"));
    expect(hub.files.get(copy)).toBe(content);
    expect(hub.files.get(source)).toBe(content);
    expect(hub.deletes()).toEqual([]);
    expect(planRetention([...hub.files.keys()].map(path => ({ path }))).untouched.protegee).toBe(1);
    expect(await protectBackup(hub.fetchImpl, "jeton-fictif", source)).toMatchObject({ ok: false, step: "envoi" });
    expect(hub.files.get(copy)).toBe(content);
  });

  it("refuse un chemin non admissible, une copie déjà protégée, un fichier absent, un contenu non chiffré ou un fichier d'essai", async () => {
    const trial = (await encryptCompleteBackup('{"fictif":true}', "phrase-fictive-de-test", { trial: true })).content;
    const hub = github({ [autoPath(1)]: "pas une enveloppe", [autoPath(2)]: trial, [PROTECTED]: "protegee" });
    for (const path of ["backups/auto/../secret.json", "tests/connection-test.json", PROTECTED, autoPath(9), autoPath(1), autoPath(2)]) {
      expect(await protectBackup(hub.fetchImpl, "jeton-fictif", path), path).toMatchObject({ ok: false });
    }
    expect(hub.files.size).toBe(3);
    expect(hub.calls.some(c => c.method === "PUT" || c.method === "DELETE")).toBe(false);
  });
});
