// Execute MCP tools/call through core's read-only APIs, without direct store access: name the tool, check its
// arguments, open the store, run the tool on the handle (runTool, in tools/library.ts with the library tools, hands the
// session tools to tools/sessions.ts), close it, and turn what the tool returns or throws into a tool result. Each
// module under tools/ holds one part: the definitions, the arguments, the results, each store's tools, the lines
// between the two stores, and what several of them share.
// The handle is closed before library_search waits for reranking, and opens only after its queries are embedded, so no
// shared lock is held while the gateway or the embedding endpoint answers; a schema failure is answered before the
// store is opened.
import {
  embedSettings,
  extractConfigured,
  finishLibrarySearch,
  isPlainObject,
  openStore,
  probeStore,
  type QuerySemantic,
  type Store,
  StoreError,
} from "@agent-whisker/core";
import { checkArguments, INVALID_ARGUMENTS } from "./tools/arguments.ts";
import type { ToolContext } from "./tools/context.ts";
import { TOOL_DEFINITIONS, type ToolName } from "./tools/definitions.ts";
import { EXTRACTION_TOOL_DEFINITION, runExtract } from "./tools/extract.ts";
import { type LaterSearch, prepareLibrarySemantic, runTool } from "./tools/library.ts";
import { errorResult, storeErrorResult, type ToolResult, textResult } from "./tools/results.ts";
import { shown } from "./tools/text.ts";

/**
 * Unknown tools/call name or params not shaped as `{ name: string, … }`. The server replies -32602:
 * a protocol error, not a tool-execution failure.
 */
export class UnknownToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnknownToolError";
  }
}

export function crossStoreUpgrade(tool: unknown, value: unknown): StoreError | null {
  if (!isPlainObject(value)) return null;
  const other =
    tool === "library_search" ? value.session_search : tool === "session_search" ? value.library_search : null;
  if (!isPlainObject(other) || typeof other.note !== "string" || !/\(StoreTooNew\)\.?$/.test(other.note)) return null;
  return new StoreError("StoreTooNew", other.note);
}

/**
 * Execute tools/call with raw `{ name, arguments? }` params; omitted arguments defaults to `{}`.
 * context supplies the environment (ToolContext). Search reranking and optional field extraction can return
 * a Promise; neither holds the store open while waiting for an HTTP response. A library_search with the semantic
 * stage configured (AGENT_WHISKER_EMBED_URL and _MODEL, or either alone, which core refuses with a reason) first
 * embeds its queries through the endpoint, after a probe that the store has its layout (so no request precedes a
 * NotAStore), and only then opens the store; with the stage not configured it takes the path it always took,
 * synchronously up to its reranking. It never makes vectors or vectors.db: the server only reads them.
 * Unknown names or malformed params throw UnknownToolError (-32602). Schema failures return
 * isError `InvalidArgument: <description>` before opening the store. Prior resolveHome errors are
 * returned; otherwise openStore({ home, check: false, yieldCheck: false }) never creates a store.
 * A NotAStore that init remedies gets the fixed init hint (storeErrorResult); other StoreErrors become isError `<code>: <description>`
 * (including MaintenanceInProgress, StoreTooNew, Busy, NoSuchDocument and InvalidArgument).
 * Library tools resolve the project from cwd at personal tier; session tools are not project-scoped, and use cwd only
 * when project: true asks them to narrow the sessions to its project (tools/sessions.ts).
 * Serialize results as compact JSON. Always close the handle in finally to release shared locks.
 * library_search then calls finishLibrarySearch for reranking/filtering, falling back on gateway failure.
 * Non-StoreError exceptions propagate for the server to log and reply -32603. Side effects: openStore
 * may create derived/ and clean old temporary files; every state read catches up state.db; library_search catches up
 * index.db, which the line on the library of a session_search with queries reads as it stands; library_search may
 * send open-tier document blocks (personal ones too under AGENT_WHISKER_RERANK_LOCAL, to loopback addresses only) to the
 * gateway, for its own candidates only. Session search never does. Library search
 * and read stat the files of the documents their answer names (markSource). session_read reads the state for the files
 * its items name and resolves the session's directory as a project, reading its `.git` files as resolveProject does.
 * No journal events are appended.
 */
