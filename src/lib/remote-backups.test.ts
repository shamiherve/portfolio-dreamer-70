import { describe, expect, it } from "vitest";
import { BACKUP_REPOSITORY, MAX_COMMIT_LOOKUPS, classifyRemoteFile, fetchRemoteBackupList, fileType, nameDate } from "./remote-backups";

const COMPLETE = "backups/equilibre-v2-2026-12-14-15-35-27.json.enc";
const ESSAI = "backups/equilibre-v2-2026-12-14-15-29-28.json.enc";
const COMPLETE_SHA = "02f8b1a6a2ca8a6be0b170af4517a7287c7af7e8";
const ESSAI_SHA = "df91f06c0c7870711061c7837630ebe8a2a3556b";

type Entry = { path: string; sha: string; size?: number; type?: string };
type Call = { url: string; method: string };
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers });
const commit = (date: string) => [{ commit: { committer: { date }, author: { date } } }];

/** Faux GitHub : seules les lectures de l'arborescence et de l'historique existent. */
function github(entries: Entry[], commits: Record<string, () => Response> = {}, tree: () => Response = () => json({ sha: "etat-1", truncated: false, tree: entries.map(e => ({ type: "blob", ...e })) })) {
  const calls: Call[] = [];
  const fetchImpl = async (url: string, init: { method: string }) => {
    calls.push({ url, method: init.method });
    if (url.includes("/git/trees/HEAD")) return tree();
    const path = decodeURIComponent(/[?&]path=([^&]+)/.exec(url)?.[1] ?? "");
    return (commits[path] ?? (() => json([])))();
  };
  return { calls, fetchImpl };
}
const NOW = () => new Date("2026-12-18T08:00:00.000Z");

