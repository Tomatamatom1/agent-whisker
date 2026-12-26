// No session content is ever put in a line: a prompt's line holds the user's own two words or file path, a count, a date
// and a call. It reads the store as MCP session_search and countSessions do and never syncs or refreshes.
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

export type PointerEvent = "start" | "subagent" | "prompt";

/**
 * call is as the host's model writes it. scope "directory" is for a call that names cwd itself (session_search's cwd);
 * left out, the registered project of cwd. A prompt's line counts every shown session, so scope does not apply there.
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

const TITLE_CHARS = 60;

/** Only a subagent's start includes its parent. */
export function pointer(store: Store, ask: PointerAsk): string[] {
  const { sessions, lastMs, noProject } = store.mainSessionSummary({
    ...(ask.scope === "directory" ? { cwd: ask.cwd } : { projectCwd: ask.cwd }),
    ...(ask.event === "subagent" ? {} : { except: { session: ask.nativeId, harness: ask.harness } }),
  });
  if (lastMs === null) return [];
  const where = ask.scope === "directory" || noProject ? "in this directory" : "in this project";
  const one = sessions === 1;
  return [
    `agent-whisker has ${counted(sessions, "earlier main session")} recorded ${where}, ${one ? "" : "the latest "}active on ${localDate(lastMs)}; ${ask.call} lists ${one ? "it" : "them"}. Add query to search.`,
  ];
}

/** Rarer first: the line names them in this order. */
type Pair = readonly [string, string];

type Candidate = { word: string; cjk: boolean; priority: number; topic: boolean };

const PROMPT_BYTES = 400;

/** Ignore document-length turns: the inspected prefix must cover at least half the prompt. */
const MAX_PROMPT_BYTES = 2 * PROMPT_BYTES;

const PROMPT_MIN_CANDIDATES = 3;

const PROMPT_CANDIDATES = 24;

const CALL_WORDS = 8;

/** A shorter word of another script than CJK is no candidate. */
const WORD_MIN_CHARS = 3;

const PROMPT_LINES = 3;

/**
 * A long session spends its lines on its first prompts, so one that points at earlier work ("the lantern bug from last
 * time") has this many of its own.
 */
const RECALL_LINES = 3;

/**
 * 之前 and 以前 also mean "before" a coming step (合并之前先测试), so they count only at the start of a clause, after a
 * person, or before what was said or done.
 */
const RECALL =
  /上次|上回|上一次|那次|记得|昨天|前天|前几天|前阵子|(?:^|[\s\p{P}]|[我你们咱])(?:之前|以前)|(?:之前|以前)(?:的|那|说|做|写|聊|讨论|决定|用|改|修|提)|(?:另一个|另外的|别的|其他|历史)(?:会话|对话|\s*session)|\b(?:last time|previously|yesterday|earlier (?:session|conversation|chat)|(?:other|another|previous) (?:session|conversation|chat)|remember (?:when|the|that|how|our)|we (?:discussed|talked|decided|agreed))\b/iu;

export function promptLines(prompt: string): number {
  return PROMPT_LINES + (RECALL.test(visiblePrefix(prompt)) ? RECALL_LINES : 0);
}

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

type PromptMemory = {
  said: readonly Pair[];
  overdue: () => boolean;
};

/** A file path is said as [path, path]. */
type PromptLine = { line: string; pair: Pair };

/**
 * A pointer needs one rare anchor and a second content word held with it in an entry of another main session. Without
 * a pair, a file path the prompt names that few other main sessions name gives the line instead.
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
    if (memory.overdue()) return null;
    const batch = candidates.slice(start, start + SESSION_MAX_QUERIES);
    const held = store.countSessionsUpTo(
      batch.map((c) => c.word),
      { atMost: specificMax, exceptSession: ask.nativeId },
    );
    if (held === null) return null;
    batch.forEach((candidate, i) => {
      const sessions = held[i] ?? 0;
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
    const call = `${ask.call} ${JSON.stringify({ query: words.join(" ") })}`;
    return {
      line: `agent-whisker has ${counted(found.sessions, "earlier session")} that ${found.sessions === 1 ? "contains" : "contain"} "${firstWord}" and "${secondWord}" together (latest match: ${localDate(found.lastMs)}). Search: ${call}`,
      pair,
    };
  }
  return null;
}

/**
 * Not inside a word, a path or a URL, and ending before a `:line`, a sentence's period or the like.
 */
