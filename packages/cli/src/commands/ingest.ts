// Expands command-line paths and ingests the files one by one, counting failures, files skipped by extension and
// excluded directories passed over. Directory walks never follow symlinks and never enter a directory holding
// .agent-whisker-exclude (core's holdsExcludeMarker); an argument at or below such a directory fails alone (core's
// checkNotExcluded, which store.ingestFile repeats for every file). --title and --doc, which apply to a single file,
// cannot be used with several paths or a directory. Where a file is recorded, and which document it belongs to, core
// decides from its real path. --dry-run walks the same way and reports what would be ingested and what is skipped and
// why, without opening the store.

import { type Dirent, lstatSync, readdirSync, realpathSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import {
  checkNotExcluded,
  type DocKind,
  holdsExcludeMarker,
  INGEST_EXTENSIONS,
  type IngestStatus,
  isErrno,
  type ResolvedProject,
  type Store,
  StoreError,
  type Tier,
} from "@agent-whisker/core";
import {
  CliError,
  type Command,
  type CommandContext,
  describeError,
  displayField,
  EXIT,
  errorLine,
  parseCommandArgs,
  UsageError,
  writeResult,
} from "../command.ts";
import { VIEW_MAX_TIER, withStore } from "../store-access.ts";
import { docKindOption } from "./catalog.ts";

/** The most files one call ingests: 10 000. */
const INGEST_MAX_FILES = 10_000;

/** The deepest a directory argument is walked: 32 levels. The given directory is level 0. */
const INGEST_MAX_DEPTH = 32;

/** The most directory entries (files, directories and anything else) examined while expanding: 500 000. */
const INGEST_MAX_ENTRIES = 500_000;

/** Tiers, lowest to highest. */
const TIERS = ["open", "personal", "sensitive"] as const satisfies readonly Tier[];

/** These error codes fail only the file at hand; any other StoreError stops the ingest. */
const FILE_LEVEL_CODES: ReadonlySet<string> = new Set([
  "Excluded",
  "InvalidEvent",
  "UnsupportedFormat",
  "NotUtf8",
  "NotAvailable",
  "ConvertFailed",
  "NoTextLayer",
]);

const OPTIONS = {
  scope: { type: "string" },
  tier: { type: "string" },
  kind: { type: "string" },
  title: { type: "string" },
  doc: { type: "string" },
  "dry-run": { type: "boolean" },
} as const;

/** The `ingest` entry in the command table. */
export const ingestCommand: Command = {
  name: "ingest",
  summary: "Add Markdown, text, PDF and docx files, or the ones under directories, to the library",
  usage:
    "agent-whisker ingest <path>… [--scope project|user] [--tier <open|personal|sensitive>] [--kind <note|paper|web|skill>] [--title <title>] [--doc <doc-id>] [--dry-run]",
  needsStore: true,
  checksIntegrity: true,
  run(ctx) {
    const { values, positionals } = parseCommandArgs(ctx.args, OPTIONS, { min: 1, max: Infinity });
    const scope = values.scope;
    if (scope !== undefined && scope !== "project" && scope !== "user") {
      throw new UsageError("--scope must be project or user");
    }
    const tier = TIERS.find((candidate) => candidate === (values.tier ?? "open"));
    if (tier === undefined) throw new UsageError(`--tier must be one of ${TIERS.join(", ")}`);
    const docKind = docKindOption(values.kind);
    const single = values.title !== undefined ? "--title" : values.doc !== undefined ? "--doc" : null;
    if (single !== null && positionals.length > 1) throw new UsageError(`${single} can only be used with one file`);
    const settings: Settings = { scope, tier, docKind, title: values.title, docId: values.doc };
    const expand = () => {
      const expanded = expandPaths(ctx.cwd, positionals);
      if (single !== null && expanded.targets.filter((target) => target.error === undefined).length > 1) {
        throw new UsageError(`${single} can only be used with one file, and the directory holds several`);
      }
      return expanded;
    };
    if (values["dry-run"]) return dryRun(ctx, expand());
    return withStore(ctx, (store) => {
      const { targets, skipped } = expand();
      return ingestAll(ctx, store, targets, skipped, settings);
    });
  },
};

/** The options after validation. */
type Settings = {
  scope: "project" | "user" | undefined;
  tier: Tier;
  docKind: DocKind | undefined;
  title: string | undefined;
  docId: string | undefined;
};

/** One expanded item: a file to ingest (absolute path), or a path already known to have failed. */
type Target = { path: string; error?: unknown };

/**
 * An entry a directory walk passed over, and why: `hidden` (its name starts with `.`), `nodeModules`, `symlink`,
 * `excluded` (a directory holding .agent-whisker-exclude, not entered), `extension` (a regular file of an extension
 * ingest does not read; extension is lowercase, empty for none) or `notAFile` (neither a regular file nor a directory).
 */
type Skip =
  | { path: string; reason: "hidden" | "nodeModules" | "symlink" | "excluded" | "notAFile" }
  | { path: string; reason: "extension"; extension: string };

/** The walk's running totals: files collected, directory entries examined. */
type Budget = { files: number; entries: number };

/** One item of --json output; source is the document's label. */
type FileReport =
  | {
      path: string;
      status: IngestStatus;
      docId: string;
      version: string;
      scope: string;
      source: string;
    }
  | { path: string; status: "failed"; error: { code: string; message: string } }
  | { path: string; status: "skipped" };

/**
 * Expands the arguments into files to ingest. Returns those files (in ingest order) and the entries the walks passed
 * over (in walk order). When an argument itself fails (missing:
 * NotFound; a symlink: Symlink; a directory holding .agent-whisker-exclude, or a file or directory below one: core's
 * StoreError Excluded, or the file-system error that kept the marker from being checked), it is added as an item
 * carrying the error and the other arguments proceed.
 * Throws CliError TooManyFiles (more than 10 000 files or more than 500 000 directory entries) or TooDeep (directories
 * deeper than 32 levels); nothing has been ingested at that point.
 * Reads the file system only (lstat, realpath, readdir) and follows no symlink, neither an argument nor one inside a
 * directory; the exclusion check resolves an argument's real path to look for the marker above it.
 */
function expandPaths(cwd: string, args: readonly string[]): { targets: Target[]; skipped: Skip[] } {
  const targets: Target[] = [];
  const skipped: Skip[] = [];
  const seen = new Set<string>();
  const budget: Budget = { files: 0, entries: 0 };
  const take = (path: string) => {
    if (seen.has(path)) return;
    seen.add(path);
    budget.files += 1;
    if (budget.files > INGEST_MAX_FILES) throw tooManyFiles();
    targets.push({ path });
  };
  for (const arg of args) {
    const path = resolve(cwd, arg);
    // lstat only declines to follow the last component: symlinks in parent directories still resolve. For a
    // non-symlink it returns the same as stat.
    let stats: ReturnType<typeof lstatSync>;
    try {
      stats = lstatSync(path);
    } catch (error) {
      const missing = isErrno(error, "ENOENT") || isErrno(error, "ENOTDIR");
      targets.push({ path, error: missing ? new CliError("NotFound", "no such file or directory") : error });
      continue;
    }
    if (stats.isSymbolicLink()) {
      targets.push({ path, error: symlinkRefused() });
      continue;
    }
    try {
      checkNotExcluded(path);
    } catch (error) {
      targets.push({ path, error });
      continue;
    }
    const isDirectory = stats.isDirectory();
    if (!isDirectory) {
      take(path);
      continue;
    }
    const found: string[] = [];
    walk(path, path, 0, found, skipped, budget);
    found.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
    for (const file of found) take(file);
  }
  return { targets, skipped };
}

/**
 * Recursively collects files to ingest under dir into found: regular files whose extension core's extractor table
 * claims (INGEST_EXTENSIONS); every other entry goes to skipped with its reason. A subdirectory holding
 * .agent-whisker-exclude is not entered (its entries are not even listed).
 * depth is dir's level below top (top is level 0; the caller has already checked that top is not excluded).
 * Stops early, throwing TooManyFiles, once found plus the files already collected exceed 10 000, so a large tree need
 * not be walked in full first.
 */
function walk(top: string, dir: string, depth: number, found: string[], skipped: Skip[], budget: Budget): void {
  if (depth > INGEST_MAX_DEPTH) {
    throw new CliError("TooDeep", `${dir} is more than ${INGEST_MAX_DEPTH} directories below ${top}`);
  }
  const entries: Dirent[] = readdirSync(dir, { withFileTypes: true });
  budget.entries += entries.length;
  if (budget.entries > INGEST_MAX_ENTRIES) {
    throw new CliError("TooManyFiles", `more than ${INGEST_MAX_ENTRIES} directory entries under ${top}`);
  }
  for (const entry of entries) {
    const path = `${dir}${sep}${entry.name}`;
    if (entry.name.startsWith(".")) skipped.push({ path, reason: "hidden" });
    else if (entry.name === "node_modules") skipped.push({ path, reason: "nodeModules" });
    else if (entry.isSymbolicLink()) skipped.push({ path, reason: "symlink" });
    else if (entry.isDirectory()) {
      if (holdsExcludeMarker(path)) skipped.push({ path, reason: "excluded" });
      else walk(top, path, depth + 1, found, skipped, budget);
    } else if (!entry.isFile()) skipped.push({ path, reason: "notAFile" });
    else {
      const extension = extensionOf(entry.name);
      if (INGEST_EXTENSIONS.includes(extension)) {
        found.push(path);
        if (budget.files + found.length > INGEST_MAX_FILES) throw tooManyFiles();
      } else skipped.push({ path, reason: "extension", extension });
    }
  }
}

/**
 * A file name's extension in lowercase (ASCII folding only, like core's extractorFor): from the last `.`, or an empty
 * string when that `.` is the first character or there is none. Names reaching here never start with `.` (those are
 * excluded), so an empty string means "no extension".
 */
function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot).replace(/[A-Z]/g, (c) => c.toLowerCase()) : "";
}

