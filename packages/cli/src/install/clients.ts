// The agent programs install registers the MCP server with, one row each keyed by core's session-source id, and how
// one client's own registration is read. A row holds what install, doctor and the hook take for each program: its
// name, command and MCP registration, its tools' prefix, its unit and the words for it, and what works on Windows; the
// compiler holds the rows to core's ids, and CLIENTS gives them in core's order. A command row's client is changed
// only through its own command, and its registration is read through that command or, where that would start other
// servers, through the file it documents. dsh has no such command: its row is a patch row, read and written by dsh.ts.
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { isAbsolute, join, posix, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  HARNESS_NAMES,
  HARNESSES,
  type Harness,
  type Host,
  harnessHome,
  isErrno,
  isPlainObject,
  sessionSource,
} from "@agent-whisker/core";
import { errnoText } from "../command.ts";
import {
  type Answer,
  ask,
  CHECK_TIMEOUT_MS,
  commandAnswer,
  exitedText,
  LAUNCHER_NAME,
  PI_PROGRAM,
  SERVER_NAME,
  shellLine,
  stripAnsi,
  tempBase,
  unrecognised,
} from "./external.ts";
import { launcherNode } from "./wrapper.ts";

/** A server entry as a client holds it: the command (or a URL, for an HTTP server) and its arguments. */
export type ClientEntry = { command: string; args: string[] };

/**
 * What one client says about its own `SERVER_NAME` entry:
 * - absent: there is none.
 * - present: entry is the one it uses for all projects; elsewhere, when set, says the entry is not the user-level one
 *   (Claude Code's scope line, for a managed entry); health is what the client reports of a connection, when it
 *   reports one (Claude Code's `Status`, with its `Issue`); disabled says the client has it switched off (Codex's
 *   `enabled`, pi's `enabled: false`, Antigravity's STATUS), so it does not load it.
 * - unknown: install cannot tell; why names the command or the file and the reason, never a value read from a file.
 */
type ClientLook =
  | { kind: "absent" }
  | { kind: "present"; entry: ClientEntry; elsewhere?: string; health?: string; disabled?: true }
  | { kind: "unknown"; why: string };

/**
 * How a row's registration is read:
 * - command: argv is run in an empty directory; read turns an answer that finished into a look, or null when the
 *   answer is not recognised. wanted is the entry install registers (mcpArgv), for a client that prints the command and
 *   its arguments joined by spaces, where it is the reading to prefer.
 * - file: the `mcpServers` JSON file path(host) names (or why it cannot be named), with sameName saying which key is
 *   this server's.
 */
type ClientCheck =
  | {
      kind: "command";
      argv: readonly string[];
      read(code: number, stdout: string, stderr: string, wanted: readonly string[]): ClientLook | null;
    }
  | { kind: "file"; path(host: Host): { path: string } | { why: string }; sameName(key: string): boolean };

/**
 * A program's unit: the plugin or package of agent-whisker that gives its model text at session start, as the rules
 * step and doctor's rules row word it (rules.ts's unitTexts).
 * - step: the id of its install step, which is also doctor's row on it.
 * - word: what messages call it.
 * - gives: what it gives in the rule block's place: "lines", the block's first, second, fourth and fifth lines and,
 *   in place of the third, the start line; "start", the start line alone, beside the server's instructions in full,
 *   which the program shows itself.
 * - source: what follows `the agent-whisker <word>` in the sentence on the lines, when the lines come with a
 *   condition or from a part of the unit; left out, nothing.
 * - windows: whether its install step and doctor's row are built for Windows; the others say there that they are not
 *   there yet, and check nothing.
 */
export type Unit = {
  readonly step: string;
  readonly word: "plugin" | "package";
  readonly gives: "lines" | "start";
  readonly source?: string;
  readonly windows: boolean;
};

