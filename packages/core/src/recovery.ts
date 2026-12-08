// Nothing here writes a phase marker: every step checks whether its result is already in place, so repeating an
// interrupted operation, or the next open, finishes it.
import { randomBytes } from "node:crypto";
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { renameOver } from "./atomic-file.ts";
import { lockLayout, withMaintenance } from "./barrier.ts";
import { crashPoint } from "./crashpoints.ts";
import {
  ensurePrivateDir,
  fsyncDir,
  isErrno,
  lstatOrNull,
  openJournalDb,
  requireLayout,
  type StorePaths,
  storePaths,
} from "./db.ts";
import { StoreError } from "./errors.ts";
import { readIdentity, VECTORS_SCHEMA } from "./schema.ts";
import { KERNEL_MAX_DIMS } from "./vector-kernel.ts";

const DERIVED_REMOVING_PREFIX = "derived.removing-";

type ProbeStoreOptions = { home: string };

/**
 * Takes no lock, for callers that cannot wait for one (the pi extension at session start: waiting would block pi's
 * event loop). It does not see truth/, damage or versions, so a store that passes may still fail to open.
 */
export function probeStore(options: ProbeStoreOptions): void {
  const paths = storePaths(checkHome(options));
  requireLayout(paths, lockLayout(paths));
}

export function checkHome(options: unknown): string {
  if (typeof options !== "object" || options === null) {
    throw new StoreError("InvalidEvent", "options must be an object with home");
  }
  const home = (options as { home?: unknown }).home;
  if (typeof home !== "string" || home === "" || home.includes("\u0000")) {
    throw new StoreError("InvalidEvent", "home must be a non-empty path");
  }
  return home;
}

/**
 * keepVectors spares, while derived/ holds no vectors.db, the vectors.db (with its -wal, -shm, -journal) of a
 * directory that a default repair moved aside and died before bringing back: an ordinary open must not lose the
 * vectors that repair, run again, would keep. home is not synced: what is deleted is garbage, and a lost deletion is
 * redone. Needs the barrier's shared or exclusive lock, so any leftover seen was left by a maintainer that died.
 */
export function removeDerivedLeftovers(home: string, options: { keepVectors?: boolean } = {}): string[] {
  let names: string[];
  try {
    names = readdirSync(home);
  } catch (error) {
    if (isErrno(error, "ENOENT")) return [];
    throw error;
  }
  const keepVectors = options.keepVectors === true && lstatOrNull(join(home, "derived", VECTORS_SCHEMA.file)) === null;
  const removed: string[] = [];
  for (const name of names) {
    if (!name.startsWith(DERIVED_REMOVING_PREFIX)) continue;
    const path = join(home, name);
    if (!lstatOrNull(path)?.isDirectory()) continue;
    if (keepVectors && lstatOrNull(join(path, VECTORS_SCHEMA.file))?.isFile() === true) {
      for (const entry of readdirSync(path)) {
        if (!isVectorsFile(entry)) rmSync(join(path, entry), { recursive: true, force: true });
      }
      continue;
    }
    rmSync(path, { recursive: true, force: true });
    removed.push(name);
  }
  return removed;
}

function isVectorsFile(name: string): boolean {
  return name === VECTORS_SCHEMA.file || ["-wal", "-shm", "-journal"].some((end) => name === VECTORS_SCHEMA.file + end);
}

/**
 * Each step first checks whether its result is already in place, so calling this again after a crash at any point
 * reaches the same end without openStore's help.
 * Why rename instead of deleting state.db, -wal and -shm one by one: dying midway can leave a -wal without its
 * database, which a new state.db would pair with, and per SQLite's documentation a mismatched database and log
 * corrupt the database. The fresh random name never collides with one a previous crash left. The vectors come back as
 * their main file alone, log folded in, so no -wal is ever paired with another file.
 * Needs the exclusive lock: a process with state.db open would write into a file no longer in the directory (which is
 * also why openStore does not delete it directly).
 */
function removeDerived(paths: StorePaths, dropVectors = false): void {
  // Step 1.
  const stats = lstatOrNull(paths.derived);
  let aside: string | null = null;
  if (stats?.isDirectory()) {
    aside = join(paths.home, `${DERIVED_REMOVING_PREFIX}${randomBytes(8).toString("hex")}`);
    // On Windows a virus scanner or the search indexer may hold a file in derived/ for an instant: retried there.
    renameOver(paths.derived, aside);
    fsyncDir(paths.home);
  }
  crashPoint("derived.renamed");
  // Step 2.
  if (ensurePrivateDir(paths.derived)) fsyncDir(paths.home);
  crashPoint("derived.recreated");
  if (!dropVectors) rescueVectors(paths, aside);
  // Step 3.
  removeDerivedLeftovers(paths.home);
}

