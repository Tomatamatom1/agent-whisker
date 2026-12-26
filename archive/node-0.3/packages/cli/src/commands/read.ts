// --start/--end is a locator MCP leaves out. Given several locators, core reads by the first and names the others,
// which the text output prints. Ranges and indexes are checked by core (InvalidArgument), so MCP and the CLI agree.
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

/** The body is printed as is, control characters included: source text for a person to read, as with cat. */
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
 * Core answers a removed document as a missing one, the same to an agent over MCP; only a person at the command line
 * is told how to bring it back.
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

const LOCATOR_RULE = "a read uses the first given of --from, --start/--end, --chunk, --page and --section";
const WINDOW_RULE = "--before and --after widen only a --chunk, --page or --section read";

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