export function callTool(
  params: unknown,
  context: ToolContext,
  decorate?: (name: ToolName | typeof EXTRACTION_TOOL_DEFINITION.name, value: unknown) => unknown,
  signalUpgrade = false,
): ToolResult | Promise<ToolResult> {
  const name = toolName(params, context);
  const success = (value: unknown) => {
    const upgrade = signalUpgrade && crossStoreUpgrade(name, value);
    if (upgrade) throw upgrade;
    return textResult(decorate === undefined ? value : decorate(name, value));
  };
  const raw = (params as { arguments?: unknown }).arguments;
  const checked = checkArguments(name, raw === undefined ? {} : raw);
  if (typeof checked === "string") return errorResult(INVALID_ARGUMENTS, checked);
  const home = context.home;
  if (home instanceof StoreError) return errorResult(home.code, home.message);
  const failure = (error: unknown): ToolResult => {
    if (!(error instanceof StoreError) || (signalUpgrade && error.code === "StoreTooNew")) throw error;
    return storeErrorResult(error, home);
  };
  /** Open the store, run the tool on the handle and close it; library_search's reranking then runs without it. */
  const onStore = (semantic: QuerySemantic | undefined): ToolResult | Promise<ToolResult> => {
    let store: Store;
    try {
      store = openStore({
        home,
        check: false,
        yieldCheck: false,
        ...(context.agents === undefined ? {} : { agents: context.agents }),
      });
    } catch (error) {
      return failure(error);
    }
    let later: LaterSearch;
    try {
      if (name === EXTRACTION_TOOL_DEFINITION.name) return runExtract(store, checked, context).then(success, failure);
      const outcome = runTool(store, name, checked, context, semantic);
      if (!("later" in outcome)) return success(outcome.value);
      later = outcome.later;
    } catch (error) {
      return failure(error);
    } finally {
      store.close();
    }
    return finishLibrarySearch(later.pending, context.host).then((found) => success(later.shape(found)));
  };
  if (name !== "library_search" || embedSettings(context.host.env).state === "not-configured")
    return onStore(undefined);
  try {
    probeStore({ home });
  } catch {
    // Not a store: openStore says so in its own words, and no request is sent for it.
    return onStore(undefined);
  }
  return prepareLibrarySemantic(checked, context.host).then(onStore);
}

/** Extract the tool name from params; throw UnknownToolError, naming the tools, if unrecognized. */
function toolName(params: unknown, context: ToolContext): ToolName | typeof EXTRACTION_TOOL_DEFINITION.name {
  if (!isPlainObject(params)) throw new UnknownToolError("tools/call needs params with a tool name");
  const name = params.name;
  if (typeof name !== "string") throw new UnknownToolError("tools/call needs a tool name");
  if (name === EXTRACTION_TOOL_DEFINITION.name) {
    if (extractConfigured(context.host.env)) return name;
    throw new UnknownToolError(`unknown tool ${shown(name)}: extraction is off or not configured`);
  }
  const found = TOOL_DEFINITIONS.find((tool) => tool.name === name);
  // Name the tools that exist: a client holding a renamed tool (search, read, catalog) can correct itself. With
  // extraction configured, tools/list has library_extract too, so the list names it.
  if (found === undefined) {
    const names = [
      ...TOOL_DEFINITIONS.map((tool) => tool.name),
      ...(extractConfigured(context.host.env) ? [EXTRACTION_TOOL_DEFINITION.name] : []),
    ];
    throw new UnknownToolError(`unknown tool ${shown(name)}; the tools are ${names.join(", ")}`);
  }
  return found.name;
}
