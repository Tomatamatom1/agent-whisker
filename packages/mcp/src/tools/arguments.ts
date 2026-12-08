// How a tool call's arguments are read, before and while it runs: checked against the tool's schema and the names it
// takes beyond it (checkArguments, UNLISTED), names other agents give read as the schema's (query, max_results,
// head_limit, library_read's file paths and the names of coding agents' own search tool, GREP_NATIVE), and counts
// moved into their schema's bounds rather than refused. The notes here say in the answer what a call ignored, raised
// or moved, by the arguments' MCP names.
// Nothing here opens the store. A refusal is InvalidArgument, the code core gives for what the schemas cannot check
// (string length and content, ID syntax), so the model corrects its arguments and retries either way.
import { isPlainObject, type ReadSectionResult, StoreError, validateExtractFields } from "@agent-whisker/core";
import { TOOL_DEFINITIONS, type ToolName } from "./definitions.ts";
import { EXTRACTION_TOOL_DEFINITION } from "./extract.ts";
import { listed, shown } from "./text.ts";

/**
 * Invalid-argument error code, shared with core: schema failures here and content failures
 * in core (such as oversized subqueries) both tell the model to correct its arguments and retry.
 */
export const INVALID_ARGUMENTS = "InvalidArgument";

/**
 * Tools that read query, a string or an array of strings, as queries, and queries given as one string as that one
 * query; query is in no schema.
 */
const QUERY_ALIAS_TOOLS: ReadonlySet<ToolName> = new Set(["library_search", "session_search"]);

/**
 * What can say in its answer that it ignored arguments: a tool; count_by, a library_catalog count, which ignores
 * every listing argument; or grep_documents, a library_grep listing of documents, which ignores every argument that
 * bounds or widens lines.
 */
type AdjustingTool = ToolName | "count_by" | "grep_documents";

const LIBRARY_LOCATOR_RULE = "a read uses the first given of from, chunk, page and section";
const LIBRARY_WINDOW_RULE = "before and after widen only a chunk, page or section";
const LIBRARY_OFFSETS_RULE = "byte offsets give way to from, chunk, page and section";
const LIBRARY_PATH_RULE = "a read opens doc, or else the first given of file_path, path and source";
const SESSION_LOCATOR_RULE = "a read uses the first given of whole, from, at and tail";
const COUNT_RULE = "count_by counts every matching document";
const PARENT_RULE = "a parent's children are subagent sessions";
const DOCUMENTS_LISTING = "a listing of documents has no lines";
const CONTEXT_RULE = "each side takes context, else -B before and -A after, else -C";
const ENTRY_LINE = "an entry is listed by its matching line alone";
const DOCUMENT_FILTERS = "documents are narrowed by path and kind";
const SESSION_FILTERS = "sessions are narrowed by cwd, project, harness and session";

/** Why a grep tool ignored a name of coding agents' own search tool (GREP_NATIVE) that both grep tools read alike. */
const GREP_NATIVE_IGNORED = {
  "-i": "ignore_case was given too",
  output_mode: "list was given too",
  multiline: "a space in a pattern already matches a line break, and (?s) at its start lets . match one",
  offset: "a listing is narrowed, not paged",
} as const;

/** Why library_grep ignored an argument while it lists lines (in a listing of documents, grep_documents says). */
const LIBRARY_GREP_IGNORED: Readonly<Record<string, string>> = {
  ...GREP_NATIVE_IGNORED,
  per_document: DOCUMENTS_LISTING,
  context: DOCUMENTS_LISTING,
  "-C": CONTEXT_RULE,
  "-A": CONTEXT_RULE,
  "-B": CONTEXT_RULE,
  glob: DOCUMENT_FILTERS,
  type: DOCUMENT_FILTERS,
};

/**
 * Why each argument a tool may ignore was ignored. The names are MCP's: core's maxBytes is max_bytes here. A name
 * read as limit gives its reason with the call (takenLimit), since which name won depends on the call.
 */