/**
 * What every client row holds. id is its session-source id in core (`SESSION_SOURCES`), the row's key in CLIENT, and
 * makes the step `mcp-<id>`; name is how messages call it, core's HARNESS_NAMES; program is looked up in the login
 * shell; magpie lists the agent names Magpie gives this client; tools is the prefix the client puts before the
 * server's tool names, for messages; unit is its unit (Unit). windowsUnverified, set, says nobody has seen the
 * program run the entry on Windows: its MCP step and doctor's MCP row say so there. Every MCP step is built for
 * Windows.
 */
type RowBase = {
  readonly id: Harness;
  readonly name: string;
  readonly program: string;
  readonly magpie: readonly string[];
  readonly tools: string;
  readonly unit: Unit;
  readonly windowsUnverified?: true;
};

/**
 * A client with its own MCP commands. It counts as served through Magpie when Magpie's entry lists any of its Magpie
 * names, and `--via magpie` gives all of them. add is the command that registers the entry (mcpArgv) for all projects,
 * with no environment (the launcher carries it); remove is the command a person runs to take the entry out; for a
 * client that can switch an entry off, enable is the command that switches it back on, or, where it has none, turnOn
 * says how; check is how its registration is read.
 */
export type CommandRow = RowBase & {
  readonly kind: "command";
  add(entry: readonly string[]): string[];
  readonly remove: readonly string[];
  readonly enable?: readonly string[];
  readonly turnOn?: string;
  readonly check: ClientCheck;
};

/**
 * A client whose server is an entry in a patch layer it reads (dsh): dsh.ts reads the layers
 * and writes the home layer. A name in Magpie's list is not evidence for it, and `--via magpie` does not apply.
 */
export type PatchRow = RowBase & { readonly kind: "patch" };

/** One client: a command row or a patch row. */
export type ClientRow = CommandRow | PatchRow;

/** The server's name with every character but letters, digits and `_` turned into `_`, as Codex and pi name its tools. */
const TOOL_NAMESPACE = SERVER_NAME.replace(/[^A-Za-z0-9_]/g, "_");

/**
 * The clients, keyed by core's session-source id. The type makes it total: a key missing or extra, or a row whose id
 * is not its key, does not compile.
 */
