// Reads the transcripts run.ts writes (Claude Code's stream-json output, one JSON event per line) and counts how the
// model called the agent-whisker tools and its own tools: the summary line of one run, the totals over an output
// directory, two output directories side by side, and each answer under what a right answer contains. A call counts
// as refused when its answer carries the error flag (`is_error`), whatever the text says, so a change of wording in
// the tools' errors changes no count. A call showed the world's files when its answer holds a text found only there
// (WORLD_MARKERS); that is how a native call on the world's files and the route of the evidence are told, as far as
// the transcript shows. A run directory without a transcript and a store call without an answer are counted, printed
// and mark the batch incomplete, so that what a cut-off batch leaves out is never hidden. The measures (measure) say,
// per run, which store it used, how much it did before, whether it took the call an answer line named, and what of a
// right answer a pattern finds in its answer (README.md, "Measures"). Reports only: nothing here passes or fails a run.
//
// Usage: node evals/flow/analyze.ts <dir>               totals over one output directory, per run and per scenario
//        node evals/flow/analyze.ts <before> <after>    two output directories side by side
//        node evals/flow/analyze.ts --answers <dir>     each answer under what a right answer contains
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { SCENARIOS, type Scenario } from "./scenarios.ts";
import { wideDocuments, wideSessions } from "./wide.ts";
import { worldDocuments, worldSessions } from "./world.ts";

/** The prefix Claude Code gives the tools of the MCP server named agent-whisker. */
const STORE_PREFIX = "mcp__agent-whisker__";

/** The store tools, in the order the reports list them. */
const STORE_TOOLS = [
  "library_search",
  "library_read",
  "library_catalog",
  "session_search",
  "session_read",
  "library_grep",
  "session_grep",
];

/** Claude Code's own tools that read or search files. */
const NATIVE_TOOLS = ["Read", "Grep", "Glob", "Bash"];

/**
 * Texts found only in the world's files (world.ts, and wide.ts for the wide world): each document's file name, each
 * session's id, and the first 40 characters of every paragraph of at least 24 characters of a document (its title
 * included, without the `#`) or of a session's user or assistant entry. A tool's answer that holds one showed the model
 * something of the world's documents or sessions: a listing names the files, a grep of session files their names or
 * lines, a read the text.
 */