const IGNORED_BECAUSE: Readonly<Record<AdjustingTool, Readonly<Record<string, string>>>> = {
  library_search: {},
  library_read: {
    from: LIBRARY_LOCATOR_RULE,
    chunk: LIBRARY_LOCATOR_RULE,
    page: LIBRARY_LOCATOR_RULE,
    section: LIBRARY_LOCATOR_RULE,
    start: LIBRARY_OFFSETS_RULE,
    end: LIBRARY_OFFSETS_RULE,
    before: LIBRARY_WINDOW_RULE,
    after: LIBRARY_WINDOW_RULE,
    file_path: LIBRARY_PATH_RULE,
    path: LIBRARY_PATH_RULE,
    source: LIBRARY_PATH_RULE,
  },
  library_catalog: {},
  count_by: { limit: COUNT_RULE, max_results: COUNT_RULE, after: COUNT_RULE, fields: COUNT_RULE },
  session_search: {
    after: "it continues a listing without queries; raise limit for more hits",
    role: "a listing has no entries to filter; role filters the entries of a search",
    group: "a listing already lists sessions; group groups the hits of a search",
    subagents: PARENT_RULE,
  },
  session_read: {
    from: SESSION_LOCATOR_RULE,
    at: SESSION_LOCATOR_RULE,
    tail: SESSION_LOCATOR_RULE,
    before: "before counts entries before at",
    after: "after counts entries after at or from",
    results: "an outline shows no tool output",
  },
  library_grep: LIBRARY_GREP_IGNORED,
  grep_documents: {
    ...LIBRARY_GREP_IGNORED,
    "-C": DOCUMENTS_LISTING,
    "-A": DOCUMENTS_LISTING,
    "-B": DOCUMENTS_LISTING,
  },
  session_grep: {
    ...GREP_NATIVE_IGNORED,
    subagents: PARENT_RULE,
    per_session: "a listing of sessions has no entries",
    "-C": ENTRY_LINE,
    "-A": ENTRY_LINE,
    "-B": ENTRY_LINE,
    glob: SESSION_FILTERS,
    type: SESSION_FILTERS,
    path: SESSION_FILTERS,
  },
};

/**
 * The sentence naming what a call ignored, or null when it ignored nothing: `Ignored <names>: <reasons>.`, the names
 * in the order given (core's maxBytes as max_bytes) and each distinct reason once, joined by semicolons. A name's
 * reason is the call's own in because (takenLimit's), else IGNORED_BECAUSE's for tool. Pure.
 */
export function ignoredNote(
  tool: AdjustingTool,
  ignored: readonly string[] | undefined,
  because: Readonly<Record<string, string>> = {},
): string | null {
  if (ignored === undefined || ignored.length === 0) return null;
  const names = ignored.map((name) => (name === "maxBytes" ? "max_bytes" : name));
  const reasons = [
    ...new Set(names.map((name) => because[name] ?? IGNORED_BECAUSE[tool][name] ?? "it does not apply here")),
  ];
  return `Ignored ${listed(names, "and")}: ${reasons.join("; ")}.`;
}

/** The sentence saying a max_bytes below the minimum was raised to used, or null when used is undefined. Pure. */
export function raisedNote(given: unknown, used: number | undefined): string | null {
  return used === undefined ? null : `max_bytes ${String(given)} is below the minimum, so ${used} was used.`;
}

/**
 * The sentence saying a session_read's at or from (field) past the last entry was moved to the entry core read
 * (core's movedTo), or null when it was not moved. Pure.
 */
export function movedNote(field: string, given: unknown, used: number | undefined): string | null {
  return used === undefined ? null : `${field} ${String(given)} is past the last entry, so ${used} was used.`;
}

/**
 * The sentence saying which whole chunks a library_read by start and end read, or null when it was not read by them.
 * Core reads them as a chunk read, ignoring before and after,
 * so those chunks run from the first one returned to the last one returned plus those max_bytes left out after it.
 * It names no bytes: a range in a stretch the chunker dropped, or empty at the end of the text, is read as a chunk
 * that does not hold it, and the answer's start and end say which bytes came back. Pure.
 */
export function offsetsNote(args: Record<string, unknown>, part: ReadSectionResult): string | null {
  const given = ["start", "end"].filter((field) => args[field] !== undefined);
  if (given.length === 0 || part.chunks === undefined || given.some((field) => part.ignored?.includes(field)))
    return null;
  const { first, last, omitted } = part.chunks;
  const held = last + (omitted?.after ?? 0);
  return `${given.join(" and ")} ${given.length === 1 ? "was" : "were"} read as whole ${
    first === held ? `chunk ${first}` : `chunks ${first} to ${held}`
  }.`;
}

