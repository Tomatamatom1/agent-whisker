// `agy plugin install` copies the folder into agy's own and replaces an earlier copy, keeping it disabled when it was.
// agy records no folder a plugin came from, so "this checkout's" is told by the copy's files: the same files as the
// folder, or an older version of agy's native kind whose hooks.json runs OUR_HOOK; anything else is another plugin of
// that name, never replaced. Listing and installing reach for no connection (observed on agy 1.5.18 with a made-up HOME
// and the network denied).
import { cpSync, lstatSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { type Host, isPlainObject } from "@agent-whisker/core";
import { CLIENT, inEmptyDir } from "./clients.ts";
import {
  ask,
  CHECK_TIMEOUT_MS,
  exitedText,
  LAUNCHER_NAME,
  manifestVersion,
  olderVersion,
  REPO_ROOT,
  runCommands,
  shellLine,
  unrecognised,
} from "./external.ts";
import { antigravityWindowsHooks } from "./handlers.ts";

const PROGRAM = CLIENT.antigravity.program;

const PLUGIN = "agent-whisker";

const ANTIGRAVITY_PLUGIN_DIR = join(REPO_ROOT, "packages", "antigravity-plugin");

const LIST: readonly string[] = [PROGRAM, "plugin", "list", "--json"];

const agyInstall = (folder: string): readonly string[] => [PROGRAM, "plugin", "install", folder];

const STAGED_NAME = "<a copy of the plugin whose hooks.json is generated for cmd.exe>";

export function installStaged(host: Host, cwd: string): string[][] {
  const staged = join(cwd, "plugin");
  cpSync(ANTIGRAVITY_PLUGIN_DIR, staged, { recursive: true });
  writeFileSync(join(staged, "hooks.json"), antigravityWindowsHooks());
  return runCommands(host, [[...agyInstall(staged)]], [], undefined, cwd);
}

export function agyPlan(host: Pick<Host, "platform">): string[][] {
  return [[...agyInstall(host.platform === "win32" ? STAGED_NAME : ANTIGRAVITY_PLUGIN_DIR)]];
}
const AGY_ENABLE: readonly string[] = [PROGRAM, "plugin", "enable", PLUGIN];
export const AGY_UNINSTALL: readonly string[] = [PROGRAM, "plugin", "uninstall", PLUGIN];

export const AGY_OTHER_FIX = `install does not replace or remove a plugin: for this checkout's, run ${shellLine(AGY_UNINSTALL)}, then ${LAUNCHER_NAME} install --apply antigravity-plugin`;

/** A converted plugin names the layout it came from instead. */
const NATIVE = "antigravity";

/** This one holds about ten. */
const MAX_FILES = 1_000;

/** Every version of this plugin's hooks.json has run it, so an older copy is told from another plugin by it. */
const OUR_HOOK = "agent-whisker hook antigravity";

function antigravityPluginVersion(): string {
  return manifestVersion(join(ANTIGRAVITY_PLUGIN_DIR, "plugin.json"));
}

export type AgyPluginLook =
  | { kind: "absent" }
  | { kind: "ours"; version: string; enabled: boolean }
  | { kind: "older"; version: string; enabled: boolean }
  | { kind: "other"; version: string; enabled: boolean; why: string };

export function lookAgyPlugin(host: Host): AgyPluginLook | { kind: "unknown"; why: string } {
  const answer = inEmptyDir(host, (cwd) => ask(host, LIST, CHECK_TIMEOUT_MS, cwd));
  if (answer.kind === "silent") return { kind: "unknown", why: answer.why };
  if (answer.code !== 0) return { kind: "unknown", why: exitedText(LIST, answer) };
  const found = readList(answer.stdout);
  if (found === null) return { kind: "unknown", why: unrecognised(LIST) };
  if (found === "absent") return { kind: "absent" };
  const { version, enabled, source, path } = found;
  if (source !== NATIVE) {
    return {
      kind: "other",
      version,
      enabled,
      why: `Antigravity has a plugin ${PLUGIN} converted from a ${source} plugin, not the one in ${ANTIGRAVITY_PLUGIN_DIR}`,
    };
  }
  const same = sameFiles(path, ANTIGRAVITY_PLUGIN_DIR, host.platform === "win32" ? antigravityWindowsHooks() : null);
  if (same === null) return { kind: "unknown", why: `the files of ${path}, agy's copy of the plugin, cannot be read` };
  if (same) return { kind: "ours", version, enabled };
  let hooks: string;
  try {
    hooks = readFileSync(join(path, "hooks.json"), "utf8");
  } catch {
    hooks = "";
  }
  if (!hooks.includes(OUR_HOOK)) {
    return {
      kind: "other",
      version,
      enabled,
      why: `Antigravity has a plugin ${PLUGIN} ${version} whose hooks.json does not run ${OUR_HOOK}, as every copy of the one in ${ANTIGRAVITY_PLUGIN_DIR} does`,
    };
  }
  if (olderVersion(version, antigravityPluginVersion())) return { kind: "older", version, enabled };
  return {
    kind: "other",
    version,
    enabled,
    why: `Antigravity has a plugin ${PLUGIN} ${version} whose files differ from those in ${ANTIGRAVITY_PLUGIN_DIR}`,
  };
}

function readList(
  stdout: string,
): "absent" | { version: string; enabled: boolean; source: string; path: string } | null {
  let value: unknown;
  try {
    value = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!Array.isArray(value)) return null;
  const mine = [];
  for (const item of value) {
    if (!isPlainObject(item) || typeof item.name !== "string") return null;
    if (item.name === PLUGIN) mine.push(item);
  }
  const [only, ...more] = mine;
  if (only === undefined) return "absent";
  const { version, enabled, source, path } = only;
  if (more.length > 0 || typeof version !== "string" || typeof enabled !== "boolean") return null;
  if (typeof source !== "string" || typeof path !== "string" || !isAbsolute(path)) return null;
  return { version, enabled, source, path };
}

/** `.DS_Store` files are left out: macOS's Finder leaves them. */
function sameFiles(a: string, b: string, hooks: string | null): boolean | null {
  const files = (root: string): Map<string, Buffer> | null => {
    const out = new Map<string, Buffer>();
    try {
      const entries = readdirSync(root, { recursive: true, withFileTypes: true });
      if (entries.length > MAX_FILES) return null;
      for (const entry of entries) {
        if (entry.name === ".DS_Store" || entry.isDirectory()) continue;
        const path = join(entry.parentPath, entry.name);
        out.set(relative(root, path), lstatSync(path).isFile() ? readFileSync(path) : Buffer.from("not a file"));
      }
      return out;
    } catch {
      return null;
    }
  };
  const left = files(a);
  const right = files(b);
  if (left === null || right === null) return null;
  if (hooks !== null) right.set("hooks.json", Buffer.from(hooks));
  if (left.size !== right.size) return false;
  for (const [path, bytes] of left) {
    const other = right.get(path);
    if (other === undefined || !other.equals(bytes)) return false;
  }
  return true;
}

export function agyOurs(version: string, enabled: boolean, windows: boolean): string {
  const off = enabled ? "" : `, but has it disabled; turn it on with: ${shellLine(AGY_ENABLE)}`;
  const files = windows
    ? `its files the same as ${ANTIGRAVITY_PLUGIN_DIR}, but for the hooks.json generated for cmd.exe (not verified on Windows)`
    : `its files the same as ${ANTIGRAVITY_PLUGIN_DIR}`;
  return `Antigravity has the ${PLUGIN} plugin ${version}, ${files}${off}`;
}

export function agyOlder(version: string): string {
  return `Antigravity has the ${PLUGIN} plugin ${version}, older than this checkout's ${antigravityPluginVersion()}`;
}
