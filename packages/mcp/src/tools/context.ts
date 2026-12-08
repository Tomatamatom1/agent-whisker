// No call chooses its project or tier: the library tools resolve the project from the call's working directory.
import type { AgentsSetting, Host, StoreError, Tier } from "@agent-whisker/core";

/** MCP exposes neither sensitive data nor private agent:<name> scopes. */
export const MCP_MAX_TIER: Tier = "personal";

export type ToolContext = {
  home: string | StoreError;
  cwd: string;
  host: Pick<Host, "env" | "rerankKey" | "fetch" | "embedTimeouts" | "run" | "now" | "homeDir">;
  /** Default all. */
  agents?: AgentsSetting;
};
