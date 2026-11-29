// The `codex-plugin` install step's half that knows Codex, and doctor's row on it:
// the commands it runs and how it reads `codex plugin list --json` and `codex plugin marketplace list --json`. The unit is
// the Claude Code plugin's folder, which Codex reads through its own manifest; it is installed only through Codex's own
// commands, from this checkout's marketplace, and one from another place is never replaced.
// Both listings start no server and reach for no connection (observed on Codex 0.172.0 in a made-up CODEX_HOME with the
// network denied). Whether Codex trusts the hooks is not read: only `codex app-server` lists it, and that opens a
// remote-control connection on its own, so nothing here starts it.
import { join } from "node:path";
import { type Host, isPlainObject, sessionSource } from "@agent-whisker/core";
import { CLAUDE_PLUGIN_DIR } from "./claude-plugin.ts";
import { CLIENT, inEmptyDir, programHome } from "./clients.ts";
import {
  ask,
  CHECK_TIMEOUT_MS,
  exitedText,
  manifestVersion,
  REPO_ROOT,
  samePath,
  shellLine,
  taskHomeShown,
  unrecognised,
} from "./external.ts";

/**
 * Codex's program, its row's: looked up in the login shell; install and doctor run it at the path found there
 * (runFound).
 */
const PROGRAM = CLIENT.codex.program;

/** The plugin's name and its marketplace's, both `agent-whisker` in `.claude-plugin/marketplace.json`. */
const PLUGIN = "agent-whisker";
const PLUGIN_ID = `${PLUGIN}@${PLUGIN}`;

const LIST: readonly string[] = [PROGRAM, "plugin", "list", "--json"];
const MARKETS: readonly string[] = [PROGRAM, "plugin", "marketplace", "list", "--json"];

/** The action's two commands: add this checkout as the marketplace, then copy the plugin from it (or replace a copy). */
export const MARKET_ADD: readonly string[] = [PROGRAM, "plugin", "marketplace", "add", REPO_ROOT];
export const PLUGIN_ADD: readonly string[] = [PROGRAM, "plugin", "add", PLUGIN_ID];

/**
 * What takes the plugin and its marketplace out, in this order: removing the marketplace first leaves the plugin's
 * entry in config.toml while `codex plugin list` no longer shows it (observed on Codex 0.172.0 in a made-up CODEX_HOME).
 */
export const REMOVE_OURS: readonly (readonly string[])[] = [
  [PROGRAM, "plugin", "remove", PLUGIN_ID],
  [PROGRAM, "plugin", "marketplace", "remove", PLUGIN],
];
export const CODEX_REMOVE = REMOVE_OURS.map(shellLine).join("; ");
export const MARKET_REMOVE = shellLine(REMOVE_OURS[1] ?? []);

/**
 * Codex's config.toml as messages name it: in Codex's home (programHome), or `$<variable>/config.toml`, the variable
 * being the one core's row names, when that home cannot be named. Pure.
 */
export function codexConfig(host: Host): string {
  const home = programHome(host, "codex");
  return "path" in home ? join(home.path, "config.toml") : `$${sessionSource("codex").root.variable}/config.toml`;
}

/**
 * The line install gives after an action on the step, as the design gives it, naming codexConfig and the task home in
 * force (taskHomeShown) as a quoted string, the form TOML's writable_roots takes. Pure.
 */
export function codexTrust(host: Host): string {
  return `Codex runs the agent-whisker hooks only after you trust them: when Codex next starts it says 'Hooks need review'; choose 'Trust all and continue', or review them with /hooks. It asks again after each update of the plugin. For taskstate writes without an approval each time, add ${JSON.stringify(taskHomeShown(host))} to writable_roots under [sandbox_workspace_write] in ${codexConfig(host)}.`;
}

/** What doctor says of the hooks' trust, which it does not read. */
export const CODEX_TRUST_UNREAD =
  "Codex itself shows whether the hooks are trusted (/hooks), and asks again after each update of the plugin";

/** The version Codex sees of this checkout's plugin: its Codex manifest's. Throws when the manifest cannot be read. */
export function codexPluginVersion(): string {
  return manifestVersion(join(CLAUDE_PLUGIN_DIR, ".codex-plugin", "plugin.json"));
}

/**
 * What Codex has:
 * - absent: no plugin named agent-whisker; market says whether the marketplace agent-whisker is not added ("none"), added
 *   from this checkout ("ours"), or from another source (that source).
 * - ours: agent-whisker@agent-whisker from this checkout's marketplace and plugin folder, at the version its copy has.
 * - elsewhere: plugins named agent-whisker from anywhere else, each with the folder it was copied from.
 */
export type CodexPluginLook =
  | { kind: "absent"; market: "none" | "ours" | { source: string } }
  | { kind: "ours"; version: string; enabled: boolean }
  | { kind: "elsewhere"; installs: { id: string; path: string }[] };

/**
 * Reads what Codex has, through LIST and, when it lists no agent-whisker plugin, MARKETS, each run in an empty directory
 * so that no project's marketplace counts; or why it cannot tell (`unknown`: a command did not finish or could not
 * start, exited non-zero, or printed what is not read here; why names the command). Writes nothing but the empty
 * directory, which it removes. The caller has found codex in the login shell.
 */
