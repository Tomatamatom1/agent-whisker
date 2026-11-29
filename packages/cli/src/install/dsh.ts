import { type Dirent, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { atomicTempTarget, type Host, isErrno, isPlainObject, writeFileAtomic } from "@agent-whisker/core";
import { isMap, isNode, isScalar, isSeq, LineCounter, parseDocument, visit, type YAMLMap } from "yaml";
import { errnoText, listOf } from "../command.ts";
import { CLAUDE_PLUGIN_DIR } from "./claude-plugin.ts";
import { type ClientEntry, programHome, runsLauncher } from "./clients.ts";
import { LAUNCHER_NAME, REPO_ROOT, SERVER_NAME, shellLine } from "./external.ts";

const CLIENT_PLUGIN = "@deepseek-ai/dsh-mcp-client";
const OUR_COMMENT = "# agent-whisker: the document library and earlier sessions (written by agent-whisker install)";
const PATCH_FILE_MAX = 4 * 1024 * 1024;
const PATCH_FILE = "cordis.patch.yml";
const DIR_MODE = 0o755;
const FILE_MODE = 0o644;
const PLUGIN_ROW_ID = `${SERVER_NAME}-plugin`;
const PLUGIN_TAIL = "/packages/dsh-plugin/index.js";
export const DSH_PLUGIN_FILE = join(REPO_ROOT, "packages", "dsh-plugin", "index.js");

function argsText(argv: readonly string[]): string {
  return `[${[...argv.slice(1, -1).map((arg) => JSON.stringify(arg)), "mcp"].join(", ")}]`;
}

export function homeLayerText(argv: readonly string[], row?: PluginRow): string {
  return [
    OUR_COMMENT,
    "- insert:",
    `    - id: ${SERVER_NAME}`,
    `      name: '${CLIENT_PLUGIN}'`,
    "      config:",
    `        serverName: ${SERVER_NAME}`,
    "        transport: stdio",
    `        command: ${JSON.stringify(argv[0])}`,
    `        args: ${argsText(argv)}`,
    ...(row === undefined
      ? []
      : [
          `    - id: ${PLUGIN_ROW_ID}`,
          `      name: ${JSON.stringify(row.file)}`,
          "      config:",
          `        launcher: ${JSON.stringify(row.launcher)}`,
          `        taskstate: ${JSON.stringify(row.taskstate)}`,
        ]),
    "",
  ].join("\n");
}

export function entryLine(argv: readonly string[]): string {
  return `- insert: [{ id: ${SERVER_NAME}, name: '${CLIENT_PLUGIN}', config: { serverName: ${SERVER_NAME}, transport: stdio, command: ${JSON.stringify(argv[0])}, args: ${argsText(argv)} } }]`;
}

type DshEntry = { file: string; line: number; entry: ClientEntry; disabled: boolean; magpie: boolean };
type Unknown = { kind: "unknown"; why: string };
type Layer = { kind: "read"; text: string; entries: DshEntry[]; rows: PluginFound[] };
type PatchRead = (Layer & { link: boolean }) | { kind: "absent" } | Unknown;
type Profile = { name: string; file: string; entries: DshEntry[] };

export function lookDshPlugin(host: Host) {
  const home = programHome(host, "dsh");
  if ("why" in home) return { kind: "unknown" as const, why: home.why };
  const root = join(home.path, PATCH_FILE);
  const layer = readPatch(root);
  if (layer.kind === "unknown") return layer;
  const rootLayer = layer.kind === "read" ? layer : null;
  const rows = [...(rootLayer?.rows ?? [])];
  const profiles: Profile[] = [];
  const dir = join(home.path, "profiles");
  const names = directories(dir);
  if (!Array.isArray(names)) return names;
  for (const name of names.sort()) {
    const file = join(dir, name, PATCH_FILE);
    const profile = readPatch(file);
    if (profile.kind === "unknown") return profile;
    if (profile.kind === "read") rows.push(...profile.rows);
    profiles.push({ name, file, entries: profile.kind === "read" ? profile.entries : [] });
  }
  const link = rootLayer?.link ?? false;
  const own = rootLayer && !link ? ownLayer(rootLayer) : null;
  const text = rootLayer?.text ?? null;
  const rootEntries = rootLayer?.entries ?? [];
  return { kind: "read" as const, root, own, link, rows, profiles, text, rootEntries };
}

export type DshPluginLook = ReturnType<typeof lookDshPlugin>;

export function lookDsh(host: Host) {
  const layers = lookDshPlugin(host);
  if (layers.kind === "unknown") return layers;
  const home = dirname(layers.root);
  const old = readPatch(join(home, "config.yaml"));
  return {
    ...layers,
    rootExists: layers.text !== null,
    rootOurs: layers.text?.startsWith(`${OUR_COMMENT}\n`) ?? false,
    unread: old.kind === "read" ? old.entries : [],
    leftover: leftoverIn(home),
  };
}

const EARLIER_TEMP = new RegExp(`^(.+)\\.${SERVER_NAME}-[0-9a-f]{12}\\.tmp$`);

function tempOf(name: string, target: string): boolean {
  return atomicTempTarget(name) === target || EARLIER_TEMP.exec(name)?.[1] === target;
}

function leftoverIn(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && tempOf(entry.name, PATCH_FILE))
      .map((entry) => entry.name)
      .sort();
  } catch {
    // Absent or unreadable: nothing to clear; the layers' own reads say what cannot be read.
    return [];
  }
}