/** library_read's arguments that name a document by a file's path, in their order: without doc, the first given. */
export const PATH_ARGUMENTS = ["file_path", "path", "source"] as const;

/**
 * Whether the arguments of a call to tool name give, in place of the required argument key it left out, one that
 * plainly means it: a file's path for library_read's doc (PATH_ARGUMENTS); for library_search, queries for question
 * (core ranks by queries[0] without one) and a question with text for queries (runTool searches it as the one query).
 * The schemas require what a call should give; these let one that gives the other run, and its answer's note says so.
 * Pure.
 */
function standsIn(name: string, key: string, args: Record<string, unknown>): boolean {
  if (name === "library_read" && key === "doc") return PATH_ARGUMENTS.some((other) => Object.hasOwn(args, other));
  if (name !== "library_search") return false;
  if (key === "question") return Object.hasOwn(args, "queries");
  if (key === "queries") return typeof args.question === "string" && args.question.trim() !== "";
  return false;
}

/**
 * The names a tool with limit reads as limit when limit is absent, in their order: max_results in every such tool,
 * head_limit (coding agents' own search tool's) in the grep tools, whose checks alone accept it.
 */
const LIMIT_ALIASES = ["max_results", "head_limit"] as const;

/**
 * The limit a call of a tool with limit uses: limit, else the first given of LIMIT_ALIASES, moved into the
 * bounds limit's schema states (boundedCount). head_limit 0 is not given: in coding agents' own search tool it means
 * no limit, so the call lists as without it (the tool's default) and its note says nothing of it. Returns the value
 * (undefined when none is given: core's default), the argument it came from, the other aliases given as ignored with
 * the reason of each for ignoredNote (that the one it came from was given too), and the sentence saying the value was
 * moved, naming the argument it came from, or null. Pure.
 */
export function takenLimit(
  name: ToolName,
  args: Record<string, unknown>,
): {
  limit: number | undefined;
  from: string;
  ignored: string[];
  because: Record<string, string>;
  moved: string | null;
} {
  const given = (field: string): boolean => args[field] !== undefined && !(field === "head_limit" && args[field] === 0);
  const from = ["limit", ...LIMIT_ALIASES].find(given) ?? "limit";
  const ignored = LIMIT_ALIASES.filter((field) => field !== from && given(field));
  const because = Object.fromEntries(ignored.map((field) => [field, `${from} was given too`]));
  const { value, moved } = boundedCount(name, "limit", args[from] as number | undefined, from);
  return { limit: value, from, ignored, because, moved };
}

/**
 * A count argument given (undefined when not given) moved into the bounds the schema of field in tool name states:
 * its minimum, 1 when it states none, and its maximum, none when it states none. Returns the value and the sentence
 * saying it was moved, naming it as label, or null when it was not. Pure.
 */
export function boundedCount(
  name: ToolName,
  field: string,
  given: number | undefined,
  label = field,
): { value: number | undefined; moved: string | null } {
  if (given === undefined) return { value: undefined, moved: null };
  const schema = TOOL_DEFINITIONS.find((tool) => tool.name === name)?.inputSchema.properties as
    | Readonly<Record<string, PropertySchema>>
    | undefined;
  const min = schema?.[field]?.minimum ?? 1;
  const max = schema?.[field]?.maximum ?? Number.POSITIVE_INFINITY;
  const value = Math.min(Math.max(given, min), max);
  const moved =
    value === given
      ? null
      : `${label} ${given} is ${given < min ? "below the minimum" : "above the maximum"}, so ${value} was used.`;
  return { value, moved };
}

/**
 * What a grep tool's call asks for where it may use the names of coding agents' own search tool (GREP_NATIVE) beside
 * the schema's, which win: ignoreCase, ignore_case, else -i (undefined for neither: core's smart case); listing,
 * whether it lists documents (library_grep) or sessions (session_grep) rather than lines or entries, by list, else by
 * output_mode files_with_matches or count; and ignored, the native names given that change nothing, in this order:
 * -i beside ignore_case, output_mode beside list, glob, type, multiline: true, an offset other than 0, and
 * session_grep's path. -n, output_mode "content", multiline: false and offset 0 ask for what every answer gives, so
 * they are never named. The context names and head_limit are read elsewhere (grepContext, takenLimit). Pure.
 */
