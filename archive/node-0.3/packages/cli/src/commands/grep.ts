// The path argument selects by where each document's file is, in every scope of the view, with the directory the
// view's project was resolved at as root, so a worktree or clone need be no registered path. Exit code 0 whether or not
// anything matched.
import { isAbsolute, join, resolve, sep, win32 } from "node:path";
import { GREP_DEFAULT_LIMIT, type GrepQuery, type GrepResult, onDiskPath } from "@agent-whisker/core";
import { type Command, counted, displayField, EXIT, integerOption, UsageError, writeResult } from "../command.ts";
import { type GrepMode, PATTERN_OPTIONS, parsePatternArgs, patternArguments } from "../grep-options.ts";
import { currentView, withStore } from "../store-access.ts";
import { docKindOption } from "./catalog.ts";

const OPTIONS = {
  ...PATTERN_OPTIONS,
  "after-context": { type: "string", short: "A" },
  "before-context": { type: "string", short: "B" },
  context: { type: "string", short: "C" },
  kind: { type: "string" },
  folder: { type: "string" },
} as const;

export const grepCommand: Command = {
  name: "grep",
  summary: "Print every line of the documents' text that matches a pattern",
  usage:
    "agent-whisker grep [-F] [-i|-s] [-w] [-l|-c] [-m <n>] [-A <n>] [-B <n>] [-C <n>] [-e <pattern>|--regexp=<pattern>] [--kind <kind>] [--folder <folder>] [--limit <n>] <pattern> [<path>]",
  needsStore: true,
  checksIntegrity: false,
  run(ctx) {
    const { values, positionals } = parsePatternArgs(ctx.args, OPTIONS, { min: 0, max: 2 });
    const { pattern, rest, query, mode, limit, perGroup } = patternArguments(values, positionals, 1, "grep");
    const folderArg = rest[0];
    if (values.folder !== undefined && folderArg !== undefined)
      throw new UsageError("give the folder with --folder or a path as an argument, not both");
    // An empty argument would resolve to the working directory, a place the caller did not name.
    if (folderArg === "") throw new UsageError("the path argument is empty; leave it out to search the whole library");
    const kind = docKindOption(values.kind);
    const context = integerOption(values.context, "context");
    const before = integerOption(values["before-context"], "before-context") ?? context;
    const after = integerOption(values["after-context"], "after-context") ?? context;
    const place =
      folderArg === undefined
        ? undefined
        : { at: pathArgument(folderArg, ctx.cwd, ctx.host.homeDir), homeDir: onDiskPath(ctx.host.homeDir) };
    return withStore(ctx, (store) => {
      const view = currentView(store, ctx.cwd);
      const result = store.grep({
        scopes: view.scopes,
        maxTier: view.maxTier,
        pattern,
        ...query,
        ...(kind === undefined ? {} : { docKinds: [kind] }),
        ...(values.folder === undefined ? {} : { path: values.folder }),
        ...(place === undefined ? {} : place),
        ...(place === undefined || view.project === null ? {} : { root: view.project.root }),
        ...(mode === "lines" ? {} : { list: "documents" }),
        ...(limit === undefined ? {} : { limit }),
        ...(perGroup === undefined ? {} : { perDocument: perGroup }),
        ...(before === undefined ? {} : { before }),
        ...(after === undefined ? {} : { after }),
      } satisfies GrepQuery);
      const named = folderArg ?? values.folder;
      writeResult(ctx, result, grepText(result, mode, named, limit ?? GREP_DEFAULT_LIMIT, kind));
      return EXIT.ok;
    });
  },
};

/**
 * `~` is expanded here since a quoted `~` reaches the command unexpanded. The result is the path as the file system
 * resolves it, because a document's location was recorded through its real path.
 */
export function pathArgument(argument: string, cwd: string, homeDir: string): string {
  const home = argument === "~" || argument.startsWith("~/") || argument.startsWith(`~${sep}`);
  return onDiskPath(home ? join(homeDir, argument.slice(1)) : resolve(cwd, argument));
}

function blockHead(doc: GrepResult["documents"][number]): string {
  const absolute = isAbsolute(doc.source) || win32.isAbsolute(doc.source);
  const source = doc.scope === "user" && !absolute ? `~/${doc.source}` : doc.source;
  return `${displayField(source)}  [${doc.docId}]`;
}

/** limit tells a listing it cut from one -m shortened. */
export function grepText(
  result: GrepResult,
  mode: GrepMode,
  folder: string | undefined,
  limit: number,
  kind?: string,
): string[] {
  const unread = result.unreadable === 0 ? "" : `; ${result.unreadable} not searched: text unreadable`;
  if (result.matched === 0) {
    const what = kind === undefined ? "documents" : `documents of kind ${kind}`;
    if (folder !== undefined && result.searched === 0 && result.unreadable === 0)
      return [`no ${what} at ${displayField(folder)}; without a path the whole library is searched`];
    return [`no matches in ${counted(result.searched, "document")}${unread}`];
  }
  const lines: string[] = [];
  for (const [index, doc] of result.documents.entries()) {
    if (mode === "lines" && index > 0) lines.push("");
    if (mode === "count") lines.push(`${blockHead(doc)}  ${doc.lines}`);
    else lines.push(blockHead(doc));
    if (mode !== "lines") continue;
    for (const match of doc.matches) {
      for (const text of match.before ?? []) lines.push(`  | ${displayField(text)}`);
      lines.push(`${match.page === undefined ? match.line : `p${match.page}`}: ${displayField(match.text)}`);
      for (const text of match.after ?? []) lines.push(`  | ${displayField(text)}`);
    }
  }
  let last = `${counted(result.lines, "line")} in ${counted(result.matched, "document")} (${result.searched} searched)`;
  const advice = ": raise --limit, or narrow with --folder or --kind";
  if (mode === "lines" && result.returned < result.lines)
    last += `; ${result.returned} shown${result.returned >= limit ? advice : ""}`;
  if (mode !== "lines" && result.documents.length < result.matched)
    last += `; ${counted(result.documents.length, "document")} shown${advice}`;
  lines.push(...(lines.length === 0 ? [] : [""]), last + unread);
  return lines;
}
