// What a host's hook tells an agent about the sessions recorded where it works, host-neutral: at session start, and at
// a subagent's start, that earlier main sessions exist, in one short line naming the call that lists them; at a prompt,
// that earlier sessions hold a rare anchor and a specific word together, or else name a file the prompt names, in one
// line naming the call that searches them. No session content is ever put in a line: a prompt's line holds the user's
// own two words or file path, a count, a date and a call.
// The host's adapter (commands/hook.ts) maps its own input and output and gives the call as its model writes it.
// It reads the store as MCP session_search and countSessions do and never syncs or refreshes; it writes only what every
// store open and project resolution write, and, after a prompt's line, the pairs said in that session (remember).
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  type Harness,
  isPlainObject,
  queryRuns,
  queryWords,
  SESSION_MAX_QUERIES,
  type Store,
  sessionSource,
} from "@agent-whisker/core";
import { counted, displayField } from "./command.ts";

/**
 * start: SessionStart, also after a resume, a clear or a compaction. subagent: a subagent's start, whose host gives the
 * native id of the main session that started it. prompt: a prompt the user submitted, before the model sees it.
 */
export type PointerEvent = "start" | "subagent" | "prompt";

/**
 * What the adapter took from the host's input: the hook's working directory (absolute), the host's own id for the
 * session running the hook (the source's native id), the session source that host writes, the event, and the call as
 * the host's model writes it. At start and at a subagent's start, call is the whole listing call:
 * `session_search {"project":true}`, a full tool name before the arguments, or a generic tool's call that wraps them;
 * scope is what it lists, and so what the line counts: left out, the registered project of cwd (project: true);
 * "directory", cwd and the directories below it, for a call that names cwd itself (session_search's cwd). At a prompt,
 * call is session_search's name as the host's model writes it, which the line follows with the arguments as JSON, and
 * prompt is the prompt's text; scope does not apply, since a prompt's line counts every shown session.
 */
export type PointerAsk = {
  cwd: string;
  nativeId: string;
  harness: Harness;
  event: PointerEvent;
  call: string;
  scope?: "directory";
  prompt?: string;
};

/** Titles in a line are cut to this many characters. */
const TITLE_CHARS = 60;

/** Summarize the main sessions the listing call would show. Only a subagent's start includes its parent. */
export function pointer(store: Store, ask: PointerAsk): string[] {
  const { sessions, lastMs, noProject } = store.mainSessionSummary({
    ...(ask.scope === "directory" ? { cwd: ask.cwd } : { projectCwd: ask.cwd }),
    ...(ask.event === "subagent" ? {} : { except: { session: ask.nativeId, harness: ask.harness } }),
  });
  if (lastMs === null) return [];
  const where = ask.scope === "directory" || noProject ? "in this directory" : "in this project";
  const one = sessions === 1;
  return [
    `agent-whisker has ${counted(sessions, "earlier main session")} recorded ${where}, ${one ? "" : "the latest "}active on ${localDate(lastMs)}; ${ask.call} lists ${one ? "it" : "them"}, and adding queries searches ${one ? "it" : "them"}.`,
  ];
}

// ---------------------------------------------------------------------------
// At a prompt
// ---------------------------------------------------------------------------

/** Two of the prompt's candidates, as the user typed them, rarer first: the line names them in this order. */
type Pair = readonly [string, string];

type Candidate = { word: string; cjk: boolean; priority: number; topic: boolean };

/** Only this much of a prompt counts, in UTF-8 bytes, cut between characters. */
const PROMPT_BYTES = 400;

/** Ignore document-length turns: the inspected prefix must cover at least half the prompt. */
const MAX_PROMPT_BYTES = 2 * PROMPT_BYTES;

/** A prompt with fewer distinct candidates gets no line. */
const PROMPT_MIN_CANDIDATES = 3;

const PROMPT_CANDIDATES = 24;

/** The most words the line's call searches with: its pair, then the prompt's other rare candidates. */
const CALL_WORDS = 8;