export const CLIENT = {
  claude: {
    kind: "command",
    id: "claude",
    name: HARNESS_NAMES.claude,
    program: "claude",
    magpie: ["claude"],
    tools: `mcp__${SERVER_NAME}__`,
    // Claude Code shows the server's instructions in full and has no rule spot (rules.ts's RULE_SPOTS): no rules
    // step or row reads its gives.
    unit: { step: "claude-plugin", word: "plugin", gives: "start", windows: true },
    add: (entry) => ["claude", "mcp", "add", "--scope", "user", SERVER_NAME, "--", ...entry],
    remove: ["claude", "mcp", "remove", "--scope", "user", SERVER_NAME],
    check: { kind: "command", argv: ["claude", "mcp", "get", SERVER_NAME], read: readClaudeGet },
  },
  codex: {
    kind: "command",
    id: "codex",
    name: HARNESS_NAMES.codex,
    program: "codex",
    magpie: ["codex"],
    tools: `mcp__${TOOL_NAMESPACE}__`,
    // Codex runs a plugin's hooks only once the person has trusted them, which neither install nor doctor can read,
    // so that is said in the same breath.
    unit: {
      step: "codex-plugin",
      word: "plugin",
      gives: "lines",
      source: " once you have trusted its hooks",
      windows: true,
    },
    add: (entry) => ["codex", "mcp", "add", SERVER_NAME, "--", ...entry],
    remove: ["codex", "mcp", "remove", SERVER_NAME],
    // Codex has no command that switches an entry on (observed on 0.172.0).
    turnOn: `take enabled = false out of [mcp_servers.${SERVER_NAME}] in Codex's config.toml`,
    check: { kind: "command", argv: ["codex", "mcp", "get", SERVER_NAME, "--json"], read: readCodexGet },
  },
  pi: {
    kind: "command",
    id: "pi",
    name: HARNESS_NAMES.pi,
    program: PI_PROGRAM,
    magpie: ["pi"],
    tools: `mcp__${TOOL_NAMESPACE}__`,
    unit: { step: "pi-package", word: "package", gives: "lines", windows: false },
    add: (entry) => [PI_PROGRAM, "mcp", "add", SERVER_NAME, "--", ...entry],
    remove: [PI_PROGRAM, "mcp", "remove", SERVER_NAME],
    turnOn: "turn it on in pi's /mcp",
    // pi's `mcp list` connects to every enabled server, so its documented file is read instead; pi counts names that
    // differ only in `-` and `_` as one server.
    check: { kind: "file", path: piMcpFile, sameName: (key: string) => key.replaceAll("-", "_") === TOOL_NAMESPACE },
  },
  antigravity: {
    kind: "command",
    id: "antigravity",
    name: HARNESS_NAMES.antigravity,
    program: "agy",
    magpie: ["agy", "antigravity"],
    tools: `mcp_${SERVER_NAME}_`,
    // Antigravity's plugin carries the lines as a rule file.
    unit: { step: "antigravity-plugin", word: "plugin", gives: "lines", source: "'s rule file", windows: true },
    // The entry is registered by agy's own commands, but nobody has seen agy run it on Windows.
    windowsUnverified: true,
    add: (entry) => ["agy", "mcp", "add", SERVER_NAME, "--", ...entry],
    remove: ["agy", "mcp", "remove", SERVER_NAME],
    enable: ["agy", "mcp", "enable", SERVER_NAME],
    // agy's own list, which does not start the servers; observed with a made-up HOME on agy 1.5.18.
    check: { kind: "command", argv: ["agy", "mcp", "list"], read: readAgyList },
  },
  dsh: {
    kind: "patch",
    id: "dsh",
    name: HARNESS_NAMES.dsh,
    program: "dsh",
    magpie: ["dsh"],
    // dsh-mcp-client names a tool mcp__<serverName>__<tool>, keeping `-` (publicToolName).
    tools: `mcp__${SERVER_NAME}__`,
    // dsh shows the server's instructions in full, as Claude Code does; its plugin adds only the start line.
    unit: { step: "dsh-plugin", word: "plugin", gives: "start", windows: false },
  },
} as const satisfies { readonly [K in Harness]: ClientRow & { readonly id: K } };

/** The clients in core's order (HARNESSES), which is step order. */
export const CLIENTS: readonly (typeof CLIENT)[Harness][] = HARNESSES.map((id) => CLIENT[id]);

/** A client's id: core's session-source id, since every program has a row. */
export type ClientId = Harness;

/** How install and doctor word a disabled entry of row: `disabled`, and how to switch it on (the row's command or words). */
export function disabledText(row: CommandRow): string {
  if (row.enable !== undefined) return `disabled; turn it on with: ${shellLine(row.enable)}`;
  return row.turnOn === undefined ? "disabled" : `disabled; ${row.turnOn}`;
}

/**
 * The entry install registers, command first: `<launcher> mcp`, and on Windows the pinned Node with the launcher's
 * settings file, `<node.exe> <agent-whisker.mjs> mcp`, which every client can start whatever it does with a `.cmd`.
 * launcher is the path wrapperPathOf gives; node (Windows) is the one the launcher pins, which doctor passes when it
 * runs on another Node than the launcher's, and otherwise the Node this process runs on (launcherNode). Pure.
 */
export function mcpArgv(host: Pick<Host, "platform" | "execPath">, launcher: string, node?: string): string[] {
  return host.platform === "win32" ? [node ?? launcherNode(host), launcher, "mcp"] : [launcher, "mcp"];
}

