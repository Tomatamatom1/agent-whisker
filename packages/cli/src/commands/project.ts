// Registers, lists and resolves projects for a working directory; remove/restore toggle the registration and never
// delete project materials; path list/add/remove show, extend and trim the directories this device finds a project
// from.
// The project-root search has a depth limit, and a `.git` directory or file both mark a repository.

import { statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Store } from "@agent-whisker/core";
import {
  type Command,
  type CommandContext,
  displayField,
  EXIT,
  parseCommandArgs,
  UsageError,
  writeResult,
} from "../command.ts";
import { realOrSelf } from "../paths.ts";
import { VIEW_MAX_TIER, withStore } from "../store-access.ts";

/** How many levels up the repository-root search looks: 64, the same as core's MAX_PARENT_LEVELS. */
const REPO_ROOT_MAX_LEVELS = 64;

/** The `project` entry in the command table. */
export const projectCommand: Command = {
  name: "project",
  summary: "Register, find, remove, or restore a project, and list, add or remove the paths it is found from",
  usage: [
    "agent-whisker project add [<dir>] [--name <name>]",
    "agent-whisker project list [--removed]",
    "agent-whisker project show",
    "agent-whisker project remove|restore <project-id>",
    "agent-whisker project path list <project-id>",
    "agent-whisker project path add <project-id> [<dir>]",
    "agent-whisker project path remove <project-id> <dir>",
  ].join("\n"),
  needsStore: true,
  checksIntegrity: true,
  run(ctx) {
    const [sub, ...rest] = ctx.args;
    if (sub === "add") return add(ctx, rest);
    if (sub === "list") return list(ctx, rest);
    if (sub === "show") return show(ctx, rest);
    if (sub === "remove" || sub === "restore") return setRemoved(ctx, rest, sub === "remove");
    if (sub === "path") return pathCommand(ctx, rest);
    if (sub === undefined) throw new UsageError("project needs a subcommand: add, list, show, remove, restore or path");
    throw new UsageError(`unknown subcommand '${displayField(sub)}'; use add, list, show, remove, restore or path`);
  },
};

function add(ctx: CommandContext, args: readonly string[]): number {
  const { values, positionals } = parseCommandArgs(args, { name: { type: "string" } }, { min: 0, max: 1 });
  const given = positionals[0];
  return withStore(ctx, (store) => {
    const root = given === undefined ? repoRootOrSelf(ctx.cwd) : resolve(ctx.cwd, given);
    const result = store.addProject({
      root,
      ...(values.name === undefined ? {} : { name: values.name }),
      actor: "human",
      entry: "cli",
    });
    const name = displayField(nameOf(store, result.projectId));
    const head = result.created
      ? `created project ${result.projectId} (${name})`
      : `project ${result.projectId} (${name}) is already registered at ${displayField(realOrSelf(root))}`;
    const aliases = result.aliasesAdded.map((alias) => `added alias ${alias.type} ${displayField(alias.value)}`);
    writeResult(ctx, result, [head, ...aliases]);
    return EXIT.ok;
  });
}

function list(ctx: CommandContext, args: readonly string[]): number {
  const { values } = parseCommandArgs(args, { removed: { type: "boolean" } }, { min: 0, max: 0 });
  return withStore(ctx, (store) => {
    const projects = store.state
      .projects({ maxTier: VIEW_MAX_TIER, removed: values.removed === true })
      .map(({ projectId, name }) => ({ projectId, name }));
    const text = projects.map((project) => `${project.projectId}  ${displayField(project.name)}`);
    writeResult(ctx, { projects }, text.length === 0 ? [values.removed ? "no removed projects" : "no projects"] : text);
    return EXIT.ok;
  });
}

function setRemoved(ctx: CommandContext, args: readonly string[], removed: boolean): number {
  const { positionals } = parseCommandArgs(args, {}, { min: 1, max: 1 });
  return withStore(ctx, (store) => {
    const result = store.setProjectRemoved({
      projectId: positionals[0] ?? "",
      maxTier: VIEW_MAX_TIER,
      removed,
      actor: "human",
      entry: "cli",
    });
    const state = removed ? "deregistered (documents and aliases retained)" : "registered";
    const lines = [`project ${result.projectId}: ${result.changed ? "" : "already "}${state}`];
    if (removed) lines.push(`to restore: agent-whisker project restore ${result.projectId}`);
    writeResult(ctx, result, lines);
    return EXIT.ok;
  });
}

function show(ctx: CommandContext, args: readonly string[]): number {
  parseCommandArgs(args, {}, { min: 0, max: 0 });
  return withStore(ctx, (store) => {
    const found = store.resolveProject({ cwd: ctx.cwd, maxTier: VIEW_MAX_TIER });
    if (found === null) {
      writeResult(ctx, { cwd: ctx.cwd, project: null }, [`no project for ${displayField(ctx.cwd)}`]);
      return EXIT.ok;
    }
    const project = { ...found, name: nameOf(store, found.projectId) };
    writeResult(ctx, { cwd: ctx.cwd, project }, [
      `project ${project.projectId} (${displayField(project.name)}) via ${project.via}, root ${displayField(project.root)}`,
    ]);
    return EXIT.ok;
  });
}

