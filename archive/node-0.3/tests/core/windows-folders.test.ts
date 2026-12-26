// How a Windows store's folders are found: the catalog's folders for sources in drive and share form, case in the
// session directory match, and pi's and dsh's session folders. Windows is made up on every platform (a host saying
// win32 and made-up paths); a POSIX name that merely looks like a drive stays a POSIX name.
import assert from "node:assert/strict";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join, posix, win32 } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { openStore, type Store, sessionRoots } from "../../packages/core/src/index.ts";
import { checkFolder, folderCondition, isUnderFolder } from "../../packages/core/src/library-filters.ts";
import { writeClaude } from "../helpers/session-writers.ts";
import { projectDir } from "./dsh-fixtures.ts";
import { newStore, tempDir } from "./store-helpers.ts";

/** Names that cannot be files on Windows, so those tests run where a file may be named with `\` and `:`. */
const POSIX_NAMES = process.platform === "win32" && "a file name cannot hold a backslash or a colon here";

/** A store whose host says `platform`; the library holds one note for each name, as a file of that name in the home. */
function libraryOf(t: TestContext, platform: "win32" | "linux", names: readonly string[]): Store {
  const dir = realpathSync(tempDir(t));
  const store = openStore({ home: newStore(dir), yieldCheck: false, observers: { host: { platform } } });
  t.after(() => store.close());
  const files = join(dir, "files");
  mkdirSync(files);
  for (const name of names) {
    writeFileSync(join(files, name), `# ${name.length}\n\nText.\n`);
    store.ingestFile({ scope: "user", tier: "open", path: join(files, name), docKind: "note" }, { homeDir: files });
  }
  return store;
}

const SOURCES = [
  "C:\\Users\\me\\outside\\deep\\f.md",
  "C:\\Users\\me\\g.md",
  "C:\\top.md",
  "\\\\nas\\share\\papers\\a.md",
  "\\\\nas\\share\\papers\\x\\b.md",
  "\\\\nas\\share\\c.md",
];
const base = { scopes: ["user"], maxTier: "personal" } as const;

test("a Windows store groups drive and share sources at backslashes, the root as one component", {
  skip: POSIX_NAMES,
}, (t) => {
  const store = libraryOf(t, "win32", SOURCES);
  assert.deepEqual(store.catalog({ ...base, countBy: "folder" }).byFolder, {
    "C:": 1,
    "C:\\Users": 2,
    "\\\\nas\\share": 1,
    "\\\\nas\\share\\papers": 2,
  });
  assert.deepEqual(store.catalog({ ...base, countBy: "folder", folder: "C:\\Users\\" }).byFolder, {
    "C:\\Users\\me": 2,
  });
  assert.deepEqual(store.catalog({ ...base, countBy: "folder", folder: "C:\\Users\\me" }).byFolder, {
    "C:\\Users\\me": 1,
    "C:\\Users\\me\\outside": 1,
  });
  const inside = store.catalog({ ...base, folder: "\\\\nas\\share\\papers" }).documents.map((d) => d.source);
  assert.deepEqual(inside.sort(), [SOURCES[3], SOURCES[4]]);
  assert.equal(store.libraryOverview().folders.length, 4);
});

test("a Windows store matches a drive or share folder in any ASCII case, in SQL and on a source already read", {
  skip: POSIX_NAMES,
}, (t) => {
  const store = libraryOf(t, "win32", SOURCES);
  const sources = (folder: string) =>
    store
      .catalog({ ...base, folder })
      .documents.map((d) => d.source)
      .sort();
  assert.deepEqual(sources("c:\\users\\ME"), [SOURCES[0], SOURCES[1]].sort());
  assert.deepEqual(sources("c:/users/me/"), [], "a drive folder keeps its backslashes: / is not its separator");
  assert.deepEqual(sources("\\\\NAS\\Share\\Papers\\"), [SOURCES[3], SOURCES[4]]);
  assert.deepEqual(sources("C:\\Users\\m"), [], "whole components only, in any case");
  assert.deepEqual(store.catalog({ ...base, countBy: "folder", folder: "c:\\USERS" }).byFolder, { "c:\\USERS\\me": 2 });
  // grep's path names a document's source or a folder by the same rule.
  const grepped = (path: string) =>
    store
      .grep({ ...base, pattern: "Text", path })
      .documents.map((d) => d.source)
      .sort();
  assert.deepEqual(grepped("c:\\users\\me\\G.MD"), [SOURCES[1]]);
  assert.deepEqual(grepped("c:\\users\\me\\outside"), [SOURCES[0]]);
});