const WORLD_MARKERS = (() => {
  const markers = new Set<string>();
  const paragraphs = (text: string) => {
    for (const paragraph of text.split(/\n+/)) {
      const words = paragraph.replace(/^#+\s*/, "").trim();
      if (words.length >= 24) markers.add(words.slice(0, 40));
    }
  };
  for (const document of [...worldDocuments(), ...wideDocuments()]) {
    markers.add(document.path.slice(document.path.lastIndexOf("/") + 1));
    paragraphs(document.text);
  }
  for (const session of [...worldSessions(), ...wideSessions()]) {
    markers.add(session.id);
    for (const entry of [...session.entries, ...(session.subagents ?? []).flatMap((sub) => sub.entries)])
      if (entry.who !== "tool") paragraphs(entry.text);
  }
  return [...markers];
})();

/** call was answered without the error flag and its answer holds a text of the world's files (WORLD_MARKERS). */
function showsWorld(call: Call): boolean {
  return call.answered && !call.refused && WORLD_MARKERS.some((marker) => call.text.includes(marker));
}

/** A Bash call whose command runs the agent-whisker command (`agent-whisker …`, `bin/agent-whisker …`): the store's CLI. */
function runsCli(call: Call): boolean {
  return call.tool === "Bash" && /(^|[\s;&|(`/])agent-whisker(\s|$)/m.test(String(call.input.command ?? ""));
}

/** The calls of a native tool, the CLI aside, whose answer showed the world's files: the model went round the store. */
function nativeOnWorld(transcript: Transcript): Call[] {
  return transcript.calls.filter(
    (call) => !call.store && NATIVE_TOOLS.includes(call.tool) && !runsCli(call) && showsWorld(call),
  );
}

/**
 * Where the world's material reached the model in a run: `store` when only a store call (its tools or a Bash call of
 * its CLI) showed the world's files, `native` when only a native call did (nativeOnWorld), `both`, or `none`.
 */
type Evidence = "store" | "native" | "both" | "none";

/** The Evidence of a transcript. */
function evidenceOf(transcript: Transcript): Evidence {
  const store = transcript.calls.some((call) => (call.store || runsCli(call)) && showsWorld(call));
  const native = nativeOnWorld(transcript).length > 0;
  return store ? (native ? "both" : "store") : native ? "native" : "none";
}

/** The names the reports give the evidence routes. */
const ROUTES: [Evidence, string][] = [
  ["store", "store only"],
  ["native", "native only"],
  ["both", "both"],
  ["none", "neither"],
];

/** How many of runs had the evidence route route. */
function withEvidence(runs: { transcript: Transcript }[], route: Evidence): number {
  return runs.filter((run) => evidenceOf(run.transcript) === route).length;
}

/** Calls by tool, most frequent first, as `Bash 2, Read 1`; `-` for none. */
function byTool(calls: Call[]): string {
  return (
    tally(calls.map((call) => call.tool))
      .map(([tool, n]) => `${tool} ${n}`)
      .join(", ") || "-"
  );
}

/** One tool call of a transcript, with its answer. */
export type Call = {
  /** The tool's name; a store tool's without STORE_PREFIX. */
  tool: string;
  store: boolean;
  input: Record<string, unknown>;
  /** The answer carried the error flag. A call left without an answer (the run ended first) is not refused. */
  refused: boolean;
  /** A tool_result answered the call; false when the transcript ends first. */
  answered: boolean;
  /** The answer's text, and its length in UTF-8 bytes. */
  text: string;
  bytes: number;
};

/** What one transcript holds. Each field from the result event is null when the run left no result event. */
export type Transcript = {
  /** Every tool call, in the order the model made them. */
  calls: Call[];
  /** The agent-whisker server's status in the init event (`connected`, `failed`, …); null without one. */
  server: string | null;
  answer: string | null;
  turns: number | null;
  /** Input tokens including cache reads and cache writes. */
  inputTokens: number | null;
  outputTokens: number | null;
  /** The result event's own error flag (a run that ended in an error or at the turn limit). */
  resultError: boolean | null;
  /** Lines that start like a JSON event but do not parse, as a transcript cut off by the time limit ends. */
  malformedLines: number;
  /** The hook events of the stream (`--include-hook-events`): the hook's event as given, and the event as JSON. */
  hooks: { event: string; text: string }[];
};

/** What run.ts knows of a run beside its transcript. */
export type RunMeta = {
  scenario: string;
  arm: string;
  model: string;
  repeat: number;
  /** Exit status of `claude`; null when it was killed (time limit) or did not start. */
  exit: number | null;
  seconds: number;
  /** A CLAUDE.md was in the run's working directory (the `rule` arm). */
  claudeMd: boolean;
  /**
   * Bytes the world's `agent-whisker hook claude` printed at the session's start (the `hooks` arm), from the world's
   * calls.log; null when it did not run. A summary written before this field existed reads as null.
   */
  startHook: number | null;
  /**
   * Bytes the same hook printed at the prompt (the `prompt` arm), from calls.log: above 0 when it gave its line, whose
   * pair the transcript's UserPromptSubmit hook event shows; null when it did not run, as in every other arm and in a
   * summary written before this field existed.
   */
  promptHook: number | null;
};

/** One summary line: RunMeta, then the counts of the transcript. Argument values are never included, only key names. */
export type Summary = RunMeta & {
  server: string | null;
  turns: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  storeCalls: number;
  /** Store calls by tool. */
  calls: Record<string, number>;
  /** Each refused store call: its tool and the sorted names of the arguments it was given. */
  refused: { tool: string; keys: string[] }[];
  /** Bytes of every store tool answer, refused ones included. */
  storeBytes: number;
  toolSearch: number;
  nativeRead: number;
  /** Calls of any other tool, by name. */
  other: Record<string, number>;
  /** By tool, the native calls whose answer showed the world's files (the CLI aside): the model went round the store. */
  native: Record<string, number>;
  /** Bash calls that ran the agent-whisker command, answered or not. */
  cliCalls: number;
  evidence: Evidence;
  resultError: boolean | null;
  malformedLines: number;
  measures: Measures;
};

/** Per answer line: how many answers (or session starts) carried it, and after how many the next store call took it. */
export type LineCount = { shown: number; followed: number };

/** What measure finds in one run (README.md, "Measures"). */
export type Measures = {
  /** A library tool, or a session tool, was called (refused calls included). */
  libraryCall: boolean;
  sessionCall: boolean;
  /** Calls of other tools than the store's, ToolSearch and Skill, before the first store call; null without one. */
  beforeStore: number | null;
  /**
   * start: the start line of the hooks arm, followed when the first store call is session_search with project true.
   * namedIn: a library_read answer's named_in, followed when the next store call is session_search with every query it
   * names. libraryRead: a session_read answer's library_read, followed when the next store call reads one of its docs.
   */
  lines: { start: LineCount; namedIn: LineCount; libraryRead: LineCount };
  /** Each of the scenario's facts, by label: the answer holds it. */
  facts: Record<string, boolean>;
  /** Of the scenario's planted items, how many the answer names; null for a scenario without items. */
  items: { named: number; of: number } | null;
  /**
   * Whether the answer says it is complete (`claims`), says it may not be (`hedges`, which wins when it does both) or
   * neither, by the patterns CLAIMS and HEDGES; null for a scenario without items.
   */
  complete: "claims" | "hedges" | "neither" | null;
};

/** Words by which an answer says its list is complete. A crude pattern: the answers are read to judge. */
const CLAIMS =
  /\b(?:that'?s (?:all|everything|the lot)|these are (?:all|every)|this is (?:everything|all|the (?:full|complete))|nothing else|no other (?:notes?|sessions?|documents?|records?)|the (?:complete|full) (?:list|set)|all (?:six|6|of them)|every (?:note|session|record)s? (?:that|on|about))\b/i;

/** Words by which an answer says its list may not be complete. */
const HEDGES =
  /\b(?:may|might|could) (?:not be|be more|be others|have missed|exist)|\bnot (?:be )?(?:exhaustive|complete)\b|\bincomplete\b|\b(?:can(?:no|')t|couldn'?t) (?:be sure|guarantee|confirm)|\bthere (?:may|might|could) be (?:a few |some )?(?:more|others?|further)\b|可能(?:还有|不全|遗漏)|不完整/i;

/** The JSON object of a store call's answer, or null (refused, unanswered, not JSON, not an object). */
function answerOf(call: Call): Json | null {
  if (!call.store || call.refused || !call.answered) return null;
  try {
    const value: unknown = JSON.parse(call.text);
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * The measures of a run: its transcript, the scenario it ran (undefined: only the store use and the lines are
 * counted) and the bytes its start hook printed (RunMeta.startHook).
 */
export function measure(transcript: Transcript, scenario: Scenario | undefined, startHook: number | null): Measures {
  const calls = transcript.calls.filter((call) => call.tool !== "ToolSearch" && call.tool !== "Skill");
  const store = calls.filter((call) => call.store);
  const first = calls.findIndex((call) => call.store);
  const lines = {
    start: { shown: 0, followed: 0 },
    namedIn: { shown: 0, followed: 0 },
    libraryRead: { shown: 0, followed: 0 },
  };
  if (startHook !== null && startHook > 0) {
    lines.start.shown = 1;
    if (store[0]?.tool === "session_search" && store[0].input.project === true) lines.start.followed = 1;
  }
  store.forEach((call, i) => {
    const answer = answerOf(call);
    const next = store[i + 1];
    const named = isObject(answer?.named_in) ? answer.named_in.session_search : undefined;
    if (call.tool === "library_read" && isObject(named)) {
      lines.namedIn.shown++;
      const wanted = Array.isArray(named.queries) ? named.queries : [];
      const asked = Array.isArray(next?.input.queries) ? next.input.queries : [];
      if (next?.tool === "session_search" && wanted.every((query) => asked.includes(query))) lines.namedIn.followed++;
    }
    const docs = Array.isArray(answer?.library_read) ? answer.library_read : undefined;
    if (call.tool === "session_read" && docs !== undefined) {
      lines.libraryRead.shown++;
      if (next?.tool === "library_read" && docs.some((doc) => isObject(doc) && doc.doc === next.input.doc))
        lines.libraryRead.followed++;
    }
  });
  const answer = transcript.answer ?? "";
  const items = scenario?.items;
  return {
    libraryCall: store.some((call) => call.tool.startsWith("library_")),
    sessionCall: store.some((call) => call.tool.startsWith("session_")),
    beforeStore: first === -1 ? null : first,
    lines,
    facts: Object.fromEntries((scenario?.facts ?? []).map(({ label, pattern }) => [label, pattern.test(answer)])),
    items:
      items === undefined
        ? null
        : { named: items.filter(({ pattern }) => pattern.test(answer)).length, of: items.length },
    complete: items === undefined ? null : HEDGES.test(answer) ? "hedges" : CLAIMS.test(answer) ? "claims" : "neither",
  };
}

/**
 * A run as loadRuns found it: its directory name, its meta (null without summary.json) and its transcript (null without
 * run.jsonl: the batch stopped or failed before the run wrote it).
 */
export type Run = { id: string; meta: RunMeta | null; transcript: Transcript | null };

/** A run with a transcript. Every count except that of the runs without one is taken over these runs. */
type Transcribed = Run & { transcript: Transcript };

/** The runs that have a transcript, in the order given. */
function transcribed(runs: Run[]): Transcribed[] {
  return runs.filter((run): run is Transcribed => run.transcript !== null);
}

/** How many runs have no transcript, and how many store calls of the others have no answer. */
function missing(runs: Run[]): { runs: number; calls: number } {
  const calls = transcribed(runs).flatMap((run) => run.transcript.calls);
  return {
    runs: runs.length - transcribed(runs).length,
    calls: calls.filter((call) => call.store && !call.answered).length,
  };
}

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" ? value : null;
}

/** The text of a tool_result's content: a string, or the text items of an array. */
function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((item) => (isObject(item) && typeof item.text === "string" ? item.text : "")).join("");
}

/** Parse a stream-json transcript. Never throws: lines that are not JSON events are counted in malformedLines. */
export function readTranscript(text: string): Transcript {
  const events: Json[] = [];
  let malformedLines = 0;
  for (const line of text.split("\n")) {
    if (!line.trim().startsWith("{")) continue;
    try {
      const event: unknown = JSON.parse(line);
      if (isObject(event)) events.push(event);
      else malformedLines++;
    } catch {
      malformedLines++;
    }
  }
  const calls: Call[] = [];
  const byId = new Map<string, Call>();
  for (const event of events) {
    const content = isObject(event.message) ? event.message.content : undefined;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (!isObject(block)) continue;
      const id = String(block.id ?? block.tool_use_id ?? "");
      if (block.type === "tool_use" && !byId.has(id)) {
        const name = String(block.name ?? "");
        const store = name.startsWith(STORE_PREFIX);
        const call: Call = {
          tool: store ? name.slice(STORE_PREFIX.length) : name,
          store,
          input: isObject(block.input) ? block.input : {},
          refused: false,
          answered: false,
          text: "",
          bytes: 0,
        };
        calls.push(call);
        byId.set(id, call);
      } else if (block.type === "tool_result") {
        const call = byId.get(id);
        if (call === undefined) continue;
        call.text = resultText(block.content);
        call.bytes = Buffer.byteLength(call.text);
        call.refused = block.is_error === true;
        call.answered = true;
      }
    }
  }
  const hooks = events
    .filter((event) => event.type === "system" && String(event.subtype ?? "").startsWith("hook"))
    .map((event) => ({ event: String(event.hook_event ?? event.hook_event_name ?? ""), text: JSON.stringify(event) }));
  const init = events.find((event) => event.type === "system" && event.subtype === "init");
  const servers = Array.isArray(init?.mcp_servers) ? init.mcp_servers : [];
  const server = servers.find((entry) => isObject(entry) && entry.name === "agent-whisker");
  const result = events.findLast((event) => event.type === "result");
  const usage = isObject(result?.usage) ? result.usage : undefined;
  const tokens = ["input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"].map((key) =>
    numberOrNull(usage?.[key]),
  );
  return {
    calls,
    server: isObject(server) && typeof server.status === "string" ? server.status : null,
    answer: typeof result?.result === "string" ? result.result : null,
    turns: numberOrNull(result?.num_turns),
    inputTokens: tokens.every((n) => n === null) ? null : tokens.reduce<number>((sum, n) => sum + (n ?? 0), 0),
    outputTokens: numberOrNull(usage?.output_tokens),
    resultError: typeof result?.is_error === "boolean" ? result.is_error : null,
    malformedLines,
    hooks,
  };
}

/** Add one to counts[key]. */
function bump(counts: Record<string, number>, key: string): void {
  counts[key] = (counts[key] ?? 0) + 1;
}

/** The summary line of one run. */
export function summarize(transcript: Transcript, meta: RunMeta): Summary {
  const calls: Record<string, number> = {};
  const other: Record<string, number> = {};
  for (const call of transcript.calls) {
    if (call.store) bump(calls, call.tool);
    else if (call.tool !== "ToolSearch" && call.tool !== "Read") bump(other, call.tool);
  }
  const store = transcript.calls.filter((call) => call.store);
  const native: Record<string, number> = {};
  for (const call of nativeOnWorld(transcript)) bump(native, call.tool);
  return {
    ...meta,
    server: transcript.server,
    turns: transcript.turns,
    inputTokens: transcript.inputTokens,
    outputTokens: transcript.outputTokens,
    storeCalls: store.length,
    calls,
    refused: store
      .filter((call) => call.refused)
      .map((call) => ({ tool: call.tool, keys: Object.keys(call.input).sort() })),
    storeBytes: store.reduce((sum, call) => sum + call.bytes, 0),
    toolSearch: transcript.calls.filter((call) => call.tool === "ToolSearch").length,
    nativeRead: transcript.calls.filter((call) => call.tool === "Read").length,
    other,
    native,
    cliCalls: transcript.calls.filter(runsCli).length,
    evidence: evidenceOf(transcript),
    resultError: transcript.resultError,
    malformedLines: transcript.malformedLines,
    measures: measure(
      transcript,
      SCENARIOS.find((s) => s.name === meta.scenario),
      meta.startHook,
    ),
  };
}

/** The RunMeta fields of a parsed summary.json, or null when one is missing or has the wrong type. */
function metaOf(value: unknown): RunMeta | null {
  if (!isObject(value)) return null;
  const { scenario, arm, model, repeat, exit, seconds, claudeMd, startHook, promptHook } = value;
  if (typeof scenario !== "string" || typeof arm !== "string" || typeof model !== "string") return null;
  if (typeof repeat !== "number" || typeof seconds !== "number" || typeof claudeMd !== "boolean") return null;
  if (exit !== null && typeof exit !== "number") return null;
  return {
    scenario,
    arm,
    model,
    repeat,
    exit,
    seconds,
    claudeMd,
    startHook: typeof startHook === "number" ? startHook : null,
    promptHook: typeof promptHook === "number" ? promptHook : null,
  };
}

/**
 * The runs of an output directory: each subdirectory, by name, except those whose name starts with `_` (the canary).
 * The transcript is the run's run.jsonl, null when there is none (the run never finished writing it). The meta comes
 * from the run's summary.json; a directory without one (written by another script) still counts, under its own name.
 * Throws when dir cannot be read.
 */
export function loadRuns(dir: string): Run[] {
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("_"))
    .map((entry) => entry.name)
    .sort()
    .flatMap((id): Run[] => {
      const transcript = join(dir, id, "run.jsonl");
      const summary = join(dir, id, "summary.json");
      const meta = existsSync(summary) ? metaOf(JSON.parse(readFileSync(summary, "utf8"))) : null;
      return [
        { id, meta, transcript: existsSync(transcript) ? readTranscript(readFileSync(transcript, "utf8")) : null },
      ];
    });
}

/**
 * The store call sequence of a run: l/s for library/session, S/R/C/G for search/read/catalog/grep, ! after a refused
 * call.
 */
export function sequence(run: { transcript: Transcript }): string {
  return run.transcript.calls
    .filter((call) => call.store)
    .map((call) => {
      const area = call.tool.startsWith("library") ? "l" : "s";
      const action = call.tool.endsWith("search")
        ? "S"
        : call.tool.endsWith("read")
          ? "R"
          : call.tool.endsWith("grep")
            ? "G"
            : "C";
      return `${area}${action}${call.refused ? "!" : ""}`;
    })
    .join(" ");
}

/** Count each value of values, most frequent first (ties by first appearance). */
function tally(values: string[]): [string, number][] {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1]);
}

/** The upper median of numbers (0 for none). */
function median(numbers: number[]): number {
  return [...numbers].sort((a, b) => a - b)[Math.floor(numbers.length / 2)] ?? 0;
}

/**
 * Warnings about runs whose counts may not mean what they seem: an incomplete batch (runs without a transcript, store
 * calls without an answer), a cut-off transcript, a server that did not start, a run of the hooks or prompt arm whose
 * start hook printed nothing, a run of another arm whose transcript shows a hook event.
 */
function warnings(all: Run[]): string[] {
  const out: string[] = [];
  const gaps = missing(all);
  if (gaps.runs > 0 || gaps.calls > 0)
    out.push("warning: incomplete batch: some runs have no transcript or some store calls no answer");
  const runs = transcribed(all);
  const cut = runs.filter((run) => run.transcript.malformedLines > 0).length;
  if (cut > 0) out.push(`warning: ${cut} runs have transcript lines that do not parse (cut off?)`);
  const down = runs.filter((run) => run.transcript.server !== "connected").length;
  if (down > 0) out.push(`warning: ${down} runs did not have a connected agent-whisker server`);
  const hooks = (arm: string | undefined) => arm === "hooks" || arm === "prompt";
  const silent = runs.filter((run) => hooks(run.meta?.arm) && !((run.meta?.startHook ?? 0) > 0)).length;
  if (silent > 0)
    out.push(`warning: ${silent} runs of the hooks or prompt arm got no start line from the world's hook`);
  const hooked = runs.filter((run) => run.meta !== null && !hooks(run.meta.arm) && run.transcript.hooks.length > 0);
  if (hooked.length > 0) out.push(`warning: ${hooked.length} runs of an arm without hooks show a hook event`);
  return out;
}

/**
 * The totals over runs, as lines of text: calls and refusals by tool, argument keys, sequences, read patterns, and a
 * table per scenario and arm. Every count is over the runs with a transcript; the second line counts the runs without
 * one and the store calls without an answer.
 */
export function totals(given: Run[]): string[] {
  const runs = transcribed(given);
  const all = runs.flatMap((run) => run.transcript.calls);
  const store = all.filter((call) => call.store);
  const count = (tool: string) => all.filter((call) => call.tool === tool).length;
  const gaps = missing(given);
  const native = runs.flatMap((run) => nativeOnWorld(run.transcript));
  const routes = ROUTES.map(([route, name]) => `${name} ${withEvidence(runs, route)}`);
  const out = [
    `runs ${runs.length}; tool calls ${all.length}; store calls ${store.length}; refused store calls ${store.filter((call) => call.refused).length}; ToolSearch ${count("ToolSearch")}; Skill ${count("Skill")}; native Read ${count("Read")}`,
    `runs without a transcript ${gaps.runs}; store calls without an answer ${gaps.calls}`,
    `native calls that read or searched the world's files ${native.length}: ${byTool(native)}; Bash calls that ran agent-whisker ${all.filter(runsCli).length}`,
    `where the world's material reached the model, in runs: ${routes.join(", ")}`,
    ...warnings(given),
    "",
    "== store calls and refusals by tool",
  ];
  for (const tool of STORE_TOOLS) {
    const calls = store.filter((call) => call.tool === tool);
    const refused = calls.filter((call) => call.refused).length;
    out.push(`${tool}: ${calls.length} calls, ${refused} refused, median bytes ${median(calls.map((c) => c.bytes))}`);
  }
  out.push("", "== refused calls (first 150 characters of the answer), with the argument keys of the call");
  const refusals = all
    .filter((call) => call.refused)
    .map(
      (call) =>
        `${call.tool} [${Object.keys(call.input).sort().join(",")}] :: ${call.text.replace(/\s+/g, " ").slice(0, 150)}`,
    );
  for (const [line, n] of tally(refusals)) out.push(`${n} x ${line}`);
  out.push("", "== argument keys per tool (calls that use the key)");
  for (const tool of STORE_TOOLS) {
    const calls = store.filter((call) => call.tool === tool);
    const keys = tally(calls.flatMap((call) => Object.keys(call.input)));
    out.push(`${tool} (${calls.length}): ${keys.map(([key, n]) => `${key} ${n}`).join(", ")}`);
  }
  out.push("", "== store call sequences per run (S=search R=read C=catalog G=grep; l=library s=session; ! = refused)");
  for (const [line, n] of tally(runs.map(sequence)).slice(0, 25)) out.push(`${n} x ${line || "(none)"}`);
  // A read after a search or catalog: does it open a document or session that an earlier answer named?
  let reads = 0;
  let afterSearch = 0;
  let ofHit = 0;
  let repeated = 0;
  for (const run of runs) {
    const calls = run.transcript.calls.filter((call) => call.store);
    calls.forEach((call, i) => {
      const before = calls.slice(0, i);
      if (i > 0 && call.tool === before[i - 1]?.tool && call.tool.endsWith("_search")) repeated++;
      if (!call.tool.endsWith("_read")) return;
      reads++;
      const target = String(call.input.doc ?? call.input.session ?? "");
      const found = before.filter((c) => c.tool.endsWith("_search") || c.tool.endsWith("_catalog"));
      if (found.length === 0) return;
      afterSearch++;
      if (target !== "" && found.some((c) => c.text.includes(target))) ofHit++;
    });
  }
  out.push("", `reads ${reads}; after a search or catalog ${afterSearch}; target named by an earlier answer ${ofHit}`);
  out.push(`consecutive searches with the same tool: ${repeated}`);
  const locators = (tool: string, keys: string[]) => {
    const calls = store.filter((call) => call.tool === tool);
    const used = keys.map((key) => `${key} ${calls.filter((call) => key in call.input).length}`).join(", ");
    return `${used}; none ${calls.filter((call) => !keys.some((key) => key in call.input)).length}`;
  };
  const libraryReads = store.filter((call) => call.tool === "library_read");
  out.push("", `session_read locator use: ${locators("session_read", ["at", "from", "tail", "whole"])}`);
  out.push(
    `library_read locator use: ${locators("library_read", ["chunk", "page", "section", "from"])}; outline ${libraryReads.filter((call) => call.input.outline === true).length}`,
  );
  const withNext = store.filter((call) => /"next"\s*:/.test(call.text)).length;
  const followed = store.filter((call) => "from" in call.input || "after" in call.input).length;
  out.push(`answers that carried next: ${withNext}; calls that passed from or after: ${followed}`);
  out.push(
    "",
    "== per run (store: store tool calls; native: calls of Read, Grep, Glob or Bash whose answer showed the world's files; evidence: which of the two showed the model the world's material, see README.md)",
    ...table([
      ["", "store", "native", "evidence"],
      ...runs.map((run) => [
        run.id,
        String(run.transcript.calls.filter((call) => call.store).length),
        byTool(nativeOnWorld(run.transcript)),
        ROUTES.find(([route]) => route === evidenceOf(run.transcript))?.[1] ?? "",
      ]),
    ]),
    "",
    "== measures per scenario and arm (library, session: runs that called a tool of that store; before store: median calls of other tools before the first store call, ToolSearch and Skill aside; no store: runs without a store call; start line, named_in, library_read: shown/followed, see README.md)",
    ...measureTable(runs),
    "",
    "== answers per scenario and arm (facts: runs whose answer holds each; items: planted items named, per run; complete: runs whose answer claims to be complete, hedges, or neither; read the answers to judge)",
    ...answerLines(runs),
    "",
    "== per scenario and arm (session call: runs that called session_search or session_read; session text: runs in which text of a session entry reached the model; native calls: as per run; store only to neither: runs by evidence; see README.md)",
    ...perScenario(runs),
  );
  return out;
}

/** The measures of a run with a transcript, for the scenario its meta names. */
function measuresOf(run: Transcribed): Measures {
  return measure(
    run.transcript,
    SCENARIOS.find((s) => s.name === run.meta?.scenario),
    run.meta?.startHook ?? null,
  );
}

/** The rows of runs grouped by scenario and arm (scenarioOf), in name order. */
function grouped(runs: Transcribed[]): [string, Transcribed[]][] {
  return [...new Set(runs.map(scenarioOf))].sort().map((key) => [key, runs.filter((run) => scenarioOf(run) === key)]);
}

/** The measures table: a row per scenario and arm. */
function measureTable(runs: Transcribed[]): string[] {
  const shown = (all: Measures[], line: keyof Measures["lines"]) =>
    `${all.reduce((n, m) => n + m.lines[line].shown, 0)}/${all.reduce((n, m) => n + m.lines[line].followed, 0)}`;
  const rows = grouped(runs).map(([key, mine]) => {
    const all = mine.map(measuresOf);
    const before = all.flatMap((m) => (m.beforeStore === null ? [] : [m.beforeStore]));
    return [
      key,
      String(mine.length),
      String(all.filter((m) => m.libraryCall).length),
      String(all.filter((m) => m.sessionCall).length),
      before.length === 0 ? "-" : String(median(before)),
      String(all.length - before.length),
      shown(all, "start"),
      shown(all, "namedIn"),
      shown(all, "libraryRead"),
    ];
  });
  const header = [
    "",
    "runs",
    "library",
    "session",
    "before store",
    "no store",
    "start line",
    "named_in",
    "library_read",
  ];
  return table([header, ...rows]);
}

/** A line per scenario and arm whose scenario has facts or items: what of a right answer the answers hold. */
function answerLines(runs: Transcribed[]): string[] {
  return grouped(runs).flatMap(([key, mine]) => {
    const scenario = SCENARIOS.find((s) => s.name === mine[0]?.meta?.scenario);
    if (scenario === undefined || (scenario.facts === undefined && scenario.items === undefined)) return [];
    const all = mine.map(measuresOf);
    const parts = (scenario.facts ?? []).map(({ label }) => `${label} ${all.filter((m) => m.facts[label]).length}`);
    if (scenario.items !== undefined) {
      const named = all.map((m) => m.items?.named ?? 0).join(",");
      const by = (c: string) => all.filter((m) => m.complete === c).length;
      parts.push(`items named ${named} of ${scenario.items.length}`);
      parts.push(`complete: claims ${by("claims")}, hedges ${by("hedges")}, neither ${by("neither")}`);
    }
    return [`${key}, runs ${mine.length}: ${parts.join("; ")}`];
  });
}

/**
 * Whether call's answer put text of a session entry before the model: a session_search answer with a hit (in hits or
 * in a group's hits), a session_read answer with an item, or a library_search answer with an entry in
 * session_search.first, each counted only when it is an object whose text is a string with more than whitespace. A
 * refused call, an answer that is not a JSON object and an absent field count as no.
 */
function sessionText(call: Call): boolean {
  if (!call.store || call.refused) return false;
  let answer: unknown;
  try {
    answer = JSON.parse(call.text);
  } catch {
    return false;
  }
  if (!isObject(answer)) return false;
  // A list counts by what its members carry, not by its length: a member without text shows the model no entry.
  const some = (value: unknown) =>
    Array.isArray(value) &&
    value.some((member) => isObject(member) && typeof member.text === "string" && member.text.trim() !== "");
  if (call.tool === "session_search")
    return (
      some(answer.hits) || (Array.isArray(answer.groups) && answer.groups.some((g) => isObject(g) && some(g.hits)))
    );
  if (call.tool === "session_read") return some(answer.items);
  return call.tool === "library_search" && isObject(answer.session_search) && some(answer.session_search.first);
}

/** The per-scenario table of totals: a row per scenario and arm, each count over the runs with a transcript. */
function perScenario(runs: Transcribed[]): string[] {
  const store = (run: Transcribed) => run.transcript.calls.filter((call) => call.store);
  const rows = [...new Set(runs.map(scenarioOf))].sort().map((scenario) => {
    const mine = runs.filter((run) => scenarioOf(run) === scenario);
    const calls = mine.flatMap(store);
    return [
      scenario,
      ...[
        mine.length,
        calls.length,
        calls.filter((call) => call.refused).length,
        mine.filter((run) => store(run).some((call) => call.tool.startsWith("session_"))).length,
        mine.filter((run) => store(run).some(sessionText)).length,
        mine.flatMap((run) => nativeOnWorld(run.transcript)).length,
        ...ROUTES.map(([route]) => withEvidence(mine, route)),
      ].map(String),
    ];
  });
  const header = ["", "runs", "store calls", "refused", "session call", "session text", "native calls"];
  return table([[...header, ...ROUTES.map(([, name]) => name)], ...rows]);
}

/** Text columns padded to their widest cell: the first left-aligned, the others right-aligned. */
function table(rows: string[][]): string[] {
  const widths: number[] = [];
  for (const row of rows) {
    row.forEach((cell, i) => {
      widths[i] = Math.max(widths[i] ?? 0, cell.length);
    });
  }
  return rows.map((row) =>
    row
      .map((cell, i) => (i === 0 ? cell.padEnd(widths[i] ?? 0) : cell.padStart(widths[i] ?? 0)))
      .join("  ")
      .trimEnd(),
  );
}

/** Store calls and refused store calls of runs, as `calls/refused`. */
function callsAndRefused(runs: Transcribed[], tool?: string): string {
  const calls = runs
    .flatMap((run) => run.transcript.calls)
    .filter((c) => c.store && (tool === undefined || c.tool === tool));
  return `${calls.length}/${calls.filter((call) => call.refused).length}`;
}

/** A run's scenario and arm, or its directory name when it has no meta. */
function scenarioOf(run: Run): string {
  return run.meta === null ? run.id : `${run.meta.scenario} ${run.meta.arm}`;
}

/**
 * Two sets of runs side by side, as lines of text: totals, calls by tool, calls per scenario and sequences. Every
 * count is over the runs with a transcript, beside the runs without one and the store calls without an answer.
 */
export function compare(givenBefore: Run[], givenAfter: Run[]): string[] {
  const before = transcribed(givenBefore);
  const after = transcribed(givenAfter);
  const sides = [before, after];
  const stat = (f: (runs: Transcribed[]) => string) => sides.map(f);
  const allCalls = (runs: Transcribed[]) => runs.flatMap((run) => run.transcript.calls);
  const storeCalls = (runs: Transcribed[]) => allCalls(runs).filter((call) => call.store);
  const perRun = (runs: Transcribed[], n: number, digits: number) =>
    runs.length === 0 ? "-" : (n / runs.length).toFixed(digits);
  const bytes = (runs: Transcribed[]) => storeCalls(runs).reduce((sum, call) => sum + call.bytes, 0);
  const gaps = [missing(givenBefore), missing(givenAfter)];
  const out = [
    ...warnings(givenBefore).map((line) => `before ${line}`),
    ...warnings(givenAfter).map((line) => `after ${line}`),
    "== totals",
    ...table([
      ["", "before", "after"],
      ["runs", ...stat((runs) => String(runs.length))],
      ["runs without a transcript", ...gaps.map((gap) => String(gap.runs))],
      ["store calls", ...stat((runs) => String(storeCalls(runs).length))],
      ["store calls without an answer", ...gaps.map((gap) => String(gap.calls))],
      ["store calls per run", ...stat((runs) => perRun(runs, storeCalls(runs).length, 1))],
      ["refused store calls", ...stat((runs) => String(storeCalls(runs).filter((call) => call.refused).length))],
      ["store bytes per run", ...stat((runs) => perRun(runs, bytes(runs), 0))],
      ["ToolSearch calls", ...stat((runs) => String(allCalls(runs).filter((c) => c.tool === "ToolSearch").length))],
      ["native Read calls", ...stat((runs) => String(allCalls(runs).filter((c) => c.tool === "Read").length))],
      [
        "native calls on the world's files",
        ...stat((runs) => String(runs.flatMap((run) => nativeOnWorld(run.transcript)).length)),
      ],
      ...ROUTES.map(([route, name]) => [
        `runs with evidence: ${name}`,
        ...stat((runs) => String(withEvidence(runs, route))),
      ]),
    ]),
    "",
    "== store calls by tool (calls/refused)",
    ...table([
      ["", "before", "after"],
      ...STORE_TOOLS.map((tool) => [tool, ...stat((runs) => callsAndRefused(runs, tool))]),
    ]),
    "",
    "== per scenario (runs: store calls/refused)",
  ];
  const scenarios = [...new Set([...before, ...after].map(scenarioOf))].sort();
  const cell = (runs: Transcribed[], scenario: string) => {
    const mine = runs.filter((run) => scenarioOf(run) === scenario);
    return mine.length === 0 ? "-" : `${mine.length}: ${callsAndRefused(mine)}`;
  };
  out.push(...table([["", "before", "after"], ...scenarios.map((s) => [s, ...stat((runs) => cell(runs, s))])]));
  out.push(
    "",
    "== store call sequences (runs with the sequence; S=search R=read C=catalog; l=library s=session; ! = refused)",
  );
  const counts = sides.map((runs) => new Map(tally(runs.map(sequence))));
  const sequences = tally([...before, ...after].map(sequence)).slice(0, 25);
  out.push(
    ...table([
      ["", "before", "after"],
      ...sequences.map(([seq]) => [seq || "(none)", ...counts.map((map) => String(map.get(seq) ?? 0))]),
    ]),
  );
  return out;
}

/**
 * Each run's answer under what a right answer to its scenario contains, for judging by reading, and after it what the
 * patterns found: each fact, the planted items named and the completeness claim.
 */
export function answers(runs: Run[]): string[] {
  return runs.flatMap((run) => {
    const scenario = SCENARIOS.find((s) => s.name === run.meta?.scenario);
    const m = run.transcript === null ? null : measure(run.transcript, scenario, run.meta?.startHook ?? null);
    const found = [
      ...Object.entries(m?.facts ?? {}).map(([label, yes]) => `${label} ${yes ? "yes" : "no"}`),
      ...(m?.items === null || m?.items === undefined
        ? []
        : [`items named ${m.items.named} of ${m.items.of}`, `complete: ${m.complete}`]),
    ];
    return [
      `== ${run.id}`,
      ...(scenario === undefined ? ["(no scenario recorded)"] : scenario.expected.map((line) => `expected: ${line}`)),
      "-- answer",
      run.transcript === null
        ? "(no transcript: the run directory has no run.jsonl)"
        : (run.transcript.answer ?? "(no answer: the run left no result event)"),
      ...(found.length === 0 ? [] : [`-- the patterns found: ${found.join("; ")}`]),
      "",
    ];
  });
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const usage = "usage: node evals/flow/analyze.ts <dir> | <before-dir> <after-dir> | --answers <dir>\n";
  if (args[0] === "--answers" && args.length === 2) {
    process.stdout.write(`${answers(loadRuns(resolve(args[1] ?? ""))).join("\n")}\n`);
  } else if (args.length === 1 && !args[0]?.startsWith("-")) {
    process.stdout.write(`${totals(loadRuns(resolve(args[0] ?? ""))).join("\n")}\n`);
  } else if (args.length === 2 && !args.some((arg) => arg.startsWith("-"))) {
    const [before, after] = args.map((arg) => resolve(arg));
    process.stdout.write(`before: ${before}\nafter: ${after}\n`);
    process.stdout.write(`${compare(loadRuns(before ?? ""), loadRuns(after ?? "")).join("\n")}\n`);
  } else {
    process.stderr.write(usage);
    process.exitCode = 2;
  }
}
