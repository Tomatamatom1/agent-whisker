// No call chooses its project or tier: the library tools resolve the project from the call's working directory.
import type { AgentsSetting, Harness, Host, SessionSearchQuery, StoreError, Tier } from "@agent-whisker/core";

/** MCP exposes neither sensitive data nor private agent:<name> scopes. */
export const MCP_MAX_TIER: Tier = "personal";

export type ToolContext = {
  home: string | StoreError;
  cwd: string;
  host: Pick<Host, "env" | "rerankKey" | "fetch" | "embedTimeouts" | "run" | "now" | "homeDir">;
  /** Default all. */
  agents?: AgentsSetting;
};

export function callingSession(env: Host["env"]): SessionSearchQuery["caller"] {
  const sources: [Harness, string | undefined][] = [
    ["claude", env.CLAUDE_CODE_SESSION_ID ?? (env.CLAUDECODE === "1" ? env.AGENT_WHISKER_TASK_SESSION : undefined)],
    ["pi", env.PI_SESSION_ID],
    ["antigravity", env.ANTIGRAVITY_CONVERSATION_ID],
    ["dsh", env.DSH_AGENT_WHISKER_TASK_SESSION ?? env.DSH_SESSION_ID],
    ["codex", env.CODEX_SESSION_ID ?? env.CODEX_THREAD_ID],
  ];
  for (const [harness, nativeId] of sources) {
    if (nativeId && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,511}$/.test(nativeId)) return { harness, nativeId };
  }
  return undefined;
}
