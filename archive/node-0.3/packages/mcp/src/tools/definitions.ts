// The MCP tests pin the serialized schema, including defaults and bounds owned by core.
import {
  candidateDepth,
  DOC_KINDS,
  GREP_MAX_CONTEXT,
  HARNESSES,
  RERANK_DEFAULT_POOL,
  resultLimit,
  SEARCH_CANDIDATES,
  SEARCH_MAX_LIMIT,
  SEARCH_MAX_QUERIES,
  SESSION_MAX_QUERIES,
} from "@agent-whisker/core";

/**
 * A third of core's default, and it bounds the whole serialized answer, JSON escapes included: the answer stays below
 * the 10,000 bytes from which a client such as Antigravity stores a tool's output in a file rather than showing it, so
 * a read is not followed by a second call to read that file.
 */
export const SESSION_READ_TOOL_BYTES = 8 * 1024;

/**
 * Codex asks for approval before each call unless readOnlyHint is true, and refuses the call when its approval policy
 * is never. destructiveHint and idempotentHint mean nothing beside it, and openWorldHint keeps its default (true),
 * which is honest for library_search, since it may send document text to a configured reranking endpoint.
 */
const READ_ONLY = { readOnlyHint: true } as const;

const PATTERN_PROPERTIES = {
  pattern: {
    type: "string",
    description: "Regex. Spaces match any whitespace.",
  },
  fixed: { type: "boolean", description: "Match literal text." },
  ignore_case: { type: "boolean", description: "Ignore case; default smart case." },
  word: { type: "boolean", description: "Match whole words." },
} as const;

const READ_FROM = "Resume from next.";
const LIST_AFTER = "Continue with next.";

const EXCERPT_BYTES = {
  type: "integer",
  minimum: 0,
  description: "UTF-8 bytes per hit. Use 0 for locators only.",
} as const;

const QUERY = {
  type: "string",
  description: "Keywords or a question. Double-quote a phrase for adjacent words in order.",
} as const;