test("checkFolder: `~\\` is home as `~/` is, trailing backslashes go, a relative folder's backslashes become `/`", () => {
  assert.equal(checkFolder("~\\Notes\\Sub\\"), "Notes/Sub");
  assert.equal(checkFolder("~/Notes/Sub/"), "Notes/Sub");
  assert.equal(checkFolder("Notes\\Sub"), "Notes/Sub");
  assert.equal(checkFolder("C:\\Users\\me\\"), "C:\\Users\\me", "a drive folder keeps its backslashes");
  assert.equal(checkFolder("C:\\"), "C:", "a drive root is its drive");
  assert.equal(checkFolder("\\\\nas\\share\\"), "\\\\nas\\share");
  assert.equal(checkFolder("/srv/notes/"), "/srv/notes");
  for (const none of ["", "~", "~/", "~\\", "/", "\\", "\\\\"]) {
    assert.throws(() => checkFolder(none), { code: "InvalidArgument" }, JSON.stringify(none));
  }
});

test("folderCondition folds only the ASCII case of a Windows drive or share folder, and keeps % and _ literal", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE d (source TEXT)");
  const rows = [
    "C:\\Docs\\a.md",
    "C:\\Docs2\\b.md",
    "C:\\100%_x\\c.md",
    "C:\\100ab_x\\d.md",
    "C:\\Äb\\e.md",
    "Notes/Sub/f.md",
    "notes/sub/g.md",
    "\\\\NAS\\Share\\h.md",
  ];
  for (const source of rows) db.prepare("INSERT INTO d VALUES (?)").run(source);
  const under = (folder: string, windows: boolean) => {
    const { sql, params } = folderCondition("source", folder, windows);
    const found = db
      .prepare(`SELECT source FROM d WHERE ${sql} ORDER BY source`)
      .all(...params)
      .map((row) => String(row.source));
    assert.deepEqual(
      rows.filter((source) => isUnderFolder(source, folder, windows)).sort(),
      [...found].sort(),
      `SQL and isUnderFolder agree on ${folder}`,
    );
    return found;
  };
  assert.deepEqual(under("c:\\docs", true), ["C:\\Docs\\a.md"]);
  assert.deepEqual(under("c:\\docs", false), [], "only a Windows store folds case");
  assert.deepEqual(under("c:\\100%_X", true), ["C:\\100%_x\\c.md"], "% and _ are literal");
  assert.deepEqual(under("C:\\äb", true), [], "a letter outside ASCII matches exactly");
  assert.deepEqual(under("C:\\Äb", true), ["C:\\Äb\\e.md"]);
  assert.deepEqual(under("\\\\nas\\share", true), ["\\\\NAS\\Share\\h.md"]);
  assert.deepEqual(under("Notes/Sub", true), ["Notes/Sub/f.md"], "a relative folder stays case-sensitive");
  assert.deepEqual(under(checkFolder("Notes\\Sub") ?? "", true), ["Notes/Sub/f.md"]);
});

test("a POSIX store keeps the folder of a name that only looks like a drive or a share", { skip: POSIX_NAMES }, (t) => {
  const store = libraryOf(t, "linux", SOURCES);
  assert.deepEqual(store.catalog({ ...base, countBy: "folder" }).byFolder, { "": 6 });
  assert.equal(store.catalog({ ...base, folder: "C:\\Users" }).total, 0);
});

