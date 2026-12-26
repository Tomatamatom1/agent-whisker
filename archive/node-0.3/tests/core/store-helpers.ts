// Shared store test helpers: temporary directories and children, stores of this and earlier formats, maintenance
// requests, expected store errors and a document's whole extracted text; not a test file.
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";
import { type ErrorCode, type ErrorDetails, StoreError } from "../../packages/core/src/errors.ts";
import type { Tier } from "../../packages/core/src/ids.ts";
import { initStore, type Store } from "../../packages/core/src/store.ts";

/** Path to tests/fixtures. */
export const fixtures = join(import.meta.dirname, "..", "fixtures");

/** Child record retained by startChild for tempDir cleanup. */
type TrackedChild = { readonly proc: ChildProcess; readonly exited: Promise<unknown>; alive(): boolean };

/** All startChild children per TestContext, live or exited; WeakMap releases records when the context is collected. */
const childrenOf = new WeakMap<TestContext, Set<TrackedChild>>();

/** SIGKILLs live children for t and awaits all exits; safe to repeat because exited children are not killed again. */
async function stopChildren(t: TestContext): Promise<void> {
  const children = [...(childrenOf.get(t) ?? [])];
  for (const child of children) if (child.alive()) child.proc.kill("SIGKILL");
  await Promise.all(children.map((child) => child.exited));
}

/**
 * Creates a temporary directory and removes it after the test, regardless of success.
 * Before removal, kills and awaits every live startChild child for the same t, including children
 * registered later. Looks up childrenOf at cleanup time so writers cannot recreate removed directories.
 * Even children not writing here can safely stop once the test ends.
 * The removal runs after every after hook the test registers later (removeLast), so a store or server those hooks
 * close is closed first.
 */