/** A shorter word of another script than CJK is no candidate. */
const WORD_MIN_CHARS = 3;

/** At most this many prompt lines in a session; the pairs said are kept to know (remember). */
export const PROMPT_LINES = 3;

const STOPWORDS = new Set(
  (
    "我们 你们 他们 她们 自己 这个 那个 这些 那些 今天 明天 昨天 现在 刚才 晚上 早上 天气 什么 怎么 怎么样 好呢 看看 试试 帮我 帮忙 请问 觉得 可以 需要 应该 多少 一下 能不能 还是 然后 现在是 " +
    // Degree words, fillers and generic verbs the dictionary tags as content, rare where Chinese is rare.
    "特别 比较 一定 基本 无法 全部 一共 有点 不太 老是 问下 感觉 " +
    "the and for with what how this that these those who when where why which any some you your yours they them their our ours she her him his its are was were been being have has had can could will would should may might must shall does did not but from into about please help tell want need think today tomorrow tonight now weather morning evening yesterday"
  ).split(" "),
);

const HYPHENATED = /([A-Za-z0-9]+(?:-[A-Za-z0-9]+)+)/u;
const OTHER_WORDS = /[\p{L}\p{N}][\p{L}\p{M}\p{N}]*(?:[_.:][\p{L}\p{N}][\p{L}\p{M}\p{N}]*)*/gu;

/** What a prompt's decision needs beyond the ask: the pairs already said in the session, and the budget. */
type PromptMemory = {
  said: readonly Pair[];
  /** True once the hook's time budget has passed: the decision then stops and gives nothing. */
  overdue: () => boolean;
};

/** A prompt's line and what it said: a pair of words, or a file path twice ([path, path]). */
type PromptLine = { line: string; pair: Pair };

/**
 * Count the prompt's most specific words before testing pairs. A pointer needs one rare anchor and a second
 * content word held with it in an entry of another main session. When no pair is found and the budget allows, a file
 * path the prompt names that entries of few other main sessions name, a tool call's included, gives the line instead
 * (filePointer). Honor the deadline and skip already said pairs and paths.
 */
export function promptPointer(store: Store, ask: PointerAsk, memory: PromptMemory): PromptLine | null {
  const text = ask.prompt ?? "";
  if (memory.overdue() || Buffer.byteLength(text) > MAX_PROMPT_BYTES) return null;
  const head = text.trimStart();
  const source = sessionSource(ask.harness);
  // A slash command's first word (/compact, /plan) has no second `/`; an absolute path opening a prompt has.
  const slashCommand = head.startsWith("/") && !/^\/[^\s/]+\/\S/u.test(head);
  // userOrigins.of is the classifier used by userOriginOf for stored entries of this host.
  if (
    slashCommand ||
    source.hiddenUserPrefixes.some((prefix) => head.startsWith(prefix)) ||
    source.userOrigins?.of(text)
  )
    return null;
  // Stored Claude summaries have isCompactSummary; the prompt hook only receives their rendered text.
  if (ask.harness === "claude" && head.startsWith("This session is being continued from a previous conversation"))
    return null;
  const visible = visiblePrefix(text);
  let main: number | undefined;
  const mainSessions = () => {
    main ??= store.mainSessionSummary().sessions;
    return main;
  };
  const found = pairPointer(store, ask, memory, visible, mainSessions);
  if (found !== null || memory.overdue()) return found;
  return filePointer(store, ask, memory, visible, mainSessions);
}

/**
 * The pair line of promptPointer: the rarest pair of the prompt's candidates (candidatesOf of its visible prefix) that
 * an entry of a few other main sessions holds, or null.
 */
