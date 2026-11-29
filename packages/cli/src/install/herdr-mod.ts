// Checks and installs the agent-whisker mod in the Herdr app, shared by install and doctor.
// The read-only check never runs herdr-app check (which writes files); installing validates in a temporary
// directory first, then publishes the files.
import { randomBytes } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  type Stats,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { atomicTempTarget, type Host, writeFileAtomic } from "@agent-whisker/core";
import { errnoText } from "../command.ts";
import { readHead } from "../launcher.ts";
import { ACTION_TIMEOUT_MS, type Answer, ask, HERDR_APP, type Lookup, StepFailure, tempBase } from "./external.ts";

/** Environment variable for the app directory (`herdr-app --help`). */
export const APP_HOME_ENV = "HERDR_APP_HOME";

/** The mod's name: the target is `<app directory>/mods/agent-whisker`. */
export const MOD_NAME = "agent-whisker";

/** The mod's three files. Checks and comparisons follow this order. */
export const MOD_FILES = ["main.js", "mod.json", "status.js"] as const;
type ModFileName = (typeof MOD_FILES)[number];

/**
 * Rename order during an update: status.js, mod.json, **main.js last**. Why: the app reloads whenever any file is
 * saved; once main.js lands it reloads again with all three files new. A half-updated load in between fails and the
 * app keeps running the old version.
 */
const UPDATE_ORDER: readonly ModFileName[] = ["status.js", "mod.json", "main.js"];

/** Marker on main.js's first line identifying a target this step wrote. The app mod's main.js starts with exactly this line. */
const MOD_MARKER = "// agent-whisker mod for the Herdr app";

/** Name prefix of the staging folder for a first install, placed **next to** the app directory. */
const STAGING_PREFIX = ".agent-whisker-mod-";

/** A staging folder's whole name: STAGING_PREFIX and the 16 hex characters moveIntoPlace gives it. */
const STAGING_NAME = new RegExp(`^${STAGING_PREFIX.replaceAll(".", "\\.")}[0-9a-f]{16}$`);

/**
 * The name prefix of the temporary files versions before core's shared writer wrote in the target during an update.
 * Only read, so that what an interrupted update of such a version left is still cleared as install's own; nothing
 * writes it any more.
 */
const EARLIER_TEMP_PREFIX = ".agent-whisker-tmp-";

/** Whether name is a temporary file core's writeFileAtomic wrote for one of MOD_FILES. Pure. */
function writerTemp(name: string): boolean {
  return (MOD_FILES as readonly string[]).includes(atomicTempTarget(name) ?? "");
}

/**
 * Whether name (an entry of the target) is a temporary file an interrupted install left there: writeFileAtomic's for
 * one of MOD_FILES, or any name with EARLIER_TEMP_PREFIX. Pure.
 */
export function modTemp(name: string): boolean {
  return writerTemp(name) || name.startsWith(EARLIER_TEMP_PREFIX);
}

/** Name prefix of the temporary folder for herdr-app check (under tempBase's folder), followed by mkdtemp's random suffix. */
const CHECK_PREFIX = "agent-whisker-mod-check-";

/** Maximum size of a source file: 1 MiB (the app's readTextFile reads only 1 MiB too; the three files are far smaller, and anything much larger is not this mod). */
const MOD_FILE_MAX = 1024 * 1024;

/** Maximum bytes read for main.js's first line: the marker is only 36 bytes. */
const FIRST_LINE_MAX = 4096;

/** Maximum characters of herdr-app check output included in a message. */
const OUTPUT_EXCERPT_MAX = 200;

// ---------------------------------------------------------------------------
// Test hooks
// ---------------------------------------------------------------------------

/**
 * A file-system operation in the action: create a folder, write a file, rename (from is the old path, path the new),
 * delete. Paths are absolute. Only for Host.onFileOperation.
 */
export type ModOperation = { op: "mkdir" | "write" | "rename" | "remove"; path: string; from?: string };

