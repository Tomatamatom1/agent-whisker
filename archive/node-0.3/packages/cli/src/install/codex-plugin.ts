// Installation and removal use Codex’s own commands. Do not start app-server to inspect hook trust.
import { join } from "node:path";
import { type Host, isPlainObject, sessionSource } from "@agent-whisker/core";
import { CLAUDE_PLUGIN_DIR } from "./claude-plugin.ts";
import { CLIENT, inEmptyDir, programHome } from "./clients.ts";
import {
  ask,
  CHECK_TIMEOUT_MS,
  COLD_CHECK_TIMEOUT_MS,
  exitedText,
  manifestVersion,
  REPO_ROOT,
  samePath,
  shellLine,
  taskHomeShown,
  unrecognised,
} from "./external.ts";

const PROGRAM = CLIENT.codex.program;

/** Both `agent-whisker` in `.claude-plugin/marketplace.json`. */
const PLUGIN = "agent-whisker";
const PLUGIN_ID = `${PLUGIN}@${PLUGIN}`;

const LIST: readonly string[] = [PROGRAM, "plugin", "list", "--json"];
const LOCAL_LIST: readonly string[] = [...LIST, "--marketplace", PLUGIN];
const MARKETS: readonly string[] = [PROGRAM, "plugin", "marketplace", "list", "--json"];

export const MARKET_ADD: readonly string[] = [PROGRAM, "plugin", "marketplace", "add", REPO_ROOT];
export const PLUGIN_ADD: readonly string[] = [PROGRAM, "plugin", "add", PLUGIN_ID];

/**
 * Marketplace last: removing it first leaves the plugin's entry in config.toml while `codex plugin list` no longer
 * shows it (observed on Codex 0.172.0 in a made-up CODEX_HOME).
 */
export const REMOVE_OURS: readonly (readonly string[])[] = [
  [PROGRAM, "plugin", "remove", PLUGIN_ID],
  [PROGRAM, "plugin", "marketplace", "remove", PLUGIN],
];
export const CODEX_REMOVE = REMOVE_OURS.map(shellLine).join("; ");
export const MARKET_REMOVE = shellLine(REMOVE_OURS[1] ?? []);

export function codexConfig(host: Host): string {
  const home = programHome(host, "codex");
  return "path" in home ? join(home.path, "config.toml") : `$${sessionSource("codex").root.variable}/config.toml`;
}

/** The task home is quoted, the form TOML's writable_roots takes. */
export function codexTrust(host: Host): string {
  return `Codex runs the agent-whisker hooks only after you trust them: when Codex next starts it says 'Hooks need review'; choose 'Trust all and continue', or review them with /hooks. It asks again after each update of the plugin. For taskstate writes without an approval each time, add ${JSON.stringify(taskHomeShown(host))} to writable_roots under [sandbox_workspace_write] in ${codexConfig(host)}.`;
}

export const CODEX_TRUST_UNREAD =
  "Codex itself shows whether the hooks are trusted (/hooks), and asks again after each update of the plugin";

export function codexPluginVersion(): string {
  return manifestVersion(join(CLAUDE_PLUGIN_DIR, ".codex-plugin", "plugin.json"));
}

export type CodexPluginLook =
  | { kind: "absent"; market: "none" | "ours" | { source: string } }
  | { kind: "ours"; version: string; enabled: boolean }
  | { kind: "elsewhere"; installs: { id: string; path: string }[] };

/** Each listing runs in an empty directory so that no project's marketplace counts. */
export function lookCodexPlugin(host: Host, removing = false): CodexPluginLook | { kind: "unknown"; why: string } {
  // A global catalogue refresh can exceed two minutes. Only a confirmed current install needs no further checks.
  if (!removing) {
    const local = codexJson(host, LOCAL_LIST);
    if ("value" in local) {
      const installed = readInstalls(local.value);
      const plugin = installed?.length === 1 ? installed[0] : undefined;
      if (plugin?.enabled && ours(plugin) && plugin.version === codexPluginVersion())
        return { kind: "ours", version: plugin.version, enabled: true };
    }
  }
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
  if (!more.length && ours(only)) return { kind: "ours", version: only.version, enabled: only.enabled };
  return { kind: "elsewhere", installs: installs.map(({ id, path }) => ({ id, path })) };
}

function ours(plugin: { id: string; path: string; marketplace: string }): boolean {
  return plugin.id === PLUGIN_ID && samePath(plugin.path, CLAUDE_PLUGIN_DIR) && samePath(plugin.marketplace, REPO_ROOT);
}

function codexJson(host: Host, argv: readonly string[]): { value: unknown } | { why: string } {
  const answer = inEmptyDir(host, (cwd) =>
    ask(host, argv, argv === LIST ? COLD_CHECK_TIMEOUT_MS : CHECK_TIMEOUT_MS, cwd),
  );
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

export function codexRemoves(installs: readonly { id: string }[]): string {
  return installs
    .map((install) => (install.id === PLUGIN_ID ? CODEX_REMOVE : shellLine([PROGRAM, "plugin", "remove", install.id])))
    .join("; ");
}

export function codexHas(version: string): string {
  return `Codex has the ${PLUGIN} plugin ${version} from ${CLAUDE_PLUGIN_DIR}`;
}

export function codexDisabled(version: string, wanted: string): string {
  const stale = version === wanted ? "" : `, at ${version} where this checkout's is ${wanted}`;
  return `${codexHas(version)}, but has it disabled${stale}; ${shellLine(PLUGIN_ADD)} turns it on`;
}

export function codexElsewhere(installs: readonly { id: string; path: string }[]): string {
  const from = installs.map((install) => `${install.path} (${install.id})`).join(" and ");
  return `Codex has the ${PLUGIN} plugin from ${from}, not from ${CLAUDE_PLUGIN_DIR}`;
}

export function codexOtherMarket(source: string): string {
  return `Codex has the ${PLUGIN} marketplace from ${source}, not from ${REPO_ROOT}`;
}