export const TOOL_DEFINITIONS = deepFreeze([
  {
    name: "library_search",
    description:
      'Search saved documents. A single query can return bilingual facets and a decision chain in evidence. Verify sources with library_read. Check confident and missing evidence. Use group "document" for a list.',
    inputSchema: {
      type: "object",
      properties: {
        query: QUERY,
        queries: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          maxItems: SEARCH_MAX_QUERIES,
          description: "Alternate phrasings or translations (1024 bytes each).",
        },
        question: {
          type: "string",
          description: "Original question for intent and ranking. Also works alone.",
        },
        group: { type: "string", enum: ["document"], description: "Rank documents, never cut by score." },
        deep: {
          type: "boolean",
          description: `Recall ${candidateDepth(true)} candidates per list instead of ${candidateDepth(false)}.`,
        },
        rerank_pool: {
          type: "integer",
          minimum: 1,
          maximum: SEARCH_CANDIDATES,
          description: `Eligible passages to score; default ${RERANK_DEFAULT_POOL}.`,
        },
        rerank: {
          type: "boolean",
          description: "Off for quoted phrases. Try false for more matches after confident: false.",
        },
        scope: {
          type: "string",
          enum: ["project", "user", "all"],
          description: "Default: project + user; never other registered projects (run from that project's directory).",
        },
        kind: {
          type: "string",
          enum: [...DOC_KINDS],
          description: "Kind; books/standards without Abstract+References are notes.",
        },
        folder: { type: "string", description: "Folder key from by_folder or ~/path." },
        max_excerpt_bytes: EXCERPT_BYTES,
        limit: {
          type: "integer",
          minimum: 1,
          maximum: SEARCH_MAX_LIMIT,
          description: `Max hits; default ${resultLimit()} passages or ${resultLimit(undefined, "document")} documents.`,
        },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: "library_read",
    description: "Read a passage by doc and chunk, PDF page or section. Defaults to the start.",
    inputSchema: {
      type: "object",
      properties: {
        doc: { type: "string", description: "Document ID from search, grep or catalog." },
        version: {
          type: "string",
          description: "Pin the version in docs[doc]; default current.",
        },
        chunk: { type: "integer", minimum: 0, description: "Zero-based chunk index." },
        page: { type: "integer", minimum: 1, description: "One-based PDF page." },
        section: { type: "integer", minimum: 0, description: "Zero-based outline index." },
        from: { type: "string", description: READ_FROM },
        before: {
          type: "integer",
          minimum: 0,
          description: "Preceding units; default 0, no max.",
        },
        after: {
          type: "integer",
          minimum: 0,
          description: "Following units; default 0, no max.",
        },
        max_bytes: { type: "integer", description: "UTF-8 budget; default 16384, no max." },
        outline: {
          type: "boolean",
          description: "Add the outline; alone, return only the outline.",
        },
      },
      required: ["doc"],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: "library_catalog",
    description: "Browse titles or count documents.",
    inputSchema: {
      type: "object",
      properties: {
        kind: {
          type: "string",
          enum: [...DOC_KINDS],
          description: "Document kind.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          description: "Page size; default 50, no max.",
        },
        after: { type: "string", description: LIST_AFTER },
        title: {
          type: "string",
          description: "Title substring, ignoring case.",
        },
        folder: {
          type: "string",
          description: "Folder key from by_folder or ~/path.",
        },
        count_by: {
          type: "string",
          enum: ["kind", "folder", "both"],
          description: "Count groups instead of listing rows.",
        },
        fields: {
          type: "array",
          items: { type: "string", enum: ["doc", "title", "source", "kind", "bytes"] },
          minItems: 1,
          maxItems: 5,
          uniqueItems: true,
          description: "Column list; doc always included.",
        },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: "session_search",
    description:
      "Find prior work with query. Verify evidence chains with session_read. A false confident flag means support is insufficient. Omit search terms to list recent sessions.",
    inputSchema: {
      type: "object",
      properties: {
        query: QUERY,
        queries: {
          type: "array",
          items: { type: "string" },
          minItems: 0,
          maxItems: SESSION_MAX_QUERIES,
          description: "Alternate phrasings or translations (1024 bytes each).",
        },
        harness: {
          type: "string",
          enum: [...HARNESSES],
          description: "Agent program.",
        },
        cwd: { type: "string", description: "Absolute directory and subfolders." },
        since: { type: "string", description: "Start: local YYYY-MM-DD or ISO timestamp." },
        until: { type: "string", description: "End: local YYYY-MM-DD or ISO timestamp." },
        after: { type: "string", description: LIST_AFTER },
        parent: { type: "string", description: "Children of this session ID." },
        session: {
          type: "string",
          description: "One session; no 3-hit cap.",
        },
        file: { type: "string", description: "Sessions that mention this file path." },
        except_session: { type: "string", description: "Skip this session ID." },
        role: {
          type: "string",
          enum: ["dialogue", "user", "assistant", "tool", "all"],
          description: "Defaults to dialogue. Use all for tools too.",
        },
        subagents: { type: "boolean", description: "Include child sessions; off unless parent is set." },
        group: { type: "string", enum: ["session"], description: "Collect hits under each session." },
        project: {
          type: "boolean",
          description: "Registered project of the server root/cwd.",
        },
        max_excerpt_bytes: EXCERPT_BYTES,
        limit: { type: "integer", minimum: 1, description: "Hits or sessions. Default 8." },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: "session_read",
    description: "Read one hit with session and at. Add before or after for context. Use tail for recent entries.",
    inputSchema: {
      type: "object",
      properties: {
        session: { type: "string", description: "Session ID, unique native ID or child alias." },
        at: { type: "integer", minimum: 0, description: "One entry (0-based)." },
        from: { type: "integer", minimum: 0, description: READ_FROM },
        tail: { type: "integer", minimum: 1, description: "Last N entries matching role." },
        before: { type: "integer", minimum: 0, description: "Entries before at. Default 0." },
        after: {
          type: "integer",
          minimum: 0,
          description: "Entries after at (default 0) or from (fill byte budget).",
        },
        role: {
          type: "string",
          enum: ["dialogue", "user", "assistant", "tool", "all"],
          description: "Default all; at is always included.",
        },
        whole: { type: "boolean", description: "Read all entries; set max_bytes to page through them." },
        results: {
          type: "boolean",
          description: "Include tool output when the source file matches; default false.",
        },
        outline: { type: "boolean", description: "Entry previews (~120B each) without full text." },
        max_bytes: {
          type: "integer",
          description: `UTF-8 budget; default ${SESSION_READ_TOOL_BYTES}, no max.`,
        },
      },
      required: ["session"],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: "library_grep",
    description: "Find or count exact text or regular expressions in documents and PDFs.",
    inputSchema: {
      type: "object",
      properties: {
        ...PATTERN_PROPERTIES,
        path: { type: "string", description: "Source/folder key, absolute or ~/ path." },
        kind: { type: "string", enum: [...DOC_KINDS], description: "Document kind." },
        list: {
          type: "string",
          enum: ["lines", "documents"],
          description: "Use documents for titles and line counts.",
        },
        limit: { type: "integer", minimum: 0, description: "Rows to list; default 100, no max." },
        per_document: { type: "integer", minimum: 1, description: "Line limit per document." },
        context: { type: "integer", minimum: 0, maximum: GREP_MAX_CONTEXT, description: "Lines around each match." },
      },
      required: ["pattern"],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: "session_grep",
    description: "Find or count exact text or regular expressions in sessions, including tools and subagents.",
    inputSchema: {
      type: "object",
      properties: {
        ...PATTERN_PROPERTIES,
        session: { type: "string", description: "Search one session." },
        parent: { type: "string", description: "Search this parent's children." },
        harness: { type: "string", enum: [...HARNESSES], description: "Agent program." },
        cwd: { type: "string", description: "Absolute directory and subfolders." },
        project: { type: "boolean", description: "Use the server directory's registered project." },
        since: { type: "string", description: "Start: local YYYY-MM-DD or ISO timestamp." },
        until: { type: "string", description: "End: local YYYY-MM-DD or ISO timestamp." },
        role: {
          type: "string",
          enum: ["dialogue", "user", "assistant", "tool", "all"],
          description: "Default: all roles.",
        },
        subagents: { type: "boolean", description: "Include child sessions; default true." },
        list: { type: "string", enum: ["entries", "sessions"], description: "sessions: counts only." },
        limit: { type: "integer", minimum: 0, description: "Rows to list; default 100, no max." },
        per_session: { type: "integer", minimum: 1, description: "Entry limit per session." },
      },
      required: ["pattern"],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
] as const);

export type ToolName = (typeof TOOL_DEFINITIONS)[number]["name"];

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const inner of Object.values(value)) deepFreeze(inner);
    Object.freeze(value);
  }
  return value;
}
