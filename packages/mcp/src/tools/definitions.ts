// Every description and schema is text a model reads, and its bytes are pinned by the MCP tests. The bounds and enums
// core also enforces are core's constants, so that no schema can drift from what core accepts.
import {
  DOC_KINDS,
  GREP_MAX_CONTEXT,
  HARNESSES,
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
    description: "Regex pattern (spaces match any whitespace; set fixed: true for literal text).",
  },
  fixed: { type: "boolean", description: "Match literal text." },
  ignore_case: { type: "boolean", description: "Ignore case; default smart case." },
  word: { type: "boolean", description: "Match whole words." },
} as const;

const READ_FROM = "Pass returned 'next' cursor to continue reading.";
const LIST_AFTER = "Pass returned 'next' cursor to list further.";

/**
 * Library tools carry a `library_` prefix because Codex shows a tool's own name inside its server namespace and
 * clients' tool search matches on names, where a bare `search` or `read` says nothing about what is searched.
 * Each description starts with when to use the tool and how it differs from its siblings: Claude Code's tool search
 * matches only the first 4096 characters of a description, and Codex's indexes whole descriptions. Lazy clients may
 * read only schemas, so each field is described. Each rule is said once, since a client that loads every definition
 * pays for every copy on each request. No description states a rule against combining arguments: such a call runs,
 * and its note says what it ignored, so the rule costs context only when it matters. The grep tools come last, so that
 * the others keep their places. Return sizes have no maximum, and the agent decides how much its task needs; only
 * library_grep's context has one, since it multiplies every listed match. max_bytes declares no minimum because core
 * raises a smaller budget to its own and the answer says so.
 */
export const TOOL_DEFINITIONS = deepFreeze([
  {
    name: "library_search",
    description:
      'Find library passages that answer a question, ranked and cut by a judge. List documents with group: "document". Top 3 hits include context; context.in points to hits[in].text.',
    inputSchema: {
      type: "object",
      properties: {
        question: {
          type: "string",
          description: "The user's question in natural language (any language); the judge ranks hits by it.",
        },
        queries: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          maxItems: SEARCH_MAX_QUERIES,
          description: "1-8 keyword phrasings of question (query both languages in bilingual libraries; <=1024B each).",
        },
        group: { type: "string", enum: ["document"], description: "Return matching documents; judged, never cut." },
        rerank: {
          type: "boolean",
          description:
            "Keep default. false shows keyword matches the judge cut; only after confident: false or rerank.underThreshold > 0.",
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
        max_excerpt_bytes: {
          type: "integer",
          minimum: 0,
          description: "UTF-8 bytes per hit; 0 for locators only, no max.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: SEARCH_MAX_LIMIT,
          description: "Max hits; default 8 passages or 20 documents. Above 20, the judge reads that many.",
        },
      },
      required: ["question", "queries"],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: "library_read",
    description:
      "Open a library hit by chunk, PDF page or section; default: start at top. Read only what you need. Chunk reads give [first, last] and chunk_count.",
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
    description: "Browse library titles or count documents without searching their text.",
    inputSchema: {
      type: "object",
      properties: {
        kind: {
          type: "string",
          enum: [...DOC_KINDS],
          description: "Filter by document kind.",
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
      "Find work and decisions in retained Claude Code, Codex, pi, Antigravity and DeepSeek Harness sessions. Omit queries to list recent sessions.",
    inputSchema: {
      type: "object",
      properties: {
        queries: {
          type: "array",
          items: { type: "string" },
          minItems: 0,
          maxItems: SESSION_MAX_QUERIES,
          description: "Keyword phrasings, up to 1024 bytes each.",
        },
        harness: {
          type: "string",
          enum: [...HARNESSES],
          description: "Filter by agent program.",
        },
        cwd: { type: "string", description: "Absolute directory and descendants." },
        since: { type: "string", description: "Start: local YYYY-MM-DD or ISO timestamp." },
        until: { type: "string", description: "End: local YYYY-MM-DD or ISO timestamp." },
        after: { type: "string", description: LIST_AFTER },
        parent: { type: "string", description: "Children of this session ID." },
        session: {
          type: "string",
          description: "One session; no 3-hit cap.",
        },
        role: {
          type: "string",
          enum: ["dialogue", "user", "assistant", "tool", "all"],
          description: "Default: user + assistant; all includes tools.",
        },
        subagents: { type: "boolean", description: "Include child sessions; off unless parent is set." },
        group: { type: "string", enum: ["session"], description: "Collect hits under each session." },
        project: {
          type: "boolean",
          description: "Registered project of the server root/cwd.",
        },
        limit: { type: "integer", minimum: 1, description: "Hits or sessions; default 8, no max." },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: "session_read",
    description:
      "Read around a session hit or from the tail. Read only what you need. Check entries and bytes before a whole read.",
    inputSchema: {
      type: "object",
      properties: {
        session: { type: "string", description: "Session ID, unique native ID or child alias." },
        at: { type: "integer", minimum: 0, description: "Center entry (0-based; default 0)." },
        from: { type: "integer", minimum: 0, description: READ_FROM },
        tail: { type: "integer", minimum: 1, description: "Last N entries matching role." },
        before: { type: "integer", minimum: 0, description: "Entries preceding at; default 2, no max." },
        after: {
          type: "integer",
          minimum: 0,
          description: "Entries after at (default 8) or from (fill byte budget); no max.",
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
    description:
      "Locate and count exact matches for a regular expression or literal text in library documents, including PDFs.",
    inputSchema: {
      type: "object",
      properties: {
        ...PATTERN_PROPERTIES,
        path: { type: "string", description: "Source/folder key, absolute or ~/ path." },
        kind: { type: "string", enum: [...DOC_KINDS], description: "Filter by document kind." },
        list: { type: "string", enum: ["lines", "documents"], description: "documents: counts only." },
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
    description:
      "Locate and count exact matches for a regular expression or literal text in session history, including tools and subagents.",
    inputSchema: {
      type: "object",
      properties: {
        ...PATTERN_PROPERTIES,
        session: { type: "string", description: "Search one session." },
        parent: { type: "string", description: "Search this parent's children." },
        harness: { type: "string", enum: [...HARNESSES], description: "Filter by agent program." },
        cwd: { type: "string", description: "Absolute directory and descendants." },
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
