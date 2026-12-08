// The rest of a file is kept byte for byte, and a file install cannot write for sure (a link, another encoding, broken
// markers, a read-only file) is refused, never guessed at.
import { accessSync, constants, lstatSync, mkdirSync, readFileSync, realpathSync, statSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { fsyncDir, type Host, isErrno, writeFileAtomic } from "@agent-whisker/core";
import { SHARED_LINES } from "@agent-whisker/mcp";
import { errnoText } from "../command.ts";
import { PLUGIN_ENABLE } from "./claude-plugin.ts";
import { type ClientId, programHome, type Unit } from "./clients.ts";
import { LAUNCHER_NAME, SERVER_NAME, StepFailure, shellLine } from "./external.ts";

export const RULES_GROUP = "rules";

/** A line is a marker when it equals one of them, trailing spaces and CR aside. */
const RULE_BEGIN = `<!-- ${SERVER_NAME}:begin -->`;
const RULE_END = `<!-- ${SERVER_NAME}:end -->`;

const [SUMMARY, UNSURE, RECORD, RECORDS] = SHARED_LINES;

/**
 * The first line names the server, which a program shows in front of the instructions and nothing shows in front of a
 * file or a hook's text.
 */
export const UNIT_LINES: readonly string[] = [`${SERVER_NAME} (an MCP server): ${SUMMARY}`, UNSURE, RECORD, RECORDS];

const RULE_LINES = [
  ...UNIT_LINES.slice(0, 2),
  `Before starting work in a project, call ${SERVER_NAME}'s \`session_search\` with \`cwd\` set to its directory and task keywords in \`queries\`.`,
  ...UNIT_LINES.slice(2),
];

export const RULE_BLOCK = `${[RULE_BEGIN, ...RULE_LINES, RULE_END].join("\n")}\n`;

const RULE_FILE = `${SERVER_NAME}.md`;

export function claudeNoRule(plugin: "on" | "off" | "none"): string {
  const lead = "Claude Code gets no rule block: it shows the server's instructions in full";
  if (plugin === "on") return `${lead}, and the ${SERVER_NAME} plugin gives it the start line`;
  if (plugin === "off") {
    return `${lead}; the ${SERVER_NAME} plugin is disabled, so nothing gives it the start line (${shellLine(PLUGIN_ENABLE)})`;
  }
  return `${lead}; the start line comes from this checkout's ${SERVER_NAME} plugin, which the claude-plugin step did not find (${LAUNCHER_NAME} install --apply claude-plugin)`;
}

function unitGives(unit: Unit): string {
  if (unit.gives === "start") {
    return `the server's instructions in full and, from the ${SERVER_NAME} ${unit.word}, the start line when the working directory has earlier sessions`;
  }
  return `the rule block's first, second, fourth and fifth lines from the ${SERVER_NAME} ${unit.word}${unit.source ?? ""}, and in place of the third the start line when the working directory has earlier sessions`;
}

/** A block already in a file the program reads is a second copy of the text its own unit gives. */
export const unitTexts = {
  gives: (name: string, unit: Unit): string => `${name} gets ${unitGives(unit)}, so install writes no block`,
  secondCopy: (files: readonly string[], step: string): { detail: string; refusal: string } => ({
    detail: `${files.join(" and ")} ${files.length === 1 ? "has" : "have"} the ${SERVER_NAME} block too, a second copy of that text`,
    refusal: `remove it with: ${LAUNCHER_NAME} install --remove ${step}`,
  }),
  offered: (name: string, unit: Unit): string =>
    `the block is offered because ${name} has no ${SERVER_NAME} ${unit.word} on, which would give this text in its place (${LAUNCHER_NAME} install --apply ${unit.step})`,
  doctorGives: (name: string, unit: Unit): string => `${name}: none; it gets ${unitGives(unit)}`,
  doctorSecond: (name: string, unit: Unit, files: readonly string[], step: string): string =>
    `${name}: a second copy of the ${SERVER_NAME} ${unit.word}'s text in ${files.join(" and ")}; remove it with: ${LAUNCHER_NAME} install --remove ${step}`,
};

/**
 * - names: in the order the client looks at them; it reads the first regular file, passing over one whose text is
 *   blank when skipsBlank (Codex), never when not (pi reads an empty file too).
 * - docsOnly: how the file reaches the model is known from the client's documentation only, which messages say.
 */
export type RuleSpot = {
  dir(host: Host): { path: string } | { why: string };
  names: readonly string[];
  skipsBlank: boolean;
  create: string;
  prefix: string;
  makeDir: boolean;
  docsOnly: boolean;
};

/**
 * The orders and the creation rules are the ones observed in each client's prompt, except Antigravity's, which come
 * from its documentation only.
 */
export const RULE_SPOTS: Readonly<Record<ClientId, RuleSpot | null>> = {
  claude: null,
  codex: {
    dir: (host) => programHome(host, "codex"),
    names: ["AGENTS.override.md", "AGENTS.md"],
    skipsBlank: true,
    create: "AGENTS.md",
    prefix: "",
    makeDir: false,
    docsOnly: false,
  },
  pi: {
    dir: (host) => programHome(host, "pi"),
    names: ["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"],
    skipsBlank: false,
    create: "AGENTS.md",
    prefix: "",
    makeDir: false,
    docsOnly: false,
  },
  antigravity: {
    dir: (host) => ({ path: join(host.homeDir, ".gemini", "config", "rules") }),
    names: [RULE_FILE],
    skipsBlank: false,
    create: RULE_FILE,
    prefix: "---\ntrigger: always_on\n---\n",
    makeDir: true,
    docsOnly: true,
  },
  dsh: {
    dir: (host) => programHome(host, "dsh"),
    names: ["AGENTS.md"],
    skipsBlank: false,
    create: "AGENTS.md",
    prefix: "",
    makeDir: false,
    docsOnly: false,
  },
};

type BlockFind = { kind: "none" } | { kind: "one"; begin: number; end: number } | { kind: "broken"; why: string };

function linesOf(text: string): string[] {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

function markerOf(line: string, index: number): "begin" | "end" | null {
  let bare = line.replace(/\n$/, "").replace(/[ \t\r]+$/, "");
  if (index === 0 && bare.startsWith("﻿")) bare = bare.slice(1);
  return bare === RULE_BEGIN ? "begin" : bare === RULE_END ? "end" : null;
}

export function findBlock(text: string): BlockFind {
  const begins: number[] = [];
  const ends: number[] = [];
  linesOf(text).forEach((line, index) => {
    const marker = markerOf(line, index);
    if (marker === "begin") begins.push(index);
    else if (marker === "end") ends.push(index);
  });
  const at = (indices: number[]) => indices.map((index) => index + 1).join(", ");
  const [begin] = begins;
  const [end] = ends;
  if (begin === undefined && end === undefined) return { kind: "none" };
  if (begins.length > 1 || ends.length > 1) {
    const count = Math.max(begins.length, ends.length);
    const blocks = count === 2 ? "two" : String(count);
    return {
      kind: "broken",
      why: `${blocks} ${SERVER_NAME} blocks (begin lines at lines ${at(begins) || "none"}, end lines at lines ${at(ends) || "none"})`,
    };
  }
  if (end === undefined) return { kind: "broken", why: `a begin line at line ${at(begins)} and no end line` };
  if (begin === undefined) return { kind: "broken", why: `an end line at line ${at(ends)} and no begin line` };
  if (end < begin) {
    return { kind: "broken", why: `an end line at line ${end + 1} before the begin line at line ${begin + 1}` };
  }
  return { kind: "one", begin, end };
}

function isCurrent(text: string, found: Extract<BlockFind, { kind: "one" }>): boolean {
  const lines = linesOf(text)
    .slice(found.begin, found.end + 1)
    .map((line) => line.replace(/\n$/, "").replace(/[ \t\r]+$/, ""));
  if (found.begin === 0 && lines[0]?.startsWith("﻿")) lines[0] = lines[0].slice(1);
  return `${lines.join("\n")}\n` === RULE_BLOCK;
}

function eolOf(text: string): string {
  return /\r?\n/.exec(text)?.[0] ?? "\n";
}

function blockWith(eol: string): string {
  return eol === "\n" ? RULE_BLOCK : RULE_BLOCK.replaceAll("\n", eol);
}

export function addBlock(text: string): string {
  if (text === "") return RULE_BLOCK;
  const eol = eolOf(text);
  return `${text}${eol}${blockWith(eol)}`;
}

export function replaceBlock(text: string): string {
  const found = findBlock(text);
  if (found.kind !== "one") throw new Error("replaceBlock needs one block");
  const lines = linesOf(text);
  return `${lines.slice(0, found.begin).join("")}${blockWith(eolOf(text))}${lines.slice(found.end + 1).join("")}`;
}

/** Undoes addBlock byte for byte and never joins two lines. */
export function removeBlock(text: string): string {
  const found = findBlock(text);
  if (found.kind !== "one") throw new Error("removeBlock needs one block");
  const lines = linesOf(text);
  let before = lines.slice(0, found.begin).join("");
  const after = lines.slice(found.end + 1).join("");
  if (after === "" || /\r?\n\r?\n$/.test(before)) before = before.replace(/\r?\n$/, "");
  return before + after;
}

type FileRead =
  | { kind: "missing" }
  | { kind: "other"; why: string }
  | {
      kind: "file";
      bytes: Buffer;
      text: string | null;
      link: string | null;
      links: number;
      writable: boolean;
      id: string;
    };

/** Follows a symbolic link as the clients do. */
function readCandidate(path: string): FileRead {
  try {
    const own = lstatSync(path);
    let link: string | null = null;
    if (own.isSymbolicLink()) {
      try {
        link = realpathSync(path);
      } catch (error) {
        if (isErrno(error, "ENOENT")) return { kind: "other", why: "is a symbolic link to a file that does not exist" };
        throw error;
      }
    }
    const stats = statSync(path);
    if (!stats.isFile()) return { kind: "other", why: "is not a file" };
    const bytes = readFileSync(path);
    let text: string | null;
    try {
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      text = null;
    }
    let writable = true;
    try {
      accessSync(path, constants.W_OK);
    } catch {
      writable = false;
    }
    return { kind: "file", bytes, text, link, links: stats.nlink, writable, id: `${stats.dev}:${stats.ino}` };
  } catch (error) {
    if (isErrno(error, "ENOENT") || isErrno(error, "ENOTDIR")) return { kind: "missing" };
    return { kind: "other", why: `cannot be read (${errnoText(error)})` };
  }
}

type Candidate = { path: string; read: FileRead };

/** misplaced: a block is in a file the client does not read; hides: the file it reads holds only the block. */
type RuleState =
  | { kind: "unknown"; why: string }
  | { kind: "no-dir"; dir: string }
  | { kind: "current"; file: string }
  | { kind: "differs"; file: string; bytes: Buffer; text: string }
  | { kind: "absent"; file: string; exists: boolean; loaded: boolean; bytes: Buffer | null; text: string }
  | { kind: "broken"; file: string; why: string }
  | { kind: "misplaced"; holder: string; reads: string }
  | { kind: "hides"; file: string; hidden: string }
  | { kind: "unsafe"; file: string; why: string; fix: string };

function unsafeWrite(read: Extract<FileRead, { kind: "file" }>): { why: string; fix: string; out: string } | null {
  const yourself = "add the block below yourself, marker lines included";
  const outYourself = "take the block out yourself, marker lines included";
  if (read.link !== null) {
    const since = `since other programs or machines may read ${read.link}`;
    return {
      why: `is a symbolic link to ${read.link}`,
      fix: `install does not write through a link, ${since}: add the block below to it yourself, marker lines included`,
      out: `install does not write through a link, ${since}: ${outYourself}`,
    };
  }
  if (read.links > 1) {
    const since = "install does not write a file with other names, since replacing it would split it from them";
    return { why: `has ${read.links} hard links`, fix: `${since}: ${yourself}`, out: `${since}: ${outYourself}` };
  }
  if (!read.writable) {
    const since = "install does not change a file you protected";
    return { why: "is read-only", fix: `${since}: make it writable, or ${yourself}`, out: `${since}: ${outYourself}` };
  }
  if (read.text === null) {
    const since = "install does not write into a file it cannot read as text";
    return { why: "is not valid UTF-8", fix: since, out: since };
  }
  return null;
}

function onlyOurs(text: string, spot: RuleSpot): boolean {
  const rest = removeBlock(text);
  return rest === "" || rest === spot.prefix;
}

/**
 * A block in a file the client does not read is reported before anything about the file it reads, and a current block
 * is current even in a file install would not write.
 */
export function lookRule(host: Host, spot: RuleSpot): RuleState {
  const dir = spot.dir(host);
  if ("why" in dir) return { kind: "unknown", why: dir.why };
  const candidates: Candidate[] = spot.names.map((name) => ({
    path: join(dir.path, name),
    read: readCandidate(join(dir.path, name)),
  }));
  const loaded = candidates.find(({ read }) => {
    if (read.kind !== "file") return false;
    return !(spot.skipsBlank && read.text !== null && read.text.trim() === "");
  });
  const targetPath = loaded?.path ?? join(dir.path, spot.create);
  const target = candidates.find((candidate) => candidate.path === targetPath) ?? {
    path: targetPath,
    read: readCandidate(targetPath),
  };
  const targetId = target.read.kind === "file" ? target.read.id : null;
  for (const { path, read } of candidates) {
    if (path === target.path || read.kind !== "file" || read.text === null || read.id === targetId) continue;
    if (findBlock(read.text).kind !== "none") return { kind: "misplaced", holder: path, reads: target.path };
  }
  const read = target.read;
  if (read.kind === "other") return { kind: "unknown", why: `${target.path} ${read.why}` };
  if (read.kind === "missing") {
    const parent = dirname(dir.path);
    if (!existsDir(dir.path) && !(spot.makeDir && existsDir(parent))) return { kind: "no-dir", dir: dir.path };
    return { kind: "absent", file: target.path, exists: false, loaded: false, bytes: null, text: "" };
  }
  if (read.text !== null) {
    const found = findBlock(read.text);
    if (found.kind === "broken") return { kind: "broken", file: target.path, why: found.why };
    if (found.kind === "one" && isCurrent(read.text, found)) {
      if (spot.names.length > 1 && onlyOurs(read.text, spot)) {
        const later = candidates.slice(candidates.indexOf(target) + 1);
        const hidden = later.find((candidate) => candidate.read.kind === "file" && candidate.read.id !== targetId);
        if (hidden !== undefined) return { kind: "hides", file: target.path, hidden: hidden.path };
      }
      return { kind: "current", file: target.path };
    }
    const unsafe = unsafeWrite(read);
    if (unsafe !== null) return { kind: "unsafe", file: target.path, why: unsafe.why, fix: unsafe.fix };
    if (found.kind === "one") return { kind: "differs", file: target.path, bytes: read.bytes, text: read.text };
    return {
      kind: "absent",
      file: target.path,
      exists: true,
      loaded: loaded !== undefined,
      bytes: read.bytes,
      text: read.text,
    };
  }
  // Not UTF-8: unsafeWrite always answers for a file without text.
  const unsafe = unsafeWrite(read) ?? { why: "is not valid UTF-8", fix: "" };
  return { kind: "unsafe", file: target.path, why: unsafe.why, fix: unsafe.fix };
}

function existsDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export function ruleWrite(state: RuleState, spot: RuleSpot): (() => void) | null {
  if (state.kind === "differs") {
    return () => writeChecked(state.file, state.bytes, state.text, replaceBlock(state.text));
  }
  if (state.kind !== "absent") return null;
  if (state.exists) return () => writeChecked(state.file, state.bytes, state.text, addBlock(state.text));
  return () => {
    const dir = dirname(state.file);
    if (spot.makeDir && !existsDir(dir)) mkdirSync(dir, { mode: 0o755 });
    writeChecked(state.file, null, spot.prefix, addBlock(spot.prefix));
  };
}

function writeChecked(path: string, bytes: Buffer | null, old: string, after: string): void {
  const kept = findBlock(old).kind === "one" ? removeBlock(old) : old;
  if (removeBlock(after) !== kept) {
    throw new StepFailure(
      `install would change more of ${path} than its ${SERVER_NAME} block, so it wrote nothing`,
      [],
    );
  }
  writeRuleFile(path, bytes, after);
}

/**
 * A new file gets 0644, which the umask can only narrow, so a umask of 000 cannot make a file every client's model
 * reads writable by other local users. An old file is replaced only when its bytes are still before, so a change made
 * meanwhile is never lost.
 */
export function writeRuleFile(
  path: string,
  before: Buffer | null,
  text: string,
  meanwhile: () => void = () => {},
): void {
  const fresh = before === null;
  try {
    writeFileAtomic(path, text, {
      mode: fresh ? 0o644 : statSync(path).mode & 0o7777,
      umask: fresh,
      place: fresh ? "new" : "replace",
      beforePlace: () => {
        meanwhile();
        if (before !== null && !unchanged(path, before)) {
          throw new StepFailure(`${path} changed while install was writing it; run install again`, []);
        }
      },
    });
  } catch (error) {
    if (fresh && isErrno(error, "EEXIST")) {
      throw new StepFailure(`${path} appeared while install was writing it; run install again`, []);
    }
    throw error;
  }
}

function deleteRuleFile(path: string, before: Buffer): void {
  if (!unchanged(path, before))
    throw new StepFailure(`${path} changed while install was removing the block; run install again`, []);
  unlinkSync(path);
  fsyncDir(dirname(path));
}

function unchanged(path: string, before: Buffer): boolean {
  try {
    return !lstatSync(path).isSymbolicLink() && lstatSync(path).isFile() && readFileSync(path).equals(before);
  } catch {
    return false;
  }
}

function moveAdvice(step: string): string {
  return `move it: ${LAUNCHER_NAME} install --remove ${step}, then ${LAUNCHER_NAME} install --apply ${step}`;
}

const DOCS_ONLY = "how Antigravity shows it to the model is known from its documentation only";
const DOCS_ONLY_SHORT = "(documentation only)";

export function describeRule(
  state: RuleState,
  spot: RuleSpot,
  name: string,
  step: string,
): { detail: string; refusal: string | null } {
  const said = describeState(state, spot, name, step);
  return spot.docsOnly && state.kind !== "unknown" ? { ...said, detail: `${said.detail}; ${DOCS_ONLY}` } : said;
}

function describeState(
  state: RuleState,
  spot: RuleSpot,
  name: string,
  step: string,
): { detail: string; refusal: string | null } {
  const block = `the ${SERVER_NAME} block`;
  switch (state.kind) {
    case "unknown":
      return { detail: state.why, refusal: "the check did not finish, so the action is not run" };
    case "no-dir":
      return {
        detail: `${state.dir} does not exist`,
        refusal: `install does not make ${name}'s own directory; start ${name} once, then run install again`,
      };
    case "current":
      return { detail: `${name} reads ${state.file}, which has ${block}`, refusal: null };
    case "differs":
      return {
        detail: `${state.file} has an ${SERVER_NAME} block that differs from this version's; install replaces the lines between its markers with the block below and changes nothing else`,
        refusal: null,
      };
    case "absent": {
      if (state.exists) {
        const reads = state.loaded ? `${name} reads ${state.file}, which` : `${state.file}`;
        return {
          detail: `${reads} has no ${SERVER_NAME} block; install adds the block below at its end`,
          refusal: null,
        };
      }
      const what =
        spot.prefix === "" ? "the block below alone" : "its frontmatter (trigger: always_on) and the block below";
      if (spot.names.length === 1) {
        return { detail: `${state.file} does not exist; install creates it with ${what}`, refusal: null };
      }
      const none = `${name} reads none of ${spot.names.join(", ")} in ${dirname(state.file)}`;
      return { detail: `${none}; install creates ${state.file} with ${what}`, refusal: null };
    }
    case "broken":
      return {
        detail: `${state.file} has ${state.why}`,
        refusal: `install does not guess where ${block} is: fix or remove its marker lines yourself`,
      };
    case "misplaced":
      return { detail: `${block} is in ${state.holder}, but ${name} reads ${state.reads}`, refusal: moveAdvice(step) };
    case "hides":
      return {
        detail: `${name} reads ${state.file}, which holds only ${block}, so ${name} does not read ${state.hidden}`,
        refusal: moveAdvice(step),
      };
    case "unsafe":
      return { detail: `${state.file} ${state.why}`, refusal: state.fix };
  }
}

export function rulePart(
  state: RuleState,
  spot: RuleSpot,
  name: string,
  step: string,
): { warn: boolean; text: string } {
  const note = spot.docsOnly ? ` ${DOCS_ONLY_SHORT}` : "";
  if (state.kind === "current") return { warn: false, text: `${name}: block in ${state.file}${note}` };
  if (state.kind === "absent") {
    return {
      warn: false,
      text: `${name}: no block (${LAUNCHER_NAME} install --apply ${step} adds it to ${state.file})${note}`,
    };
  }
  if (state.kind === "differs") {
    return {
      warn: true,
      text: `${name}: another text in ${state.file}; ${LAUNCHER_NAME} install --apply ${step} replaces it${note}`,
    };
  }
  // A client directory that does not exist yet is no fault of the setup: the block is simply not there.
  if (state.kind === "no-dir") return { warn: false, text: `${name}: no block (${state.dir} does not exist)${note}` };
  const { detail, refusal } = describeState(state, spot, name, step);
  return { warn: true, text: `${name}: ${[detail, refusal].filter((part) => part !== null).join("; ")}` };
}

type RemovalPlan =
  | { kind: "unknown"; why: string }
  | { kind: "none"; dir: string }
  | { kind: "refused"; detail: string; refusal: string }
  | { kind: "remove"; files: { file: string; deletes: boolean }[]; run: () => string[] };

/**
 * The block is looked for in every candidate file, not only the one the client reads; a file left as install would
 * create it is deleted.
 */
export function planRemoval(host: Host, spot: RuleSpot): RemovalPlan {
  const dir = spot.dir(host);
  if ("why" in dir) return { kind: "unknown", why: dir.why };
  const seen = new Set<string>();
  const holders: { file: string; bytes: Buffer; text: string; deletes: boolean }[] = [];
  for (const name of spot.names) {
    const file = join(dir.path, name);
    const read = readCandidate(file);
    if (read.kind !== "file" || read.text === null || seen.has(read.id)) continue;
    seen.add(read.id);
    const found = findBlock(read.text);
    if (found.kind === "none") continue;
    if (found.kind === "broken") {
      return {
        kind: "refused",
        detail: `${file} has ${found.why}`,
        refusal: `install does not guess where the ${SERVER_NAME} block is: fix or remove its marker lines yourself`,
      };
    }
    const unsafe = unsafeWrite(read);
    if (unsafe !== null) return { kind: "refused", detail: `${file} ${unsafe.why}`, refusal: unsafe.out };
    holders.push({ file, bytes: read.bytes, text: read.text, deletes: onlyOurs(read.text, spot) });
  }
  if (holders.length === 0) return { kind: "none", dir: dir.path };
  return {
    kind: "remove",
    files: holders.map(({ file, deletes }) => ({ file, deletes })),
    run: () =>
      holders.map(({ file, bytes, text, deletes }) => {
        if (deletes) {
          deleteRuleFile(file, bytes);
          return `deleted ${file}, which held only the block`;
        }
        writeRuleFile(file, bytes, removeBlock(text));
        return `removed the ${SERVER_NAME} block from ${file}`;
      }),
  };
}
