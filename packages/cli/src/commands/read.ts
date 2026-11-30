// `agent-whisker read <doc id>` by one locator, as MCP library_read: --chunk (a search hit's chunk, cut on chunk
// boundaries; core returns `chunks`), --page (a physical PDF page; core returns `pages`) or --section, each widened by
// --before/--after in its own unit; --from (a next a cut read returned); or the byte range --start/--end, which MCP
// leaves out. Given several, core reads by the first of --from, --start/--end, --chunk, --page and --section and names
// the others, which the text output prints. No locator reads from the start; --outline adds the outline, or alone
// prints only the outline.
//
// The view is the current project plus user, or user alone when no project is found; the tier ceiling is personal
// (currentView in store-access.ts). Arguments go to store.readSection as given: this file only checks that the integer
// options are non-negative integers (otherwise a usage error, exit code 2); a malformed --from, ranges and an
// out-of-range page or section index are checked by core and reported as InvalidArgument (exit code 1), and a
// --max-bytes below 4 is raised to it. A missing document or version is NoSuchDocument, exit code 1; for a document
// `document remove` took out, whatever version is asked, its message names the `document restore` command.
import { type ReadSectionResult, type Store, StoreError } from "@agent-whisker/core";
import { type Command, displayField, EXIT, integerOption, listOf, parseCommandArgs, writeResult } from "../command.ts";
import { currentView, type View, withStore } from "../store-access.ts";

const OPTIONS = {
  version: { type: "string" },
  section: { type: "string" },
  page: { type: "string" },
  chunk: { type: "string" },
  from: { type: "string" },
  before: { type: "string" },
  after: { type: "string" },
  start: { type: "string" },
  end: { type: "string" },
  "max-bytes": { type: "string" },
  outline: { type: "boolean" },
} as const;

/**
 * The `read` entry in the command table.
 *
 * Output:
 * - --json: the object store.readSection returns, unchanged: `{ docId, scope, version, start, end, text, more, next?,
 *   bytes, outline?, pages?, chunks?, omitted?, ignored?, raisedMaxBytes? }`.
 * - Text: with --outline, first each outline section as `<index>  <#s for the level> <title>  [<start>, <end>)`
 *   (`no sections` when there are none), then a blank line; then the body as is (control characters are not replaced:
 *   this is source text for a person to read, as with cat), with a newline added if it lacks one. When the read
 *   stopped before the end of what was asked (next), the next line is
 *   `[more: agent-whisker read <doc id> --from <next>]`, which reads on to that end in the same version. A chunk read
 *   then ends with `[chunks <first>-<last> of <count>]`, followed by how many requested chunks --max-bytes left out on
 *   each side when it left any out; a page or section window that --max-bytes left some out of ends with a line
 *   saying how many on each side. Options core ignored follow as `[ignored --<option>…: <reason>]`, and a raised
 *   budget as `[--max-bytes <n> is below the minimum; <used> was used]`.
 */
export const readCommand: Command = {
  name: "read",
  summary: "Read a document's outline, chunk, PDF page, section, continuation, or byte range",
  usage:
    "agent-whisker read <doc-id> [--version <version>] [--from <next> | --start <byte> [--end <byte>] | (--chunk <n> | --page <n> | --section <n>) [--before <n>] [--after <n>]] [--max-bytes <n>] [--outline]",
  help: "--version accepts a full hash or its unique 12-character cursor prefix. Competing locators use the first in the order shown; ignored options are reported. --outline alone returns an outline without text.",
  needsStore: true,
  checksIntegrity: false,
  run(ctx) {
    const { values, positionals } = parseCommandArgs(ctx.args, OPTIONS, { min: 1, max: 1 });
    const docId = positionals[0] ?? "";
    const section = integerOption(values.section, "section");
    const page = integerOption(values.page, "page");
    const chunk = integerOption(values.chunk, "chunk");
    const before = integerOption(values.before, "before");
    const after = integerOption(values.after, "after");
    const start = integerOption(values.start, "start");
    const end = integerOption(values.end, "end");
    const maxBytes = integerOption(values["max-bytes"], "max-bytes");
    return withStore(ctx, (store) => {
      const view = currentView(store, ctx.cwd);
      let result: ReadSectionResult;
      try {
        result = store.readSection({
          scopes: view.scopes,
          docId,
          maxTier: view.maxTier,
          ...(values.version === undefined ? {} : { version: values.version }),
          ...(section === undefined ? {} : { section }),
          ...(page === undefined ? {} : { page }),
          ...(chunk === undefined ? {} : { chunk }),
          ...(values.from === undefined ? {} : { from: values.from }),
          ...(before === undefined ? {} : { before }),
          ...(after === undefined ? {} : { after }),
          ...(start === undefined ? {} : { start }),
          ...(end === undefined ? {} : { end }),
          ...(maxBytes === undefined ? {} : { maxBytes }),
          ...(values.outline === true ? { outline: true } : {}),
        });
      } catch (error) {
        throw removedError(store, view, docId, error);
      }
      if (ctx.json) writeResult(ctx, result, []);
      else {
        const byPage = page !== undefined && !(result.ignored ?? []).includes("page");
        ctx.host.out(readText(result, byPage ? "pages" : "sections", maxBytes));
      }
      return EXIT.ok;
    });
  },
};