const FILE_PATH =
  /(?<![\p{L}\p{N}._~/\\:-])(?:~\/|[A-Za-z]:[\\/]|[\\/])?(?:[\p{L}\p{N}._-]+[\\/])+[\p{L}\p{N}._-]+\.[A-Za-z][A-Za-z0-9]{0,7}(?![\p{L}\p{N}_/\\-])/gu;

/** `/` for each `\`, as a search's file reads one. */
function filePaths(visible: string): string[] {
  const paths = new Set<string>();
  for (const [path] of visible.matchAll(FILE_PATH)) {
    const shown = path.replaceAll("\\", "/").replace(/^(?:\.\/)+/u, "");
    if (shown.includes("/")) paths.add(shown);
  }
  return [...paths];
}

/**
 * Counted at a path boundary, as session search's file filter matches it: a tool call that edited the file counts;
 * a.ts.bak or my-a.ts does not name a.ts. The call keeps the same filter and excludes the asking session, so following
 * it finds neither a.ts.bak's sessions nor the one asking.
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
    query: best.path,
    file: best.path,
    role: "all",
    ...(ask.nativeId === "" ? {} : { except_session: ask.nativeId }),
  })}`;
  return {
    line: `agent-whisker has ${counted(best.sessions, "earlier session")} referencing "${displayField(best.path)}" (latest match: ${localDate(best.lastMs)}). Search: ${call}`,
    pair: [best.path, best.path],
  };
}

const GENERIC_ARGUMENTS = /^<[\p{L}_$][\p{L}\p{N}_$.:]*(?:\s*,\s*[\p{L}_$][\p{L}\p{N}_$.:]*)*>$/u;

// A tag or a comment, with a quoted '>' inside it, or one left open at the end of the text.
const MARKUP =
  /<!--[\s\S]*?(?:-->|$)|<(\/?)[!?]?([\p{L}_:][\p{L}\p{N}_.:-]*)(?:[^>"']|"[^"]*(?:"|$)|'[^']*(?:'|$))*(?:>|$)/gu;

/**
 * Markup left open at the end counts only when the text was cut there; otherwise a `<` is ordinary text, as in `i < n`
 * or `session_read <id>`. A type's generic arguments are no tag, as in `Vec<String>` or `HashMap<K, V>`.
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
 * Reduplications (问问, 是不是, and forms of address such as 宝宝) are no topic. Other scripts carry no part of speech
 * here; their generic words are left to the stopwords and to the session counts.
 */
function topicWord(word: string, substantive: boolean | undefined): boolean {
  if (STOPWORDS.has(word.toLowerCase())) return false;
  return substantive === undefined || (substantive && !/^(.)[不没]?\1$/u.test(word));
}

function visiblePrefix(text: string): string {
  const bytes = Buffer.from(text, "utf8");
  let end = Math.min(bytes.length, PROMPT_BYTES);
  // Back to the first byte of a character, so that the cut never splits one.
  while (end < bytes.length && end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
  return promptBody(bytes.subarray(0, end).toString("utf8"), end < bytes.length);
}

/** Never single CJK characters. */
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
 * A search with the pair alone would find only the sessions that hold it, often not the one the prompt is about.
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

/** Close to what the session index tells apart (`node:sqlite` and `Node-SQLite` are one word). */
function wordKey(word: string): string {
  return word
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")
    .trim();
}

function order(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function pairKey(pair: Pair): string {
  return JSON.stringify(pair.map(wordKey).sort(order));
}

const STATE_MAX_AGE_MS = 7 * 24 * 3600 * 1000;

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function statePath(home: string, ask: PointerAsk): string {
  const id = SAFE_ID.test(ask.nativeId)
    ? ask.nativeId
    : `h${createHash("sha256").update(ask.nativeId).digest("hex").slice(0, 32)}`;
  return join(home, "run", "hook", `prompt-${ask.harness}-${id}.json`);
}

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
 * Removing old `prompt-…` files also clears temporary files a killed hook left. No shared primitive writes a file
 * atomically, so this does it itself.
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

export function cut(title: string): string {
  const chars = [...displayField(title.replace(/\s+/g, " ").trim())];
  if (chars.length <= TITLE_CHARS) return chars.join("");
  return `${chars
    .slice(0, TITLE_CHARS - 1)
    .join("")
    .trimEnd()}…`;
}

/** As session_search's since and until take it. */
function localDate(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