/**
 * The other derived.removing-* directories come from a removal killed after its step 1, whose moved-aside derived/
 * may hold the healthy vectors.db; a retry's step 1 then found no derived/, or moved an empty one aside.
 */
function rescueVectors(paths: StorePaths, aside: string | null): void {
  let names: string[];
  try {
    names = readdirSync(paths.home);
  } catch (error) {
    if (!isErrno(error, "ENOENT")) throw error;
    names = [];
  }
  const others = names
    .filter((name) => name.startsWith(DERIVED_REMOVING_PREFIX))
    .map((name) => join(paths.home, name))
    .filter((path) => path !== aside)
    .flatMap((path) => {
      const stats = lstatOrNull(path);
      return stats?.isDirectory() === true ? [{ path, changedMs: stats.mtimeMs }] : [];
    })
    .sort((a, b) => b.changedMs - a.changedMs)
    .map(({ path }) => path);
  for (const dir of aside === null ? others : [aside, ...others]) {
    if (keepVectors(dir, paths.derived)) return;
  }
}

/**
 * A file that cannot be read, checked or moved stays aside for step 3, since the vectors can always be made again;
 * only a failure to sync derived after the move propagates.
 */
function keepVectors(aside: string, derived: string): boolean {
  const from = join(aside, VECTORS_SCHEMA.file);
  if (lstatOrNull(from)?.isFile() !== true) return false;
  try {
    if (!healthyVectors(from)) return false;
    renameOver(from, join(derived, VECTORS_SCHEMA.file));
  } catch {
    // Deliberately ignored: a vectors.db that cannot be checked or moved goes with the rest of derived/.
    return false;
  }
  fsyncDir(derived);
  return true;
}

/**
 * Healthy means readable by this code as it stands, so neither an older nor a newer version, and with its log folded
 * into the main file. SQLite's errors propagate for the caller to treat as unhealthy.
 */
function healthyVectors(path: string): boolean {
  const db = new DatabaseSync(path);
  try {
    const identity = readIdentity(db);
    if (identity.applicationId !== VECTORS_SCHEMA.applicationId || identity.userVersion !== VECTORS_SCHEMA.userVersion)
      return false;
    const tables = new Set(
      db
        .prepare("SELECT name FROM sqlite_schema WHERE type = 'table'")
        .all()
        .map((row) => String(row.name)),
    );
    if (!VECTORS_SCHEMA.tables.every((table) => tables.has(table))) return false;
    const checked = db.prepare("PRAGMA quick_check").all();
    if (checked.length !== 1 || checked[0]?.quick_check !== "ok") return false;
    const meta = new Map(
      db
        .prepare("SELECT key, value FROM meta")
        .all()
        .map((row) => [String(row.key), String(row.value)]),
    );
    const dims = meta.get("dims");
    if (dims !== undefined && !(/^[1-9][0-9]{0,3}$/.test(dims) && Number(dims) <= KERNEL_MAX_DIMS)) return false;
    // The bytes of one chunk: its signed bytes, padded to a multiple of 16, and its inverse norm.
    const width = dims === undefined || !meta.has("model") ? null : Math.ceil(Number(dims) / 16) * 16 + 4;
    const wrong = db
      .prepare(
        `SELECT count(*) AS n FROM doc_vectors WHERE NOT coalesce(
           (status = 'failed' AND vectors IS NULL)
           OR (status = 'embedded' AND ? IS NOT NULL AND typeof(chunks) = 'integer' AND chunks >= 0
               AND typeof(vectors) = 'blob' AND length(vectors) = chunks * ?), 0)`,
      )
      .get(width, width);
    if (Number(wrong?.n) !== 0) return false;
    const folded = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
    return Number(folded?.busy) === 0;
  } finally {
    db.close();
  }
}

type RebuildDerivedOptions = { home: string; dropVectors?: boolean };

/**
 * Does not check whether state.db, index.db or sessions.db is broken: rebuilding a healthy one costs one replay and
 * full index builds. vectors.db is checked, since only an embedding endpoint makes it again, and slowly. journal.db is
 * opened first so its version gate refuses a journal this code cannot read before derived/ is touched.
 * The calling process must hold no handle on this home, or it waits for its own shared lock until the timeout.
 */
export function rebuildDerived(options: RebuildDerivedOptions): void {
  const home = checkHome(options);
  withMaintenance(home, (ctx) => {
    if (lstatOrNull(ctx.paths.journal)?.isFile() === true) openJournalDb(ctx.paths.journal, { check: false }).close();
    removeDerived(ctx.paths, options.dropVectors === true);
  });
}