function pairPointer(
  store: Store,
  ask: PointerAsk,
  memory: PromptMemory,
  visible: string,
  mainSessions: () => number,
): PromptLine | null {
  const all = candidatesOf(visible);
  if (all.length < PROMPT_MIN_CANDIDATES) return null;
  const candidates = all
    .filter(({ topic }) => topic)
    .sort((a, b) => b.priority - a.priority || [...b.word].length - [...a.word].length || tieBreak(a, b))
    .slice(0, PROMPT_CANDIDATES);
  if (candidates.length < 2 || memory.overdue()) return null;
  const main = mainSessions();
  if (!main) return null;
  const rareMax = Math.max(1, Math.floor(main * 0.05));
  const specificMax = Math.max(2, Math.floor(main * 0.2));
  // One call counts SESSION_MAX_QUERIES queries, each on its own; null once the budget has passed or without an index.
  const countEach = (queries: readonly string[]) => {
    if (memory.overdue()) return null;
    const held = store.countSessions({ queries, exceptSession: ask.nativeId, subagents: false, each: true });
    return held.syncedMs === null || held.each === undefined ? null : held.each;
  };
  const specific: (Candidate & { sessions: number })[] = [];
  for (let start = 0; start < candidates.length; start += SESSION_MAX_QUERIES) {
    const batch = candidates.slice(start, start + SESSION_MAX_QUERIES);
    const held = countEach(batch.map((c) => c.word));
    if (held === null) return null;
    batch.forEach((candidate, i) => {
      const sessions = held[i]?.sessions ?? 0;
      if (sessions >= 1 && sessions <= specificMax) specific.push({ ...candidate, sessions });
    });
  }
  specific.sort((a, b) => a.sessions - b.sessions || b.priority - a.priority || tieBreak(a, b));
  const rare = specific.filter((candidate) => candidate.sessions <= rareMax);
  const said = new Set(memory.said.map(pairKey));
  const ordered = rare.flatMap((first, i) =>
    specific
      .slice(i + 1)
      .sort((a, b) => b.priority - a.priority || a.sessions - b.sessions || tieBreak(a, b))
      .map((second): Pair => [first.word, second.word])
      .filter((pair) => !said.has(pairKey(pair))),
  );
  for (let start = 0; start < ordered.length; start += SESSION_MAX_QUERIES) {
    const batch = ordered.slice(start, start + SESSION_MAX_QUERIES);
    const held = countEach(batch.map((pair) => pair.join(" ")));
    if (held === null) return null;
    // The first in order that an entry holds: what one count after another would have stopped at.
    const i = held.findIndex((h) => h.sessions > 0 && h.lastMs !== null);
    const pair = batch[i];
    const found = held[i];
    if (pair === undefined || found === undefined || found.lastMs === null) continue;
    const words = callWords(
      pair,
      rare.map((c) => c.word),
    );
    const [firstWord, secondWord] = pair.map(displayField);
    const call = `${ask.call} ${JSON.stringify({ queries: [words.join(" ")] })}`;
    return {
      line: `agent-whisker has ${counted(found.sessions, "earlier session")} that ${found.sessions === 1 ? "contains" : "contain"} "${firstWord}" and "${secondWord}" together (latest match: ${localDate(found.lastMs)}). Search: ${call}`,
      pair,
    };
  }
  return null;
}

/**
 * A file path with at least one directory and an extension starting with a letter, as a prompt names one: a relative
 * path, or one from `/`, `~/` or a Windows drive (C:\ or C:/), its directories separated by `/` or a Windows `\`, not
 * inside a word, a path or a URL (the character before is none of these), and ending before a `:line`, a sentence's
 * period or the like.
 */
const FILE_PATH =
  /(?<![\p{L}\p{N}._~/\\:-])(?:~\/|[A-Za-z]:[\\/]|[\\/])?(?:[\p{L}\p{N}._-]+[\\/])+[\p{L}\p{N}._-]+\.[A-Za-z][A-Za-z0-9]{0,7}(?![\p{L}\p{N}_/\\-])/gu;

/**
 * The file paths the visible prefix of a prompt names, each once in order, with `/` for each `\` (as a search's file
 * reads one) and without a leading `./`. Pure.
 */