/** Records an operation by handing it to the hook. */
function did(host: Host, op: ModOperation["op"], path: string, from?: string): void {
  host.onFileOperation?.(from === undefined ? { op, path } : { op, path, from });
}

// ---------------------------------------------------------------------------
// App directory, source and target
// ---------------------------------------------------------------------------

/**
 * The app directory:
 * - HERDR_APP_HOME unset or empty: `<home>/.config/herdr-app`, fromEnv false;
 * - absolute: that path (resolve drops a trailing `/`, `..` and the like), fromEnv true;
 * - relative: { relative: original value }, which the caller refuses (the same rule as AGENT_WHISKER_HOME: never
 *   silently switch to the default or resolve against the working directory).
 * fallback is always the default directory, used in messages. Pure computation, touches no files.
 */
export function appHomeOf(
  env: Readonly<Record<string, string | undefined>>,
  homeDir: string,
): { path: string; fromEnv: boolean; fallback: string } | { relative: string; fallback: string } {
  const fallback = join(homeDir, ".config", "herdr-app");
  const value = env[APP_HOME_ENV];
  if (value === undefined || value === "") return { path: fallback, fromEnv: false, fallback };
  if (!isAbsolute(value)) return { relative: value, fallback };
  return { path: resolve(value), fromEnv: true, fallback };
}

/** Message naming the directory used and where it came from (an app opened from the Dock does not see the shell's environment variables, so a person must be able to tell whether both sides mean the same directory). */
export function appHomeText(home: { path: string; fromEnv: boolean }): string {
  return `the Herdr app's folder is ${home.path} (${home.fromEnv ? `from ${APP_HOME_ENV}` : `the default; ${APP_HOME_ENV} is unset or empty`})`;
}

/** The three source files as bytes in memory (all later comparing, checking and installing use this copy). */
type ModFiles = ReadonlyMap<ModFileName, Buffer>;

/**
 * Reads the three files from the source directory once each. Each must be a regular file (symlinks followed) of at
 * most 1 MiB. Returns { files }, or { why }: which one could not be read and why (this checkout has no mod files).
 * Does not throw. Read-only.
 */
function readModSource(dir: string): { files: ModFiles } | { why: string } {
  const files = new Map<ModFileName, Buffer>();
  for (const name of MOD_FILES) {
    const path = join(dir, name);
    try {
      const stats = statSync(path);
      if (!stats.isFile()) return { why: `${path} is not a file` };
      if (stats.size > MOD_FILE_MAX) return { why: `${path} is larger than 1 MiB` };
      files.set(name, readFileSync(path));
    } catch (error) {
      return { why: `${path} cannot be read (${errnoText(error)})` };
    }
  }
  return { files };
}

/**
 * What the target `<app directory>/mods/agent-whisker` currently is:
 * - absent: does not exist (not installed).
 * - foreign: exists but was not written by this step: a symlink (not followed), not a folder, no main.js (regular
 *   file) inside, or main.js's first line is not MOD_MARKER. why is an English sentence. install never deletes or
 *   overwrites it for the user.
 * - current: written by this step, all three files present and byte-identical to files. Extra files in the folder are
 *   ignored (herdr-app check writes two there).
 * - stale: written by this step; differing lists those missing or different (in MOD_FILES order).
 * Read-only; each file is read up to its source size plus 1 byte (more means it must differ). Unreadable files count
 * as different. Throws lstat's rare errors (except ENOENT).
 */
type TargetState =
  | { kind: "absent" }
  | { kind: "foreign"; why: string }
  | { kind: "current" }
  | { kind: "stale"; differing: ModFileName[] };