export function tempDir(t: TestContext): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "agent-whisker-u2-")));
  removeLast(t, async () => {
    await stopChildren(t);
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

/**
 * Runs remove after every other after hook of t, including those registered after this call, by registering it from
 * the first of them. Why: node:test runs after hooks in registration order and skips the rest once one throws, while
 * a temporary directory is made before the store or server that a later hook closes; Windows does not delete a file
 * that is still open, so removing first fails there and leaves the store and server open. node:test runs a hook
 * added while its after hooks run, after those already registered; helpers.test.ts checks that it still does.
 */
export function removeLast(t: TestContext, remove: () => unknown): void {
  t.after(() => t.after(remove));
}

/**
 * Where a test writes a file so that ingest records it in scope with the label it has relative to the result: dir
 * itself, which the caller passes as host.homeDir, for a user or agent scope; for a project scope dir/<project id>,
 * created and claimed for that project the first time by a plain project.alias event (a path alias of this store's
 * device), since ingest takes a project file only from a directory that resolves to its project.
 */
export function scopeDir(store: Store, dir: string, scope: string): string {
  if (!scope.startsWith("project:")) return dir;
  const projectId = scope.slice("project:".length);
  const root = join(dir, projectId);
  if (existsSync(root)) return root;
  mkdirSync(root, { recursive: true });
  const alias = { type: "path", value: realpathSync.native(root), deviceId: store.identity().deviceId };
  store.append({
    scope,
    tier: "open",
    stream: "registry",
    kind: "project.alias",
    subject: projectId,
    actor: "human",
    entry: "test",
    payload: { alias },
  });
  return root;
}

/**
 * The whole extracted text of a version of a document in one scope, read as the library eval reads it: readSection
 * without a locator and with a budget no text reaches. version undefined is the current one. Throws what readSection
 * throws: NoSuchDocument for a document the view cannot see, a removed one or a missing version.
 */
export function wholeText(
  store: Store,
  query: { scope: string; docId: string; maxTier: Tier; version?: string },
): string {
  const { scope, ...rest } = query;
  return store.readSection({ ...rest, scopes: [scope], maxBytes: Number.MAX_SAFE_INTEGER }).text;
}

/** Initializes a new store named name (default home) under parent and returns its path. */
export function newStore(parent: string, name = "home"): string {
  const home = join(parent, name);
  initStore({ home, deviceId: "test-device" });
  return home;
}

/**
 * Asserts fn throws StoreError with the given code and, if supplied, matching details entries; returns the error.
 * Uses an assert.throws validator rather than object matching so failures display the original error.
 */
export function throwsStoreError(fn: () => unknown, code: ErrorCode, details?: ErrorDetails): StoreError {
  let caught: unknown;
  assert.throws(fn, (error: unknown) => {
    caught = error;
    return true;
  });
  if (!(caught instanceof StoreError)) {
    assert.fail(`expected StoreError ${code}, got ${String(caught)}\n${(caught as Error)?.stack ?? ""}`);
  }
  assert.equal(caught.code, code, `expected ${code}, got ${caught.code}: ${caught.message}`);
  for (const [key, value] of Object.entries(details ?? {})) {
    assert.equal(caught.details?.[key], value, `details.${key} of ${caught.code}: ${JSON.stringify(caught.details)}`);
  }
  return caught;
}

/**
 * Tries store.lock's exclusive lock with zero busy wait, returning false immediately if unavailable.
 * On success rolls back immediately to release it. Success means no process currently holds a shared
 * or exclusive lock, without affecting later tests.
 */
export function exclusiveAvailable(home: string): boolean {
  const db = new DatabaseSync(join(home, "store.lock"), { timeout: 0 });
  try {
    db.exec("BEGIN EXCLUSIVE");
    db.exec("ROLLBACK");
    return true;
  } catch (error) {
    if ((error as { errcode?: number }).errcode === 5) return false;
    throw error;
  } finally {
    db.close();
  }
}

/**
 * Writes home/maintenance/<32 hex chars>.req with { pid, createdMs }, sets mtime ageMs milliseconds back,
 * and returns its path. Optional pid tests that request age decisions do not depend on process identity.
 */
export function writeRequest(home: string, ageMs = 0, pid = process.pid): string {
  const path = join(home, "maintenance", `${randomBytes(16).toString("hex")}.req`);
  const at = Date.now() - ageMs;
  writeFileSync(path, JSON.stringify({ pid, createdMs: at }), { mode: 0o600 });
  utimesSync(path, at / 1000, at / 1000);
  return path;
}

/** Sorted .req filenames in home/maintenance/. */
export function requestFiles(home: string): string[] {
  return readdirSync(join(home, "maintenance"))
    .filter((name) => name.endsWith(".req"))
    .sort();
}

/**
 * How a child that killed itself with process.kill(process.pid, "SIGKILL") ends: by that signal on POSIX; on Windows,
 * where the kill ends the process at once with exit code 1 and no signal, by that code.
 */
export const SELF_KILLED =
  process.platform === "win32" ? { code: 1, signal: null } : { code: null, signal: "SIGKILL" as NodeJS.Signals };

/** Waits ms milliseconds asynchronously, leaving child output and local timers responsive. */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Deadline-bounded child; lines holds stdout lines without newlines. */
export type Child = {
  readonly proc: ChildProcess;
  readonly lines: string[];
  /** Resolves at child exit with its code or signal. */
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  /** Whether the child is still running. */
  alive(): boolean;
  /** Returns a line matching match within timeoutMs; fails if the child exits first or the deadline expires. */
  waitForLine(match: (line: string) => boolean, timeoutMs: number): Promise<string>;
  /** Child stderr for failure diagnostics. */
  stderr(): string;
};

/**
 * Runs tests/fixtures/<script> with process.execPath and args.
 * spawn kills with SIGKILL after lifetimeMs (default 30 s). The parent's timer can be delayed by synchronous
 * blocking such as withMaintenance lock waits, but those waits have their own deadlines.
 * t.after kills surviving children and awaits exit. childrenOf(t) also records them so tempDir cleanup
 * kills and awaits them before directory removal, even if they were registered after tempDir.
 */
export function startChild(
  t: TestContext,
  script: string,
  args: readonly string[],
  options: { env?: NodeJS.ProcessEnv; lifetimeMs?: number; stdin?: "ignore" | "pipe" } = {},
): Child {
  const proc = spawn(process.execPath, [join(fixtures, script), ...args], {
    stdio: [options.stdin ?? "ignore", "pipe", "pipe"],
    env: options.env ?? process.env,
    timeout: options.lifetimeMs ?? 30_000,
    killSignal: "SIGKILL",
  });
  const lines: string[] = [];
  let pending = "";
  let errText = "";
  proc.stdout?.setEncoding("utf8");
  proc.stdout?.on("data", (chunk: string) => {
    pending += chunk;
    const parts = pending.split("\n");
    pending = parts.pop() ?? "";
    lines.push(...parts);
  });
  proc.stderr?.setEncoding("utf8");
  proc.stderr?.on("data", (chunk: string) => {
    errText += chunk;
  });
  let done = false;
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    proc.once("exit", (code, signal) => {
      done = true;
      resolve({ code, signal });
    });
  });
  const tracked = childrenOf.get(t) ?? new Set<TrackedChild>();
  childrenOf.set(t, tracked);
  tracked.add({ proc, exited, alive: () => !done });
  t.after(async () => {
    if (!done) proc.kill("SIGKILL");
    await exited;
  });
  return {
    proc,
    lines,
    exited,
    alive: () => !done,
    stderr: () => errText,
    async waitForLine(match, timeoutMs) {
      // Poll every 20 ms with a bounded number of attempts.
      const rounds = Math.ceil(timeoutMs / 20);
      for (let i = 0; i <= rounds; i++) {
        const line = lines.find(match);
        if (line !== undefined) return line;
        if (done) break;
        await sleep(20);
      }
      const line = lines.find(match);
      if (line !== undefined) return line;
      assert.fail(
        `child ${script} did not print the expected line; stdout: ${JSON.stringify(lines)}; stderr: ${errText}`,
      );
    },
  };
}

