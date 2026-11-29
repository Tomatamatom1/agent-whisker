// Projects project registration, aliases, and deactivation and resolves alias ownership across projects.
// Deactivation keeps names and aliases but excludes them from ordinary lookup. Repeated claims keep their original
// seq; a retracted claim is deleted, so a later claim takes its own.
import type { DatabaseSync } from "node:sqlite";
import { checkProjectId, fitsStringRules, type Tier } from "../ids.ts";
import type { ReduceResult, Reducer, ReducerView, ReplayEvent } from "../replay.ts";

/** Supported alias kinds: a git remote, or a directory on one device. */
const ALIAS_TYPES = ["git", "path"] as const;
/** An alias kind. */
type AliasType = (typeof ALIAS_TYPES)[number];

/** Supported registration, alias, and deactivation events. */
const KINDS: ReadonlySet<string> = new Set([
  "project.put",
  "project.alias",
  "project.unalias",
  "project.remove",
  "project.restore",
]);

/**
 * Reduce registry events within the current view. project.put inserts or updates
 * the project name. project.alias records a claim without creating a project row.
 * project.unalias deletes this project's claim of the alias, if any; other projects'
 * claims stay. project.remove and project.restore set or clear the flag on an
 * existing project.
 *
 * scope must be project:<project-id> and subject must be that ID; invalid events
 * are reported as malformed (<kind>!). Ignore extra payload keys for forward
 * compatibility. Bump the reducer version when transitions change to rebuild state.
 */
export const registryReducer: Reducer = {
  stream: "registry",
  version: 4,
  tables: ["projects", "project_aliases"],
  kinds: KINDS,
  apply(view: ReducerView, event: ReplayEvent, payload: Readonly<Record<string, unknown>>): ReduceResult {
    if (projectIdOfScope(view.scope) !== event.subject) return "malformed";
    if (event.kind === "project.put") return applyPut(view, payload);
    if (event.kind === "project.alias") return applyAlias(view, event, payload);
    if (event.kind === "project.unalias") return applyUnalias(view, payload);
    view.db
      .prepare("UPDATE projects SET removed = ? WHERE max_tier = ? AND scope = ?")
      .run(event.kind === "project.remove" ? 1 : 0, view.maxTier, view.scope);
    return "applied";
  },
};

/**
 * Read the project.put name. It must be a well-formed Unicode string so SQLite
 * does not replace lone surrogates and change the stored name.
 */
function applyPut(view: ReducerView, payload: Readonly<Record<string, unknown>>): ReduceResult {
  const name = payload.name;
  if (typeof name !== "string" || !name.isWellFormed()) return "malformed";
  view.db
    .prepare(
      `INSERT INTO projects(max_tier, scope, name) VALUES (?, ?, ?)
       ON CONFLICT(max_tier, scope) DO UPDATE SET name = excluded.name`,
    )
    .run(view.maxTier, view.scope, name);
  return "applied";
}

/**
 * Validate the project.alias payload through readAlias. Record the claim with the
 * event's seq. Repeated claims by the same project leave the existing row
 * unchanged. Replay order means that row has the smallest seq.
 */
function applyAlias(view: ReducerView, event: ReplayEvent, payload: Readonly<Record<string, unknown>>): ReduceResult {
  const alias = readAlias(payload.alias);
  if (alias === null) return "malformed";
  view.db
    .prepare(
      `INSERT INTO project_aliases(max_tier, scope, type, value, device_id, seq)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(max_tier, scope, type, value, device_id) DO NOTHING`,
    )
    .run(view.maxTier, view.scope, alias.type, alias.value, alias.deviceId, event.seq);
  return "applied";
}

/**
 * Validate the project.unalias payload, { alias }, through readAlias and delete this project's row for exactly that
 * alias in this view. No matching row is an intentional no-op: the claim may sit in a higher view only.
 */