function filePaths(visible: string): string[] {
  const paths = new Set<string>();
  for (const [path] of visible.matchAll(FILE_PATH)) {
    const shown = path.replaceAll("\\", "/").replace(/^(?:\.\/)+/u, "");
    if (shown.includes("/")) paths.add(shown);
  }
  return [...paths];
}

/**
 * The file line of promptPointer, when no pair gave one: of the file paths the prompt's visible prefix names
 * (filePaths) and the session has not been told of, the first SESSION_MAX_QUERIES, each counted by the other main
 * sessions with an entry of any role naming that file at a path boundary (countSessions' files, as session search's
 * file filter matches it: a tool call that edited the file counts; a.ts.bak or my-a.ts does not name a.ts), the one
 * named by the fewest of them, from one to as many as a specific word may be in, with the call that searches it in
 * every role, kept to the sessions it counted: file, the same path-boundary filter, and except_session, the asking
 * session when it has an id, so that following the call finds neither a.ts.bak's sessions nor the one asking. Null
 * without a path, a main session or a session index, or once the budget has passed.
 */
function filePointer(
  store: Store,
  ask: PointerAsk,
  memory: PromptMemory,
  visible: string,
  mainSessions: () => number,
): PromptLine | null {
  const said = new Set(memory.said.map(pairKey));
  const paths = filePaths(visible)
    .filter((path) => !said.has(pairKey([path, path])))
    .slice(0, SESSION_MAX_QUERIES);
  if (paths.length === 0) return null;
  const main = mainSessions();
  if (!main || memory.overdue()) return null;
  const specificMax = Math.max(2, Math.floor(main * 0.2));
  const held = store.countSessions({ files: paths, exceptSession: ask.nativeId, subagents: false, each: true });
  if (held.syncedMs === null || held.each === undefined) return null;
  let best: { path: string; sessions: number; lastMs: number } | null = null;
  for (const [i, path] of paths.entries()) {
    const count = held.each[i];
    if (count === undefined || count.sessions < 1 || count.sessions > specificMax || count.lastMs === null) continue;
    if (best === null || count.sessions < best.sessions)
      best = { path, sessions: count.sessions, lastMs: count.lastMs };
  }
  if (best === null) return null;
  const call = `${ask.call} ${JSON.stringify({
    queries: [best.path],
    file: best.path,
    role: "all",
    ...(ask.nativeId === "" ? {} : { except_session: ask.nativeId }),
  })}`;
  return {
    line: `agent-whisker has ${counted(best.sessions, "earlier session")} referencing "${displayField(best.path)}" (latest match: ${localDate(best.lastMs)}). Search: ${call}`,
    pair: [best.path, best.path],
  };
}

/**
 * What the angle brackets of a type's generic arguments hold, brackets included: names, paths of `::` or `.`,
 * separated by commas (`<String>`, `<UserId, Token>`, `<io::Error>`).
 */
const GENERIC_ARGUMENTS = /^<[\p{L}_$][\p{L}\p{N}_$.:]*(?:\s*,\s*[\p{L}_$][\p{L}\p{N}_$.:]*)*>$/u;

