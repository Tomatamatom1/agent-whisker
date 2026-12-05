// What a host's hook tells an agent about the sessions recorded where it works, host-neutral: at session start, and at
// a subagent's start, that earlier main sessions exist, in one short line naming the call that lists them; at a prompt,
// that earlier sessions hold a rare anchor and a specific word together, in one line naming the call that searches them.
// No session content is ever put in a line: a prompt's line holds the user's own two words, a count, a date and a call.
// The host's adapter (commands/hook.ts) maps its own input and output and gives the call as its model writes it.
// It reads the store as MCP session_search and countSessions do and never syncs or refreshes; it writes only what every
// store open and project resolution write, and, after a prompt's line, the pairs said in that session (remember).
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  type Harness,
  hasNounCompound,
  hidesUserText,
  isPlainObject,
  queryRuns,
  queryWords,
  SESSION_MAX_QUERIES,
  type Store,
  userOriginOf,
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
    "我们 你们 他们 她们 自己 这个 那个 这些 那些 今天 明天 昨天 现在 刚才 晚上 早上 天气 什么 怎么 怎么样 好呢 看看 试试 帮我 帮忙 请问 觉得 可以 需要 应该 多少 一下 能不能 还是 然后 现在是 请教 检查 修改 查看 处理 亲爱 亲爱的 各位 老师 朋友 同学 兄弟 伙计 " +
    "the and for with what how this that these those who when where why which any some you your yours they them their our ours she her him his its are was were been being have has had can could will would should may might must shall does did not but from into about please help tell want need think today tomorrow tonight now weather morning evening yesterday " +
    "again already also always never often just still soon then there here ever once else much many more most " +
    "very too only even well each every either both other another such since than though while whether " +
    "until after before between because through without under over upon yet yes nor off out all " +
    "sir madam dear darling honey buddy mate baby folks friend"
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

/**
 * Count the prompt's most specific words before testing pairs. A pointer needs one rare anchor and a second
 * content word held with it in an entry of another main session. Honor the deadline and skip already said pairs.
 */
