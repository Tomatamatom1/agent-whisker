// Names other agents give are read as the schema's, and counts are moved into their schema's bounds rather than
// refused; the answer's note says what a call ignored, raised or moved.
import { isPlainObject, type ReadSectionResult, StoreError, validateExtractFields } from "@agent-whisker/core";
import { TOOL_DEFINITIONS, type ToolName } from "./definitions.ts";
import { EXTRACTION_TOOL_DEFINITION } from "./extract.ts";
import { listed, shown } from "./text.ts";

/** Shared with core, so that the model corrects its arguments and retries either way. */
export const INVALID_ARGUMENTS = "InvalidArgument";

const QUERY_ALIAS_TOOLS: ReadonlySet<ToolName> = new Set(["library_search", "session_search"]);

/** count_by: a library_catalog count. grep_documents: a library_grep listing of documents. */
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

const GREP_NATIVE_IGNORED = {
  "-i": "ignore_case was given too",
  output_mode: "list was given too",
  multiline: "a space in a pattern already matches a line break, and (?s) at its start lets . match one",
  offset: "a listing is narrowed, not paged",
} as const;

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

/** A name read as limit gives its reason with the call (takenLimit), since which name won depends on the call. */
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

export function raisedNote(given: unknown, used: number | undefined): string | null {
  return used === undefined ? null : `max_bytes ${String(given)} is below the minimum, so ${used} was used.`;
}

export function movedNote(field: string, given: unknown, used: number | undefined): string | null {
  return used === undefined ? null : `${field} ${String(given)} is past the last entry, so ${used} was used.`;
}

/**
 * It names no bytes: a range in a stretch the chunker dropped, or empty at the end of the text, is read as a chunk
 * that does not hold it, and the answer's start and end say which bytes came back.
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

export const PATH_ARGUMENTS = ["file_path", "path", "source"] as const;

/**
 * The schemas require what a call should give; an argument that plainly means the missing one lets the call run, and
 * its answer's note says so.
 */
function standsIn(name: string, key: string, args: Record<string, unknown>): boolean {
  if (name === "library_read" && key === "doc") return PATH_ARGUMENTS.some((other) => Object.hasOwn(args, other));
  if (name !== "library_search") return false;
  if (key === "question") return Object.hasOwn(args, "queries");
  if (key === "queries") return typeof args.question === "string" && args.question.trim() !== "";
  return false;
}

const LIMIT_ALIASES = ["max_results", "head_limit"] as const;

/** head_limit 0 counts as not given: in coding agents' own search tool it means no limit. */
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
 * The schema's names win over the native ones. -n, output_mode "content", multiline: false and offset 0 ask for what
 * every answer gives, so they are never named as ignored.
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

/** Each side takes context, else its own native name, else -C, as grep and ripgrep read -A and -B over -C. */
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
 * Claude Code's Grep names, after ripgrep's options. No bounds here: a count is moved into the bounds of the argument
 * it is read as.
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
 * Arguments a tool takes although its schema leaves them out, so that they cost tools/list nothing. session_search's
 * file and except_session are carried by the prompt pointer's printed call.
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

const MOVED_COUNTS: ReadonlySet<string> = new Set(["limit", "per_document", "per_session", "context"]);

const ANY_INTEGER: PropertySchema = { type: "integer" };

/**
 * Supports only the JSON Schema keywords the definitions use. A null argument is dropped first: null says a field is
 * not given. Unknown keys are rejected first, so that project, scope and tier overrides are rejected even when other
 * arguments are also invalid. Core validates string length and content and ID syntax.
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
  // Session tools are not project-scoped.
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
 * queries stay first, so that nothing the caller named there moves: queries[0] is library_search's default rerank
 * question, and matched_queries counts in this order.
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

function rangeMessage(key: string, schema: PropertySchema): string {
  if (schema.maximum === undefined) return `argument '${key}' must be at least ${schema.minimum}`;
  return `argument '${key}' must be between ${schema.minimum} and ${schema.maximum}`;
}
