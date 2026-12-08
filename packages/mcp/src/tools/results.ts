import { initCreatesStore, type StoreError } from "@agent-whisker/core";

const NOT_A_STORE_TEXT = "NotAStore: agent-whisker is not initialised on this device; run: agent-whisker init";

export type ToolResult = { content: [{ type: "text"; text: string }]; isError?: true };

export function textResult(value: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value) }] };
}

export function errorResult(code: string, message: string): ToolResult {
  return { content: [{ type: "text", text: `${code}: ${message.replace(/[\r\n]+/g, " ")}` }], isError: true };
}

/** The init text only where init would create the store; init refuses the other NotAStore cases. */
export function storeErrorResult(error: StoreError, home: string): ToolResult {
  if (error.code === "NotAStore" && initCreatesStore(home))
    return { content: [{ type: "text", text: NOT_A_STORE_TEXT }], isError: true };
  return errorResult(error.code, error.message);
}
