import { openStore, type ResolvedProject, type Store, type Tier } from "@agent-whisker/core";
import type { CommandContext } from "./command.ts";

/** The same as MCP. */
export const VIEW_MAX_TIER: Tier = "personal";

/**
 * yieldCheck is false: CLI commands run synchronously to completion, so the yield timer could never fire. Read commands
 * skip quick_check, which on every command slowed a search from tens of milliseconds to half a second.
 */
export function withStore<T>(ctx: CommandContext, fn: (store: Store) => T): T {
  const store = openStore({
    observers: ctx.observers,
    home: ctx.home,
    check: ctx.checksIntegrity,
    yieldCheck: false,
    agents: ctx.agents,
  });
  try {
    return fn(store);
  } finally {
    store.close();
  }
}

export type View = { project: ResolvedProject | null; scopes: string[]; maxTier: Tier };

export function currentView(store: Store, cwd: string): View {
  const project = store.resolveProject({ cwd, maxTier: VIEW_MAX_TIER });
  return { project, scopes: project === null ? ["user"] : [project.scope, "user"], maxTier: VIEW_MAX_TIER };
}
