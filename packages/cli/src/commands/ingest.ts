// Expands command-line paths and ingests the files one by one, counting failures, files skipped by extension and
// excluded directories passed over. Directory walks never follow symlinks and never enter a directory holding
// .agent-whisker-exclude (core's holdsExcludeMarker); an argument at or below such a directory fails alone (core's
// checkNotExcluded, which store.ingestFile repeats for every file). --title and --doc, which apply to a single file,
// cannot be used with several paths or a directory. Where a file is recorded, and which document it belongs to, core
// decides from its real path.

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
} as const;

/** The `ingest` entry in the command table. */
export const ingestCommand: Command = {
  name: "ingest",
  summary: "Add Markdown, text, PDF and docx files, or the ones under directories, to the library",
  usage:
    "agent-whisker ingest <path>… [--scope project|user] [--tier <open|personal|sensitive>] [--kind <note|paper|web|skill>] [--title <title>] [--doc <doc-id>]",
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
    return withStore(ctx, (store) => {
      const { targets, skipped, excluded } = expandPaths(ctx.cwd, positionals);
      if (single !== null && targets.filter((target) => target.error === undefined).length > 1) {
        throw new UsageError(`${single} can only be used with one file, and the directory holds several`);
      }
      return ingestAll(ctx, store, targets, skipped, excluded, settings);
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

/** Files skipped during directory expansion: extension (lowercase, empty string for none) → count. */
type Skipped = Map<string, number>;

/** The walk's running totals: files collected, directory entries examined, excluded directories not entered. */
type Budget = { files: number; entries: number; excluded: number };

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
 * Expands the arguments into files to ingest. Returns those files (in ingest order), the counts of files skipped in
 * directories, and how many excluded directories the walks did not enter. When an argument itself fails (missing:
 * NotFound; a symlink: Symlink; a directory holding .agent-whisker-exclude, or a file or directory below one: core's
 * StoreError Excluded, or the file-system error that kept the marker from being checked), it is added as an item
 * carrying the error and the other arguments proceed.
 * Throws CliError TooManyFiles (more than 10 000 files or more than 500 000 directory entries) or TooDeep (directories
 * deeper than 32 levels); nothing has been ingested at that point.
 * Reads the file system only (lstat, realpath, readdir) and follows no symlink, neither an argument nor one inside a
 * directory; the exclusion check resolves an argument's real path to look for the marker above it.
 */
function expandPaths(cwd: string, args: readonly string[]): { targets: Target[]; skipped: Skipped; excluded: number } {
  const targets: Target[] = [];
  const skipped: Skipped = new Map();
  const seen = new Set<string>();
  const budget: Budget = { files: 0, entries: 0, excluded: 0 };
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
  return { targets, skipped, excluded: budget.excluded };
}

/**
 * Recursively collects files to ingest under dir into found: regular files whose extension core's extractor table
 * claims (INGEST_EXTENSIONS); regular files with other extensions are counted in skipped by extension. A subdirectory
 * holding .agent-whisker-exclude is not entered (its entries are not even listed) and counts once in budget.excluded.
 * depth is dir's level below top (top is level 0; the caller has already checked that top is not excluded).
 * Stops early, throwing TooManyFiles, once found plus the files already collected exceed 10 000, so a large tree need
 * not be walked in full first.
 */
function walk(top: string, dir: string, depth: number, found: string[], skipped: Skipped, budget: Budget): void {
  if (depth > INGEST_MAX_DEPTH) {
    throw new CliError("TooDeep", `${dir} is more than ${INGEST_MAX_DEPTH} directories below ${top}`);
  }
  const entries: Dirent[] = readdirSync(dir, { withFileTypes: true });
  budget.entries += entries.length;
  if (budget.entries > INGEST_MAX_ENTRIES) {
    throw new CliError("TooManyFiles", `more than ${INGEST_MAX_ENTRIES} directory entries under ${top}`);
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name === "node_modules" || entry.isSymbolicLink()) continue;
    const path = `${dir}${sep}${entry.name}`;
    if (entry.isDirectory()) {
      if (holdsExcludeMarker(path)) budget.excluded += 1;
      else walk(top, path, depth + 1, found, skipped, budget);
    } else if (entry.isFile()) {
      const extension = extensionOf(entry.name);
      if (INGEST_EXTENSIONS.includes(extension)) {
        found.push(path);
        if (budget.files + found.length > INGEST_MAX_FILES) throw tooManyFiles();
      } else skipped.set(extension, (skipped.get(extension) ?? 0) + 1);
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
 * Ingests and prints each file, then writes the skipped counts, the number of excluded directories passed over
 * (excluded) and the totals; returns the exit code.
 */
function ingestAll(
  ctx: CommandContext,
  store: Store,
  targets: readonly Target[],
  skipped: Skipped,
  excluded: number,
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
  const extensions = [...skipped.keys()].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  if (extensions.length > 0) {
    const counts = extensions.map(
      (extension) => `${extension === "" ? "(none)" : extension} ${skipped.get(extension)}`,
    );
    ctx.host.err(`ingest: skipped by extension: ${displayField(counts.join(", "))}\n`);
  }
  if (excluded > 0) ctx.host.err(`ingest: excluded directories skipped: ${excluded}\n`);
  const count = (status: FileReport["status"]) => reports.filter((report) => report.status === status).length;
  ctx.host.err(
    `ingest: ${count("added")} added, ${count("moved")} moved, ${count("updated")} updated, ${count("unchanged")} unchanged, ${count("failed")} failed\n`,
  );
  if (ctx.json) {
    const skippedByExtension = Object.fromEntries(extensions.map((extension) => [extension, skipped.get(extension)]));
    ctx.host.out(`${JSON.stringify({ files: reports, skippedByExtension, excludedDirectories: excluded })}\n`);
  }
  return failed ? EXIT.failure : EXIT.ok;
}
