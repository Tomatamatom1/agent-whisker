// The rule block for each client's global instruction file: where each client
// keeps the file its model reads, the block found there by its two marker lines, and install's writes, which add,
// replace or remove only the block's lines. The rest of a file is kept byte for byte, and a file install cannot write
// for sure (a link, another encoding, broken markers, a read-only file) is refused, never guessed at.
import { accessSync, constants, lstatSync, mkdirSync, readFileSync, realpathSync, statSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { fsyncDir, type Host, isErrno, writeFileAtomic } from "@agent-whisker/core";
import { SHARED_LINES } from "@agent-whisker/mcp";
import { errnoText } from "../command.ts";
import { PLUGIN_ENABLE } from "./claude-plugin.ts";
import { type ClientId, programHome, type Unit } from "./clients.ts";
import { LAUNCHER_NAME, SERVER_NAME, StepFailure, shellLine } from "./external.ts";

/** The name `--apply` and `--remove` take for every rules step that has an action. */
export const RULES_GROUP = "rules";

/** The marker lines around the block. A line is a marker when it equals one of them, trailing spaces and CR aside. */
const RULE_BEGIN = `<!-- ${SERVER_NAME}:begin -->`;
const RULE_END = `<!-- ${SERVER_NAME}:end -->`;

const [SUMMARY, UNSURE, RECORD, RECORDS] = SHARED_LINES;

/**
 * The lines every program is told (the MCP server's SHARED_LINES, in the instructions' words), the first after the
 * server's name, which a program shows in front of the instructions and nothing shows in front of a file or a hook's
 * text: what a program's own unit gives its model at session start in place of the block (`agent-whisker hook codex`
 * and `hook pi`, Antigravity's rule file), where the start line, when earlier sessions exist, takes the place of the
 * block's third line.
 */
export const UNIT_LINES: readonly string[] = [`${SERVER_NAME} (an MCP server): ${SUMMARY}`, UNSURE, RECORD, RECORDS];

/** The block's text, one line each: UNIT_LINES with where to start work as the third. */
const RULE_LINES = [
  ...UNIT_LINES.slice(0, 2),
  `Before starting work in a project, call ${SERVER_NAME}'s \`session_search\` with \`cwd\` set to its directory and task keywords in \`queries\`.`,
  ...UNIT_LINES.slice(2),
];

/** The whole block install writes, markers included, with `\n` line endings and a final one. */
export const RULE_BLOCK = `${[RULE_BEGIN, ...RULE_LINES, RULE_END].join("\n")}\n`;

/** The name of the rules file of install's own, where a client reads a directory of rule files (Antigravity). */
const RULE_FILE = `${SERVER_NAME}.md`;

/**
 * What install's rules-claude says for Claude Code, which gets no block:
 * plugin is what the claude-plugin step found in this run: "on" (it passed with the plugin enabled), "off" (it passed
 * with the plugin disabled) or "none" (it did not pass). The plugin gives the start line only when on; otherwise the
 * sentence says where the start line would come from and the command that gives it.
 */
export function claudeNoRule(plugin: "on" | "off" | "none"): string {
  const lead = "Claude Code gets no rule block: it shows the server's instructions in full";
  if (plugin === "on") return `${lead}, and the ${SERVER_NAME} plugin gives it the start line`;
  if (plugin === "off") {
    return `${lead}; the ${SERVER_NAME} plugin is disabled, so nothing gives it the start line (${shellLine(PLUGIN_ENABLE)})`;
  }
  return `${lead}; the start line comes from this checkout's ${SERVER_NAME} plugin, which the claude-plugin step did not find (${LAUNCHER_NAME} install --apply claude-plugin)`;
}

/**
 * What a program's unit (its row's) gives in the block's place, by its gives: UNIT_LINES and, in place of the third
 * line, the hooks' start line, which is printed only when the working directory has earlier sessions; or the start line
 * alone, beside the server's instructions in full. Pure.
 */
function unitGives(unit: Unit): string {
  if (unit.gives === "start") {
    return `the server's instructions in full and, from the ${SERVER_NAME} ${unit.word}, the start line when the working directory has earlier sessions`;
  }
  return `the rule block's first, second, fourth and fifth lines from the ${SERVER_NAME} ${unit.word}${unit.source ?? ""}, and in place of the third the start line when the working directory has earlier sessions`;
}

/**
 * What a rules step and doctor's rules row say for a program whose own unit gives the block's text at session start
 * (Codex's, Antigravity's and dsh's plugin, pi's package), where name is the program's and unit its row's unit
 * (unitGives): no block is offered, and a block already in a file the program reads is a second copy of that text,
 * taken out with `--remove <step>`. Pure.
 */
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
 * Where one client keeps the global instruction file its model reads:
 * - dir: the directory of its candidate files, or why it cannot be named (programHome's, for a value of the program's
 *   variable that the program resolves against its own working directory);
 * - names: the candidate file names in the order the client looks at them; it reads the first regular file of them,
 *   passing over one whose text is blank when skipsBlank (Codex), never when not (pi reads an empty file too);
 * - create: the file install creates when the client reads none; prefix: what a new file holds before the block
 *   (Antigravity's frontmatter); makeDir: install may create dir itself when its parent exists;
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
 * Each client's spot, keyed by its row's id; null for Claude Code, which gets none. A new client needs an entry here
 * (the type makes it so). The orders and the creation rules are the ones observed in each client's prompt, except
 * Antigravity's, which come from its documentation only (docsOnly).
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

/** Where the block sits in a text: nowhere, at one pair of marker lines (0-based line indices), or broken (why). */
type BlockFind = { kind: "none" } | { kind: "one"; begin: number; end: number } | { kind: "broken"; why: string };

/** The lines of text, each with its own line ending (the last may have none). */
function linesOf(text: string): string[] {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

/** Whether line (at index) is a begin or an end marker: trailing spaces, tabs and CR aside, a leading BOM on line 1. */
function markerOf(line: string, index: number): "begin" | "end" | null {
  let bare = line.replace(/\n$/, "").replace(/[ \t\r]+$/, "");
  if (index === 0 && bare.startsWith("﻿")) bare = bare.slice(1);
  return bare === RULE_BEGIN ? "begin" : bare === RULE_END ? "end" : null;
}

/** Finds the block's marker lines in text (BlockFind); line numbers in why are 1-based. Pure. */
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

/** Whether the block found in text holds exactly this version's lines (line endings and trailing spaces aside). */
function isCurrent(text: string, found: Extract<BlockFind, { kind: "one" }>): boolean {
  const lines = linesOf(text)
    .slice(found.begin, found.end + 1)
    .map((line) => line.replace(/\n$/, "").replace(/[ \t\r]+$/, ""));
  if (found.begin === 0 && lines[0]?.startsWith("﻿")) lines[0] = lines[0].slice(1);
  return `${lines.join("\n")}\n` === RULE_BLOCK;
}

/** The line ending of text's first line (`\n` when it has none). */
function eolOf(text: string): string {
  return /\r?\n/.exec(text)?.[0] ?? "\n";
}

/** The block with eol as its line ending. */
function blockWith(eol: string): string {
  return eol === "\n" ? RULE_BLOCK : RULE_BLOCK.replaceAll("\n", eol);
}

/**
 * text with the block at its end, after one line ending in the file's style: an empty line before the block when text
 * ended with a line ending, the block on the next line when it did not, the block alone for empty text. Pure.
 */
export function addBlock(text: string): string {
  if (text === "") return RULE_BLOCK;
  const eol = eolOf(text);
  return `${text}${eol}${blockWith(eol)}`;
}

/** text with the lines of its one block replaced by this version's, in the file's line endings. Pure. */
export function replaceBlock(text: string): string {
  const found = findBlock(text);
  if (found.kind !== "one") throw new Error("replaceBlock needs one block");
  const lines = linesOf(text);
  return `${lines.slice(0, found.begin).join("")}${blockWith(eolOf(text))}${lines.slice(found.end + 1).join("")}`;
}

/**
 * text without its one block: its lines go, and so does the one line ending in front of the begin line when the block
 * ends the text or an empty line precedes it, which undoes addBlock byte for byte and never joins two lines. Pure.
 */
export function removeBlock(text: string): string {
  const found = findBlock(text);
  if (found.kind !== "one") throw new Error("removeBlock needs one block");
  const lines = linesOf(text);
  let before = lines.slice(0, found.begin).join("");
  const after = lines.slice(found.end + 1).join("");
  if (after === "" || /\r?\n\r?\n$/.test(before)) before = before.replace(/\r?\n$/, "");
  return before + after;
}

/** One candidate file as read: missing, something install does not read (why), or a regular file's facts. */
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

/** Reads one candidate file, following a symbolic link as the clients do. Never throws for what it finds. */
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

/** A candidate with its path. */
type Candidate = { path: string; read: FileRead };

/**
 * What one client's instruction files hold for the block (lookRule):
 * - unknown: the directory cannot be named, or the file to write is not something install reads (why);
 * - no-dir: the client's directory does not exist (and install may not make it);
 * - current: file has this version's block; differs: another text between its markers; absent: no block, the file
 *   exists (exists) or is to be created, the client reading it (loaded) or not;
 * - broken: the file's markers cannot be read as one block; misplaced: a block is in holder, which the client does not
 *   read while it reads reads; hides: the file the client reads holds only the block and so hides hidden;
 * - unsafe: the file needs a write install does not make: a link, other hard links, read-only or not UTF-8 (why, fix).
 */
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

/**
 * What makes a write into a file unsafe, or null: why, and the fix for adding the block (fix) or taking it out (out).
 */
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

/** Whether text is only what install would make a new file of (nothing, or spot's prefix) once the block is out. */
function onlyOurs(text: string, spot: RuleSpot): boolean {
  const rest = removeBlock(text);
  return rest === "" || rest === spot.prefix;
}

/**
 * Reads spot's files on host and says what they hold for the block (RuleState). A block in a file the client does not
 * read is reported before anything about the file it reads, and a current block is current even in a file install
 * would not write. Read-only; never throws for what a file holds.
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

/**
 * The write that brings a state's file to this version's block, or null when there is none to make (current, or a
 * state install refuses). It adds, replaces or creates (making spot's own directory first when allowed, 0755), checking that
 * nothing but the block changed (StepFailure otherwise) and writing through writeRuleFile.
 */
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

/** Writes after, having checked that after without the block is what before (old) was without it (or was, when new). */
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
 * Writes text to path through core's writeFileAtomic. before is the file's bytes as the check read them, or null for a
 * new file. The new file gets the old file's permission bits exactly, or for a new file 0644, which the umask can only
 * narrow (so a umask of 000 cannot make a file every client's model reads writable by other local users). Once the
 * temporary file is whole and synced, meanwhile runs (tests change the file there), then an old file is read again: it
 * is replaced only when its bytes are still before, and a new file is put in place only when none appeared. Throws
 * StepFailure when the file changed or appeared meanwhile (nothing replaced), file-system errors otherwise; the
 * temporary file never stays.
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

/** Deletes path when its bytes are still before (StepFailure otherwise), then syncs its directory. */
function deleteRuleFile(path: string, before: Buffer): void {
  if (!unchanged(path, before))
    throw new StepFailure(`${path} changed while install was removing the block; run install again`, []);
  unlinkSync(path);
  fsyncDir(dirname(path));
}

/** Whether path is still a regular file, not a link, holding exactly before. */
function unchanged(path: string, before: Buffer): boolean {
  try {
    return !lstatSync(path).isSymbolicLink() && lstatSync(path).isFile() && readFileSync(path).equals(before);
  } catch {
    return false;
  }
}

/** The fix for a block in the wrong file: take it out, then add it where the client reads. */
function moveAdvice(step: string): string {
  return `move it: ${LAUNCHER_NAME} install --remove ${step}, then ${LAUNCHER_NAME} install --apply ${step}`;
}

/** The note on Antigravity's file, in install's words and doctor's. */
const DOCS_ONLY = "how Antigravity shows it to the model is known from its documentation only";
const DOCS_ONLY_SHORT = "(documentation only)";

/**
 * install's words for a state of client name's step: detail is one line on the state; refusal, when not null, why no
 * write is made and what to do. "The block below" is the block install prints after its step lines. Pure.
 */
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

/** doctor's part of its rules row for client name: the words, and whether they are a warning. Pure. */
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

/**
 * What `--remove` finds for one client (planRemoval): none (where: the directory looked in), the files holding the
 * block with whether each would be deleted, or why it cannot remove (refusal) or tell (unknown).
 */
type RemovalPlan =
  | { kind: "unknown"; why: string }
  | { kind: "none"; dir: string }
  | { kind: "refused"; detail: string; refusal: string }
  | { kind: "remove"; files: { file: string; deletes: boolean }[]; run: () => string[] };

/**
 * The removal for spot on host: the block is looked for in every candidate file, not only the one the client reads;
 * each is taken out with removeBlock, and a file left as install would create it (nothing, or spot's prefix) is
 * deleted. A link, a file with other names, a read-only file or broken markers in a file that holds a marker line is
 * refused. run returns one sentence per file. Read-only until run.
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
