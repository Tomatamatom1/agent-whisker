// The plugin is installed only through Claude Code's own command, from this checkout's marketplace, and one installed
// from another place is never replaced.
import { existsSync } from "node:fs";
import { join, win32 } from "node:path";
import { envValue, type Host, isPlainObject } from "@agent-whisker/core";
import { CLIENT, inEmptyDir } from "./clients.ts";
import { ask, CHECK_TIMEOUT_MS, exitedText, lookupCommand, REPO_ROOT, samePath, unrecognised } from "./external.ts";

const PROGRAM = CLIENT.claude.program;

/** Both `agent-whisker` in `.claude-plugin/marketplace.json`. */
const PLUGIN = "agent-whisker";
const PLUGIN_ID = `${PLUGIN}@${PLUGIN}`;

/** Claude Code reads it in place when the marketplace is this checkout. */
export const CLAUDE_PLUGIN_DIR = join(REPO_ROOT, "packages", "claude-plugin");

/**
 * It starts no server and answers with the network denied, but Claude Code 2.1.332 still tries a connection to port
 * 443 when it runs, as `claude mcp get` does (observed in a made-up HOME on 2026-11-28; not with
 * CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1).
 */
const PLUGIN_LIST: readonly string[] = [PROGRAM, "plugin", "list", "--json"];

/**
 * Claude Code refuses (exit 1) when a marketplace of that name was added from another source, and says `already
 * installed` (exit 0) on a second run. Unlike `claude plugin marketplace add`, which points an existing marketplace of
 * the same name at the new source, it never moves another source's plugin.
 */
export const PLUGIN_INSTALL: readonly string[] = [
  PROGRAM,
  "plugin",
  "install",
  PLUGIN,
  "--marketplace",
  REPO_ROOT,
  "--scope",
  "user",
];

export const PLUGIN_ENABLE: readonly string[] = [PROGRAM, "plugin", "enable", PLUGIN_ID];

/** Removing the marketplace uninstalls its plugins too (observed on Claude Code 2.1.332 in a made-up home). */
export const MARKETPLACE_REMOVE: readonly string[] = [PROGRAM, "plugin", "marketplace", "remove", PLUGIN];

export const PLUGIN_UNINSTALL: readonly string[] = [PROGRAM, "plugin", "uninstall", PLUGIN_ID, "--scope", "user"];

type Install = { id: string; scope: string; enabled: boolean; readFromFolder?: string; installPath?: string };

export type PluginLook =
  | { kind: "absent" }
  | { kind: "ours"; enabled: boolean }
  | { kind: "elsewhere"; installs: { where: string; id: string; scope: string; remove: string[] }[] };

/** Run in an empty directory so that no project's plugin settings count. */
export function lookPlugin(host: Host): PluginLook | { kind: "unknown"; why: string } {
  const answer = inEmptyDir(host, (cwd) => ask(host, PLUGIN_LIST, CHECK_TIMEOUT_MS, cwd));
  if (answer.kind === "silent") return { kind: "unknown", why: answer.why };
  if (answer.code !== 0) return { kind: "unknown", why: exitedText(PLUGIN_LIST, answer) };
  return readPluginList(answer.stdout) ?? { kind: "unknown", why: unrecognised(PLUGIN_LIST) };
}

/** A folder is compared by its real path, so a symbolic link in the checkout's path does not count as another place. */
function readPluginList(stdout: string): PluginLook | null {
  let value: unknown;
  try {
    value = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!Array.isArray(value)) return null;
  const installs: Install[] = [];
  for (const item of value) {
    if (!isPlainObject(item)) return null;
    const { id, scope, enabled, readFromFolder, installPath } = item;
    if (typeof id !== "string" || typeof scope !== "string" || typeof enabled !== "boolean") return null;
    if (![readFromFolder, installPath].every((path) => path === undefined || typeof path === "string")) return null;
    if (!id.startsWith(`${PLUGIN}@`)) continue;
    installs.push({
      id,
      scope,
      enabled,
      ...(typeof readFromFolder === "string" ? { readFromFolder } : {}),
      ...(typeof installPath === "string" ? { installPath } : {}),
    });
  }
  const [only, ...more] = installs;
  if (only === undefined) return { kind: "absent" };
  const folder = only.readFromFolder;
  if (more.length === 0 && only.id === PLUGIN_ID && only.scope === "user" && folder !== undefined) {
    if (samePath(folder, CLAUDE_PLUGIN_DIR)) return { kind: "ours", enabled: only.enabled };
  }
  return {
    kind: "elsewhere",
    installs: installs.map((install) => ({
      where: install.readFromFolder ?? install.installPath ?? "a place Claude Code does not name",
      id: install.id,
      scope: install.scope,
      // The marketplace of the same name has to go too, or the next install is refused.
      remove:
        install.id === PLUGIN_ID
          ? [...MARKETPLACE_REMOVE]
          : [PROGRAM, "plugin", "uninstall", install.id, "--scope", install.scope],
    })),
  };
}

/**
 * Without Git Bash, Claude Code runs the plugin's shell-form hooks in PowerShell, where they fail. Its own search
 * beyond CLAUDE_CODE_GIT_BASH_PATH is not documented.
 */
export function gitBashNote(host: Host): string {
  if (host.platform !== "win32") return "";
  const git = lookupCommand(host, "git", false);
  const candidates = gitBashCandidates(host.env, git.kind === "found" ? git.path : null);
  if (candidates.some((path) => existsSync(path))) return "";
  return "; its hooks need Git Bash, which was not found: install Git for Windows, or set CLAUDE_CODE_GIT_BASH_PATH to its bash.exe";
}

/**
 * Never a bash.exe found on the PATH: `System32\bash.exe` is WSL's launcher. Beside git.exe covers both `cmd\` and
 * `mingw64\bin\` (what Git Bash puts first).
 */
export function gitBashCandidates(env: Host["env"], gitPath: string | null): string[] {
  const programFiles = envValue(env, "PROGRAMFILES");
  const own = envValue(env, "CLAUDE_CODE_GIT_BASH_PATH");
  return [
    ...(own ? [own] : []),
    ...(programFiles ? [win32.join(programFiles, "Git", "bin", "bash.exe")] : []),
    ...(gitPath === null
      ? []
      : [
          win32.join(win32.dirname(gitPath), "..", "bin", "bash.exe"),
          win32.join(win32.dirname(gitPath), "..", "..", "bin", "bash.exe"),
        ]),
  ];
}