export function leftoverText(dir: string, names: readonly string[]): string {
  const one = names.length === 1;
  return `${dir} holds ${names.join(", ")}, the temporary ${one ? "file" : "files"} of an interrupted write; install removes ${one ? "it" : "them"}`;
}

export function removeLeftover(dir: string, names: readonly string[]): string[][] {
  for (const name of names) rmSync(join(dir, name), { force: true });
  return [];
}

function directories(dir: string): string[] | Unknown {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name !== "node_modules")
      .map((entry) => entry.name);
  } catch (error) {
    if (isErrno(error, "ENOENT") || isErrno(error, "ENOTDIR")) return [];
    return { kind: "unknown", why: `${dir} cannot be read (${errnoText(error)})` };
  }
}

const NOT_PLAIN = "a value that is not plain text (such as !!js)";
class PatchProblem extends Error {}

function magpieMark(node: unknown): boolean {
  return (
    isNode(node) &&
    [node.comment, node.commentBefore].some((text) => text?.split("\n").some((line) => line.trim() === "magpie"))
  );
}

function parseLayer(file: string, text: string): Layer {
  const lineCounter = new LineCounter();
  const doc = parseDocument(text, { lineCounter, prettyErrors: false });
  const issue = doc.errors[0];
  if (issue) {
    const { line } = lineCounter.linePos(issue.pos[0]);
    throw new PatchProblem(`${file} has invalid YAML at line ${line} (${issue.code})`);
  }
  const entries: DshEntry[] = [];
  const rows: PluginFound[] = [];
  const positions = new Set<unknown>();
  const inserted = new Map<string, { disabled: boolean }[]>();
  const line = (node: unknown) => lineCounter.linePos(isNode(node) ? (node.range?.[0] ?? 0) : 0).line;
  function problem(node: unknown, why: string, subject = "a patch"): never {
    throw new PatchProblem(`${file} has ${subject} at line ${line(node)} that install cannot read: ${why}`);
  }
  function string(node: unknown, at: unknown, subject: string): string {
    if (!isScalar(node) || node.tag || typeof node.value !== "string" || node.type?.startsWith("BLOCK_"))
      return problem(node ?? at, NOT_PLAIN, subject);
    return node.value;
  }
  function mapping(node: unknown): YAMLMap {
    const why = "expected a plain mapping without aliases or merge keys";
    if (!isMap(node) || node.tag) return problem(node, why);
    for (const { key } of node.items) if (!isScalar(key) || key.tag || key.value === "<<") return problem(key, why);
    return node;
  }
  function disabled(node: unknown): boolean {
    if (node === undefined) return false;
    if (!isScalar(node) || node.tag || typeof node.value !== "boolean")
      return problem(node, "disabled must be a boolean");
    return node.value;
  }
  function remember(id: unknown, row: { disabled: boolean }) {
    if (id === undefined) return;
    const key = string(id, id, "a row");
    const matches = inserted.get(key) ?? [];
    matches.push(row);
    inserted.set(key, matches);
  }
  const mcp = `an ${SERVER_NAME} entry`;
  const plugin = "a plugin row";
  const pluginPath = (value: unknown) =>
    typeof value === "string" && namedFile(value).replaceAll("\\", "/").endsWith(PLUGIN_TAIL);
  const patches = doc.contents;
  if (patches !== null && (!isSeq(patches) || patches.tag)) return problem(patches, "expected a sequence of patches");
  for (const item of patches?.items ?? []) {
    const patch = mapping(item);
    if (patch.has("id") && patch.has("disabled")) {
      const id = string(patch.get("id", true), patch, "a patch");
      for (const row of inserted.get(id) ?? []) row.disabled = disabled(patch.get("disabled", true));
    }
    const insert = patch.items.find(({ key }) => isScalar(key) && key.value === "insert");
    if (!insert) continue;
    const list = insert.value;
    if (!isSeq(list) || list.tag) return problem(list, "insert must be a plain sequence");
    const marked = [patch, list, insert.key].some(magpieMark);
    for (const item of list.items) {
      const row = mapping(item);
      const name = row.get("name", true);
      const path = name === undefined ? null : string(name, row, "an insert item");
      const config = row.get("config", true);
      const fields =
        isMap(config) || (config !== undefined && (path === CLIENT_PLUGIN || pluginPath(path)))
          ? mapping(config)
          : null;
      const server = fields?.get("serverName", true);
      if (server !== undefined && string(server, fields, mcp) === SERVER_NAME) {
        positions.add(server);
        if (path !== CLIENT_PLUGIN) return problem(name ?? server, `it is not a ${CLIENT_PLUGIN} entry`, mcp);
        const field = (key: string) => fields?.get(key, true);
        const stdio = string(field("transport"), server, mcp) === "stdio";
        const command = string(field(stdio ? "command" : "url"), server, mcp);
        const args = field("args");
        if (args !== undefined && (!isSeq(args) || args.tag)) return problem(args, NOT_PLAIN, mcp);
        const argv = isSeq(args) ? args.items.map((arg) => string(arg, args, mcp)) : [];
        const entry = { command, args: stdio ? argv : [] };
        const found = {
          file,
          line: line(server),
          entry,
          disabled: disabled(row.get("disabled", true)),
          magpie: marked || magpieMark(row),
        };
        entries.push(found);
        remember(row.get("id", true), found);
      }
      if (path !== null && pluginPath(path)) {
        positions.add(name);
        const optional = (key: string) => (fields?.has(key) ? string(fields.get(key, true), fields, plugin) : null);
        const found = {
          file,
          line: line(name),
          name: namedFile(path),
          disabled: disabled(row.get("disabled", true)),
          launcher: optional("launcher"),
          taskstate: optional("taskstate"),
        };
        rows.push(found);
        remember(row.get("id", true), found);
      }
    }
  }
  visit(doc, {
    Pair(_, { key, value }) {
      if (!isScalar(key) || !isScalar(value) || positions.has(value)) return;
      const why = "it is not an item of a top-level insert";
      if (key.value === "serverName" && value.value === SERVER_NAME) problem(value, why, mcp);
      if (key.value === "name" && pluginPath(value.value)) problem(value, why, plugin);
    },
  });
  return { kind: "read", text, entries, rows };
}