export function promptPointer(
  store: Store,
  ask: PointerAsk,
  memory: PromptMemory,
): { line: string; pair: Pair } | null {
  const text = ask.prompt ?? "";
  if (memory.overdue() || text.length > MAX_PROMPT_BYTES || Buffer.byteLength(text) > MAX_PROMPT_BYTES) return null;
  const head = text.trimStart();
  if (head.startsWith("/") || hidesUserText(ask.harness, text) || userOriginOf(ask.harness, text)) return null;
  // Stored Claude summaries have isCompactSummary; the prompt hook only receives their rendered text.
  if (ask.harness === "claude" && head.startsWith("This session is being continued from a previous conversation"))
    return null;
  const all = candidatesOf(text);
  if (all.length < PROMPT_MIN_CANDIDATES) return null;
  const candidates = all
    .filter(({ topic }) => topic)
    .sort((a, b) => b.priority - a.priority || [...b.word].length - [...a.word].length || tieBreak(a, b))
    .slice(0, PROMPT_CANDIDATES);
  if (candidates.length < 2 || memory.overdue()) return null;
  const main = store.mainSessionSummary().sessions;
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

// Consume whole markup, including quoted '>' and a tag/comment left open at the byte boundary.
const MARKUP =
  /<!--[\s\S]*?(?:-->|$)|<(\/?)[!?]?([\p{L}_:][\p{L}\p{N}_.:-]*)(?:[^>"']|"[^"]*(?:"|$)|'[^']*(?:'|$))*(?:>|$)/gu;

/** Keep text nodes, excluding the value of envelope ID fields as well as the tags themselves. */
function promptBody(text: string): string {
  let body = "";
  let end = 0;
  let idField: string | undefined;
  for (const match of text.matchAll(MARKUP)) {
    if (!idField) body += `${text.slice(end, match.index)} `;
    const [, closing, name] = match;
    if (closing && name === idField) idField = undefined;
    else if (!closing && !idField && name && /(?:^|[-_:.])(?:id|uuid)$|Id$|ID$/u.test(name) && !match[0].endsWith("/>"))
      idField = name;
    end = match.index + match[0].length;
  }
  return (idField ? body : body + text.slice(end)).trimStart();
}

const SUPPLIED_SOURCE =
  /^(?:(?:please )?(?:answer|respond|summari[sz]e|extract|work) (?:only |solely )?(?:from|using|based on) (?:(?:only|solely|the) )*(?:(?:supplied|provided|attached|following|above|current|project|these|this) )(?:[\w-]+ ){0,2}(?:files?|attachments?|instructions?|excerpts?|passages?|context)\b|(?:请)?(?:仅|只)(?:根据|依据|使用|用)(?:下文|上文|附件|给出的|提供的|当前上下文))/iu;

// Jieba gives English words a single "eng" tag. Handle closed classes, ordinary adverbs,
// forms of address and inflections of common request verbs before consulting session frequencies.
const GENERIC_VERBS = new Set(
  (
    "ask answer check change choose continue decide explain figure find fix get give go help investigate keep know " +
    "let look make mean mention need please put read remove review run say see seem set show start stop " +
    "take tell think try understand use want wonder work write"
  ).split(" "),
);

function englishFiller(word: string): boolean {
  if (GENERIC_VERBS.has(word)) return true;
  if (
    /(?:ly|self|selves)$|^(?:any|every|some|no)(?:one|body|thing|where)$|^(?:who|whom|what|which|when|where|how)ever$/u.test(
      word,
    )
  )
    return true;
  const stem = word.replace(/(?:ing|ed|es|s)$/u, "");
  return (
    stem !== word &&
    [stem, `${stem}e`, stem.replace(/(.)\1$/u, "$1"), stem.replace(/i$/u, "y"), word.slice(0, -1)].some((form) =>
      GENERIC_VERBS.has(form),
    )
  );
}

/** Prefer substantive readings. For ambiguous parts of speech require independent dictionary evidence
 * of a nominal use, so a bare action or adverb cannot qualify just because it is rare in this store. */
function topicWord(word: string, pos: string | undefined): boolean {
  if (STOPWORDS.has(word.toLowerCase())) return false;
  if (pos === undefined) return !englishFiller(word.toLowerCase());
  // The HMM can fuse a pronoun with a particle; reduplications often address someone or soften a request.
  if (/^[我你您他她它咱这那哪几]/u.test(word) || /^(.)[不没]?\1$/u.test(word)) return false;
  if (/^(?:n(?!r)|j$|x$)/u.test(pos)) return true;
  // A degree modifier can start a dictionary noun phrase while still contributing no subject of its own.
  if ((pos === "a" || pos === "d") && /^[最更较太]/u.test(word)) return false;
  return /^(?:v|a$|d$)/u.test(pos) && hasNounCompound(word);
}

/** Distinct words in the byte-limited prompt: Jieba words and intact identifiers, never single CJK characters. */
function candidatesOf(text: string): Candidate[] {
  const bytes = Buffer.from(text, "utf8");
  let end = Math.min(bytes.length, PROMPT_BYTES);
  // Back to the first byte of a character, so that the cut never splits one.
  while (end < bytes.length && end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
  const seen = new Set<string>();
  const candidates: Candidate[] = [];
  const visible = promptBody(bytes.subarray(0, end).toString("utf8"));
  // A request that names the supplied material as its answer source has no use for a history lookup.
  if (SUPPLIED_SOURCE.test(visible)) return [];
  for (const { cjk, text: run, pos } of queryRuns(visible, { tagCjk: true })) {
    const words = cjk
      ? [run]
      : run.split(HYPHENATED).flatMap((part, index) => (index % 2 ? [part] : (part.match(OTHER_WORDS) ?? [])));
    for (const word of words) {
      const length = [...word].length;
      const key = wordKey(word);
      if (length < (cjk ? 2 : WORD_MIN_CHARS) || seen.has(key)) continue;
      seen.add(key);
      const identifier = !cjk && /[-_.:]|^[A-Z]{2,}$|[A-Za-z]\d|\d[A-Za-z]/u.test(word);
      candidates.push({ word, cjk, topic: topicWord(word, pos), priority: identifier ? 2 : cjk && length > 2 ? 1 : 0 });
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
