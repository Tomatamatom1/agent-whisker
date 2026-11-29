import {
  EXTRACT_MAX_ITEM_BYTES,
  EXTRACT_MAX_MEDIA,
  EXTRACT_MAX_TOTAL_BYTES,
  extractFromLibrary,
  type Store,
} from "@agent-whisker/core";
import { MCP_MAX_TIER, type ToolContext } from "./context.ts";

export const EXTRACTION_TOOL_DEFINITION = {
  name: "library_extract",
  description: `Extract typed fields from one library document with Clairic (${EXTRACT_MAX_ITEM_BYTES / 1_048_576} MiB per item, ${EXTRACT_MAX_TOTAL_BYTES / 1_048_576} MiB total). Only a loopback endpoint may receive non-open documents.`,
  annotations: { readOnlyHint: true },
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["doc", "fields"],
    properties: {
      doc: { type: "string", description: "Document ID from library_search or library_catalog." },
      pages: {
        type: "array",
        items: { type: "integer", minimum: 1 },
        minItems: 1,
        maxItems: EXTRACT_MAX_MEDIA,
        description: "1-based PDF pages to render and extract (at most 4).",
      },
      section: { type: "integer", minimum: 0, description: "0-based outline section (for text/Markdown documents)." },
      chunk: { type: "integer", minimum: 0, description: "0-based chunk ordinal (for text/Markdown documents)." },
      fields: {
        type: "object",
        description: "Typed Clairic field schema, e.g. { revenue: { type: 'number', instructions: '...' } }.",
      },
      state: { type: "string", description: "Optional context or disambiguation note passed alongside the document." },
      source_only: {
        type: "boolean",
        description: "Require values literally printed on the page (returns null otherwise).",
      },
      reference_date: { type: "string", description: "Optional YYYY-MM-DD reference date for relative dates." },
    },
  },
} as const;

export function runExtract(store: Store, args: Record<string, unknown>, context: ToolContext) {
  const project = store.resolveProject({ cwd: context.cwd, maxTier: MCP_MAX_TIER });
  return extractFromLibrary(store, context.host, {
    scopes: project ? [project.scope, "user"] : ["user"],
    maxTier: MCP_MAX_TIER,
    docId: args.doc as string,
    fields: args.fields as Record<string, unknown>,
    pages: args.pages as number[] | undefined,
    section: args.section as number | undefined,
    chunk: args.chunk as number | undefined,
    state: args.state as string | undefined,
    sourceOnly: args.source_only as boolean | undefined,
    referenceDate: args.reference_date as string | undefined,
  });
}