function readPatch(path: string): PatchRead {
  let link = false;
  try {
    const info = lstatSync(path);
    link = info.isSymbolicLink();
    const stats = link ? statSync(path) : info;
    if (!stats.isFile()) return { kind: "unknown", why: `${path} is not a file` };
    if (stats.size > PATCH_FILE_MAX) return { kind: "unknown", why: `${path} is larger than 4 MiB` };
    return { ...parseLayer(path, readFileSync(path, "utf8")), link };
  } catch (error) {
    if (error instanceof PatchProblem) return { kind: "unknown", why: error.message };
    if (isErrno(error, "ENOENT") || isErrno(error, "ENOTDIR"))
      return link ? { kind: "unknown", why: `${path} is a symbolic link with a missing target` } : { kind: "absent" };
    return { kind: "unknown", why: `${path} cannot be read (${errnoText(error)})` };
  }
}

type DshState = ReturnType<typeof dshState>;

export function dshState(look: ReturnType<typeof lookDsh>, magpieListsDsh: boolean, wanted: readonly string[]) {
  if (look.kind === "unknown") return look;
  const { root, rootOurs, rootEntries, profiles } = look;
  const loaded = profiles.filter((profile) => profile.entries.length > 0);
  const inProfiles = loaded.flatMap((profile) => profile.entries);
  const most = rootEntries.length + Math.max(0, ...loaded.map((profile) => profile.entries.length));
  if (most > 1) {
    const every = rootEntries.length > 1;
    const twiceIn = every ? [] : loaded.filter((profile) => profile.entries.length + rootEntries.length > 1);
    return {
      kind: "twice" as const,
      root,
      canDeleteRoot: look.own?.row === null,
      every,
      names: twiceIn.map((profile) => profile.name),
      most,
      entries: [...twiceIn.flatMap((profile) => profile.entries), ...rootEntries],
    };
  }
  const [inRoot] = rootEntries;
  if (inRoot !== undefined) return { kind: "every" as const, root, entry: inRoot };
  const [first] = inProfiles;
  if (first !== undefined) {
    const without = profiles.filter((profile) => profile.entries.length === 0);
    const different = inProfiles.find((found) => !runsLauncher(found.entry, wanted));
    const entry = different ?? inProfiles.find((found) => found.disabled) ?? first;
    const names = loaded.map((profile) => profile.name);
    return { kind: "profiles" as const, root, entry, names, without };
  }
  const notes: string[] = [];
  if (magpieListsDsh) notes.push(`Magpie lists dsh, but no file dsh reads holds an ${SERVER_NAME} entry`);
  for (const unread of look.unread) {
    const whose = unread.magpie ? ` marked as Magpie's` : "";
    notes.push(`an ${SERVER_NAME} entry${whose} is in ${unread.file}, a file this dsh does not read`);
  }
  return { kind: "none" as const, root, rootExists: look.rootExists, rootOurs, notes };
}