export function nativeGrep(
  name: "library_grep" | "session_grep",
  args: Record<string, unknown>,
): { ignoreCase: boolean | undefined; listing: boolean; ignored: string[] } {
  const listing =
    args.list === undefined
      ? args.output_mode === "files_with_matches" || args.output_mode === "count"
      : args.list === (name === "library_grep" ? "documents" : "sessions");
  const ignored = [
    ...(args.ignore_case !== undefined && args["-i"] !== undefined ? ["-i"] : []),
    ...(args.list !== undefined && args.output_mode !== undefined ? ["output_mode"] : []),
    ...["glob", "type"].filter((field) => args[field] !== undefined),
    ...(args.multiline === true ? ["multiline"] : []),
    ...(args.offset !== undefined && args.offset !== 0 ? ["offset"] : []),
    ...(name === "session_grep" && args.path !== undefined ? ["path"] : []),
  ];
  return { ignoreCase: (args.ignore_case ?? args["-i"]) as boolean | undefined, listing, ignored };
}

/**
 * The lines library_grep lists before and after each matching line: each side the first given of context, its own
 * native name (-B before, -A after) and -C, as grep and ripgrep read -A and -B over -C. Each value used is moved into
 * context's bounds (boundedCount), its sentence naming the argument it came from. Returns the two counts (undefined
 * when not asked: core's 0), the native names given that set no side, and the sentences, null where none was moved.
 * Pure.
 */
export function grepContext(args: Record<string, unknown>): {
  before: number | undefined;
  after: number | undefined;
  ignored: string[];
  moved: (string | null)[];
} {
  const sideFrom = (own: string): string | undefined =>
    ["context", own, "-C"].find((field) => args[field] !== undefined);
  const beforeFrom = sideFrom("-B");
  const afterFrom = sideFrom("-A");
  const used = [...new Set([beforeFrom, afterFrom])].filter((field): field is string => field !== undefined);
  const counts = new Map(
    used.map((field) => [field, boundedCount("library_grep", "context", args[field] as number, field)]),
  );
  return {
    before: beforeFrom === undefined ? undefined : counts.get(beforeFrom)?.value,
    after: afterFrom === undefined ? undefined : counts.get(afterFrom)?.value,
    ignored: ["-C", "-A", "-B"].filter((field) => args[field] !== undefined && !used.includes(field)),
    moved: used.map((field) => counts.get(field)?.moved ?? null),
  };
}

/** Property definition in inputSchema: the JSON Schema subset used by TOOL_DEFINITIONS. */
type PropertySchema = {
  readonly type: "string" | "integer" | "boolean" | "array" | "object";
  readonly enum?: readonly string[];
  readonly minimum?: number;
  readonly maximum?: number;
  readonly items?: {
    readonly type: "string" | "integer";
    readonly enum?: readonly string[];
    readonly minimum?: number;
  };
  readonly minItems?: number;
  readonly maxItems?: number;
  readonly uniqueItems?: boolean;
};

/**
 * The argument names of coding agents' own search tool (Claude Code's Grep, after ripgrep's options) that both grep
 * tools take although no schema lists them, each with the definition it is checked by; session_grep also takes its
 * path. A grep tool reads them as its own arguments where they mean one (nativeGrep, grepContext, takenLimit) and
 * names the others as ignored. No bounds here: a count is moved into the bounds of the argument it is read as.
 */
const GREP_NATIVE: Readonly<Record<string, PropertySchema>> = {
  "-i": { type: "boolean" },
  "-n": { type: "boolean" },
  "-C": { type: "integer" },
  "-A": { type: "integer" },
  "-B": { type: "integer" },
  output_mode: { type: "string", enum: ["content", "files_with_matches", "count"] },
  head_limit: { type: "integer" },
  glob: { type: "string" },
  type: { type: "string" },
  multiline: { type: "boolean" },
  offset: { type: "integer" },
};