/**
 * `project path list|add|remove`: the paths of an existing project on this device (its path aliases). Each opens the
 * store right after its usage check; core checks the project id and the directory.
 */
function pathCommand(ctx: CommandContext, args: readonly string[]): number {
  const [action, ...rest] = args;
  if (action === "list") return listPaths(ctx, rest);
  if (action === "add") return addPath(ctx, rest);
  if (action === "remove") return removePath(ctx, rest);
  if (action === undefined) throw new UsageError("project path needs a subcommand: list, add or remove");
  throw new UsageError(`unknown subcommand 'path ${displayField(action)}'; use list, add or remove`);
}

/** `project path list <project-id>`: one path per line, marked when no directory has that real path now. */
function listPaths(ctx: CommandContext, args: readonly string[]): number {
  const { positionals } = parseCommandArgs(args, {}, { min: 1, max: 1 });
  return withStore(ctx, (store) => {
    const result = store.projectPaths({ projectId: positionals[0] ?? "", maxTier: VIEW_MAX_TIER });
    const text = result.paths.map(
      ({ path, stale }) => `${displayField(path)}${stale ? "  (stale: no directory has this real path now)" : ""}`,
    );
    writeResult(ctx, result, text.length > 0 ? text : [`project ${result.projectId} has no paths on this device`]);
    return EXIT.ok;
  });
}

/**
 * `project path add <project-id> [<dir>]`. Without a directory it takes the same default as `project add`: the root
 * of the repository containing the working directory, or the working directory; a given one is resolved against the
 * working directory. When the directory is a repository whose remote no project claims, a warning on stderr says
 * what that means and how to claim the remote.
 */
function addPath(ctx: CommandContext, args: readonly string[]): number {
  const { positionals } = parseCommandArgs(args, {}, { min: 1, max: 2 });
  const [projectId = "", given] = positionals;
  return withStore(ctx, (store) => {
    const result = store.addProjectPath({
      projectId,
      path: given === undefined ? repoRootOrSelf(ctx.cwd) : resolve(ctx.cwd, given),
      maxTier: VIEW_MAX_TIER,
      actor: "human",
      entry: "cli",
    });
    const path = displayField(result.path);
    writeResult(ctx, result, [`project ${result.projectId}: ${result.changed ? "added" : "already has"} path ${path}`]);
    if (result.changed && result.unclaimedRemote !== null) {
      const remote = displayField(result.unclaimedRemote);
      ctx.host.err(
        `warning: no project claims the remote ${remote}, so this checkout is found by its path only; if another clone of it is registered with project add, it becomes a new project and this checkout moves to it. To make the remote part of ${result.projectId}, run agent-whisker project add in ${path}\n`,
      );
    }
    return EXIT.ok;
  });
}

/**
 * `project path remove <project-id> <dir>`. The directory is passed on unresolved, because core matches it byte for
 * byte against the listed paths, which are often directories that no longer exist. When it was the project's last
 * path on this device, a warning on stderr says that nothing but a git alias finds the project here now.
 */
function removePath(ctx: CommandContext, args: readonly string[]): number {
  const { positionals } = parseCommandArgs(args, {}, { min: 2, max: 2 });
  const [projectId = "", path = ""] = positionals;
  return withStore(ctx, (store) => {
    const result = store.removeProjectPath({ projectId, path, maxTier: VIEW_MAX_TIER, actor: "human", entry: "cli" });
    writeResult(ctx, result, [`project ${result.projectId}: removed path ${displayField(result.path)}`]);
    if (result.remaining === 0) {
      ctx.host.err(
        `warning: project ${result.projectId} has no other path on this device, so only its git alias, if it has one, still finds it here; to add a path, run agent-whisker project path add ${result.projectId} <dir>\n`,
      );
    }
    return EXIT.ok;
  });
}

/**
 * A project's name in the personal view, or an empty string when it has no project row (normally it has one, since
 * addProject has just written project.put). The status command uses it too, so both name projects the same way.
 * Read-only apart from the projection catch-up writing state.db. Throws store.state.projects' errors.
 */
export function nameOf(store: Store, projectId: string): string {
  return (
    store.state.projects({ maxTier: VIEW_MAX_TIER }).find((project) => project.projectId === projectId)?.name ?? ""
  );
}

/**
 * The root used by `project add` without a directory: walking up from cwd's real path (itself included) for at most 64
 * levels, the first directory containing `.git` (a directory or file, symlinks followed); otherwise cwd's real path.
 * When cwd has no real path (it does not exist), cwd is returned unchanged and addProject reports InvalidEvent.
 */
function repoRootOrSelf(cwd: string): string {
  const start = realOrSelf(cwd);
  let current = start;
  for (let level = 0; level < REPO_ROOT_MAX_LEVELS; level++) {
    if (isDirOrFile(join(current, ".git"))) return current;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return start;
}

function isDirOrFile(path: string): boolean {
  try {
    const stats = statSync(path);
    return stats.isDirectory() || stats.isFile();
  } catch {
    return false;
  }
}