export function entryPlace(state: Extract<DshState, { kind: "every" | "profiles" }>): string {
  if (state.kind === "every") return `from ${state.root}, for every profile`;
  const names = state.names.join(", ");
  if (state.without.length === 0) {
    return `from the patch files of profiles ${names} (each serves its own profile; a profile made later gets none)`;
  }
  return `from the patch files of profiles ${names}, not ${state.without.map((profile) => profile.name).join(", ")}`;
}

export function partialAdvice(state: Extract<DshState, { kind: "profiles" }>): string {
  return `add the entry to ${state.without.map((profile) => profile.file).join(", ")}, or move it from the profiles' files to ${state.root}`;
}

export function twiceText(state: Extract<DshState, { kind: "twice" }>, name: string): { what: string; keep: string } {
  const files = [...new Set(state.entries.map((found) => found.file))];
  const where = files.map((file) => {
    const magpie = state.entries.some((found) => found.file === file && found.magpie);
    return `${file}${magpie ? " (Magpie's)" : ""}`;
  });
  const which = state.every
    ? "every profile"
    : `${state.names.length === 1 ? "profile" : "profiles"} ${state.names.join(", ")}`;
  const count = state.most === 2 ? "two" : String(state.most);
  const rest = state.most === 2 ? "the other" : "the others";
  const others = files.filter((file) => file !== state.root);
  const homeAction = state.canDeleteRoot
    ? `delete ${state.root}, which agent-whisker install wrote (profiles without an entry of their own then have none)`
    : `remove the ${SERVER_NAME} entry from ${state.root}`;
  const keep =
    files.includes(state.root) && others.length
      ? `${homeAction}, or remove the ${SERVER_NAME} entry from ${others.join(" and from ")}`
      : `remove all but one ${SERVER_NAME} entry from ${files.join(" and from ")}`;
  return {
    what: `${name} has ${count} ${SERVER_NAME} entries for ${which}, in ${listOf(where)}: dsh starts one and refuses ${rest} at each start (serverName "${SERVER_NAME}" is already in use)`,
    keep: `keep one for each profile: ${keep}`,
  };
}

export function entryText(found: DshEntry): string {
  return shellLine([found.entry.command, ...found.entry.args]);
}

export function writeHomeLayer(
  root: string,
  argv: readonly string[],
  leftover: readonly string[],
  row?: PluginRow,
): string[][] {
  mkdirSync(dirname(root), { recursive: true, mode: DIR_MODE });
  removeLeftover(dirname(root), leftover);
  writeFileAtomic(root, homeLayerText(argv, row), { mode: FILE_MODE, umask: true, place: "new" });
  return [];
}

export type PluginRow = { file: string; launcher: string; taskstate: string };

export function pluginRowLine(row: PluginRow): string {
  return `- insert: [{ id: ${PLUGIN_ROW_ID}, name: ${JSON.stringify(row.file)}, config: { launcher: ${JSON.stringify(row.launcher)}, taskstate: ${JSON.stringify(row.taskstate)} } }]`;
}