/**
 * Arguments a tool takes although its schema leaves them out, each with the definition it is checked by:
 * names other agents give for what the schema names otherwise, on the grep tools GREP_NATIVE, and on session_search
 * file and except_session, which the prompt pointer's printed call carries (core's file and exceptSession: the
 * sessions naming that file at a path boundary, without the asking session). They cost tools/list nothing, and an
 * unknown-argument refusal does not list them; runTool says in note what it did with a name it read as another or
 * ignored. query and queries as one string are read before the check (withQueryAlias).
 */
const UNLISTED: Readonly<Partial<Record<ToolName, Readonly<Record<string, PropertySchema>>>>> = {
  library_search: { max_results: { type: "integer" } },
  library_read: {
    start: { type: "integer" },
    end: { type: "integer" },
    file_path: { type: "string" },
    path: { type: "string" },
    source: { type: "string" },
  },
  library_catalog: { max_results: { type: "integer" } },
  session_search: { max_results: { type: "integer" }, file: { type: "string" }, except_session: { type: "string" } },
  library_grep: { max_results: { type: "integer" }, ...GREP_NATIVE },
  session_grep: { max_results: { type: "integer" }, ...GREP_NATIVE, path: { type: "string" } },
};

/**
 * The counts runTool moves into their schema's bounds rather than refusing (takenLimit, boundedCount): limit in every
 * tool, and the grep tools' per_document, per_session and context.
 */
const MOVED_COUNTS: ReadonlySet<string> = new Set(["limit", "per_document", "per_session", "context"]);

/** A count of MOVED_COUNTS as checkArguments checks it: an integer. */
const ANY_INTEGER: PropertySchema = { type: "integer" };

/**
 * Validate arguments against the tool's inputSchema and UNLISTED. Supports only the keywords used here:
 * type (object/string/integer/boolean/array), properties, required, additionalProperties: false,
 * enum, minimum, maximum, items, minItems, maxItems and uniqueItems.
 * Return the valid argument object, or an English explanation the model can act on.
 * Require an object, not array/null/string. An argument whose value is null is dropped before anything else reads the
 * arguments, a name read in place of a schema's one included: null for a field says it is not given, so the call
 * answers as without it and a required one is missing; null inside an array is checked
 * as a value. library_search and session_search then read query and queries as one string as queries
 * (withQueryAlias); the result is then a copy with them merged into queries. Reject unknown keys
 * first, naming the key; this ensures project/scope/tier overrides are rejected even if other arguments are also
 * invalid. The project and tier come from cwd. Require required keys, or an argument standing in for one (standsIn).
 * Integers must be safe integers (2.0 is valid; 2.5 and "2" are not). Arrays must satisfy items; numeric and array-length
 * bounds are inclusive, except those of MOVED_COUNTS, which runTool moves a count to; enum restricts choices.
 * Core validates string length/content and ID syntax, returning the same InvalidArgument isError.
 */
export function checkArguments(
  name: ToolName | typeof EXTRACTION_TOOL_DEFINITION.name,
  raw: unknown,
): Record<string, unknown> | string {
  if (!isPlainObject(raw)) return "arguments must be an object";
  const given = Object.fromEntries(Object.entries(raw).filter(([, value]) => value !== null));
  const extract = name === EXTRACTION_TOOL_DEFINITION.name;
  const args = extract ? given : withQueryAlias(name, given);
  if (typeof args === "string") return args;
  const schema = extract
    ? EXTRACTION_TOOL_DEFINITION.inputSchema
    : TOOL_DEFINITIONS.find((tool) => tool.name === name)?.inputSchema;
  if (schema === undefined) return `unknown tool ${shown(name)}`;
  const properties = schema.properties as Readonly<Record<string, PropertySchema>>;
  const unlisted = (extract ? undefined : UNLISTED[name]) ?? {};
  const accepted = Object.keys(properties);
  // Only library tools explain the cwd-derived project and tier; session tools are not project-scoped. Scope is left
  // out: library_search accepts it (to narrow the view), and the other library tools' accepted list omits it anyway.
  const why = name.startsWith("session_")
    ? ""
    : "; the project and tier come from the working directory and cannot be chosen";
  for (const key of Object.keys(args)) {
    if (!Object.hasOwn(properties, key) && !Object.hasOwn(unlisted, key)) {
      return `unknown argument ${shown(key)} (accepted: ${accepted.join(", ")})${why}`;
    }
  }
  const required: readonly string[] = "required" in schema ? schema.required : [];
  for (const key of required) {
    if (!Object.hasOwn(args, key) && !standsIn(name, key, args)) return `missing argument '${key}'`;
  }
  for (const [key, value] of Object.entries(args)) {
    const definition = MOVED_COUNTS.has(key) ? ANY_INTEGER : (properties[key] ?? unlisted[key]);
    const problem = checkValue(key, value, definition as PropertySchema);
    if (problem !== null) return problem;
  }
  if (extract) {
    try {
      validateExtractFields(args.fields);
    } catch (error) {
      if (error instanceof StoreError) return error.message;
      throw error;
    }
  }
  return args;
}