function applyUnalias(view: ReducerView, payload: Readonly<Record<string, unknown>>): ReduceResult {
  const alias = readAlias(payload.alias);
  if (alias === null) return "malformed";
  view.db
    .prepare(
      `DELETE FROM project_aliases
        WHERE max_tier = ? AND scope = ? AND type = ? AND value = ? AND device_id = ?`,
    )
    .run(view.maxTier, view.scope, alias.type, alias.value, alias.deviceId);
  return "applied";
}

/** Alias identity: type, value, and deviceId. deviceId is empty except for path aliases. */
export type Alias = { type: AliasType; value: string; deviceId: string };

/**
 * Read and validate an alias payload, returning null if malformed. Require an
 * object with type, value, and deviceId; ignore extra keys. type must be git
 * or path. value must be a valid nonempty string. Both value and deviceId follow
 * the common string rules because they are key fields. Require deviceId for
 * paths and an empty string otherwise: paths are device-specific, and an empty
 * alias has no meaning.
 */
function readAlias(value: unknown): Alias | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const alias = value as Record<string, unknown>;
  const type = alias.type;
  if (typeof type !== "string" || !(ALIAS_TYPES as readonly string[]).includes(type)) return null;
  if (!fitsStringRules(alias.value) || alias.value === "") return null;
  if (!fitsStringRules(alias.deviceId)) return null;
  if (type === "path" ? alias.deviceId === "" : alias.deviceId !== "") return null;
  return { type: type as AliasType, value: alias.value, deviceId: alias.deviceId };
}

/** Extract the project ID from a project:<project-id> scope, or return null. */
function projectIdOfScope(scope: string): string | null {
  return scope.startsWith("project:") ? scope.slice("project:".length) : null;
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

/** Arguments to resolveAliasQuery. Require deviceId for path and omit it or leave it empty otherwise. */
export type AliasQuery = { type: AliasType; value: string; deviceId?: string; maxTier: Tier };

/** Arguments to store.state.projects. */
export type ProjectsQuery = { maxTier: Tier; removed?: boolean };

/** A project row in one projection view. */
export type ProjectRecord = {
  /** Project ID, p_…. */
  projectId: string;
  /** Scope of this project, project:<project-id>. */
  scope: string;
  /** Name from the last project.put in seq order. */
  name: string;
};

/**
 * Resolve an alias in query.maxTier by choosing the claim with the greatest seq: the
 * latest claim owns it. Return null when no project claims the alias.
 *
 * Read-only in the state.db projection transaction; pass a validated query.
 * For removed, consider only inactive aliases so registration can reuse their projects.
 */
export function resolveAliasQuery(db: DatabaseSync, query: Required<AliasQuery>, removed = false): string | null {
  const row = db
    .prepare(
      `SELECT a.scope FROM project_aliases a
        LEFT JOIN projects p ON p.max_tier = a.max_tier AND p.scope = a.scope
        WHERE a.max_tier = ? AND a.type = ? AND a.value = ? AND a.device_id = ?
          AND coalesce(p.removed, 0) = ?
        ORDER BY a.seq DESC LIMIT 1`,
    )
    .get(query.maxTier, query.type, query.value, query.deviceId, removed ? 1 : 0);
  return row === undefined ? null : (projectIdOfScope(String(row.scope)) ?? null);
}

/**
 * List active projects in query.maxTier by scope; removed lists only inactive projects.
 * Alias-only claims are not project rows. Read-only in the state.db projection
 * transaction; pass a validated checkProjectsQuery result.
 */
export function projectsQuery(db: DatabaseSync, query: ProjectsQuery): ProjectRecord[] {
  return db
    .prepare("SELECT scope, name FROM projects WHERE max_tier = ? AND removed = ? ORDER BY scope")
    .all(query.maxTier, query.removed === true ? 1 : 0)
    .map((row) => {
      const scope = String(row.scope);
      return { projectId: checkProjectId(projectIdOfScope(scope)), scope, name: String(row.name) };
    });
}
