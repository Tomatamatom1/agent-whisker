// Writes go through core's atomic writer; a target not written by this tool is never overwritten.
import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { basename, dirname, join, posix, win32 } from "node:path";
import {
  AGENTS_ENV,
  EMBED_ENV,
  EXTRACT_ENV,
  HARNESSES,
  type Host,
  RERANK_ENV,
  resolveHome,
  sessionSource,
  writeFileAtomic,
} from "@agent-whisker/core";
import { cleanLibraryDescription, LIBRARY_DESCRIPTION_ENV, LIBRARY_FOLDERS_ENV, PRAISE_ENV } from "@agent-whisker/mcp";
import { KEYSTORE_ENV } from "../keystore.ts";
import { CARRIED_LINE, HOME_LINE, readHead, SETTING_ENTRY, SETTING_NODE, WRAPPER_READ_MAX } from "../launcher.ts";
import {
  isWantedNode,
  LAUNCHER_ENTRY,
  LAUNCHER_NAME,
  REPO_ROOT,
  samePath,
  WANTED_NODE_TEXT,
  wrapperPathOf,
} from "./external.ts";

const UNQUOTABLE = /["$`\\}\n]/;

const PROGRAM_HOMES = new Map(
  HARNESSES.flatMap((id) => {
    const { root } = sessionSource(id);
    return root.variable === null
      ? []
      : [root.variable, ...(root.directory ? [root.directory] : [])].map((name) => [name, root] as const);
  }),
);

/**
 * The launcher carries key-store selection, not the keys themselves: neither RERANK_ENV.key nor EXTRACT_ENV.key. The
 * semantic stage sends no key.
 */
export const CARRIED = [
  RERANK_ENV.enabled,
  RERANK_ENV.url,
  RERANK_ENV.model,
  RERANK_ENV.threshold,
  RERANK_ENV.local,
  EXTRACT_ENV.enabled,
  EXTRACT_ENV.url,
  EXTRACT_ENV.model,
  EMBED_ENV.url,
  EMBED_ENV.model,
  EMBED_ENV.local,
  EMBED_ENV.queryTemplate,
  EMBED_ENV.passageTemplate,
  LIBRARY_DESCRIPTION_ENV,
  LIBRARY_FOLDERS_ENV,
  PRAISE_ENV,
  KEYSTORE_ENV,
  ...PROGRAM_HOMES.keys(),
] as const;

type Kept = Readonly<Record<string, string>>;

/**
 * The runtime environment takes precedence over carried values, empty ones included. The rerank and extraction keys are
 * not carried: they are secrets, and the launcher is readable by other local users (0755). The description and
 * PRAISE_ENV are written as the server would read them (one line of at most 200 bytes), so neither can add a line the
 * readers would take for the launcher's own. An empty PRAISE_ENV is written empty, which gives no whisker line, where
 * leaving it out would give the built-in ones.
 * Call wrapperRefusal first. The same input always yields byte-identical output, since the check compares text exactly.
 */
export function wrapperContent(
  host: Host,
  home: string,
  options: { kept?: Kept; agents?: string | null } = {},
): string {
  const given = (name: string): string | undefined => {
    const value = host.env[name];
    if (value === undefined) return undefined;
    const root = PROGRAM_HOMES.get(name);
    if (root) {
      const path = host.platform === "win32" ? win32 : posix;
      const read = root.reading(value, host.homeDir, path, host.platform === "win32");
      if (!read || !path.isAbsolute(read) || /[\r\n]/.test(value)) return undefined;
    }
    if (name === LIBRARY_DESCRIPTION_ENV) return cleanLibraryDescription(value) ?? undefined;
    if (name === PRAISE_ENV) return cleanLibraryDescription(value) ?? "";
    return value;
  };
  // A value the installing environment does not set keeps the earlier launcher's.
  const carried: [string, string | undefined][] = CARRIED.map((name) => [
    name,
    host.env[name] === undefined ? options.kept?.[name] : given(name),
  ]);
  if (options.agents !== undefined && options.agents !== null) carried.push([AGENTS_ENV, options.agents]);
  const custom = home !== resolveHome({}, host.homeDir);
  if (host.platform === "win32") {
    const settings: [string, string | undefined][] = custom ? [["AGENT_WHISKER_HOME", home], ...carried] : carried;
    return settingsFile(launcherNode(host), LAUNCHER_ENTRY, settings);
  }
  const lines = ["#!/bin/sh"];
  if (custom) lines.push(`AGENT_WHISKER_HOME="\${AGENT_WHISKER_HOME:-${home}}"; export AGENT_WHISKER_HOME`);
  for (const [name, value] of carried) {
    if (value !== undefined) {
      const quoted = `'${value.replaceAll("'", "'\\''")}'`;
      lines.push(`if [ "\${${name}+set}" != set ]; then ${name}=${quoted}; fi; export ${name}`);
    }
  }
  lines.push(`exec "${launcherNode(host)}" "${LAUNCHER_ENTRY}" "$@"`);
  return `${lines.join("\n")}\n`;
}

const KEG_NODE = /^(.+)\/Cellar\/([^/]+)\/[^/]+\/bin\/node$/;

/**
 * A Homebrew keg's versioned path is deleted by the cleanup after the formula's next upgrade, so that Node is named by
 * `<prefix>/opt/<formula>/bin/node` when the link resolves to the same file. A version manager's Node is kept by its own
 * path: it lives exactly as long as that version.
 */
export function launcherNode(host: Pick<Host, "platform" | "execPath">): string {
  // Windows keeps the name of a link a Node was started through (a version manager's per-shell folder): the real path
  // is the one spelling every shell, the launcher, the entries and doctor share.
  if (host.platform === "win32") {
    try {
      return realpathSync.native(host.execPath);
    } catch {
      return host.execPath;
    }
  }
  const keg = KEG_NODE.exec(host.execPath);
  if (keg === null) return host.execPath;
  const opt = join(keg[1] ?? "", "opt", keg[2] ?? "", "bin", "node");
  return samePath(opt, host.execPath) ? opt : host.execPath;
}

/**
 * isWantedNode refuses host.nodeVersion: the launcher would pin an unsupported Node into every entry point. On Windows
 * only the Node path is checked for unquotable characters: the settings file holds the others as JSON.
 */
export function wrapperRefusal(host: Host, home: string): string | null {
  if (!isWantedNode(host.nodeVersion)) {
    return `refused: install runs on node ${host.nodeVersion} (${host.execPath}); the wrapper must call node ${WANTED_NODE_TEXT}, so run install with that node`;
  }
  if (host.platform === "win32") {
    const node = launcherNode(host);
    return /["%$`\r\n]/.test(node)
      ? `refused: the node path ${JSON.stringify(node)} has one of " % $ \` or a line break, which the launcher's .cmd and shell script cannot quote`
      : null;
  }
  for (const [what, path] of [
    ["data directory", home],
    ["node", host.execPath],
    ["repository", REPO_ROOT],
  ] as const) {
    if (UNQUOTABLE.test(path)) {
      return `refused: the ${what} path ${JSON.stringify(path)} has one of " $ \` \\ } or a newline, which the wrapper cannot quote`;
    }
  }
  return null;
}

/** A rerank URL with one of them would put the credential in the launcher, as a user name or password would. */
const CREDENTIAL_PARAMS: ReadonlySet<string> = new Set([
  "key",
  "api_key",
  "apikey",
  "api-key",
  "token",
  "access_token",
  "secret",
  "password",
  "sig",
  "signature",
  "auth",
]);

/** A name that only resembles one (api-version, tokens) is not. Never reads a value. */
function queryCredential(url: string | undefined): string | null {
  if (url === undefined || !URL.canParse(url)) return null;
  for (const name of new URL(url).searchParams.keys()) if (CREDENTIAL_PARAMS.has(name.toLowerCase())) return name;
  return null;
}

/**
 * The rerank URL has a key, which install keeps in the key store; the semantic stage sends none, so its URL needs an
 * address that needs none.
 */
type LauncherUrl = { name: string; what: string; instead: string; queryNote?: string };

const RERANK_KEY_INSTEAD = `, and give the key in ${RERANK_ENV.key}, which install keeps in the key store (by default the Keychain)`;

const RERANK_KEY_SENT = " and which is sent as a bearer token";

const EXTRACT_KEY_INSTEAD = `, and give any key in ${EXTRACT_ENV.key} at runtime`;

export const LAUNCHER_URLS: readonly LauncherUrl[] = [
  { name: RERANK_ENV.url, what: "a rerank URL", instead: RERANK_KEY_INSTEAD, queryNote: RERANK_KEY_SENT },
  { name: EXTRACT_ENV.url, what: "an extraction URL", instead: EXTRACT_KEY_INSTEAD, queryNote: RERANK_KEY_SENT },
  {
    name: EMBED_ENV.url,
    what: "an embedding URL",
    instead: "; the semantic stage sends no key, so use an address that needs none",
  },
];

const queryCredentialFix = ({ name, instead, queryNote = "" }: LauncherUrl) =>
  `set ${name} to the address without that parameter${instead}${queryNote}`;

/**
 * The launcher is readable by every local user (0755), so a credential in a URL would be too. A kept URL with a
 * credential in its query is not refused: a launcher configured so keeps working, and doctor's wrapper row warns of it.
 * Neither text shows the URL or a value of its query.
 */
export function launcherUrlRefusal(
  host: Host,
  kept: Kept,
  wrapper: string,
): { detail: string; refusal: string } | null {
  for (const carried of LAUNCHER_URLS) {
    const { name, what, instead } = carried;
    const given = host.env[name];
    const url = given ?? kept[name];
    if (url === undefined || !URL.canParse(url)) continue;
    const { username, password } = new URL(url);
    if (username !== "" || password !== "") {
      return {
        detail:
          given === undefined
            ? `${wrapper} carries ${what} with a user name or password, which every local user can read`
            : `${name} carries a user name or password, which the launcher would let every local user read`,
        refusal: `refused: set ${name} to the address without them${instead}`,
      };
    }
    const param = given === undefined ? null : queryCredential(given);
    if (param === null) continue;
    return {
      detail: `${name} carries a credential in its query (the parameter ${param}), which the launcher would let every local user read`,
      refusal: `refused: ${queryCredentialFix(carried)}`,
    };
  }
  return null;
}

/** Names the parameter and the fix, never its value. */
export function keptCredentialText(wrapper: string, url: string | undefined, carried: LauncherUrl): string {
  const param = queryCredential(url);
  if (param === null) return "";
  return `${wrapper} carries ${carried.what} with a credential in its query (the parameter ${param}), which every local user can read; ${queryCredentialFix(carried)}, when you run ${LAUNCHER_NAME} install --apply wrapper`;
}

/**
 * A warning, never a refusal: a reranker or an embedding server on another machine of one's own network is a setup
 * people run. Names the origin only, never the path, query or user name.
 */
export function plainHttpText(url: string | undefined, what: "rerank" | "embedding" | "extraction" = "rerank"): string {
  if (url === undefined || !URL.canParse(url)) return "";
  const { protocol, hostname, origin } = new URL(url);
  const loopback = hostname === "localhost" || hostname === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(hostname);
  if (protocol !== "http:" || loopback) return "";
  const sent =
    what === "rerank"
      ? "queries, passages and any key"
      : what === "extraction"
        ? "document pages and any key"
        : "queries and document text";
  return `the ${what} address ${origin} is plain http to another machine, so ${sent} travel unencrypted; an https or loopback address avoids that`;
}

export const TASKSTATE_BIN = join(REPO_ROOT, "packages", "claude-plugin", "bin", "taskstate");

const TASKSTATE_MARK = "# taskstate of agent-whisker, written by agent-whisker install";

const TASKSTATE_EXEC = /^exec "[^"\n]*" "[^"\n]*\/packages\/claude-plugin\/bin\/taskstate" "\$@"$/;

/**
 * Beside the agent-whisker launcher, on every program's shell PATH that has `~/.local/bin`, so the units' hooks and
 * their models' shells find one taskstate, which runs on the launcher's node.
 */
export function taskstatePathOf(host: Host): string {
  return join(dirname(wrapperPathOf(host)), host.platform === "win32" ? "taskstate.mjs" : "taskstate");
}

export function taskstateContent(node: string, windows = false): string {
  if (windows) return settingsFile(node, TASKSTATE_BIN, []);
  return `#!/bin/sh\n${TASKSTATE_MARK}\nexec "${node}" "${TASKSTATE_BIN}" "$@"\n`;
}

/** foreign: anything install did not write, which install does not write over. */
export function taskstateState(path: string, wanted: string): "current" | "missing" | "differs" | "foreign" {
  const stats = lstatSync(path, { throwIfNoEntry: false });
  if (stats === undefined) return "missing";
  if (!stats.isFile()) return "foreign";
  const text = readHead(path, WRAPPER_READ_MAX + 1).toString("utf8");
  if (text === wanted) return (stats.mode & 0o100) === 0 ? "differs" : "current";
  const lines = text.split("\n");
  const ours =
    lines.length === 4 &&
    lines[0] === "#!/bin/sh" &&
    lines[1] === TASKSTATE_MARK &&
    TASKSTATE_EXEC.test(lines[2] ?? "") &&
    lines[3] === "";
  return ours ? "differs" : "foreign";
}

export type WrapperState =
  | { ok: true }
  | { ok: false; problem: "missing" | "differs" | "not-executable" | "foreign"; path?: string };

/** foreign covers one a person added a line to, which install does not write over. */
export function wrapperState(path: string, wanted: string): WrapperState {
  const stats = lstatSync(path, { throwIfNoEntry: false });
  if (stats === undefined) return { ok: false, problem: "missing" };
  if (!stats.isFile()) return { ok: false, problem: "foreign" };
  const text = readHead(path, WRAPPER_READ_MAX + 1).toString("utf8");
  if (text !== wanted) return { ok: false, problem: ownLauncher(text) ? "differs" : "foreign" };
  if ((stats.mode & 0o100) === 0) return { ok: false, problem: "not-executable" };
  return { ok: true };
}

export function foreignLauncher(path: string): boolean {
  const stats = lstatSync(path, { throwIfNoEntry: false });
  if (stats === undefined) return false;
  return (
    !stats.isFile() ||
    !(path.endsWith(".mjs") ? ownSettings : ownLauncher)(readHead(path, WRAPPER_READ_MAX + 1).toString("utf8"))
  );
}

export function notWrittenText(path: string): { what: string; fix: string } {
  return {
    what: `${path} was not written by install, so install does not write over it`,
    fix: `move it away, then run ${LAUNCHER_NAME} install --apply wrapper`,
  };
}

const LAUNCHER_EXEC = /^exec "[^"\n]*" "[^"\n]*\/packages\/cli\/src\/main\.(?:ts|js)" "\$@"$/;

/** Blank lines are let through, since a rewrite loses nothing of them. */
function ownLauncher(text: string): boolean {
  const lines = text.split("\n");
  if (lines[0] !== "#!/bin/sh" || lines.at(-1) !== "" || !LAUNCHER_EXEC.test(lines.at(-2) ?? "")) return false;
  return lines.slice(1, -2).join("\n").replace(CARRIED_LINE, "").replace(HOME_LINE, "").trim() === "";
}

/**
 * Missing parents get mode 0755, so that a umask of 000 cannot let another local user put a file in place of a
 * launcher every agent runs. Exactly 0755: the launcher holds no secret. The atomic write means launchd or an MCP
 * started by magpie read either the old or the complete new file.
 */
export function writeWrapper(path: string, content: string): void {
  const mode = 0o755;
  mkdirSync(dirname(path), { recursive: true, mode });
  writeFileAtomic(path, content, { mode });
}

// The Windows launcher: `<name>.mjs` (the settings and the pinned Node), `<name>.cmd` and an extensionless `<name>`
// shell script for Git Bash; the two shims name the Node and the `.mjs` beside them.

const SETTINGS_HEAD = [
  "// agent-whisker launcher, written by agent-whisker install",
  'import { spawnSync } from "node:child_process";',
  'import { realpathSync } from "node:fs";',
  'import { resolve } from "node:path";',
  'import { fileURLToPath, pathToFileURL } from "node:url";',
];
const SETTINGS_TAIL = [
  "const real = (path) => {",
  "  try {",
  "    return realpathSync.native(path).toLowerCase();",
  "  } catch {",
  "    return resolve(path).toLowerCase();",
  "  }",
  "};",
  "const again = process.env.AGENT_WHISKER_REEXEC !== undefined;",
  "delete process.env.AGENT_WHISKER_REEXEC;",
  "if (!again && real(process.execPath) !== real(node)) {",
  '  const env = { ...process.env, AGENT_WHISKER_REEXEC: "1" };',
  '  const run = spawnSync(node, [fileURLToPath(import.meta.url), ...process.argv.slice(2)], { stdio: "inherit", env });',
  "  if (run.error) throw run.error;",
  "  process.exit(run.status ?? 1);",
  "}",
  "await import(pathToFileURL(entry).href);",
  "",
];

/**
 * The pinned node runs the file again when another Node started it (compared by real path). The re-run is told by a
 * guard variable, which every process reads and removes at once, so that nothing can start itself without end and the
 * guard reaches no program the CLI starts. Only syntax Node 20 and later have, as an old Node may start the file.
 */
function settingsFile(node: string, entry: string, settings: readonly [string, string | undefined][]): string {
  const env = settings.flatMap(([name, value]) =>
    value === undefined ? [] : [`process.env.${name} ??= ${JSON.stringify(value)};`],
  );
  const own = [`const node = ${JSON.stringify(node)};`, `const entry = ${JSON.stringify(entry)};`];
  return [...SETTINGS_HEAD, ...env, ...own, ...SETTINGS_TAIL].join("\n");
}

function ownSettings(text: string): boolean {
  const lines = text.split("\n");
  const body = lines.slice(SETTINGS_HEAD.length, lines.length - SETTINGS_TAIL.length);
  const [entry, node] = [body.pop() ?? "", body.pop() ?? ""];
  return (
    lines.length > SETTINGS_HEAD.length + SETTINGS_TAIL.length &&
    SETTINGS_HEAD.every((line, at) => lines[at] === line) &&
    SETTINGS_TAIL.every((line, at) => lines[lines.length - SETTINGS_TAIL.length + at] === line) &&
    SETTING_NODE.test(node) &&
    SETTING_ENTRY.test(entry) &&
    body.every((line) => /^process\.env\.[A-Z_]+ \?\?= "[^\n]*";$/.test(line))
  );
}

/**
 * `%~dp0`, as npm's shims do, so the folder's own name is never written into a file cmd.exe reads in the console's code
 * page. A node whose path is not ASCII needs the console in UTF-8 while the line runs, then back, and the exit code
 * kept. CRLF, as cmd.exe wants.
 */
function cmdShim(name: string, node: string, chcp: boolean): string {
  const run = `@"${node}" "%~dp0${name}.mjs" %*`;
  const lines = chcp
    ? [
        "@setlocal",
        '@for /f "tokens=2 delims=:." %%c in (\'chcp\') do @set "awcp=%%c"',
        "@chcp 65001 >nul",
        run,
        '@set "awx=%ERRORLEVEL%"',
        "@chcp %awcp% >nul",
        "@exit /b %awx%",
      ]
    : [run];
  return `${lines.join("\r\n")}\r\n`;
}

function shellShim(name: string, node: string): string {
  return [
    "#!/bin/sh",
    'basedir=$(dirname "$0")',
    'command -v cygpath >/dev/null 2>&1 && basedir=$(cygpath -w "$basedir")',
    `exec "${node.replaceAll("\\", "/")}" "$basedir/${name}.mjs" "$@"`,
    "",
  ].join("\n");
}

function shimShape(make: (node: string) => string): RegExp {
  const place = "\u0001";
  const parts = make(place)
    .split(place)
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(`^${parts.join('[^"\\r\\n]*')}$`);
}

function windowsFiles(mjs: string, wanted: string, node: string) {
  const name = basename(mjs, ".mjs");
  const ascii = [...node].every((ch) => ch.charCodeAt(0) < 128);
  const cmd = join(dirname(mjs), `${name}.cmd`);
  return [
    { path: mjs, text: wanted, own: ownSettings },
    {
      path: cmd,
      text: cmdShim(name, node, !ascii),
      own: (text: string) => [true, false].some((chcp) => shimShape((place) => cmdShim(name, place, chcp)).test(text)),
    },
    {
      path: join(dirname(mjs), name),
      text: shellShim(name, node),
      own: (text: string) => shimShape((place) => shellShim(name, place)).test(text),
    },
  ];
}

export function windowsLauncherState(mjs: string, wanted: string, node: string): WrapperState {
  const looks = windowsFiles(mjs, wanted, node).map(({ path, text, own }) => {
    const stats = lstatSync(path, { throwIfNoEntry: false });
    if (stats === undefined) return { path, state: "missing" };
    if (!stats.isFile()) return { path, state: "foreign" };
    const found = readHead(path, WRAPPER_READ_MAX + 1).toString("utf8");
    return { path, state: found === text ? "ok" : own(found) ? "differs" : "foreign" };
  });
  const foreign = looks.find((look) => look.state === "foreign");
  if (foreign !== undefined) return { ok: false, problem: "foreign", path: foreign.path };
  if (looks.every((look) => look.state === "ok")) return { ok: true };
  return { ok: false, problem: looks.every((look) => look.state === "missing") ? "missing" : "differs" };
}

export function windowsLauncherFound(mjs: string): { path: string; ours: boolean }[] {
  return windowsFiles(mjs, "", "").flatMap(({ path, own }) => {
    const stats = lstatSync(path, { throwIfNoEntry: false });
    return stats === undefined
      ? []
      : [{ path, ours: stats.isFile() && own(readHead(path, WRAPPER_READ_MAX + 1).toString("utf8")) }];
  });
}

/** The caller confirms with windowsLauncherState that none is foreign. */
export function writeWindowsLauncher(mjs: string, wanted: string, node: string): void {
  for (const { path, text } of windowsFiles(mjs, wanted, node)) writeWrapper(path, text);
}