type OwnLayer = { argv: string[]; row: PluginRow | null };
type PluginFound = {
  file: string;
  line: number;
  name: string;
  disabled: boolean;
  launcher: string | null;
  taskstate: string | null;
};

function ownLayer(layer: Layer): OwnLayer | null {
  const entry = layer.entries[0]?.entry;
  if (!layer.text.startsWith(OUR_COMMENT) || !entry || entry.args.length > 2) return null;
  const argv = [entry.command, ...entry.args];
  const found = layer.rows[0];
  const row =
    found && found.launcher !== null && found.taskstate !== null
      ? { file: found.name, launcher: found.launcher, taskstate: found.taskstate }
      : null;
  return layer.text === homeLayerText(argv, row ?? undefined) ? { argv, row } : null;
}

function namedFile(name: string): string {
  if (!name.startsWith("file:")) return name;
  try {
    return fileURLToPath(name);
  } catch {
    return name;
  }
}

export type PluginState = { root: string; profiles: string[] } & (
  | { kind: "current" | "disabled"; row: PluginFound }
  | { kind: "absent" }
  | { kind: "own"; own: OwnLayer }
  | { kind: "other"; row: PluginFound | null }
);

export function pluginState(look: Extract<DshPluginLook, { kind: "read" }>, want: PluginRow): PluginState {
  const { root, own } = look;
  const inRoot = look.rows.find((row) => row.file === root);
  const profiles = [...new Set(look.rows.filter((row) => row.file !== root).map((row) => basename(dirname(row.file))))];
  const base = { root, profiles };
  const wanted =
    inRoot !== undefined &&
    inRoot.name === want.file &&
    inRoot.launcher === want.launcher &&
    inRoot.taskstate === want.taskstate;
  if (wanted) return { ...base, kind: inRoot.disabled ? "disabled" : "current", row: inRoot };
  if (look.text === null) return { ...base, kind: "absent" };
  if (own !== null) return { ...base, kind: "own", own };
  return { ...base, kind: "other", row: inRoot ?? null };
}

export function pluginRowText(found: { name: string; launcher: string | null; taskstate: string | null }): string {
  const paths =
    found.launcher === null || found.taskstate === null
      ? "with no launcher and taskstate of its own"
      : `running ${found.launcher} and ${found.taskstate}`;
  return `${found.name}, ${paths}`;
}

const DSH_PLUGIN_CHECKED = join(REPO_ROOT, "packages", "dsh-plugin", "checked.json");

export function checkedVersions(): { versions: string[] } | { why: string } {
  try {
    const parsed: unknown = JSON.parse(readFileSync(DSH_PLUGIN_CHECKED, "utf8"));
    const versions = isPlainObject(parsed) ? parsed.dsh : undefined;
    if (Array.isArray(versions) && versions.every((v) => typeof v === "string")) return { versions };
  } catch {
    // Missing or not JSON: said below.
  }
  return { why: `${DSH_PLUGIN_CHECKED} does not list the dsh versions the plugin was checked with` };
}

export function readPluginRecord(
  host: Host,
):
  | { file: string; atMs: number; dsh: string | null; session: string | null }
  | { file: string; none: true }
  | { why: string } {
  const home = programHome(host, "dsh");
  if ("why" in home) return { why: home.why };
  const file = join(home.path, "agent-whisker-plugin.json");
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if (isErrno(error, "ENOENT")) return { file, none: true };
    return { why: `${file} cannot be read` };
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (isPlainObject(parsed) && typeof parsed.at === "string") {
      const atMs = Date.parse(parsed.at);
      const field = (key: string): string | null => {
        const value = parsed[key];
        return typeof value === "string" ? value : null;
      };
      if (Number.isFinite(atMs)) return { file, atMs, dsh: field("dsh"), session: field("session") };
    }
  } catch {
    // Not JSON: said below.
  }
  return { why: `${file} is not the plugin's load record` };
}

export function replaceHomeLayer(root: string, text: string): string[][] {
  writeFileAtomic(root, text, { mode: FILE_MODE, umask: true });
  return [];
}

const SKILL_FILES: readonly { file: string; from: string }[] = [
  { file: "SKILL.md", from: join(CLAUDE_PLUGIN_DIR, "skills", "task-state", "SKILL.md") },
  { file: join("agents", "review.md"), from: join(CLAUDE_PLUGIN_DIR, "agents", "review.md") },
  { file: "review-perspectives.md", from: join(CLAUDE_PLUGIN_DIR, "review-perspectives.md") },
];