/**
 * The error to report for error from a read of docId: for a NoSuchDocument where the view holds docId as a removed
 * document (store.state.document, first visible scope first), a NoSuchDocument saying so and giving the restore
 * command, worded as ingest's note; any other error unchanged. Core answers a removed document as a missing one, the
 * same to an agent over MCP; only a person at the command line is told how to bring it back. Reads state.db.
 */
function removedError(store: Store, view: View, docId: string, error: unknown): unknown {
  if (!(error instanceof StoreError) || error.code !== "NoSuchDocument") return error;
  const scope = view.scopes.find(
    (scope) => store.state.document({ scope, docId, maxTier: view.maxTier })?.deleted === true,
  );
  if (scope === undefined) return error;
  const flag = scope === "user" ? "user" : "project";
  return new StoreError(
    "NoSuchDocument",
    `document ${docId} is removed; restore it with: agent-whisker document restore ${docId} --scope ${flag}`,
    { cause: error },
  );
}

/** Why core ignored an option of read, by core's field name. */
const LOCATOR_RULE = "a read uses the first given of --from, --start/--end, --chunk, --page and --section";
const WINDOW_RULE = "--before and --after widen only a --chunk, --page or --section read";

/**
 * Text output of read, as described on readCommand; unit names what result.omitted counts, and maxBytes is the
 * --max-bytes given, which a raised budget names.
 */
function readText(result: ReadSectionResult, unit: "pages" | "sections", maxBytes: number | undefined): string {
  let out = "";
  if (result.outline !== undefined) {
    const sections = result.outline.sections.map(
      (s, index) => `${index}  ${"#".repeat(s.level)} ${displayField(s.title)}  [${s.start}, ${s.end})`,
    );
    out += `${sections.length === 0 ? "no sections" : sections.join("\n")}\n\n`;
  }
  out += result.text === "" || result.text.endsWith("\n") ? result.text : `${result.text}\n`;
  if (result.next !== undefined) out += `[more: agent-whisker read ${result.docId} --from ${result.next}]\n`;
  if (result.chunks !== undefined) {
    const { first, last, count, omitted } = result.chunks;
    const cut =
      omitted === undefined ? "" : `; --max-bytes left out ${omitted.before} requested before, ${omitted.after} after`;
    out += `[chunks ${first}-${last} of ${count}${cut}]\n`;
  }
  if (result.omitted !== undefined) {
    out += `[--max-bytes left out ${result.omitted.before} requested ${unit} before, ${result.omitted.after} after]\n`;
  }
  if (result.ignored !== undefined) {
    const options = result.ignored.map((field) => `--${field}`);
    const reasons = [
      ...new Set(result.ignored.map((field) => (field === "before" || field === "after" ? WINDOW_RULE : LOCATOR_RULE))),
    ];
    out += `[ignored ${listOf(options)}: ${reasons.join("; ")}]\n`;
  }
  if (result.raisedMaxBytes !== undefined) {
    out += `[--max-bytes ${maxBytes} is below the minimum; ${result.raisedMaxBytes} was used]\n`;
  }
  return out;
}
