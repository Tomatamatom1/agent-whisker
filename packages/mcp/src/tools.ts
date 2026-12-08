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

/** The server replies -32602: a protocol error, not a tool-execution failure. */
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
 * A library_search with the semantic stage configured probes the store's layout before embedding its queries, so that
 * no request precedes a NotAStore. The server only reads vectors, never makes them. library_search may send open-tier
 * document blocks (personal ones too under AGENT_WHISKER_RERANK_LOCAL, to loopback addresses only) to the reranker,
 * for its own candidates only; session search never does. No journal events are appended.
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
    return onStore(undefined);
  }
  return prepareLibrarySemantic(checked, context.host).then(onStore);
}

function toolName(params: unknown, context: ToolContext): ToolName | typeof EXTRACTION_TOOL_DEFINITION.name {
  if (!isPlainObject(params)) throw new UnknownToolError("tools/call needs params with a tool name");
  const name = params.name;
  if (typeof name !== "string") throw new UnknownToolError("tools/call needs a tool name");
  if (name === EXTRACTION_TOOL_DEFINITION.name) {
    if (extractConfigured(context.host.env)) return name;
    throw new UnknownToolError(`unknown tool ${shown(name)}: extraction is off or not configured`);
  }
  const found = TOOL_DEFINITIONS.find((tool) => tool.name === name);
  // Name the tools that exist: a client holding a renamed tool (search, read, catalog) can correct itself.
  if (found === undefined) {
    const names = [
      ...TOOL_DEFINITIONS.map((tool) => tool.name),
      ...(extractConfigured(context.host.env) ? [EXTRACTION_TOOL_DEFINITION.name] : []),
    ];
    throw new UnknownToolError(`unknown tool ${shown(name)}; the tools are ${names.join(", ")}`);
  }
  return found.name;
}
