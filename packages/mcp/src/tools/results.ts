// The tools/call result on the wire: one text content item, compact JSON on success; on failure isError: true with
// `<code>: <message>` on one line, or, for a data directory init creates a store in, a fixed text naming init.
import { initCreatesStore, type StoreError } from "@agent-whisker/core";

/** Text returned for a NotAStore that init remedies (storeErrorResult). */
const NOT_A_STORE_TEXT = "NotAStore: agent-whisker is not initialised on this device; run: agent-whisker init";

/** tools/call result: exactly one text content item; isError: true only on failure. */
export type ToolResult = { content: [{ type: "text"; text: string }]; isError?: true };

/** Success result: serialize value as compact JSON. */
export function textResult(value: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value) }] };
}

/** Error result: `<code>: <description>` with isError: true. Replace newlines with spaces for a single-line error. */
export function errorResult(code: string, message: string): ToolResult {
  return { content: [{ type: "text", text: `${code}: ${message.replace(/[\r\n]+/g, " ")}` }], isError: true };
}

/**
 * Convert StoreError to an error result: the fixed init text for a NotAStore when init would create a store in the
 * data directory home (core's initCreatesStore: it does not exist or is an empty directory), as the CLI's runCli
 * prints its init line; `<code>: <message>` for every other error, among them a store of an earlier format, whose
 * message says it is converted once, and the other NotAStore cases, which init refuses (a directory holding other
 * files, a store missing a file). Reads the directory only, for a NotAStore.
 */
export function storeErrorResult(error: StoreError, home: string): ToolResult {
  if (error.code === "NotAStore" && initCreatesStore(home))
    return { content: [{ type: "text", text: NOT_A_STORE_TEXT }], isError: true };
  return errorResult(error.code, error.message);
}
