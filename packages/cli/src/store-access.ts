// Opens the data directory for commands and derives the visible scopes and tier ceiling from the working directory.
// The handle is closed when the call ends; when no project resolves, no access to other projects is guessed.
import { openStore, type ResolvedProject, type Store, type Tier } from "@agent-whisker/core";
import type { CommandContext } from "./command.ts";

/** The tier ceiling for CLI document reads: personal, the same as MCP. */
export const VIEW_MAX_TIER: Tier = "personal";

/**
 * Opens the data directory at ctx.home, passes the handle to fn and closes it once fn returns or throws. Returns fn's
 * result; errors thrown by fn propagate unchanged.
 *
 * openStore options: yieldCheck is false, because CLI commands run synchronously to completion and the yield timer
 * could never fire meanwhile; the check before each call (MaintenanceInProgress when maintenance is requested) still
 * runs. check is ctx.checksIntegrity, as the command declares: only the journal-writing ingest and project run
 * quick_check (they do not touch index.db, so it covers only journal.db and state.db); read commands (search, read,
 * catalog, index) skip it, since running it on every command slowed a search from tens of milliseconds to half a second.
 * observers comes from ctx.observers unchanged and applies only to the handle this command opens; omitted means none.
 * Throws openStore's errors (NotAStore → runCli returns 3; MaintenanceInProgress, Corrupt, StoreTooNew, … → 1).
 * Side effects: those of openStore (takes the shared lock, creates derived/ if missing, cleans up old temporary
 * files), released on close.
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

/** A caller's view: the current project (null when none is found), the list of scopes, and the tier ceiling. */
export type View = { project: ResolvedProject | null; scopes: string[]; maxTier: Tier };

/**
 * Derives the view from the working directory cwd (an absolute path) through store.resolveProject({ cwd, maxTier:
 * personal }): scopes are [the project's scope, "user"] when a project is found, otherwise ["user"]. The tier ceiling
 * is personal.
 * Throws resolveProject's errors (InvalidArgument when cwd is not absolute; Busy; Closed, MaintenanceInProgress).
 * Writes no journal events (the projection catch-up writes state.db).
 */
export function currentView(store: Store, cwd: string): View {
  const project = store.resolveProject({ cwd, maxTier: VIEW_MAX_TIER });
  return { project, scopes: project === null ? ["user"] : [project.scope, "user"], maxTier: VIEW_MAX_TIER };
}
