// What a tool call runs with: its environment (ToolContext) and the tier every library read in it takes
// (MCP_MAX_TIER). The library tools resolve the project from the call's working directory at that tier, so no call
// chooses its project or tier.
import type { AgentsSetting, Host, StoreError, Tier } from "@agent-whisker/core";

/** Fixed maximum tier: personal. MCP exposes neither sensitive data nor private agent:<name> scopes. */
export const MCP_MAX_TIER: Tier = "personal";

/**
 * callTool environment: store path (or resolveHome error), this call's absolute working directory, reranking, semantic
 * and extraction Host fields: env (switches, gateway and embedding endpoint addresses/models, the rerank key), rerankKey
 * (the key kept for the URL's address when env has none), fetch (requests), embedTimeouts (the embedding request's
 * deadline, overridden in tests), run (qpdf PDF slicing for library_extract), now (timing), and homeDir, against which
 * the library tools resolve `~/` locations to check a document's file.
 */
export type ToolContext = {
  home: string | StoreError;
  cwd: string;
  host: Pick<Host, "env" | "rerankKey" | "fetch" | "embedTimeouts" | "run" | "now" | "homeDir">;
  /** The agent programs the session tools work with (core's agentsSetting); default all. */
  agents?: AgentsSetting;
};