/**
 * Leave about mib MiB of free pages in the SQLite database at path: fill a scratch table with that much data in one
 * transaction, then drop it. The database's own tables are untouched; used to give compaction something to reclaim.
 */
export function padFreePages(path: string, mib: number): void {
  const db = new DatabaseSync(path, { timeout: 5_000 });
  try {
    db.exec(`CREATE TABLE pad(v BLOB);
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${mib * 256})
      INSERT INTO pad SELECT zeroblob(3900) FROM n;
      DROP TABLE pad;`);
  } finally {
    db.close();
  }
}

/**
 * Write, from SQL alone, the layout and file identities of a store from before agent-whisker's first public format, and
 * return home: recovery/ and quarantine/ beside maintenance/, store.lock version 1, a WAL truth/journal.db version 1
 * whose meta has no journal_id, and a derived/state.db version 2. Only what the layout check and the version gates look
 * at is filled in; no binary fixture and no copy of a real store is involved.
 */
export function writePreV1Store(home: string): string {
  for (const dir of ["maintenance", "recovery", "quarantine", join("truth", "blobs", "tmp"), "derived"]) {
    mkdirSync(join(home, dir), { recursive: true });
  }
  const write = (path: string, sql: string): void => {
    const db = new DatabaseSync(join(home, path));
    try {
      db.exec(sql);
    } finally {
      db.close();
    }
  };
  write(
    "store.lock",
    `PRAGMA journal_mode = DELETE;
     CREATE TABLE lock(id INTEGER PRIMARY KEY) STRICT;
     PRAGMA application_id = 1095586646; PRAGMA user_version = 1;`,
  );
  write(
    join("truth", "journal.db"),
    `PRAGMA journal_mode = WAL;
     CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID, STRICT;
     INSERT INTO meta(key, value) VALUES
       ('device_id', 'old-laptop'), ('writer_id', 'w_AAAAAAAAAAAAAAAAAAAAAA'), ('created_ms', '1790000000000');
     CREATE TABLE clock(id INTEGER PRIMARY KEY CHECK(id = 1), hlc TEXT NOT NULL CHECK(length(hlc) = 16)) STRICT;
     INSERT INTO clock(id, hlc) VALUES (1, '0000000000000000');
     CREATE TABLE generation(id INTEGER PRIMARY KEY CHECK(id = 1), n INTEGER NOT NULL) STRICT;
     INSERT INTO generation(id, n) VALUES (1, 0);
     PRAGMA application_id = 1095586644; PRAGMA user_version = 1;`,
  );
  write(
    join("derived", "state.db"),
    `PRAGMA journal_mode = WAL;
     CREATE TABLE cursor(id INTEGER PRIMARY KEY CHECK(id = 1), local_seq INTEGER NOT NULL,
                         generation INTEGER NOT NULL, reducers TEXT NOT NULL) STRICT;
     PRAGMA application_id = 1095586645; PRAGMA user_version = 2;`,
  );
  return home;
}