export function inspectTarget(target: string, files: ModFiles): TargetState {
  const stats = lstatSync(target, { throwIfNoEntry: false });
  if (stats === undefined) return { kind: "absent" };
  if (stats.isSymbolicLink()) return { kind: "foreign", why: "it is a symbolic link" };
  if (!stats.isDirectory()) return { kind: "foreign", why: "it is not a folder" };
  const main = join(target, "main.js");
  const mainStats = lstatSync(main, { throwIfNoEntry: false });
  if (mainStats === undefined || !mainStats.isFile()) return { kind: "foreign", why: "it has no main.js" };
  if (firstLine(main) !== MOD_MARKER) {
    return { kind: "foreign", why: `its main.js does not start with the line ${MOD_MARKER}` };
  }
  const differing = MOD_FILES.filter((name) => {
    const wanted = files.get(name) ?? Buffer.alloc(0);
    const path = join(target, name);
    const fileStats = lstatSync(path, { throwIfNoEntry: false });
    if (fileStats === undefined || !fileStats.isFile()) return true;
    const got = readPrefix(path, wanted.length + 1);
    return got === null || !got.equals(wanted);
  });
  return differing.length === 0 ? { kind: "current" } : { kind: "stale", differing };
}

/**
 * The mod as install and doctor see it (inspectMod's result), in decision order:
 * - no-app: herdr-app not found in the login shell (no app).
 * - unknown: cannot tell whether herdr-app exists (why names the command). Unknown does not count as absent.
 * - relative: HERDR_APP_HOME is relative (value is the original, fallback the default directory).
 * - no-home: the app directory does not exist (notFolder false) or is not a folder (true): the app has never been
 *   opened, and it creates the directory itself.
 * - no-source: the three source files cannot be read (why).
 * - target: all good; state is the target's state and files the in-memory copy.
 * Kinds with a home carry it (the app directory and its origin), and messages always name it. Read-only.
 */
type ModInspection =
  | { kind: "no-app" }
  | { kind: "unknown"; why: string }
  | { kind: "relative"; value: string; fallback: string }
  | { kind: "no-home"; home: { path: string; fromEnv: boolean }; notFolder: boolean }
  | { kind: "no-source"; home: { path: string; fromEnv: boolean }; why: string }
  | { kind: "target"; home: { path: string; fromEnv: boolean }; target: string; files: ModFiles; state: TargetState };

/**
 * Runs the herdr-mod decisions in order: whether the app exists (app is the herdr-app lookup result, looked up once
 * per install or doctor by the caller) → the app directory (env and homeDir are the host's) → whether it exists and
 * is a folder → the source (sourceDir) → the target. See ModInspection.
 * Runs no external commands; only reads files. Throws inspectTarget's rare errors.
 */
export function inspectMod(
  app: Lookup,
  env: Readonly<Record<string, string | undefined>>,
  homeDir: string,
  sourceDir: string,
): ModInspection {
  if (app.kind === "missing") return { kind: "no-app" };
  if (app.kind === "unknown") return { kind: "unknown", why: app.why };
  const where = appHomeOf(env, homeDir);
  if ("relative" in where) return { kind: "relative", value: where.relative, fallback: where.fallback };
  const home = { path: where.path, fromEnv: where.fromEnv };
  const homeStats = statOrNull(where.path);
  if (homeStats === null || !homeStats.isDirectory()) return { kind: "no-home", home, notFolder: homeStats !== null };
  const source = readModSource(sourceDir);
  if ("why" in source) return { kind: "no-source", home, why: source.why };
  const target = join(where.path, "mods", MOD_NAME);
  return { kind: "target", home, target, files: source.files, state: inspectTarget(target, source.files) };
}

// ---------------------------------------------------------------------------
// Action
// ---------------------------------------------------------------------------