/** Whether an entry runs exactly wanted (mcpArgv), the one install writes. */
export function runsLauncher(entry: ClientEntry, wanted: readonly string[]): boolean {
  return isDeepStrictEqual([entry.command, ...entry.args], wanted);
}

/**
 * Reads one client's own registration; launcher is the path install registers and node the Windows Node it pins (see ClientCheck, mcpArgv). Read-only: a command
 * check runs the client's command (deadline CHECK_TIMEOUT_MS) in a new empty directory under TMPDIR, so that no
 * project's local entry stands in for the user-level one, and removes the directory; a file check reads the file.
 * Never throws for what the client answers or the file holds (that is unknown); throws only when the temporary
 * directory cannot be made.
 */
export function lookClient(host: Host, row: CommandRow, launcher: string, node?: string): ClientLook {
  const check = row.check;
  if (check.kind === "file") {
    const where = check.path(host);
    return "why" in where ? { kind: "unknown", why: where.why } : readMcpFile(where.path, check.sameName);
  }
  return inEmptyDir(host, (cwd) =>
    clientAnswer(check, ask(host, check.argv, CHECK_TIMEOUT_MS, cwd), mcpArgv(host, launcher, node)),
  );
}

function clientAnswer(check: Extract<ClientCheck, { kind: "command" }>, answer: Answer, wanted: string[]): ClientLook {
  if (answer.kind === "silent") return { kind: "unknown", why: answer.why };
  const look = check.read(answer.code, answer.stdout, answer.stderr, wanted);
  if (look !== null) return look;
  const why = answer.code === 0 ? unrecognised(check.argv) : exitedText(check.argv, answer);
  return { kind: "unknown", why };
}