describe("liste des sauvegardes distantes", () => {
  it("restitue les deux fichiers connus, du plus récent au plus ancien", async () => {
    const { calls, fetchImpl } = github(
      [{ path: ESSAI, sha: ESSAI_SHA, size: 5040 }, { path: COMPLETE, sha: COMPLETE_SHA, size: 398804 }],
      { [COMPLETE]: () => json(commit("2026-12-14T15:35:29Z")), [ESSAI]: () => json(commit("2026-12-14T15:29:29Z")) },
    );
    const list = await fetchRemoteBackupList(fetchImpl, "jeton", NOW);
    if (!list.ok) throw new Error("liste attendue");
    expect(list.total).toBe(2);
    expect(list.empty).toBe(false);
    expect(list.files.map(f => f.path)).toEqual([COMPLETE, ESSAI]);
    expect(list.files[0]).toMatchObject({ kind: "complete", size: 398804, name: "equilibre-v2-2026-12-14-15-35-27.json.enc", fileType: "JSON chiffré (.json.enc)", nameDate: "2026-12-14T15:35:27.000Z", commitDate: "2026-12-14T15:35:29.000Z", commitModified: false });
    expect(list.files[1]).toMatchObject({ kind: "essai", size: 5040, commitDate: "2026-12-14T15:29:29.000Z" });
    expect(list.latestComplete).toEqual({ path: COMPLETE, date: "2026-12-14T15:35:29.000Z", source: "commit" });
    expect(list.checkedAt).toBe("2026-12-18T08:00:00.000Z");
    // Consultation seule : uniquement des lectures, uniquement sur le dépôt privé, jamais le contenu d'un fichier.
    expect(calls).toHaveLength(3);
    for (const call of calls) {
      expect(call.method).toBe("GET");
      expect(call.url.startsWith(`https://api.github.com/repos/${BACKUP_REPOSITORY}/`)).toBe(true);
      expect(call.url).not.toMatch(/\/contents\/|\/git\/blobs\/|raw/);
    }
  });

  it("signale un dépôt vide, sans commit ou sans fichier", async () => {
    const sansCommit = github([], {}, () => json({ message: "Git Repository is empty." }, 409));
    const a = await fetchRemoteBackupList(sansCommit.fetchImpl, "jeton", NOW);
    expect(a).toMatchObject({ ok: true, empty: true, total: 0, files: [], latestComplete: null });
    expect(sansCommit.calls).toHaveLength(1);
    const sansFichier = github([{ path: "backups", sha: "a", type: "tree" }]);
    expect(await fetchRemoteBackupList(sansFichier.fetchImpl, "jeton", NOW)).toMatchObject({ ok: true, empty: true, total: 0 });
  });

  it("explique un accès refusé sans rien lister", async () => {
    for (const [status, text] of [[401, "Accès refusé"], [403, "Accès refusé"], [404, "introuvable ou inaccessible"]] as const) {
      const { calls, fetchImpl } = github([], {}, () => json({ message: "Resource not accessible by integration" }, status));
      const list = await fetchRemoteBackupList(fetchImpl, "jeton", NOW);
      expect(list).toMatchObject({ ok: false, kind: "acces" });
      if (!list.ok) expect(list.message).toContain(text);
      expect(calls).toHaveLength(1);
    }
    const panne = github([], {}, () => json({ message: "Server Error" }, 500));
    expect(await fetchRemoteBackupList(panne.fetchImpl, "jeton", NOW)).toMatchObject({ ok: false, kind: "reponse" });
    const illisible = github([], {}, () => new Response("<html>", { status: 200 }));
    expect(await fetchRemoteBackupList(illisible.fetchImpl, "jeton", NOW)).toMatchObject({ ok: false, kind: "reponse" });
  });

  it("explique une erreur réseau", async () => {
    const list = await fetchRemoteBackupList(async () => { throw new TypeError("fetch failed"); }, "jeton", NOW);
    expect(list).toMatchObject({ ok: false, kind: "reseau" });
    if (!list.ok) expect(list.message).not.toContain("jeton");
  });

  it("garde la liste quand la date d'un seul fichier est indisponible", async () => {
    const { fetchImpl } = github(
      [{ path: COMPLETE, sha: COMPLETE_SHA, size: 398804 }, { path: ESSAI, sha: ESSAI_SHA, size: 5040 }],
      { [COMPLETE]: () => json({ message: "x" }, 500), [ESSAI]: () => { throw new TypeError("fetch failed"); } },
    );
    const list = await fetchRemoteBackupList(fetchImpl, "jeton", NOW);
    if (!list.ok) throw new Error("liste attendue");
    expect(list.files.map(f => f.commitDate)).toEqual([null, null]);
    expect(list.files[0]?.commitNote).toContain("500");
    expect(list.files[1]?.commitNote).toContain("réseau");
    // À défaut de commit, la date retenue est celle du nom, et sa source est dite.
    expect(list.latestComplete).toEqual({ path: COMPLETE, date: "2026-12-14T15:35:27.000Z", source: "nom" });
  });

  it("isole un fichier inattendu ou de format inconnu sans lui prêter de nature", async () => {
    const { fetchImpl } = github([
      { path: "README.md", sha: "r", size: 12 },
      { path: "backups/notes.txt", sha: "n", size: 3 },
      { path: "backups/equilibre-v2-2026-13-40-25-61-61.json.enc", sha: "d", size: 9 },
      { path: "tests/connection-test.json", sha: "t", size: 45 },
      { path: "backups/sans-extension", sha: "s" },
    ]);
    const list = await fetchRemoteBackupList(fetchImpl, "jeton", NOW);
    if (!list.ok) throw new Error("liste attendue");
    const by = Object.fromEntries(list.files.map(f => [f.path, f]));
    expect(by["README.md"]).toMatchObject({ kind: "inattendu", fileType: "Fichier .md", nameDate: null });
    expect(by["backups/notes.txt"]).toMatchObject({ kind: "inattendu", fileType: "Fichier .txt" });
    expect(by["backups/equilibre-v2-2026-13-40-25-61-61.json.enc"]).toMatchObject({ kind: "chiffree", nameDate: null });
    expect(by["tests/connection-test.json"]).toMatchObject({ kind: "essai", fileType: "JSON (.json)" });
    expect(by["backups/sans-extension"]).toMatchObject({ kind: "inattendu", fileType: "Sans extension", size: null });
    expect(list.latestComplete).toBeNull();
    // Sans aucune date connue : ordre stable par chemin.
    expect(list.files.map(f => f.path)).toEqual([...list.files.map(f => f.path)].sort());
  });

  it("trie plusieurs fichiers de dates différentes et ne confond pas les sources de date", async () => {
    const a = "backups/equilibre-v2-2027-01-10-08-00-00.json.enc";
    const b = "backups/equilibre-v2-2027-02-01-09-30-00.json.enc";
    const c = "backups/equilibre-v2-2026-12-20-23-59-59.json.enc";
    const { fetchImpl } = github(
      [{ path: a, sha: "a", size: 1 }, { path: COMPLETE, sha: COMPLETE_SHA, size: 398804 }, { path: b, sha: "b", size: 2 }, { path: c, sha: "c", size: 3 }, { path: "LISEZMOI", sha: "l", size: 4 }],
      {
        // Horloge du poste en avance : le nom dit janvier, GitHub a enregistré le fichier en mars.
        [a]: () => json(commit("2027-03-05T10:00:00Z")),
        [b]: () => json([...commit("2027-02-01T09:30:04Z"), ...commit("2027-01-31T09:30:04Z")]),
        // GitHub annonce une page suivante même pour un commit unique : cela ne vaut pas modification.
        [c]: () => json(commit("2026-12-21T00:00:02Z"), 200, { link: '<https://api.github.com/x?page=2>; rel="next"' }),
        [COMPLETE]: () => json(commit("2026-12-14T15:35:29Z")),
      },
    );
    const list = await fetchRemoteBackupList(fetchImpl, "jeton", NOW);
    if (!list.ok) throw new Error("liste attendue");
    expect(list.files.map(f => f.path)).toEqual([a, b, c, COMPLETE, "LISEZMOI"]);
    expect(list.files[0]).toMatchObject({ nameDate: "2027-01-10T08:00:00.000Z", commitDate: "2027-03-05T10:00:00.000Z", kind: "chiffree" });
    expect(list.files[1]?.commitModified).toBe(true);
    expect(list.files[2]?.commitModified).toBe(false);
    // Des sauvegardes plus récentes mais de nature non établie ne deviennent pas « la sauvegarde complète la plus récente ».
    expect(list.latestComplete?.path).toBe(COMPLETE);
  });

  it("ne reprend pas la mention connue si le contenu a changé", () => {
    expect(classifyRemoteFile(COMPLETE, COMPLETE_SHA, 398804).kind).toBe("complete");
    expect(classifyRemoteFile(ESSAI, ESSAI_SHA, 5040).kind).toBe("essai");
    expect(classifyRemoteFile(COMPLETE, "autre", 398804).kind).toBe("chiffree");
    expect(classifyRemoteFile(COMPLETE, COMPLETE_SHA, 12).kind).toBe("chiffree");
    expect(classifyRemoteFile(`archives/${COMPLETE.slice(8)}`, COMPLETE_SHA, 398804).kind).toBe("inattendu");
  });

  it("borne les lectures de dates sur une longue liste", async () => {
    const entries = Array.from({ length: MAX_COMMIT_LOOKUPS + 5 }, (_, i) => ({ path: `backups/equilibre-v2-2027-01-01-00-${String(Math.floor(i / 60)).padStart(2, "0")}-${String(i % 60).padStart(2, "0")}.json.enc`, sha: `s${i}`, size: i }));
    const { calls, fetchImpl } = github(entries);
    const list = await fetchRemoteBackupList(fetchImpl, "jeton", NOW);
    if (!list.ok) throw new Error("liste attendue");
    expect(list.total).toBe(MAX_COMMIT_LOOKUPS + 5);
    expect(calls).toHaveLength(MAX_COMMIT_LOOKUPS + 1);
    expect(list.files.filter(f => f.commitNote?.includes("non chargée"))).toHaveLength(5);
    expect(calls.every(c => c.method === "GET")).toBe(true);
  });

  it("lit la date et le type d'après le nom seulement", () => {
    expect(nameDate("equilibre-v2-2026-12-14-15-35-27.json.enc")).toBe("2026-12-14T15:35:27.000Z");
    expect(nameDate("equilibre-v2-2026-02-30-10-00-00.json.enc")).toBeNull();
    expect(nameDate("equilibre-v1-2026-12-14-15-35-27.json.enc")).toBeNull();
    expect(fileType("X.JSON.ENC")).toBe("JSON chiffré (.json.enc)");
    expect(fileType(".gitignore")).toBe("Sans extension");
  });
});