// A tag or a comment, with a quoted '>' inside it, or one left open at the end of the text.
const MARKUP =
  /<!--[\s\S]*?(?:-->|$)|<(\/?)[!?]?([\p{L}_:][\p{L}\p{N}_.:-]*)(?:[^>"']|"[^"]*(?:"|$)|'[^']*(?:'|$))*(?:>|$)/gu;

/**
 * The text of a prompt without its markup: tags and comments are left out, and so is what an envelope's id field
 * holds (from an open tag named like an id to its closing tag). Markup left open at the end counts only when the
 * text was cut there (cut); otherwise a `<` is ordinary text, as in `i < n` or `session_read <id>`. A type's generic
 * arguments are no tag: an opening tag right after a letter, digit, `_` or `$` that holds only names and commas
 * (GENERIC_ARGUMENTS) and is never closed in the text keeps its names, as in `Vec<String>` or `HashMap<K, V>`.
 */
function promptBody(text: string, cut: boolean): string {
  let body = "";
  let end = 0;
  let idField: string | undefined;
  for (const match of text.matchAll(MARKUP)) {
    if (!cut && !match[0].endsWith(">")) continue;
    const [, closing, name] = match;
    if (
      !idField &&
      !closing &&
      name &&
      /[\p{L}\p{N}_$]/u.test(text[match.index - 1] ?? "") &&
      GENERIC_ARGUMENTS.test(match[0]) &&
      !text.includes(`</${name}`, match.index + match[0].length)
    ) {
      // The brackets are punctuation here: the names they hold are words of the prompt.
      body += `${text.slice(end, match.index)} ${match[0].slice(1, -1)} `;
      end = match.index + match[0].length;
      continue;
    }
    if (!idField) body += `${text.slice(end, match.index)} `;
    end = match.index + match[0].length;
    if (closing && name === idField) idField = undefined;
    else if (
      !closing &&
      !idField &&
      name &&
      /(?:^|[-_:.])(?:id|uuid)$|Id$|ID$/u.test(name) &&
      !match[0].endsWith("/>") &&
      (cut || text.includes(`</${name}`, end))
    )
      idField = name;
  }
  return (idField ? body : body + text.slice(end)).trimStart();
}

/**
 * A topic word: not a stopword and, for a CJK word, one whose part of speech can name a topic (core's queryRuns) and
 * that is no reduplication (问问, 是不是, and forms of address such as 宝宝). Other scripts carry no part of speech
 * here; their generic words are left to the stopwords and to the session counts.
 */
function topicWord(word: string, substantive: boolean | undefined): boolean {
  if (STOPWORDS.has(word.toLowerCase())) return false;
  return substantive === undefined || (substantive && !/^(.)[不没]?\1$/u.test(word));
}

/** What of a prompt counts: its first PROMPT_BYTES bytes, cut between characters, without markup (promptBody). */
function visiblePrefix(text: string): string {
  const bytes = Buffer.from(text, "utf8");
  let end = Math.min(bytes.length, PROMPT_BYTES);
  // Back to the first byte of a character, so that the cut never splits one.
  while (end < bytes.length && end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
  return promptBody(bytes.subarray(0, end).toString("utf8"), end < bytes.length);
}

/** Distinct words in a prompt's visible prefix: Jieba words and intact identifiers, never single CJK characters. */
function candidatesOf(visible: string): Candidate[] {
  const seen = new Set<string>();
  const candidates: Candidate[] = [];
  for (const { cjk, text: run, substantive } of queryRuns(visible, { tagCjk: true })) {
    const words = cjk
      ? [run]
      : run.split(HYPHENATED).flatMap((part, index) => (index % 2 ? [part] : (part.match(OTHER_WORDS) ?? [])));
    for (const word of words) {
      const length = [...word].length;
      const key = wordKey(word);
      if (length < (cjk ? 2 : WORD_MIN_CHARS) || seen.has(key)) continue;
      seen.add(key);
      const identifier = !cjk && /[-_.:]|^[A-Z]{2,}$|[A-Za-z]\d|\d[A-Za-z]/u.test(word);
      candidates.push({
        word,
        cjk,
        topic: topicWord(word, substantive),
        priority: identifier ? 2 : cjk && length > 2 ? 1 : 0,
      });
    }
  }
  return candidates;
}

/**
 * The words of the line's call: the pair, then the other rare candidates in rare's order (rarest first), each once, at
 * most CALL_WORDS, the last dropped until queryWords reads every one as a word of its own within its bound. A search
 * with the pair alone would find only the sessions that hold it, often not the one the prompt is about. Pure.
 */
function callWords(pair: Pair, rare: readonly string[]): string[] {
  const words = [...pair, ...rare.filter((word) => !pair.includes(word))].slice(0, CALL_WORDS);
  const whole = () => {
    try {
      return queryWords(words.join(" ")).length === words.length;
    } catch {
      return false;
    }
  };
  while (words.length > 2 && !whole()) words.pop();
  return words;
}

function tieBreak(a: Candidate, b: Candidate): number {
  if (a.cjk !== b.cjk) return a.cjk ? 1 : -1;
  return a.cjk ? 0 : order(a.word, b.word);
}

/**
 * What tells two words apart, close to what the session index tells apart: NFKC, lower case, and each run of
 * characters that are neither letters, marks nor digits as one space (`node:sqlite` and `Node-SQLite` are one word).
 */
function wordKey(word: string): string {
  return word
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")
    .trim();
}

/** The deterministic order of two words: by UTF-16 code units, as `<` compares strings. */
function order(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** How a pair is known in a session's state: both words by wordKey, in code-unit order. */
function pairKey(pair: Pair): string {
  return JSON.stringify(pair.map(wordKey).sort(order));
}

/** A session's state older than this is removed when the hook next writes one (remember). */
const STATE_MAX_AGE_MS = 7 * 24 * 3600 * 1000;

/** A native id kept as it is in a state file's name; any other is named by its hash. */
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * The state file of the session ask names: `<home>/run/hook/prompt-<harness>-<native id>.json`, the native id as it
 * is when SAFE_ID allows it, else `h` and the first 32 hexadecimal digits of its SHA-256. Pure.
 */
function statePath(home: string, ask: PointerAsk): string {
  const id = SAFE_ID.test(ask.nativeId)
    ? ask.nativeId
    : `h${createHash("sha256").update(ask.nativeId).digest("hex").slice(0, 32)}`;
  return join(home, "run", "hook", `prompt-${ask.harness}-${id}.json`);
}

/**
 * The pairs already said in the session ask names, from its state file (`{"pairs":[[a,b],…]}`); none when the file is
 * missing, unreadable or of another shape. Never throws.
 */
export function saidIn(home: string, ask: PointerAsk): Pair[] {
  try {
    const state: unknown = JSON.parse(readFileSync(statePath(home, ask), "utf8"));
    const pairs = isPlainObject(state) ? state.pairs : undefined;
    if (!Array.isArray(pairs)) return [];
    return pairs.filter(
      (pair): pair is Pair =>
        Array.isArray(pair) && pair.length === 2 && pair.every((word) => typeof word === "string"),
    );
  } catch {
    return [];
  }
}

/**
 * Records that pairs were said in the session ask names: removes the files of `<home>/run/hook/` named `prompt-…`
 * last changed more than STATE_MAX_AGE_MS before nowMs (other sessions' states, and temporary files a killed hook
 * left), then writes `{"pairs":[…]}` to a temporary file (0600) in that directory, which is created (0700) when
 * missing, and renames it over the state file, so that a reader sees the old state or the new one. No shared
 * primitive writes a file atomically, so this does it itself. home is a data directory the caller opened. Throws
 * file-system errors; the hook says nothing about them.
 */
export function remember(home: string, ask: PointerAsk, pairs: readonly Pair[], nowMs: number): void {
  const path = statePath(home, ask);
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const name of readdirSync(dir)) {
    if (!name.startsWith("prompt-")) continue;
    try {
      const stats = statSync(join(dir, name));
      if (stats.isFile() && nowMs - stats.mtimeMs > STATE_MAX_AGE_MS) rmSync(join(dir, name), { force: true });
    } catch {
      // Another session's hook may have removed it first.
    }
  }
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify({ pairs }), { mode: 0o600, flag: "wx" });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

/**
 * A title on one line, control characters as `?` (displayField), cut to TITLE_CHARS characters with `…` if cut; the
 * form a pointer line gives a title in, used by the lines of `sessions wait` (session-wait.ts).
 */
export function cut(title: string): string {
  const chars = [...displayField(title.replace(/\s+/g, " ").trim())];
  if (chars.length <= TITLE_CHARS) return chars.join("");
  return `${chars
    .slice(0, TITLE_CHARS - 1)
    .join("")
    .trimEnd()}…`;
}

/** The local calendar date of a time in milliseconds, `YYYY-MM-DD`, as session_search's since and until take it. */
function localDate(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
