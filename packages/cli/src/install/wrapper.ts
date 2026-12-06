// Generates and installs the agent-whisker launcher that pins the Node binary and data directory, and beside it the
// taskstate launcher that runs this checkout's taskstate on the same Node; tells a launcher install wrote from any
// other file. The line shapes, and the reader of what a launcher carries, are ../launcher.ts's.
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

/** Characters the launcher must not contain: `"`, `$`, `` ` ``, `\`, `}` and newline. */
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
 * The settings the launcher carries besides the agent list, in the order it writes them: the rerank switch, URL, model
 * and threshold, the second stage's URL and model and the loopback tier switch, the extraction switch, URL and model,
 * the semantic stage's URL, model, loopback tier switch and its two templates, the library description, folder switch
 * and whisker line, the key-store selection, and any custom session roots. The launcher carries key-store selection,
 * not the keys themselves: neither RERANK_ENV.key nor EXTRACT_ENV.key. The semantic stage has no key to leave out: it
 * sends none.
 */
export const CARRIED = [
  RERANK_ENV.enabled,
  RERANK_ENV.url,
  RERANK_ENV.model,
  RERANK_ENV.threshold,
  RERANK_ENV.choiceUrl,
  RERANK_ENV.choiceModel,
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

/** What the launcher keeps from an earlier one (wrapperContent's kept): the values of its own lines, by name. */
type Kept = Readonly<Record<string, string>>;

/**
 * The exact expected text of the launcher, ending with a newline after the last line. kept: the values of an earlier
 * launcher's own lines (readWrapper's values), each written when the installing environment does not set it; agents:
 * the agent list to carry (a list of ids; null or left out, no line: every program).
 * host supplies the Node (launcherNode), the home directory and the install-time environment; home is the data directory. The rerank
 * switch, URL, model and threshold, the extraction switch, URL and model, the semantic stage's URL, model, loopback
 * tier switch and templates, the owner's library description, the folder
 * switch and the whisker line's PRAISE_ENV (all three read by the MCP server) that are set are carried over, so every
 * client that starts the launcher gets them, with the runtime environment taking precedence (empty values included).
 * The rerank and extraction keys are not: they are secrets, and the launcher is readable by other local users (0755).
 * The description and PRAISE_ENV are written as the server would read them (cleanLibraryDescription: one line of at most
 * 200 bytes), so neither can add a line the readers below would take for the launcher's own. A description with nothing
 * left after cleaning gets no line; such a PRAISE_ENV is written empty, which gives no whisker line, where leaving it out
 * would give the built-in ones. home is resolveHome's result; when it is the default location there is no
 * AGENT_WHISKER_HOME line.
 * Does not check the characters in paths: call wrapperRefusal first. Reads nothing but the link launcherNode resolves;
 * the same input always yields byte-identical output, since the check compares text exactly.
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

/** A Homebrew keg's Node, `<prefix>/Cellar/<formula>/<version>/bin/node`: the prefix and the formula. */
const KEG_NODE = /^(.+)\/Cellar\/([^/]+)\/[^/]+\/bin\/node$/;

/**
 * The Node the two launchers name: host.execPath, which macOS and Linux already give as the real path of the Node
 * install runs on, except for a Homebrew
 * keg's Node, whose versioned path the cleanup after the formula's next upgrade deletes (and with it every entry point):
 * that one is named by `<prefix>/opt/<formula>/bin/node`, Homebrew's link to the formula's active keg, when the link
 * resolves to the same file. A version manager's Node is kept by its own path: it lives exactly as long as that
 * version. On Windows the real path of host.execPath, or execPath itself when it cannot be resolved. Reads the file
 * system only to resolve a link; does not throw.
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
 * Whether the launcher may be written now: null if so, otherwise an explanation starting with `refused: `:
 * - isWantedNode refuses host.nodeVersion: the launcher would pin an unsupported Node into every entry point.
 * - The data directory, Node or repository path contains `"`, `$`, `` ` ``, `\`, `}` or a newline. All three are
 *   checked, whether or not the data directory is the default location. On Windows only the Node path is checked, for
 *   `"`, `%`, `$`, `` ` `` and a line break: the settings file holds the others as JSON, while the `.cmd` and the shell
 *   script quote the Node path.
 * Reads only host's fields; no side effects.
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

/**
 * The names of query parameters that carry a credential, in lower case: a rerank URL with one of them in its query
 * would put the credential in the launcher, as a user name or password would.
 */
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

/**
 * The name (decoded, as written) of the first parameter of url's query that CREDENTIAL_PARAMS names in any case; null
 * when there is none, or url is undefined or not a URL. A name that only resembles one (api-version, tokens) is not.
 * Never reads a value. Pure.
 */
function queryCredential(url: string | undefined): string | null {
  if (url === undefined || !URL.canParse(url)) return null;
  for (const name of new URL(url).searchParams.keys()) if (CREDENTIAL_PARAMS.has(name.toLowerCase())) return name;
  return null;
}

/**
 * A URL the launcher may carry: its variable, what the texts call it, and what to do instead of a credential in it (the
 * tail of install's refusal and doctor's warning, after "set <name> to the address without ..."). The rerank URLs have a
 * key, which install keeps in the key store; the semantic stage sends none, so its URL needs an address that needs none.
 */
type LauncherUrl = { name: string; what: string; instead: string; queryNote?: string };

const RERANK_KEY_INSTEAD = `, and give the key in ${RERANK_ENV.key}, which install keeps in the key store (by default the Keychain)`;

/** What a query's fix adds for a rerank URL: where the kept key goes. */
const RERANK_KEY_SENT = " and which is sent as a bearer token";

const EXTRACT_KEY_INSTEAD = `, and give any key in ${EXTRACT_ENV.key} at runtime`;

/** The URLs the launcher may carry, each with what its texts call it, in the order they are looked at. */
export const LAUNCHER_URLS: readonly LauncherUrl[] = [
  { name: RERANK_ENV.url, what: "a rerank URL", instead: RERANK_KEY_INSTEAD, queryNote: RERANK_KEY_SENT },
  { name: RERANK_ENV.choiceUrl, what: "a rerank choice URL", instead: RERANK_KEY_INSTEAD, queryNote: RERANK_KEY_SENT },
  { name: EXTRACT_ENV.url, what: "an extraction URL", instead: EXTRACT_KEY_INSTEAD, queryNote: RERANK_KEY_SENT },
  {
    name: EMBED_ENV.url,
    what: "an embedding URL",
    instead: "; the semantic stage sends no key, so use an address that needs none",
  },
];

/** What to do instead of a credential in url's query, in install's refusal and doctor's warning alike. */
const queryCredentialFix = ({ name, instead, queryNote = "" }: LauncherUrl) =>
  `set ${name} to the address without that parameter${instead}${queryNote}`;

/**
 * Why the launcher may not carry a URL it would carry (LAUNCHER_URLS in order: RERANK_ENV.url, RERANK_ENV.choiceUrl,
 * then EMBED_ENV.url; each the installing environment's when set, else the earlier launcher's kept value, as
 * wrapperContent picks it): null when none holds a user name or password and, when it is the installing environment's,
 * no credential in its query (queryCredential); otherwise the step's detail and refusal for the first that does. The
 * launcher is readable by every local user (0755), so a credential in a URL would be too; a rerank key goes through
 * RERANK_ENV.key into the key store instead, and the embedding endpoint takes none. A kept URL with a credential in its
 * query is not refused: a launcher configured so keeps working, and doctor's wrapper row warns of it
 * (keptCredentialText). wrapper is the launcher's path, for the kept case. Neither text shows the URL or a value of its
 * query. Pure.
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

/**
 * The warning doctor's wrapper row adds when the launcher at wrapper carries url, its kept value of the variable carried
 * names (an entry of LAUNCHER_URLS), with a credential in its query (queryCredential), naming the parameter and the fix,
 * never its value; "" otherwise. Such a launcher is left as it is: install refuses only a URL given to it
 * (launcherUrlRefusal). Pure.
 */
export function keptCredentialText(wrapper: string, url: string | undefined, carried: LauncherUrl): string {
  const param = queryCredential(url);
  if (param === null) return "";
  return `${wrapper} carries ${carried.what} with a credential in its query (the parameter ${param}), which every local user can read; ${queryCredentialFix(carried)}, when you run ${LAUNCHER_NAME} install --apply wrapper`;
}

/**
 * The sentence doctor's rerank and embed rows and the wrapper step add for a URL that is plain http to a host other
 * than loopback (localhost, 127.0.0.0/8, [::1]): for a rerank URL (the default) queries, passages and any key go over
 * the network unencrypted, for an embedding URL queries and document text do. "" for any other URL, an unparseable one
 * included. A warning, never a refusal: a reranker or an embedding server on another machine of one's own network is a
 * setup people run. Names the origin only, never the path, query or user name. Pure.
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

/** This checkout's taskstate, which the taskstate launcher runs. */
export const TASKSTATE_BIN = join(REPO_ROOT, "packages", "claude-plugin", "bin", "taskstate");

/** The taskstate launcher's second line, by which a reader tells the file is install's own. */
const TASKSTATE_MARK = "# taskstate of agent-whisker, written by agent-whisker install";

/** An exec line of a taskstate launcher install wrote, for any node and any checkout. */
const TASKSTATE_EXEC = /^exec "[^"\n]*" "[^"\n]*\/packages\/claude-plugin\/bin\/taskstate" "\$@"$/;

/**
 * The taskstate launcher, `<home>/.local/bin/taskstate`, beside the agent-whisker launcher: on every program's shell PATH
 * that has `~/.local/bin`, so the units' hooks and their models' shells find one taskstate, which runs on the
 * launcher's node.
 */
export function taskstatePathOf(host: Host): string {
  return join(dirname(wrapperPathOf(host)), host.platform === "win32" ? "taskstate.mjs" : "taskstate");
}

/**
 * The exact text of the taskstate launcher: three lines that exec node (the launcher's, which install writes with the
 * node it runs on) on TASKSTATE_BIN with the arguments. install confirms with wrapperRefusal first, which checks both
 * paths. With windows, the settings file of the Windows launcher for that node (settingsFile, no settings). Pure.
 */
export function taskstateContent(node: string, windows = false): string {
  if (windows) return settingsFile(node, TASKSTATE_BIN, []);
  return `#!/bin/sh\n${TASKSTATE_MARK}\nexec "${node}" "${TASKSTATE_BIN}" "$@"\n`;
}

/**
 * What is at the taskstate launcher's path: install's own as wanted and executable (current), nothing (missing),
 * install's own of another text (differs: another node or checkout, or not executable), or anything else (foreign: a
 * file install did not write, a link, a folder), which install does not write over. Reads only the path, at most
 * WRAPPER_READ_MAX bytes. Throws file-system errors other than ENOENT.
 */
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

/** The launcher's current state (wrapperState's result): ok, or why not; path names the file of a Windows launcher that is foreign. */
export type WrapperState =
  | { ok: true }
  | { ok: false; problem: "missing" | "differs" | "not-executable" | "foreign"; path?: string };

/**
 * Whether the launcher is as expected (the check of the `wrapper` install step: a regular file, not a link, whose
 * content equals the expected text exactly, executable by its owner). Otherwise the problem: missing; differs, for a
 * launcher install wrote of another text (ownLauncher: another node, checkout, data directory or carried value);
 * not-executable; or foreign, for anything else (a file install did not write, one a person added a line to, a link,
 * a folder), which install does not write over.
 * Reads only the path, at most WRAPPER_READ_MAX bytes. Throws file-system errors other than ENOENT.
 */
export function wrapperState(path: string, wanted: string): WrapperState {
  const stats = lstatSync(path, { throwIfNoEntry: false });
  if (stats === undefined) return { ok: false, problem: "missing" };
  if (!stats.isFile()) return { ok: false, problem: "foreign" };
  const text = readHead(path, WRAPPER_READ_MAX + 1).toString("utf8");
  if (text !== wanted) return { ok: false, problem: ownLauncher(text) ? "differs" : "foreign" };
  if ((stats.mode & 0o100) === 0) return { ok: false, problem: "not-executable" };
  return { ok: true };
}

/**
 * Whether something is at a launcher's path that install did not write and will not write over: a link, a folder, or a
 * file that is not a launcher of ownLauncher's form (doctor's wrapper row; the install step uses wrapperState). Reads
 * only the path, at most WRAPPER_READ_MAX bytes. Throws file-system errors other than ENOENT.
 */
export function foreignLauncher(path: string): boolean {
  const stats = lstatSync(path, { throwIfNoEntry: false });
  if (stats === undefined) return false;
  return (
    !stats.isFile() ||
    !(path.endsWith(".mjs") ? ownSettings : ownLauncher)(readHead(path, WRAPPER_READ_MAX + 1).toString("utf8"))
  );
}

/**
 * What install's wrapper step and doctor's wrapper row say of a launcher, either one, that install did not write
 * (wrapperState's and taskstateState's foreign): what is the case, and the fix, which the callers join with `; `. Pure.
 */
export function notWrittenText(path: string): { what: string; fix: string } {
  return {
    what: `${path} was not written by install, so install does not write over it`,
    fix: `move it away, then run ${LAUNCHER_NAME} install --apply wrapper`,
  };
}

/** An exec line of a launcher install wrote, for any node, checkout or installed package (LAUNCHER_ENTRY's place). */
const LAUNCHER_EXEC = /^exec "[^"\n]*" "[^"\n]*\/packages\/cli\/src\/main\.(?:ts|js)" "\$@"$/;

/**
 * Whether text is a launcher install wrote, for any node, checkout, data directory and carried values: `#!/bin/sh`,
 * then only lines in wrapperContent's forms (at most one data directory line, carried variables of any name, as the
 * rerank key's was), then the exec line, then the final newline. Every launcher install has written has this form;
 * blank lines are let through, since a rewrite loses nothing of them. Pure.
 */
function ownLauncher(text: string): boolean {
  const lines = text.split("\n");
  if (lines[0] !== "#!/bin/sh" || lines.at(-1) !== "" || !LAUNCHER_EXEC.test(lines.at(-2) ?? "")) return false;
  return lines.slice(1, -2).join("\n").replace(CARRIED_LINE, "").replace(HOME_LINE, "").trim() === "";
}

/**
 * Writes a launcher, the agent-whisker one or the taskstate one (the action of the `wrapper` install step), with content:
 * creates the parent directory and its missing parents with mode 0755, so that a umask of 000 cannot let another local
 * user put a file in place of a launcher every agent runs (a stricter umask narrows the mode; an existing directory
 * keeps its own); then writes path through core's writeFileAtomic with exactly 0755 (the launcher holds no secret),
 * replacing what is there, so other processes (launchd, an MCP started by magpie) read either the old or the complete
 * new file.
 * The caller confirms with wrapperRefusal first. Throws file-system errors.
 * Side effects: writes path, which changes the user's environment (called only for `install --apply wrapper`); may
 * create `<home directory>/.local/bin`.
 */
export function writeWrapper(path: string, content: string): void {
  const mode = 0o755;
  mkdirSync(dirname(path), { recursive: true, mode });
  writeFileAtomic(path, content, { mode });
}

// ---------------------------------------------------------------------------
// The Windows launcher: `<name>.mjs` (the settings and the pinned Node), `<name>.cmd` and an extensionless `<name>`
// shell script for Git Bash, in the launcher folder; the two shims name the Node and the `.mjs` beside them.
// ---------------------------------------------------------------------------

/** The settings file's first lines and last lines, which never change; between them: settings, `node` and `entry`. */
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
 * The settings file: each setting with a value is set unless the process environment has it (as the POSIX launcher's
 * `${X+set}` lines do), then the pinned node, which runs the file again when another Node started it (compared by real path, so a link to
 * the pinned node is it). The re-run is told by a guard variable, which every process reads and removes at once, so
 * that nothing can start itself without end and the guard reaches no program the CLI starts. Only syntax and modules
 * that Node 20 and later have are used, as the file may be started by an old Node. Then the entry. Pure.
 */
function settingsFile(node: string, entry: string, settings: readonly [string, string | undefined][]): string {
  const env = settings.flatMap(([name, value]) =>
    value === undefined ? [] : [`process.env.${name} ??= ${JSON.stringify(value)};`],
  );
  const own = [`const node = ${JSON.stringify(node)};`, `const entry = ${JSON.stringify(entry)};`];
  return [...SETTINGS_HEAD, ...env, ...own, ...SETTINGS_TAIL].join("\n");
}

/** Whether text is a settings file install wrote, for any node, entry and settings. Pure. */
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
 * The `.cmd` shim: one line that runs the pinned node on the settings file beside it (`%~dp0`, as npm's shims do, so
 * the folder's own name is never written into a file cmd.exe reads in the console's code page). A node whose path is
 * not ASCII needs the console in UTF-8 while the line runs, then back, and the exit code kept. CRLF, as cmd.exe wants.
 * chcp: which of the two forms; the caller passes whether the path is ASCII. Pure.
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

/** The extensionless shim for Git Bash: the same call, with the node as a path with forward slashes. Pure. */
function shellShim(name: string, node: string): string {
  return [
    "#!/bin/sh",
    'basedir=$(dirname "$0")',
    'command -v cygpath >/dev/null 2>&1 && basedir=$(cygpath -w "$basedir")',
    `exec "${node.replaceAll("\\", "/")}" "$basedir/${name}.mjs" "$@"`,
    "",
  ].join("\n");
}

/** What a shim looks like for any node: its text for a placeholder node, with that place matching a path. */
function shimShape(make: (node: string) => string): RegExp {
  const place = "\u0001";
  const parts = make(place)
    .split(place)
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(`^${parts.join('[^"\\r\\n]*')}$`);
}

/** The three files of a Windows launcher with their wanted text and whether a text is one install writes. */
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

/**
 * The state of a Windows launcher's three files (wrapperState's counterpart): ok when each has the wanted text (the
 * settings file's is wanted; the shims' follow from node); missing when none exists; foreign, with its path, when
 * one is not a file install wrote (a link, a folder, other text), which install does not write over; otherwise
 * differs. Reads the three paths, at most WRAPPER_READ_MAX bytes each. Throws file-system errors other than ENOENT.
 */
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

/**
 * The files of a Windows launcher (the settings file's path gives the name) that exist, each with whether install wrote
 * it (its settings file or either shim, for any node and settings); a link, a folder or another text is not. Reads at
 * most WRAPPER_READ_MAX bytes of each. Throws file-system errors other than ENOENT.
 */
export function windowsLauncherFound(mjs: string): { path: string; ours: boolean }[] {
  return windowsFiles(mjs, "", "").flatMap(({ path, own }) => {
    const stats = lstatSync(path, { throwIfNoEntry: false });
    return stats === undefined
      ? []
      : [{ path, ours: stats.isFile() && own(readHead(path, WRAPPER_READ_MAX + 1).toString("utf8")) }];
  });
}

/** Writes a Windows launcher's three files (writeWrapper for each); the caller confirms with windowsLauncherState that none is foreign. */
export function writeWindowsLauncher(mjs: string, wanted: string, node: string): void {
  for (const { path, text } of windowsFiles(mjs, wanted, node)) writeWrapper(path, text);
}
