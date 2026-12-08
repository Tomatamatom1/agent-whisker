// Projects project registration and aliases, and resolves alias ownership across projects. Deactivation keeps names
// and aliases but excludes them from ordinary lookup.
import type { DatabaseSync } from "node:sqlite";
import { checkProjectId, fitsStringRules, type Tier } from "../ids.ts";
import type { ReduceResult, Reducer, ReducerView, ReplayEvent } from "../replay.ts";

const ALIAS_TYPES = ["git", "path"] as const;
type AliasType = (typeof ALIAS_TYPES)[number];

const KINDS: ReadonlySet<string> = new Set([
  "project.put",
  "project.alias",
  "project.unalias",
  "project.remove",
  "project.restore",
]);

/**
 * project.alias records a claim without creating a project row. Extra payload keys are ignored for forward
 * compatibility. Bump version when transitions change, so state.db is rebuilt.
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

/** name must be well-formed: SQLite would replace lone surrogates, changing it. */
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
 * A repeated claim keeps its original seq. A retracted claim is deleted (applyUnalias), so a later claim takes its own.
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

/** No matching row is an intentional no-op: the claim may sit in a higher view only. */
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

/** deviceId is empty except for path aliases, which are device-specific. */
export type Alias = { type: AliasType; value: string; deviceId: string };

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

function projectIdOfScope(scope: string): string | null {
  return scope.startsWith("project:") ? scope.slice("project:".length) : null;
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

export type AliasQuery = { type: AliasType; value: string; deviceId?: string; maxTier: Tier };

export type ProjectsQuery = { maxTier: Tier; removed?: boolean };

export type ProjectRecord = {
  projectId: string;
  scope: string;
  name: string;
};

/** The latest claim owns an alias. removed considers only deregistered projects' claims instead. */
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

/** Alias-only claims are not project rows. Pass a checkProjectsQuery result. */
export function projectsQuery(db: DatabaseSync, query: ProjectsQuery): ProjectRecord[] {
  return db
    .prepare("SELECT scope, name FROM projects WHERE max_tier = ? AND removed = ? ORDER BY scope")
    .all(query.maxTier, query.removed === true ? 1 : 0)
    .map((row) => {
      const scope = String(row.scope);
      return { projectId: checkProjectId(projectIdOfScope(scope)), scope, name: String(row.name) };
    });
}