test("a case in the directory of a Windows session does not matter, a non-ASCII letter does", (t) => {
  const dir = tempDir(t);
  const roots = sessionRoots({ CLAUDE_CONFIG_DIR: join(dir, "claude") }, dir);
  const store = openStore({ home: newStore(dir), yieldCheck: false });
  t.after(() => store.close());
  const say = [{ time: "2026-04-01T10:00:00.000Z", say: "user" as const, text: "the lantern" }];
  writeClaude(roots, { id: "w-one", cwd: "C:\\Users\\Me\\proj\\sub", steps: say });
  writeClaude(roots, { id: "w-two", cwd: "C:\\Users\\Äb\\proj", steps: say });
  writeClaude(roots, { id: "p-one", cwd: "/Users/Me/proj", steps: say });
  store.syncSessions(roots);
  const found = (cwd: string) =>
    store.searchSessions({ queries: ["lantern"], cwd }).mode === "hits"
      ? (store.searchSessions({ queries: ["lantern"], cwd }) as { hits: { cwd: string }[] }).hits.map((h) => h.cwd)
      : [];
  assert.deepEqual(found("c:\\users\\me\\PROJ"), ["C:\\Users\\Me\\proj\\sub"]);
  assert.deepEqual(found("C:\\Users\\äb\\proj"), []);
  assert.deepEqual(found("/Users/me/proj"), [], "a POSIX directory stays case-sensitive");
  assert.deepEqual(found("/Users/Me/proj"), ["/Users/Me/proj"]);
});

test("pi's session folders: its forms as pi reads them on each platform, its session directory on every platform", () => {
  const pi = (env: Record<string, string>, platform: "win32" | "linux") =>
    sessionRoots(env, platform === "win32" ? "C:\\made\\up" : "/made/up", platform).pi.replaceAll("\\", "/");
  assert.equal(pi({ PI_CODING_AGENT_DIR: "~\\agentdir" }, "win32"), "C:/made/up/agentdir/sessions");
  assert.equal(pi({ PI_CODING_AGENT_DIR: "/c/Users/me/pi" }, "win32"), "C:/Users/me/pi/sessions");
  assert.equal(pi({ PI_CODING_AGENT_DIR: "/mnt/d/pi" }, "win32"), "D:/pi/sessions");
  assert.equal(pi({ PI_CODING_AGENT_DIR: "/cygdrive/e/pi" }, "win32"), "E:/pi/sessions");
  // pi takes a drive form that holds a backslash as the rooted path it is, on the current drive.
  assert.equal(pi({ PI_CODING_AGENT_DIR: "/c/Users\\me" }, "win32"), "C:/c/Users/me/sessions");
  assert.equal(pi({ PI_CODING_AGENT_DIR: "file:///C:/pi" }, "win32"), "C:/pi/sessions");
  assert.equal(pi({ PI_CODING_AGENT_DIR: "file:///opt/pi" }, "linux"), "/opt/pi/sessions");
  assert.equal(pi({ PI_CODING_AGENT_DIR: "/mnt/d/pi" }, "linux"), "/mnt/d/pi/sessions");
  const session = { PI_CODING_AGENT_SESSION_DIR: "~/mine", PI_CODING_AGENT_DIR: "/elsewhere" };
  assert.equal(pi(session, "linux"), "/made/up/mine");
  assert.equal(pi({ PI_CODING_AGENT_SESSION_DIR: "" }, "linux"), "/made/up/.pi/agent/sessions");
});

test("dsh's session folder: a blank DSH_HOME is unset, and `~\\` starts a path under home, on every platform", () => {
  for (const [platform, home] of [
    ["linux", "/made/up"],
    ["win32", "C:\\made\\up"],
  ] as const) {
    const path = platform === "win32" ? win32 : posix;
    assert.equal(sessionRoots({ DSH_HOME: " \t" }, home, platform).dsh, path.join(home, ".dsh", "sessions"));
    assert.equal(sessionRoots({ DSH_HOME: "~\\d" }, home, platform).dsh, path.join(home, "d", "sessions"));
  }
});

test("on Windows Claude Code's and Codex's variables are not read in pi's forms, nor `~\\` expanded", () => {
  const home = "C:\\made\\up";
  for (const value of ["/c/made/up", "~\\x"]) {
    const roots = sessionRoots({ CLAUDE_CONFIG_DIR: value, CODEX_HOME: value }, home, "win32");
    assert.equal(roots.claude, win32.join(win32.resolve(home, value), "projects"), value);
    assert.equal(roots.codex, win32.join(win32.resolve(home, value), "sessions"), value);
  }
});

test("dsh names a session's folder after a Windows working directory as dsh does", () => {
  assert.equal(projectDir("C:\\Users\\me\\garden"), "--C-Users-me-garden--");
  assert.equal(projectDir("\\\\nas\\share\\a b"), "--nas-share-a~0020b--");
  assert.equal(projectDir("/home/me/garden"), "--home-me-garden--");
});