/**
 * For QUERY_ALIAS_TOOLS, read queries given as one string as that one query, and query as queries:
 * the queries given, in their order, then query (a string as [query], an array as its
 * items) without a repeat of those; return a copy without query. queries stay first so that nothing the caller named
 * there moves: queries[0] is library_search's default rerank question, and matched_queries counts in this order. Other
 * tools and arguments with neither come back unchanged; queries of another type come back as given, without query,
 * for their own check to refuse. Return an explanation for a query of another type. Pure.
 */
function withQueryAlias(name: ToolName, given: Record<string, unknown>): Record<string, unknown> | string {
  if (!QUERY_ALIAS_TOOLS.has(name)) return given;
  const args = typeof given.queries === "string" ? { ...given, queries: [given.queries] } : given;
  if (!Object.hasOwn(args, "query")) return args;
  const { query, ...rest } = args;
  const named: unknown[] | null = typeof query === "string" ? [query] : Array.isArray(query) ? query : null;
  if (named === null) return "argument 'query' must be a string";
  if (rest.queries !== undefined && !Array.isArray(rest.queries)) return rest;
  const queries: unknown[] = Array.isArray(rest.queries) ? rest.queries : [];
  return { ...rest, queries: [...queries, ...named.filter((item) => !queries.includes(item))] };
}

/** Return null if a value matches its property definition; otherwise return an explanation. */
function checkValue(key: string, value: unknown, schema: PropertySchema): string | null {
  switch (schema.type) {
    case "string":
      if (typeof value !== "string") return `argument '${key}' must be a string`;
      if (schema.enum !== undefined && !schema.enum.includes(value)) {
        return `argument '${key}' must be one of ${schema.enum.join(", ")}`;
      }
      return null;
    case "boolean":
      return typeof value === "boolean" ? null : `argument '${key}' must be true or false`;
    case "object":
      return isPlainObject(value) ? null : `argument '${key}' must be an object`;
    case "integer":
      if (typeof value !== "number" || !Number.isSafeInteger(value)) return `argument '${key}' must be an integer`;
      if (schema.minimum !== undefined && value < schema.minimum) return rangeMessage(key, schema);
      if (schema.maximum !== undefined && value > schema.maximum) return rangeMessage(key, schema);
      return null;
    case "array": {
      const kind = schema.items?.type === "integer" ? "integers" : "strings";
      if (!Array.isArray(value)) return `argument '${key}' must be an array of ${kind}`;
      const min = schema.minItems ?? 0;
      const max = schema.maxItems ?? Number.POSITIVE_INFINITY;
      if (value.length < min || value.length > max) return `argument '${key}' must have ${min} to ${max} items`;
      if (schema.items?.type === "integer") {
        const minimum = schema.items.minimum ?? Number.MIN_SAFE_INTEGER;
        return value.every((item) => Number.isSafeInteger(item) && item >= minimum)
          ? null
          : `argument '${key}' must contain integers of at least ${minimum}`;
      }
      if (!value.every((item) => typeof item === "string")) return `argument '${key}' must be an array of strings`;
      if (schema.uniqueItems && new Set(value).size !== value.length)
        return `argument '${key}' must not contain duplicates`;
      if (schema.items?.enum !== undefined && value.some((item) => !schema.items?.enum?.includes(item)))
        return `argument '${key}' contains an unsupported field`;
      return null;
    }
  }
}

/** Integer-range explanation: "between a and b" or "at least a". */
function rangeMessage(key: string, schema: PropertySchema): string {
  if (schema.maximum === undefined) return `argument '${key}' must be at least ${schema.minimum}`;
  return `argument '${key}' must be between ${schema.minimum} and ${schema.maximum}`;
}