/** Keep the empty working directory until the client has finished. */
export async function probeClient(
  host: Host,
  row: CommandRow,
  path: string,
  launcher: string,
  node?: string,
): Promise<ClientLook> {
  const check = row.check;
  if (host.probe === undefined || check.kind === "file") return lookClient(host, row, launcher, node);
  const cwd = mkdtempSync(join(tempBase(host), `${LAUNCHER_NAME}-client-`));
  try {
    const result = await host.probe(isAbsolute(path) ? path : row.program, check.argv.slice(1), {
      cwd,
      timeoutMs: CHECK_TIMEOUT_MS,
    });
    return clientAnswer(check, commandAnswer(result, check.argv, CHECK_TIMEOUT_MS), mcpArgv(host, launcher, node));
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

/**
 * Runs use with a new empty directory under tempBase's folder as its argument and removes the directory afterwards,
 * whatever use did. Throws tempBase's StepFailure when there is no folder for it (Windows without TEMP, TMP or an
 * absolute TMPDIR), and the file-system error when the directory cannot be made.
 */
export function inEmptyDir<T>(host: Host, use: (dir: string) => T): T {
  const dir = mkdtempSync(join(tempBase(host), `${LAUNCHER_NAME}-client-`));
  try {
    return use(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * `claude mcp get <name>`: exit 1 with `No MCP server named "<name>"` on stderr is absent; exit 0 with a first line
 * `<name>:` and the lines `Scope:`, `Type:` and, for stdio, `Command:` and `Args:` (arguments joined by spaces), or
 * `URL:` otherwise, is present; Args that are exactly wanted's arguments joined by spaces are those arguments. Scope other than `User config …` is elsewhere; `Status:` (with `Issue:`) is health, unless it says `Not checked`: Claude Code checks a connection only in a folder it trusts, and lookClient asks in a new empty one.
 * Anything else is null.
 */
function readClaudeGet(code: number, stdout: string, stderr: string, wanted: readonly string[]): ClientLook | null {
  if (code === 1 && stderr.includes(`No MCP server named "${SERVER_NAME}"`)) return { kind: "absent" };
  if (code !== 0) return null;
  const lines = stripAnsi(stdout)
    .split("\n")
    .map((line) => line.trim());
  if (lines[0] !== `${SERVER_NAME}:`) return null;
  const field = (name: string): string | undefined => {
    const line = lines.find((entry) => entry === `${name}:` || entry.startsWith(`${name}: `));
    return line?.slice(name.length + 1).trim();
  };
  const scope = field("Scope");
  const type = field("Type");
  if (scope === undefined || type === undefined) return null;
  let entry: ClientEntry;
  if (type === "stdio") {
    const command = field("Command");
    const args = field("Args");
    if (command === undefined || args === undefined) return null;
    const [first, ...rest] = wanted;
    const mine = command === first && args === rest.join(" ");
    entry = { command, args: mine ? rest : args === "" ? [] : args.split(" ") };
  } else {
    const url = field("URL");
    if (url === undefined) return null;
    entry = { command: url, args: [] };
  }
  const status = field("Status");
  const issue = field("Issue");
  const look: ClientLook = { kind: "present", entry };
  if (!scope.startsWith("User config")) look.elsewhere = scope;
  if (status !== undefined && !/^\W*Not checked\b/.test(status)) {
    look.health = issue === undefined ? status : `${status} (${issue})`;
  }
  return look;
}

/**
 * `codex mcp get <name> --json`: exit 1 with `No MCP server named '<name>' found` on stderr is absent; exit 0 with a
 * JSON object whose transport has a string command (args a string array or null) or a string url is present, and
 * disabled when its `enabled` is false; an `enabled` that is there and not a boolean is unknown, since Codex's own
 * reading of it cannot be told. Anything else is null. Only the transport's command and arguments and `enabled` are
 * taken; env values are never read.
 */
function readCodexGet(code: number, stdout: string, stderr: string): ClientLook | null {
  if (code === 1 && stderr.includes(`No MCP server named '${SERVER_NAME}' found`)) return { kind: "absent" };
  if (code !== 0) return null;
  let value: unknown;
  try {
    value = JSON.parse(stdout);
  } catch {
    return null;
  }
  const transport = isPlainObject(value) ? value.transport : undefined;
  if (!isPlainObject(value) || !isPlainObject(transport)) return null;
  if (value.enabled !== undefined && typeof value.enabled !== "boolean") {
    return {
      kind: "unknown",
      why: `Codex's ${SERVER_NAME} entry has an enabled that is neither true nor false, so whether Codex loads it cannot be told`,
    };
  }
  const off = value.enabled === false ? { disabled: true as const } : {};
  const { command, args, url } = transport;
  if (typeof command === "string") {
    if (args === null || args === undefined) return { kind: "present", entry: { command, args: [] }, ...off };
    return isStrings(args) ? { kind: "present", entry: { command, args }, ...off } : null;
  }
  return typeof url === "string" ? { kind: "present", entry: { command: url, args: [] }, ...off } : null;
}

/** What `agy mcp list` prints when no server is configured (observed for no file, `{}` and an empty `mcpServers`). */
const AGY_NONE = "No MCP servers configured.";

/** The header of `agy mcp list`: four column names, each but the last followed by at least two spaces of padding. */
const AGY_HEADER = /^NAME( {2,})TYPE( {2,})STATUS( {2,})COMMAND\/URL$/;

/** The TYPE and STATUS values `agy mcp list` was seen to print (its `--type` takes stdio and http). */
const AGY_TYPES = ["stdio", "http"];
const AGY_STATUSES = ["enabled", "disabled"];

/**
 * `agy mcp list`, as agy 1.5.18 prints it: exit 0 and AGY_NONE is absent;
 * exit 0 and AGY_HEADER followed by one line per server, each cut at the header's column starts counted in characters
 * (agy pads by characters, so a name may hold spaces), is absent without a line named SERVER_NAME and present with one.
 * Every line must fit: every cell but the last ends in two spaces, TYPE and STATUS hold a value agy prints, and the
 * output ends in one newline. COMMAND/URL is an http server's URL, or the command and its arguments joined by spaces:
 * exactly wanted joined is taken for wanted, whatever spaces the paths hold, and other text is read as words. STATUS disabled sets disabled. Anything else, a second line for the server included, is null.
 */
function readAgyList(code: number, stdout: string, _stderr: string, wanted: readonly string[]): ClientLook | null {
  if (code !== 0) return null;
  const text = stripAnsi(stdout);
  if (text === `${AGY_NONE}\n`) return { kind: "absent" };
  if (!text.endsWith("\n")) return null;
  const [header = "", ...lines] = text.slice(0, -1).split("\n");
  const columns = AGY_HEADER.exec(header);
  if (columns === null || lines.length === 0) return null;
  const typeAt = "NAME".length + (columns[1]?.length ?? 0);
  const statusAt = typeAt + "TYPE".length + (columns[2]?.length ?? 0);
  const commandAt = statusAt + "STATUS".length + (columns[3]?.length ?? 0);
  const mine: { type: string; status: string; shown: string }[] = [];
  for (const line of lines) {
    const chars = Array.from(line);
    if (chars.length < commandAt) return null;
    const cells = [chars.slice(0, typeAt), chars.slice(typeAt, statusAt), chars.slice(statusAt, commandAt)].map(
      (cell) => cell.join(""),
    );
    if (!cells.every((cell) => cell.endsWith("  ") && cell.trim() !== "")) return null;
    const [name = "", type = "", status = ""] = cells.map((cell) => cell.trimEnd());
    if (!AGY_TYPES.includes(type) || !AGY_STATUSES.includes(status)) return null;
    if (name === SERVER_NAME) mine.push({ type, status, shown: chars.slice(commandAt).join("") });
  }
  const [only, ...more] = mine;
  if (only === undefined) return { kind: "absent" };
  if (more.length > 0) return null;
  let entry: ClientEntry;
  if (only.type === "http") entry = { command: only.shown, args: [] };
  else if (only.shown === wanted.join(" ")) entry = { command: wanted[0] ?? "", args: wanted.slice(1) };
  else {
    const [command = "", ...args] = only.shown.split(" ");
    entry = { command, args };
  }
  return { kind: "present", entry, ...(only.status === "disabled" ? { disabled: true as const } : {}) };
}

/** The most bytes of an `mcpServers` file read: such files are a few kilobytes, and a far larger one is not the client's. */
const MCP_FILE_MAX = 4 * 1024 * 1024;

/**
 * Reads the entry for this server from an `mcpServers` JSON file (pi's format): a missing file, a file without
 * `mcpServers`, or one whose keys none matches is absent; an entry that is an object with a string `command` (or
 * `url`) and string `args` (or none) is present, and disabled with `enabled: false`. Anything else is unknown, with the
 * path and the reason class (not a file, too large, cannot be read with its error code, not valid JSON, another shape,
 * an `enabled` that is not a boolean among them, two entries); no value of the file is ever put in a message but the
 * entry's command and arguments. A leading byte-order mark is skipped, as pi does. Read-only.
 */
function readMcpFile(path: string, sameName: (key: string) => boolean): ClientLook {
  let text: string;
  try {
    const stats = statSync(path);
    if (!stats.isFile()) return { kind: "unknown", why: `${path} is not a file` };
    if (stats.size > MCP_FILE_MAX) return { kind: "unknown", why: `${path} is larger than 4 MiB` };
    text = readFileSync(path, "utf8");
  } catch (error) {
    if (isErrno(error, "ENOENT")) return { kind: "absent" };
    return { kind: "unknown", why: `${path} cannot be read (${errnoText(error)})` };
  }
  let value: unknown;
  try {
    value = JSON.parse(text.startsWith("\uFEFF") ? text.slice(1) : text);
  } catch {
    return { kind: "unknown", why: `${path} is not valid JSON` };
  }
  const shape = (what: string): ClientLook => ({ kind: "unknown", why: `${path} has another shape: ${what}` });
  if (!isPlainObject(value)) return shape("its top level is not an object");
  const servers = value.mcpServers;
  if (servers === undefined) return { kind: "absent" };
  if (!isPlainObject(servers)) return shape("mcpServers is not an object");
  const keys = Object.keys(servers).filter(sameName);
  if (keys.length === 0) return { kind: "absent" };
  if (keys.length > 1)
    return { kind: "unknown", why: `${path} has more than one entry for ${SERVER_NAME}: ${keys.join(", ")}` };
  const key = keys[0] ?? SERVER_NAME;
  const raw = servers[key];
  if (!isPlainObject(raw)) return shape(`its ${key} entry is not an object`);
  const command = [raw.command, raw.url].find((item) => typeof item === "string");
  if (typeof command !== "string") return shape(`its ${key} entry has no command`);
  if (raw.args !== undefined && !isStrings(raw.args)) return shape(`its ${key} entry's args is not a list of strings`);
  if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") {
    return shape(`its ${key} entry's enabled is neither true nor false`);
  }
  const off = raw.enabled === false ? { disabled: true as const } : {};
  return { kind: "present", entry: { command, args: raw.args === undefined ? [] : raw.args }, ...off };
}

/**
 * How install's sentences name each program whose directory programHome gives: Codex and pi by their rows' names, dsh
 * by its command, as dsh.ts's sentences call it.
 */
const HOME_PROGRAMS = { codex: CLIENT.codex.name, pi: CLIENT.pi.name, dsh: CLIENT.dsh.program } as const;

/**
 * The directory where program keeps the user-level files install reads and writes (Codex's `config.toml` and
 * `AGENTS.md`; pi's `mcp.json` and instruction files; dsh's patch layers, skills and `AGENTS.md`): core's harnessHome,
 * which reads the program's own variable in host.env as the program does, under host.homeDir and with this process's
 * path rules, as the CLI's session roots are, the value kept as given; through physical when it holds `..`. When the
 * program would resolve the value against its own working directory, why says, naming the variable from core's row,
 * that install cannot tell which files it reads. Reads the file system only for a value with `..` (physical).
 */
export function programHome(host: Host, program: keyof typeof HOME_PROGRAMS): { path: string } | { why: string } {
  const home = harnessHome(program, host.env, host.homeDir);
  const { variable } = sessionSource(program).root;
  if (home.known || variable === null) return { path: physical(home.path) };
  const value = JSON.stringify(host.env[variable]);
  return {
    why: `${variable} is ${value}, not an absolute path, so install cannot tell which files ${HOME_PROGRAMS[program]} reads`,
  };
}

/**
 * dir with its part up to the last `..` component replaced by the real path the file system gives that part, on POSIX:
 * the files install names under a program's directory are joined with path.join, which takes `..` lexically, while
 * the program and the file system take it after any symbolic link before it (the link target's parent). dir as it is
 * when it has no `..`, on Windows (whose own path rules take `..` lexically), or when that part cannot be resolved (it
 * does not exist, or cannot be read). Why not normalise every value: an accepted value then names the same directory
 * as it always did, and the messages show it as given. Reads the file system (realpath); never throws.
 */
function physical(dir: string): string {
  if (sep !== "/") return dir;
  const parts = dir.split("/");
  const last = parts.lastIndexOf("..");
  if (last < 0) return dir;
  try {
    return posix.join(realpathSync.native(parts.slice(0, last + 1).join("/") || "/"), ...parts.slice(last + 1));
  } catch {
    return dir;
  }
}

/** pi's user-level `mcp.json`, in its agent directory (programHome). */
function piMcpFile(host: Host): { path: string } | { why: string } {
  const dir = programHome(host, "pi");
  return "why" in dir ? dir : { path: join(dir.path, "mcp.json") };
}

function isStrings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}