/**
 * The herdr-mod action. Refusals come from the check; the caller calls this only when inspectMod returns target with
 * state absent or stale. Parameters: host (runs herdr-app check, reads TMPDIR); appHome is the app directory (an
 * existing folder); target is `<appHome>/mods/agent-whisker`; files are the bytes read during the check; update is true
 * for an update (the target was written by this step before) and false for a first install (no target).
 *
 * 1. Clear leftovers from an interrupted earlier run: folders next to appHome named `.agent-whisker-mod-<16 hex>` that
 *    hold nothing but regular files of MOD_FILES and their writeFileAtomic temporary files (what a staging folder
 *    holds), and during an update, the temporary files (modTemp) in the target. Only these are deleted; symlinks are neither
 *    followed nor deleted, and a folder of that name holding anything else is left.
 * 2. mkdtemp a folder (0700) under tempBase's folder (an absolute TMPDIR, else /tmp), write the three files, and run
 *    `herdr-app check <it>` with a 60-second deadline. The folder is deleted either way.
 * 3. Not passed (non-zero exit, timeout, failed to start): throw StepFailure with the first 200 characters of output;
 *    not one byte of the app directory has changed (step 1 removed only our own leftovers).
 * 4. First install: create `.agent-whisker-mod-<16 hex characters>` (0755) in appHome's parent directory (same volume as
 *    appHome, invisible to the app), write the three files into it as new files (0644, narrowed by the umask) through
 *    core's writeFileAtomic, which syncs them, create `mods/` if absent, then **rename once** to target. A write or
 *    rename failure deletes the staged folder and throws StepFailure.
 * 5. Update: in UPDATE_ORDER, write each file over its place in target through writeFileAtomic (0644, narrowed by the
 *    umask). On a failure, throw StepFailure (its temporary file is gone; files already in place stay; the next check
 *    detects them by bytes).
 * Returns the commands actually run: `[["herdr-app", "check", <temporary folder>]]`. StepFailure carries them too.
 * Other file-system errors (appHome's parent unreadable, temporary directory unwritable) propagate unchanged and
 * runStep records failed.
 * Side effects: those above; it changes the user's environment and is called only after
 * `install --apply herdr-mod` (or all).
 */
export function installMod(host: Host, appHome: string, target: string, files: ModFiles, update: boolean): string[][] {
  removeLeftovers(host, appHome, target, update);
  const ran: string[][] = [];
  checkWithApp(host, files, ran);
  if (update) updateInPlace(host, target, files, ran);
  else moveIntoPlace(host, appHome, target, files, ran);
  return ran;
}

/** Action step 1: clears staging folders and temporary files left by an earlier run (see installMod). */
function removeLeftovers(host: Host, appHome: string, target: string, update: boolean): void {
  const beside = dirname(appHome);
  for (const entry of readdirSync(beside, { withFileTypes: true })) {
    if (!STAGING_NAME.test(entry.name) || !entry.isDirectory()) continue;
    const path = join(beside, entry.name);
    const inside = readdirSync(path, { withFileTypes: true });
    const staged = (name: string) => (MOD_FILES as readonly string[]).includes(name) || writerTemp(name);
    if (!inside.every((file) => file.isFile() && staged(file.name))) continue;
    rmSync(path, { recursive: true, force: true });
    did(host, "remove", path);
  }
  if (!update) return;
  for (const entry of readdirSync(target, { withFileTypes: true })) {
    if (modTemp(entry.name) && entry.isFile()) {
      const path = join(target, entry.name);
      rmSync(path, { force: true });
      did(host, "remove", path);
    }
  }
}

/**
 * Action steps 2 and 3: has herdr-app check the three files' bytes in a temporary folder (see installMod). Why a
 * temporary directory: herdr-app check writes files into the folder it checks, which must not be the repository, and
 * the app must not see the mod before it passes; the folder is not under the app's mods/ because the app would treat
 * it as a new mod. ran records the command before it runs, so commands include it on failure too.
 */
function checkWithApp(host: Host, files: ModFiles, ran: string[][]): void {
  const dir = mkdtempSync(join(tempBase(host), CHECK_PREFIX));
  did(host, "mkdir", dir);
  const argv = [HERDR_APP, "check", dir];
  let answer: Answer;
  try {
    for (const name of MOD_FILES) writeModFile(host, join(dir, name), files.get(name), 0o600);
    ran.push(argv);
    // herdr-app check has the deadline of every action command: 60 seconds.
    answer = ask(host, argv, ACTION_TIMEOUT_MS);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    did(host, "remove", dir);
  }
  if (answer.kind === "silent") throw new StepFailure(`${answer.why}; nothing was installed`, ran);
  if (answer.code !== 0) {
    throw new StepFailure(
      `herdr-app check did not accept the mod (exit ${answer.code}): ${excerpt(answer)}; nothing was installed`,
      ran,
    );
  }
}