export type DshSkill =
  | { kind: "unknown"; why: string }
  | { kind: "absent"; dir: string }
  | { kind: "current"; dir: string }
  | { kind: "older"; dir: string; differing: string[]; leftover: string[] }
  | { kind: "foreign"; dir: string; entry: string | null };

export function foreignSkillText(skill: Extract<DshSkill, { kind: "foreign" }>): { what: string; fix: string } {
  const { dir, entry } = skill;
  const what =
    entry === null
      ? `${dir} is not a folder`
      : entry === "SKILL.md"
        ? `${dir} has no SKILL.md of the task-state skill install writes`
        : `${dir} holds ${entry}, which install does not write`;
  const why =
    entry === null ? "install does not write over it" : "install does not change a folder that holds other files";
  return { what, fix: `${why}: move it away, then ${LAUNCHER_NAME} install --apply dsh-skill` };
}

function skillDir(home: string): string {
  return join(home, "skills", "task-state");
}

function skillTemp(path: string): boolean {
  return SKILL_FILES.some(({ file }) => dirname(file) === dirname(path) && tempOf(basename(path), basename(file)));
}

/**
 * Whether a SKILL.md is the task-state skill install copies, of this checkout or an earlier one: its front matter has
 * the line `name: task-state` and a description that names "the taskstate command". Every version install has written
 * has both (the step came after the skill got its name), and a person's own skill of that name would not document
 * that command; keep the description's words when it changes, or copies of this version are taken for a person's.
 */
function ownSkill(text: string): boolean {
  const front = /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1]?.split("\n") ?? [];
  return (
    front.includes("name: task-state") &&
    front.some((line) => line.startsWith("description: ") && line.includes("the taskstate command"))
  );
}

function readText(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

export function lookDshSkill(host: Host): DshSkill {
  const home = programHome(host, "dsh");
  if ("why" in home) return { kind: "unknown", why: home.why };
  const dir = skillDir(home.path);
  let entries: Dirent[];
  try {
    if (!lstatSync(dir).isDirectory()) return { kind: "foreign", dir, entry: null };
    entries = readdirSync(dir, { recursive: true, withFileTypes: true });
  } catch (error) {
    if (isErrno(error, "ENOENT")) return { kind: "absent", dir };
    return { kind: "unknown", why: `${dir} cannot be read` };
  }
  const ours = new Set(SKILL_FILES.map(({ file }) => file));
  const leftover: string[] = [];
  const named: string[] = [];
  for (const entry of entries) {
    const path = relative(dir, join(entry.parentPath, entry.name));
    if (entry.name === ".DS_Store" || (entry.isDirectory() && path === "agents")) continue;
    if (entry.isFile() && skillTemp(path)) leftover.push(path);
    else if (entry.isFile() && ours.has(path)) named.push(path);
    else return { kind: "foreign", dir, entry: path };
  }
  if (named.length > 0 && !(named.includes("SKILL.md") && ownSkill(readText(join(dir, "SKILL.md"))))) {
    return { kind: "foreign", dir, entry: "SKILL.md" };
  }
  const differing = SKILL_FILES.filter(({ file, from }) => {
    try {
      return !readFileSync(join(dir, file)).equals(readFileSync(from));
    } catch {
      return true;
    }
  }).map(({ file }) => file);
  return differing.length === 0 && leftover.length === 0
    ? { kind: "current", dir }
    : { kind: "older", dir, differing, leftover: leftover.sort() };
}

export function writeDshSkill(dir: string, leftover: readonly string[]): string[][] {
  for (const temp of leftover) rmSync(join(dir, temp), { force: true });
  for (const { file, from } of SKILL_FILES) {
    const path = join(dir, file);
    mkdirSync(dirname(path), { recursive: true, mode: DIR_MODE });
    writeFileAtomic(path, readFileSync(from), { mode: FILE_MODE, umask: true });
  }
  return [];
}

export const DSH_LOST =
  "dsh runs no hook of agent-whisker's: no start line, no injected view (the skill says taskstate show), no writer named in an entry, no nudge (new entries wait for the service's round), and its sandbox may ask before a taskstate write";
export const DSH_GIVEN =
  "dsh's plugin gives the start line, the injected view, the writer named in each entry and the nudge; dsh's sandbox may still ask before a taskstate write";