/**
 * The error for an argument that is itself a symlink. The link target is not read: a relative target in the message
 * would obscure which file is meant; the person can resolve it (e.g. with realpath) and pass that path to ingest.
 */
function symlinkRefused(): CliError {
  return new CliError(
    "Symlink",
    "it is a symbolic link, and ingest does not follow symbolic links; give the path it points to instead",
  );
}

function tooManyFiles(): CliError {
  return new CliError("TooManyFiles", `more than ${INGEST_MAX_FILES} files to ingest at once; ingest fewer at a time`);
}

/**
 * What skipped adds up to, as ingest reports it: files of each skipped extension, sorted by extension, and the
 * excluded directories not entered. Pure.
 */
function skipCounts(skipped: readonly Skip[]): { byExtension: [string, number][]; excluded: number } {
  const counts = new Map<string, number>();
  let excluded = 0;
  for (const skip of skipped) {
    if (skip.reason === "extension") counts.set(skip.extension, (counts.get(skip.extension) ?? 0) + 1);
    else if (skip.reason === "excluded") excluded += 1;
  }
  const byExtension = [...counts].sort(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  return { byExtension, excluded };
}

/**
 * `ingest --dry-run`: what the walk found, without opening the store or reading a file. --json gives `{ dryRun: true,
 * files, skipped, skippedByExtension, excludedDirectories }`: files are `{ path, status: "ready", bytes }`, or an
 * argument that fails alone as ingest reports it (`{ path, status: "failed", error }`); skipped is every entry the
 * walk passed over with its reason (Skip). Text lists one line per file, then the counts on stderr. Exit 1 when an
 * argument failed, else 0.
 */
function dryRun(ctx: CommandContext, { targets, skipped }: { targets: Target[]; skipped: Skip[] }): number {
  const files = targets.map((target) =>
    target.error === undefined
      ? { path: target.path, status: "ready" as const, bytes: lstatSync(target.path).size }
      : { path: target.path, status: "failed" as const, error: describeError(target.error) },
  );
  const { byExtension, excluded } = skipCounts(skipped);
  const failed = files.filter((file) => file.status === "failed").length;
  if (ctx.json) {
    writeResult(
      ctx,
      {
        dryRun: true,
        files,
        skipped: skipped.map((skip) => ({ path: skip.path, reason: skip.reason })),
        skippedByExtension: Object.fromEntries(byExtension),
        excludedDirectories: excluded,
      },
      [],
    );
  } else {
    for (const target of targets) {
      if (target.error === undefined) ctx.host.out(`ready ${displayField(target.path)}\n`);
      else ctx.host.err(errorLine(target.error, target.path));
    }
    ctx.host.err(`ingest --dry-run: ${files.length - failed} ready, ${skipped.length} skipped, ${failed} failed\n`);
  }
  return failed > 0 ? EXIT.failure : EXIT.ok;
}

/** Ingests and prints each file, then writes the skipped counts and the totals; returns the exit code. */
function ingestAll(
  ctx: CommandContext,
  store: Store,
  targets: readonly Target[],
  skipped: readonly Skip[],
  settings: Settings,
): number {
  const projects = new Map<string, ResolvedProject | null>();
  const projectOf = (dir: string): ResolvedProject | null => {
    let project = projects.get(dir);
    if (project === undefined) {
      project = store.resolveProject({ cwd: dir, maxTier: VIEW_MAX_TIER });
      projects.set(dir, project);
    }
    return project;
  };
  const reports: FileReport[] = [];
  let failed = false;
  for (const [index, target] of targets.entries()) {
    try {
      if (target.error !== undefined) throw target.error;
      const real = realpathSync(target.path);
      const project = projectOf(dirname(real));
      let scope = "user";
      if (settings.scope === "project" || (settings.scope === undefined && project !== null)) {
        if (project === null) {
          throw new CliError("NoProject", "the file is in no registered project (run: agent-whisker project add)");
        }
        scope = project.scope;
      }
      const result = store.ingestFile(
        {
          scope,
          tier: settings.tier,
          path: real,
          ...(settings.docKind === undefined ? {} : { docKind: settings.docKind }),
          ...(settings.title === undefined ? {} : { title: settings.title }),
          ...(settings.docId === undefined ? {} : { docId: settings.docId }),
          actor: "human",
          entry: "cli",
        },
        ctx.host,
      );
      const { status, docId, version, label: source } = result;
      reports.push({ path: target.path, status, docId, version, scope, source });
      if (!ctx.json) ctx.host.out(`${status} ${docId} ${displayField(source)}\n`);
      if (result.removed) {
        // Ingest never restores a removed document; document restore does, from the scope the file went to.
        const how = scope === "user" ? "with" : "from inside the project with";
        const flag = scope === "user" ? "user" : "project";
        ctx.host.err(
          `note: document ${docId} is removed; restore it ${how}: agent-whisker document restore ${docId} --scope ${flag}\n`,
        );
      }
    } catch (error) {
      failed = true;
      ctx.host.err(errorLine(error, target.path));
      reports.push({ path: target.path, status: "failed", error: describeError(error) });
      if (error instanceof StoreError && !FILE_LEVEL_CODES.has(error.code)) {
        const rest = targets.slice(index + 1);
        if (rest.length > 0) ctx.host.err(`error: ${error.code}: ${rest.length} remaining files were not ingested\n`);
        for (const skipped of rest) reports.push({ path: skipped.path, status: "skipped" });
        break;
      }
    }
  }
  const { byExtension, excluded } = skipCounts(skipped);
  if (byExtension.length > 0) {
    const counts = byExtension.map(([extension, n]) => `${extension === "" ? "(none)" : extension} ${n}`);
    ctx.host.err(`ingest: skipped by extension: ${displayField(counts.join(", "))}\n`);
  }
  if (excluded > 0) ctx.host.err(`ingest: excluded directories skipped: ${excluded}\n`);
  const count = (status: FileReport["status"]) => reports.filter((report) => report.status === status).length;
  ctx.host.err(
    `ingest: ${count("added")} added, ${count("moved")} moved, ${count("updated")} updated, ${count("unchanged")} unchanged, ${count("failed")} failed\n`,
  );
  if (ctx.json) {
    writeResult(
      ctx,
      { files: reports, skippedByExtension: Object.fromEntries(byExtension), excludedDirectories: excluded },
      [],
    );
  }
  return failed ? EXIT.failure : EXIT.ok;
}
