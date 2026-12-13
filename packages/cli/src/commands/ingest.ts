// Directory walks skip symlinks and excluded subtrees.

import { type Dirent, lstatSync, readdirSync, realpathSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import {
  checkNotExcluded,
  type DocKind,
  holdsExcludeMarker,
  IMAGE_EXTENSIONS,
  INGEST_EXTENSIONS,
  type IngestStatus,
  isErrno,
  type ResolvedProject,
  type Store,
  StoreError,
  type Tier,
  validOcrLang,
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

const INGEST_MAX_FILES = 10_000;

/** The given directory is level 0. */
const INGEST_MAX_DEPTH = 32;

const INGEST_MAX_ENTRIES = 500_000;

const TIERS = ["open", "personal", "sensitive"] as const satisfies readonly Tier[];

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
  ocr: { type: "boolean" },
  "ocr-lang": { type: "string" },
  refresh: { type: "boolean" },
} as const;

/** The `ingest` entry in the command table. */
export const ingestCommand: Command = {
  name: "ingest",
  summary: "Index text, Markdown, PDF, DOCX, Excel, CSV/TSV and images",
  usage:
    "agent-whisker ingest <path>… [--scope project|user] [--tier <open|personal|sensitive>] [--kind <note|paper|web|skill>] [--title <title>] [--doc <doc-id>] [--ocr] [--ocr-lang <languages>] [--refresh] [--dry-run]",
  help: "Image files use local OCR (Vision on macOS, Tesseract elsewhere). Use --ocr to include images in folders and recognize PDF pages without text. Use --ocr-lang chi_tra+eng to select languages and rerun OCR. Use --refresh to rerun all converters.",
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
    const ocrLang = values["ocr-lang"];
    if (ocrLang !== undefined && !validOcrLang(ocrLang))
      throw new UsageError("--ocr-lang needs a language list like chi_tra+eng");
    const ocr = values.ocr === true || ocrLang !== undefined;
    const settings: Settings = {
      refresh: values.refresh === true,
      ocr,
      ocrLang,
      scope,
      tier,
      docKind,
      title: values.title,
      docId: values.doc,
    };
    const expand = () => {
      const expanded = expandPaths(ctx.cwd, positionals, ocr);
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

type Settings = {
  ocr: boolean;
  ocrLang: string | undefined;
  refresh: boolean;
  scope: "project" | "user" | undefined;
  tier: Tier;
  docKind: DocKind | undefined;
  title: string | undefined;
  docId: string | undefined;
};

type Target = { path: string; error?: unknown };

type Skip =
  | { path: string; reason: "hidden" | "nodeModules" | "symlink" | "excluded" | "notAFile" }
  | { path: string; reason: "extension"; extension: string };

type Budget = { files: number; entries: number; extensions: ReadonlySet<string> };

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
 * An argument that itself fails is added as an item carrying the error, and the other arguments proceed. On
 * TooManyFiles or TooDeep nothing has been ingested yet.
 */
function expandPaths(cwd: string, args: readonly string[], ocr: boolean): { targets: Target[]; skipped: Skip[] } {
  const targets: Target[] = [];
  const skipped: Skip[] = [];
  const seen = new Set<string>();
  const extensions = new Set(INGEST_EXTENSIONS.filter((ext) => ocr || !IMAGE_EXTENSIONS.includes(ext)));
  const budget: Budget = { files: 0, entries: 0, extensions };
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
 * An excluded subdirectory is not entered (its entries are not even listed). Throws TooManyFiles as soon as the limit
 * is passed, so a large tree need not be walked in full first.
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
      if (budget.extensions.has(extension)) {
        found.push(path);
        if (budget.files + found.length > INGEST_MAX_FILES) throw tooManyFiles();
      } else skipped.push({ path, reason: "extension", extension });
    }
  }
}

/** ASCII folding only, like core's extractorFor. Names reaching here never start with `.`. */
function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot).replace(/[A-Z]/g, (c) => c.toLowerCase()) : "";
}

/**
 * The link target is not read: a relative target in the message would obscure which file is meant; the person can
 * resolve it (e.g. with realpath) and pass that path to ingest.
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

/** Opens no store and reads no file. */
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
          ocr: settings.ocr,
          ...(settings.ocrLang === undefined ? {} : { ocrLang: settings.ocrLang }),
          refresh: settings.refresh,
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