/**
 * Write, from SQL alone, a store in format v1, the format before the single-machine one, and return home: today's
 * layout, store.lock version 1, a WAL truth/journal.db version 2 holding format v1's meta rows, clock, writer and
 * generation and one event with its chain columns, and a derived/state.db version 3 whose cursor has applied that event.
 * Only the tables the event needs are written, with made-up values; no binary fixture and no copy of a real store is
 * involved.
 */
export function writeFormatV1Store(home: string): string {
  for (const dir of ["maintenance", join("truth", "blobs", "tmp"), "derived"]) {
    mkdirSync(join(home, dir), { recursive: true });
  }
  const write = (path: string, sql: string): void => {
    const db = new DatabaseSync(join(home, path));
    try {
      db.exec(sql);
    } finally {
      db.close();
    }
  };
  const writer = "w_AAAAAAAAAAAAAAAAAAAAAA";
  write(
    "store.lock",
    `PRAGMA journal_mode = DELETE;
     CREATE TABLE lock(id INTEGER PRIMARY KEY) STRICT;
     PRAGMA application_id = 1095586646; PRAGMA user_version = 1;`,
  );
  write(
    join("truth", "journal.db"),
    `PRAGMA journal_mode = WAL;
     CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID, STRICT;
     INSERT INTO meta(key, value) VALUES ('device_id', 'old-laptop'), ('writer_id', '${writer}'),
       ('created_ms', '1790000000000'), ('journal_id', 'AAAAAAAAAAAAAAAAAAAAAA');
     CREATE TABLE clock(id INTEGER PRIMARY KEY CHECK(id = 1), hlc TEXT NOT NULL) STRICT;
     INSERT INTO clock(id, hlc) VALUES (1, '01a0c1f6e4000000');
     CREATE TABLE writers(writer_id TEXT PRIMARY KEY, device_id TEXT NOT NULL, pubkey BLOB NOT NULL,
       created_ms INTEGER NOT NULL, retired_ms INTEGER) STRICT;
     INSERT INTO writers VALUES ('${writer}', 'old-laptop', zeroblob(32), 1790000000000, NULL);
     CREATE TABLE generation(id INTEGER PRIMARY KEY CHECK(id = 1), n INTEGER NOT NULL) STRICT;
     INSERT INTO generation(id, n) VALUES (1, 0);
     CREATE TABLE journal(local_seq INTEGER PRIMARY KEY, received_ms INTEGER NOT NULL, writer_id TEXT NOT NULL,
       scope TEXT NOT NULL, tier TEXT NOT NULL, class TEXT NOT NULL, seq INTEGER NOT NULL, prev_hash BLOB NOT NULL,
       body_hash BLOB NOT NULL, hash BLOB NOT NULL, hlc TEXT NOT NULL, is_redact INTEGER NOT NULL, body TEXT NOT NULL,
       salt BLOB, stream TEXT, actor TEXT, entry TEXT, kind TEXT, subject TEXT, payload TEXT, evidence TEXT) STRICT;
     INSERT INTO journal VALUES (1, 1790000000000, '${writer}', 'project:p_AAAAAAAAAAAAAAAAAAAAAA', 'open', 'core', 1,
       zeroblob(32), zeroblob(32), zeroblob(32), '01a0c1f6e4000000', 0, 'present', zeroblob(16), 'registry', 'human',
       'cli', 'project.put', 'p_AAAAAAAAAAAAAAAAAAAAAA', '{"name":"made up"}', NULL);
     PRAGMA application_id = 1095586644; PRAGMA user_version = 2;`,
  );
  write(
    join("derived", "state.db"),
    `PRAGMA journal_mode = WAL;
     CREATE TABLE cursor(id INTEGER PRIMARY KEY CHECK(id = 1), local_seq INTEGER NOT NULL, generation INTEGER NOT NULL,
       reducers TEXT NOT NULL, journal_id TEXT NOT NULL) STRICT;
     INSERT INTO cursor VALUES (1, 1, 0, 'replay@3 library@3 registry@3', 'AAAAAAAAAAAAAAAAAAAAAA');
     PRAGMA application_id = 1095586645; PRAGMA user_version = 3;`,
  );
  return home;
}