export function lookCodexPlugin(host: Host): CodexPluginLook | { kind: "unknown"; why: string } {
  const listed = codexJson(host, LIST);
  if ("why" in listed) return { kind: "unknown", why: listed.why };
  const installs = readInstalls(listed.value);
  if (installs === null) return { kind: "unknown", why: unrecognised(LIST) };
  const [only, ...more] = installs;
  if (only === undefined) {
    const markets = codexJson(host, MARKETS);
    if ("why" in markets) return { kind: "unknown", why: markets.why };
    const market = readMarket(markets.value);
    return market === null ? { kind: "unknown", why: unrecognised(MARKETS) } : { kind: "absent", market };
  }
  const ours =
    more.length === 0 &&
    only.id === PLUGIN_ID &&
    samePath(only.path, CLAUDE_PLUGIN_DIR) &&
    samePath(only.marketplace, REPO_ROOT);
  if (ours) return { kind: "ours", version: only.version, enabled: only.enabled };
  return { kind: "elsewhere", installs: installs.map(({ id, path }) => ({ id, path })) };
}

/**
 * argv's stdout as JSON, or why not (the command's failure, or unrecognised output). A listing killed at the check
 * bound is said to be most likely Codex's own refresh of its plugin catalogue, with what to run: the first
 * `codex plugin list --json` after a while has been seen to take over a minute, and under a second the time after. The
 * bound is not raised for it: doctor shares it, and how long a refresh takes is up to Codex.
 */
function codexJson(host: Host, argv: readonly string[]): { value: unknown } | { why: string } {
  const answer = inEmptyDir(host, (cwd) => ask(host, argv, CHECK_TIMEOUT_MS, cwd));
  if (answer.kind === "silent" && answer.started) {
    const line = shellLine(argv);
    return {
      why: `${answer.why}, most likely because Codex was refreshing its own plugin catalogue, which its first plugin command after a while can take more than a minute to do: run ${line} once yourself, then run this again`,
    };
  }
  if (answer.kind === "silent") return { why: answer.why };
  if (answer.code !== 0) return { why: exitedText(argv, answer) };
  try {
    return { value: JSON.parse(answer.stdout) };
  } catch {
    return { why: unrecognised(argv) };
  }
}

/**
 * The agent-whisker plugins in LIST's answer: an object whose `installed` is an array of objects with a string
 * `pluginId`; for one whose id starts with `agent-whisker@`, a string `version`, a boolean `enabled`, `source.path` and
 * `marketplaceSource.source` strings. Other plugins are passed over. null for anything else.
 */
function readInstalls(
  value: unknown,
): { id: string; version: string; enabled: boolean; path: string; marketplace: string }[] | null {
  if (!isPlainObject(value) || !Array.isArray(value.installed)) return null;
  const found: { id: string; version: string; enabled: boolean; path: string; marketplace: string }[] = [];
  for (const item of value.installed) {
    if (!isPlainObject(item) || typeof item.pluginId !== "string") return null;
    if (!item.pluginId.startsWith(`${PLUGIN}@`)) continue;
    const { version, enabled, source, marketplaceSource } = item;
    const path = isPlainObject(source) ? source.path : undefined;
    const marketplace = isPlainObject(marketplaceSource) ? marketplaceSource.source : undefined;
    if (typeof version !== "string" || typeof enabled !== "boolean") return null;
    if (typeof path !== "string" || typeof marketplace !== "string") return null;
    found.push({ id: item.pluginId, version, enabled, path, marketplace });
  }
  return found;
}

/**
 * The marketplace agent-whisker in MARKETS' answer (`{ marketplaces: [{ name, marketplaceSource: { sourceType, source } }] }`):
 * "none", "ours" for a local one at this checkout, or the source it is from; null for anything else.
 */
function readMarket(value: unknown): "none" | "ours" | { source: string } | null {
  if (!isPlainObject(value) || !Array.isArray(value.marketplaces)) return null;
  for (const item of value.marketplaces) {
    if (!isPlainObject(item) || typeof item.name !== "string") return null;
    if (item.name !== PLUGIN) continue;
    const from = item.marketplaceSource;
    if (!isPlainObject(from) || typeof from.source !== "string") return null;
    return from.sourceType === "local" && samePath(from.source, REPO_ROOT) ? "ours" : { source: from.source };
  }
  return "none";
}

/** The commands that take out each plugin of an elsewhere look: the marketplace too for agent-whisker@agent-whisker. */
export function codexRemoves(installs: readonly { id: string }[]): string {
  return installs
    .map((install) => (install.id === PLUGIN_ID ? CODEX_REMOVE : shellLine([PROGRAM, "plugin", "remove", install.id])))
    .join("; ");
}

/** "Codex has the agent-whisker plugin <version> from <folder>": the start of what install and doctor say of ours. */
export function codexHas(version: string): string {
  return `Codex has the ${PLUGIN} plugin ${version} from ${CLAUDE_PLUGIN_DIR}`;
}

/** What a disabled plugin of ours gets said: left as it is, with the command that turns it on (and updates it). */
export function codexDisabled(version: string, wanted: string): string {
  const stale = version === wanted ? "" : `, at ${version} where this checkout's is ${wanted}`;
  return `${codexHas(version)}, but has it disabled${stale}; ${shellLine(PLUGIN_ADD)} turns it on`;
}

/** The sentence on plugins from elsewhere: where each was copied from and its id. */
export function codexElsewhere(installs: readonly { id: string; path: string }[]): string {
  const from = installs.map((install) => `${install.path} (${install.id})`).join(" and ");
  return `Codex has the ${PLUGIN} plugin from ${from}, not from ${CLAUDE_PLUGIN_DIR}`;
}

/** The sentence on a marketplace agent-whisker from another source. */
export function codexOtherMarket(source: string): string {
  return `Codex has the ${PLUGIN} marketplace from ${source}, not from ${REPO_ROOT}`;
}