/**
 * Action step 4, first install (see installMod). Why stage everything and rename it whole: the first time the app
 * sees a folder it decides from mod.json whether to dock it and never reconsiders; if the folder appeared before
 * mod.json, the app might already have docked it into the user's layout at the default position. After a single
 * rename, all three files are present the moment the app sees it. Staging lives in appHome's parent directory: on the
 * same volume as the target (so the rename is atomic) yet invisible to the app.
 */
function moveIntoPlace(host: Host, appHome: string, target: string, files: ModFiles, ran: string[][]): void {
  const staging = join(dirname(appHome), `${STAGING_PREFIX}${randomBytes(8).toString("hex")}`);
  mkdirSync(staging, { mode: 0o755 });
  did(host, "mkdir", staging);
  try {
    for (const name of MOD_FILES) {
      const path = join(staging, name);
      writeFileAtomic(path, files.get(name) ?? Buffer.alloc(0), { mode: 0o644, umask: true, place: "new" });
      did(host, "write", path);
    }
    const mods = join(appHome, "mods");
    if (statOrNull(mods) === null) {
      mkdirSync(mods, { mode: 0o755 });
      did(host, "mkdir", mods);
    }
    renameSync(staging, target);
    did(host, "rename", target, staging);
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    did(host, "remove", staging);
    throw new StepFailure(`could not move the mod into ${target}: ${errnoText(error)}; nothing was installed`, ran);
  }
}

/**
 * Action step 5, update (see installMod and UPDATE_ORDER). Each file's operations are recorded as before core's writer
 * took them: the write of its temporary file once that is whole, then the rename that put it in place.
 */
function updateInPlace(host: Host, target: string, files: ModFiles, ran: string[][]): void {
  for (const name of UPDATE_ORDER) {
    const path = join(target, name);
    let temp = "";
    try {
      writeFileAtomic(path, files.get(name) ?? Buffer.alloc(0), {
        mode: 0o644,
        umask: true,
        beforePlace: (written) => {
          temp = written;
          did(host, "write", written);
        },
      });
    } catch (error) {
      throw new StepFailure(`could not put ${name} back into ${target}: ${errnoText(error)}`, ran);
    }
    did(host, "rename", path, temp);
  }
}

/** Writes one file of the check folder: wx (never overwrites an existing file), mode further reduced by umask. bytes is the source copy (always present: readModSource read all three). */
function writeModFile(host: Host, path: string, bytes: Buffer | undefined, mode: number): void {
  writeFileSync(path, bytes ?? Buffer.alloc(0), { flag: "wx", mode });
  did(host, "write", path);
}

/** The first 200 characters of herdr-app check output: stderr first (the error itself), then stdout (`check failed: <path>`); whitespace runs collapse to one space. */
function excerpt(answer: { stdout: string; stderr: string }): string {
  const text = `${answer.stderr} ${answer.stdout}`.replace(/\s+/g, " ").trim();
  return text === "" ? "no output" : text.slice(0, OUTPUT_EXCERPT_MAX);
}

/** At most max bytes from the start of a file (readHead); null when unreadable (absent, no permission, a folder). */
function readPrefix(path: string, max: number): Buffer | null {
  try {
    return readHead(path, max);
  } catch {
    return null;
  }
}

/** main.js's first line (trailing `\r` removed); null when unreadable. */
function firstLine(path: string): string | null {
  const head = readPrefix(path, FIRST_LINE_MAX);
  if (head === null) return null;
  const text = head.toString("utf8");
  const end = text.indexOf("\n");
  return (end === -1 ? text : text.slice(0, end)).replace(/\r$/, "");
}

/** stat (following symlinks); null when absent, other errors propagate unchanged. */
function statOrNull(path: string): Stats | null {
  return statSync(path, { throwIfNoEntry: false }) ?? null;
}
