// `agent-whisker hook claude` at UserPromptSubmit: the line that says earlier main sessions hold two of the prompt's
// content words together, how often it is given, its budget, and the cases in which nothing is
// printed. Each test runs this checkout's CLI as a child process with the JSON Claude Code gives a hook on stdin,
// against made-up session files and a data directory in a temporary directory (hook-helpers.ts); the plugin's handler
// line runs in a shell with a fake launcher on the PATH, so the real program is never started. A run gets a budget of
// 5000 ms unless a test says otherwise, so that a loaded machine cannot silence a test that expects a line. All words
// and sessions are made up.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { promptBudget } from "../../packages/cli/src/commands/hook.ts";
import { sessionRoots } from "../../packages/core/src/index.ts";
import { writeClaude } from "../helpers/session-writers.ts";
import { dirAt } from "./cli-helpers.ts";
import { type HookRun, hook, sync, type World, world } from "./hook-helpers.ts";

const OWN = "0000feed-0000-4000-8000-00000000abcd";
const MARKER = "Zanzibar quokka xylophone marker sentence";
const FIRST_AT = "2026-10-12T09:00:00.000Z";
// 23:30 UTC on the 20th is already the 21st in Auckland, which is thirteen hours ahead in October.
const LATEST_AT = "2026-10-20T23:30:00.000Z";

/** A made-up session id, unique per n. */
const sid = (n: number): string => `${n.toString(16).padStart(8, "0")}-0000-4000-8000-00000000abcd`;

/**
 * One made-up session: its entries' texts (user and assistant in turn, a minute apart) from `at`; with parent, a
 * subagent of the main session of that id.
 */
type Spec = { entries: string[]; at: string; id?: string; parent?: string };

/** The budget every run gets unless a test gives AGENT_WHISKER_PROMPT_POINTER itself. */
const LARGE = { AGENT_WHISKER_PROMPT_POINTER: "5000" };

/**
 * A world with the specs' sessions and `fillers` more that hold none of the words the tests ask about, synced into the
 * session index (unless sync is false). Every session is a main session recorded in one directory.
 */
function seed(t: TestContext, specs: Spec[], fillers = 70, { index = true }: { index?: boolean } = {}): World {
  const w = world(t);
  const cwd = dirAt(w.work, "garage");
  const roots = sessionRoots({}, w.homeDir);
  const put = (id: string, entries: string[], at: string, parent?: string): void => {
    const steps = entries.map((text, i) => ({
      time: new Date(Date.parse(at) + i * 60_000).toISOString(),
      say: i % 2 === 0 ? ("user" as const) : ("assistant" as const),
      text,
    }));
    writeClaude(
      roots,
      { id, cwd, steps },
      parent === undefined ? undefined : { id: parent, agent: `a${id.slice(0, 8)}` },
    );
  };
  for (const [i, spec] of specs.entries()) put(spec.id ?? sid(i + 1), spec.entries, spec.at, spec.parent);
  for (let i = 0; i < fillers; i++) {
    put(
      sid(0x1000 + i),
      [`Routine note ${i} about the greenhouse`],
      new Date(Date.UTC(2026, 8, 1, 8, i)).toISOString(),
    );
  }
  if (index) sync(w);
  return w;
}

/** Two sessions that hold "tyres" and "pressure" in one entry, the later on the 20th (UTC) at 23:30. */
const TYRES: Spec[] = [
  { entries: [`Tyres pressure noted at dawn. ${MARKER}`], at: FIRST_AT },
  {
    entries: ["Kettle left on the shelf", `Tyres pressure written down at dusk. ${MARKER}`],
    at: "2026-10-20T23:29:00.000Z",
  },
];

/** The JSON Claude Code gives a UserPromptSubmit hook; `prompt` may be any value to test what a hook cannot use. */
function promptInput(w: World, session: string, prompt: unknown): string {
  return JSON.stringify({
    session_id: session,
    transcript_path: `/made/up/${session}.jsonl`,
    cwd: join(w.work, "garage"),
    hook_event_name: "UserPromptSubmit",
    permission_mode: "default",
    ...(prompt === undefined ? {} : { prompt }),
  });
}

function ask(
  w: World,
  prompt: unknown,
  { session = OWN, home, extra }: { session?: string; home?: string; extra?: Record<string, string> } = {},
): HookRun {
  return hook(w, promptInput(w, session, prompt), {
    ...(home === undefined ? {} : { home }),
    extra: { ...LARGE, ...extra },
  });
}

/** The one line a run added to the model's context, or null when it printed nothing; checks the answer's form. */
function lineOf(run: HookRun): string | null {
  assert.equal(run.status, 0, run.stderr);
  if (run.stdout === "") return null;
  const out = JSON.parse(run.stdout) as { hookSpecificOutput?: { hookEventName?: string; additionalContext?: string } };
  assert.deepEqual(Object.keys(out), ["hookSpecificOutput"]);
  assert.equal(out.hookSpecificOutput?.hookEventName, "UserPromptSubmit");
  const line = out.hookSpecificOutput?.additionalContext;
  assert.equal(typeof line, "string");
  assert.ok(!(line as string).includes("\n"), "one line");
  return line as string;
}

/** What a line says: the count, the two words, the date and the call's name and arguments. */
function facts(line: string): { count: number; words: string[]; date: string; tool: string; queries: string[] } {
  const m =
    /^agent-whisker has (\d+) earlier sessions? that contains? "([^"]+)" and "([^"]+)" together \(latest match: (\d{4}-\d\d-\d\d)\)\. Search: (\S+) (\{.*\})$/.exec(
      line,
    );
  assert.ok(m, `the line has the documented form: ${line}`);
  const args = JSON.parse(m[6] as string) as { query: string };
  return {
    count: Number(m[1]),
    words: [m[2] as string, m[3] as string],
    date: m[4] as string,
    tool: m[5] as string,
    queries: [args.query],
  };
}

function says(run: HookRun, what: string): string {
  const line = lineOf(run);
  assert.ok(line !== null, `${what}: a line`);
  return line;
}

function silent(run: HookRun, what: string): void {
  assert.deepEqual([run.status, run.stdout, run.stderr], [0, "", ""], what);
}

test("prompt: two sessions hold the pair together, a hundred hold neither: the line, with count, date, words and call", (t) => {
  const w = seed(t, TYRES, 70);
  const line = says(ask(w, "What is the right tyres pressure for the van today"), "both words");
  const f = facts(line);
  assert.equal(f.count, 2);
  assert.equal(f.date, "2026-10-20");
  assert.deepEqual([...f.words].sort(), ["pressure", "tyres"]);
  assert.equal(f.tool, "mcp__agent-whisker__session_search");
  assert.equal(f.queries.length, 1);
  assert.ok(
    f.words.every((word) => f.queries.some((q) => q.split(/\s+/).includes(word))),
    "a query holds both words",
  );
  // One of the words alone, however many words the prompt has: nothing.
  silent(ask(w, "What is the right tyres choice for the van today"), "tyres only");
  silent(ask(w, "What is the right pressure choice for the van today"), "pressure only");
  // The date is the local one: the same entry is on the 21st in Auckland.
  const auckland = ask(w, "What is the right tyres pressure for the van today", {
    session: sid(0xaaaa),
    extra: { TZ: "Pacific/Auckland" },
  });
  assert.equal(facts(says(auckland, "auckland")).date, "2026-10-21");
});

test("prompt: the pair must be together in one entry, not in one session or each in a session of its own", (t) => {
  const w = seed(t, [
    { entries: ["Check the tyres before the trip"], at: FIRST_AT },
    { entries: ["Read the pressure gauge twice"], at: LATEST_AT },
    // Both words, in two entries of one session.
    { entries: ["Wrote down the tyres", "Wrote down the pressure"], at: "2026-10-15T09:00:00.000Z" },
    // A pair that is together, so that the index and the hook are known to work here.
    { entries: ["Moved the kettle shelf"], at: "2026-10-16T09:00:00.000Z" },
    { entries: ["Moved the kettle shelf again"], at: "2026-10-17T09:00:00.000Z" },
  ]);
  silent(ask(w, "What is the right tyres pressure for the van today"), "split between entries and sessions");
  assert.deepEqual(facts(says(ask(w, "Where is the kettle shelf today"), "control")).words.sort(), ["kettle", "shelf"]);
});

test("prompt: the hook's own session is not an earlier session", (t) => {
  const own: Spec = { id: OWN, entries: ["Tyres pressure noted at dawn"], at: FIRST_AT };
  // Only the session itself holds the pair.
  const alone = seed(t, [own]);
  silent(ask(alone, "What is the right tyres pressure for the van today"), "only itself");
  // It and one other do: the count is 1 for it, and 2 for a session that is not in the history.
  const both = seed(t, [own, { entries: ["Tyres pressure written down at dusk"], at: LATEST_AT }]);
  const f = facts(says(ask(both, "What is the right tyres pressure for the van today"), "itself and another"));
  assert.equal(f.count, 1);
  assert.equal(f.date, "2026-10-20");
  assert.equal(
    facts(says(ask(both, "What is the right tyres pressure for the van today", { session: sid(0xbbbb) }), "a third"))
      .count,
    2,
  );
});

test("prompt: a word in more than a twentieth of the sessions (and more than three) is not rare", (t) => {
  const garage = (i: number): Spec => ({
    entries: [`Garage ladder shelf note ${i}${i < 2 ? " valve" : ""}`],
    at: new Date(Date.UTC(2026, 9, 1, 8, i)).toISOString(),
  });
  // Thirty sessions hold "garage", "ladder" and "shelf"; two of them also "valve"; two others hold "tyres pressure".
  const w = seed(
    t,
    [...TYRES, ...Array.from({ length: 30 }, (_, i) => garage(i))].map((s, i) => ({ ...s, id: sid(i + 1) })),
    40,
  );
  silent(ask(w, "garage ladder shelf keys"), "only common words are shared");
  silent(ask(w, "garage ladder keys"), "two common words");
  // One rare word and one common word that an entry holds together: not a pair.
  silent(ask(w, "valve garage keys"), "one rare, one common");
  // Two rare words among common ones: the line names the rare two.
  const f = facts(says(ask(w, "garage ladder tyres pressure"), "two rare among common"));
  assert.deepEqual([...f.words].sort(), ["pressure", "tyres"]);
  assert.equal(f.count, 2);
});

test("prompt: one rare anchor admits a co-word in up to a fifth of the main sessions", (t) => {
  const history = (held: number) =>
    seed(
      t,
      [
        { entries: ["nana-ios UTF-8"], at: FIRST_AT },
        ...Array.from({ length: held - 1 }, () => ({ entries: ["UTF-8"], at: FIRST_AT })),
      ],
      20 - held,
    );
  const prompt = "请问 target:nana-ios 的 UTF-8 怎么样？";
  assert.deepEqual(facts(says(ask(history(4), prompt), "at 20%")).words, ["nana-ios", "UTF-8"]);
  silent(ask(history(5), prompt), "above 20%");
  const small = seed(
    t,
    [
      { entries: ["8-1 IFRS-15 footnote"], at: FIRST_AT },
      { entries: ["IFRS-15"], at: FIRST_AT },
    ],
    0,
  );
  assert.deepEqual(
    facts(
      says(ask(small, "请问 8-1，IFRS-15 footnote 怎么样？"), "prefer the identifier within the small corpus floor"),
    ).words,
    ["8-1", "IFRS-15"],
  );
});

test("prompt: conversational Chinese is silent and mixed audit prompts use real words", (t) => {
  const chat = "今天东京天气怎么样，晚上吃什么好呢？";
  const w = seed(t, [
    { entries: [chat, "How is the weather in Tokyo this evening?"], at: FIRST_AT },
    { entries: ["ISA rebuttal 舞弊 审计 收入"], at: LATEST_AT },
  ]);
  silent(ask(w, chat), "even an exact chat match is not a pointer");
  silent(ask(w, "How is the weather in Tokyo this evening?"), "English chat");
  const prompt = "ISA 240对收入确认舞弊风险假定的rebuttal需要记录什么审计证据？";
  const { queries } = facts(says(ask(w, prompt), "audit prompt"));
  assert.deepEqual(new Set(queries[0]?.split(" ")), new Set(["ISA", "rebuttal", "舞弊", "审计", "收入"]));
});

test("prompt: the bound is a twentieth of the main sessions: five of a hundred qualify, six do not", (t) => {
  const pair = (n: number): Spec[] =>
    Array.from({ length: n }, (_, i) => ({
      entries: ["Tyres pressure reading"],
      at: new Date(Date.UTC(2026, 9, 1 + i, 8, 0)).toISOString(),
    }));
  const five = seed(t, pair(5), 95);
  assert.equal(facts(says(ask(five, "What is the right tyres pressure for the van today"), "5 of 100")).count, 5);
  const six = seed(t, pair(6), 94);
  silent(ask(six, "What is the right tyres pressure for the van today"), "6 of 100");
});

test("prompt: a prompt that begins with / or has fewer than three candidates gets nothing", (t) => {
  const w = seed(t, TYRES);
  says(ask(w, "review tyres pressure notes", { session: sid(0xc001) }), "control");
  silent(ask(w, "/review tyres pressure notes"), "a slash command");
  silent(ask(w, "tyres pressure"), "two words");
  silent(ask(w, "  tyres pressure  "), "two words and spaces");
  says(ask(w, "tyres pressure check", { session: sid(0xc002) }), "three words");
});

test("prompt: only the first 400 bytes count; a cut falls between characters", (t) => {
  const w = seed(t, TYRES);
  const pad = "keys wallet coat ";
  assert.ok(pad.repeat(24).length > 400);
  silent(ask(w, `${pad.repeat(24)}tyres pressure`), "the pair after 400 bytes");
  says(ask(w, `${pad.repeat(21)}tyres pressure`, { session: sid(0xd001) }), "the pair ends before byte 400");
  says(ask(w, `tyres pressure ${pad.repeat(24)}`, { session: sid(0xd002) }), "the pair first, a long prompt");
  // Characters of several bytes around the cut: still a line, never an error.
  const multi = ask(w, `tyres pressure ${"é".repeat(150)} ${"漢".repeat(150)}`, { session: sid(0xd003) });
  says(multi, "multibyte text past the cut");
  assert.equal(multi.stderr, "");
});

test("prompt: words of one or two letters are not candidates", (t) => {
  const w = seed(
    t,
    [
      { entries: ["Fit the gasket xy qq again"], at: FIRST_AT },
      { entries: ["Fit the gasket xy qq once more"], at: LATEST_AT },
      { entries: ["Fit the washer xyz qqq again"], at: FIRST_AT },
      { entries: ["Fit the washer xyz qqq once more"], at: LATEST_AT },
    ],
    70,
  );
  silent(ask(w, "gasket xy qq"), "one word of three letters or more");
  const f = facts(says(ask(w, "washer xyz qqq"), "the same with three letters"));
  assert.equal(f.count, 2);
  assert.ok(f.words.includes("washer"));
});

test("prompt: a CJK run contributes its words, with or without spaces", (t) => {
  const w = seed(t, [
    { entries: ["同步协议 v2，防重放"], at: FIRST_AT },
    { entries: ["复查 同步协议 与防重放 的流程"], at: LATEST_AT },
  ]);
  for (const [prompt, what] of [
    ["检查 同步协议 防重放", "runs separated by spaces"],
    ["请检查同步协议防重放设计", "one block without spaces"],
  ] as const) {
    const f = facts(says(ask(w, prompt, { session: sid(prompt.length) }), what));
    assert.equal(f.count, 2, what);
    // The dictionary tags 同步 an adverb, and adverbs name no topic, so the pair is the run's two other words.
    assert.deepEqual(f.words, ["协议", "防重"], what);
    assert.deepEqual(f.queries, ["协议 防重"], what);
    assert.equal(f.date, "2026-10-20", what);
  }
});

test("prompt: the call searches with the pair and then the prompt's other rare words, which the pair alone would miss", (t) => {
  // As in a measured run: one distractor holds the pair; the session with the decision holds the prompt's other rare
  // words, each of them in two sessions, so the pair is the rarest and the line's, and a search for it alone finds
  // only the distractor.
  const w = seed(t, [
    { entries: ["CSV export: segment temperature log"], at: "2026-10-21T08:00:00.000Z" },
    { entries: ["Kiln firing: hold the glaze at cone 6"], at: FIRST_AT },
    { entries: ["Kiln, firing schedule"], at: FIRST_AT },
    { entries: ["Cone packs for the glaze tests"], at: FIRST_AT },
  ]);
  const line = says(ask(w, "Which segment temperature and cone should the glaze firing in the kiln use"), "pair first");
  assert.equal(
    line,
    'agent-whisker has 1 earlier session that contains "segment" and "temperature" together (latest match: 2026-10-21). Search: mcp__agent-whisker__session_search {"query":"segment temperature cone firing glaze kiln"}',
  );
  // Two sessions holding the pair, and the other words in three each, so that the pair is still the rarest: the plural.
  const two = seed(t, [
    { entries: ["CSV export: segment temperature log"], at: FIRST_AT },
    { entries: ["segment temperature again"], at: "2026-10-21T08:00:00.000Z" },
    { entries: ["Kiln firing: hold the glaze at cone 6"], at: FIRST_AT },
    { entries: ["Kiln, firing schedule"], at: FIRST_AT },
    { entries: ["Kiln firing again"], at: FIRST_AT },
    { entries: ["Cone packs for the glaze tests"], at: FIRST_AT },
    { entries: ["Cone, glaze"], at: FIRST_AT },
  ]);
  assert.match(
    says(ask(two, "Which segment temperature and cone should the glaze firing in the kiln use"), "plural"),
    /^agent-whisker has 2 earlier sessions that contain "segment" and "temperature" together \(latest match: .*\)\. Search: \S+ \{"query":"segment temperature cone firing glaze kiln"\}$/,
  );
});

test("prompt: the call's query holds at most eight words, the pair and the rarest of the others; a common word is not one", (t) => {
  const rare = ["amberlode", "basaltine", "corvidae", "dunlinmoor", "eskerfold", "fjordwick", "grebeholm", "hazelrune"];
  // The pair, held together once; eight other rare words, each in two sessions alone; a word every session holds.
  const w = seed(t, [
    { entries: ["quillet zephyrine noted"], at: LATEST_AT },
    ...rare.flatMap((word, i): Spec[] => [
      { entries: [`Planted ${word} here`], at: new Date(Date.UTC(2026, 9, 1, 8, i)).toISOString() },
      { entries: [`Planted ${word} again`], at: new Date(Date.UTC(2026, 9, 2, 8, i)).toISOString() },
    ]),
  ]);
  const f = facts(says(ask(w, `quillet zephyrine greenhouse ${rare.join(" ")}`), "ten rare words"));
  assert.deepEqual(f.words, ["quillet", "zephyrine"]);
  assert.deepEqual(f.queries, [["quillet", "zephyrine", ...rare.slice(0, 6)].join(" ")]);
  // Only the pair is rare: the line as it was, with the pair alone.
  assert.match(
    says(ask(w, "quillet zephyrine greenhouse", { session: sid(0x8001) }), "the pair alone"),
    /Search: mcp__agent-whisker__session_search \{"query":"quillet zephyrine"\}$/,
  );
});

test("prompt: a Chinese prompt without spaces needs two content words, not two slices of one compound", (t) => {
  const w = seed(t, [
    { entries: ["前轮轮胎的气压是 2.4 bar"], at: FIRST_AT },
    { entries: ["后轮轮胎，气压 2.6 bar"], at: LATEST_AT },
  ]);
  silent(ask(w, "轮胎气压应该打多少"), "one compound and conversational filler");
  const f = facts(says(ask(w, "检查轮胎的气压应该打多少"), "two content words"));
  assert.deepEqual([f.count, f.words, f.queries], [2, ["轮胎", "气压"], ["轮胎 气压"]]);
  assert.equal(
    says(ask(w, "检查轮胎的气压应该打多少", { session: sid(0x5001) }), "again"),
    'agent-whisker has 2 earlier sessions that contain "轮胎" and "气压" together (latest match: 2026-10-20). Search: mcp__agent-whisker__session_search {"query":"轮胎 气压"}',
  );
  silent(ask(w, "轮胎", { session: sid(0x5002) }), "one word");
  silent(ask(w, "轮胎 气压", { session: sid(0x5003) }), "two words");
});

test("prompt: technical identifiers in a mixed-script block are preferred over ordinary words", (t) => {
  const w = seed(t, [
    { entries: ["Raised the session_grep limit to 50"], at: FIRST_AT },
    { entries: ["session_grep: the limit is checked"], at: LATEST_AT },
  ]);
  const f = facts(says(ask(w, "把session_grep的limit改成50"), "a mixed block"));
  assert.deepEqual([f.count, f.words, f.queries], [2, ["session_grep", "limit"], ["session_grep limit"]]);
  // The words of fewer than three characters ("50") and the single CJK characters (把, 的) are no candidates.
  silent(ask(w, "把session_grep的limit", { session: sid(0x5101) }), "two candidates");
});

test("prompt: a compound alone cannot supply both words of a pointer", (t) => {
  const w = seed(t, [
    { entries: ["气压表 换了"], at: FIRST_AT },
    { entries: ["新的气压表"], at: LATEST_AT },
  ]);
  silent(ask(w, "请问气压表读数"), "only the compound is held");
  const apart = seed(t, [{ entries: ["读数和气压表都记下"], at: LATEST_AT }]);
  assert.deepEqual(facts(says(ask(apart, "请问气压表读数"), "two distinct words")).words, ["气压表", "读数"]);
});

test("prompt: the 24-candidate budget favors identifiers and keeps equally specific CJK words in prompt order", (t) => {
  const only =
    "审计 收入 税款 租赁 服务 证据 报告 费用 交易 资本 权益 现金 余额 成本 存货 利润 收益 采购 应付 银行 贷款 合同 业务 风险 资产";
  const mixed = `${Array.from({ length: 12 }, (_, i) => `unheld-${i}`).join(" ")} ${only}`;
  assert.ok(Buffer.byteLength(mixed) <= 400);
  const held = (word: string) => seed(t, [{ entries: [`审计 和 ${word}`], at: FIRST_AT }], 40);
  assert.deepEqual(facts(says(ask(held("风险"), only), "word 24")).words, ["审计", "风险"]);
  silent(ask(held("资产"), only), "word 25");
  assert.deepEqual(facts(says(ask(held("现金"), mixed), "word 12 after 12 identifiers")).words, ["审计", "现金"]);
  silent(ask(held("余额"), mixed), "word 13 after 12 identifiers");
});

test("prompt: the count is of main sessions, as the call searches them; subagent sessions never count", (t) => {
  const main = sid(0x6001);
  const w = seed(t, [
    { id: main, entries: ["Notes on the van"], at: FIRST_AT },
    { id: sid(0x6002), parent: main, entries: ["Tyres pressure checked by the helper"], at: FIRST_AT },
  ]);
  silent(ask(w, "What is the right tyres pressure for the van today"), "held only by a subagent");
  const both = sid(0x6101);
  const v = seed(t, [
    { id: both, entries: ["Tyres pressure noted at dawn"], at: LATEST_AT },
    { id: sid(0x6102), parent: both, entries: ["Tyres pressure checked by the helper"], at: LATEST_AT },
  ]);
  const f = facts(
    says(ask(v, "What is the right tyres pressure for the van today"), "a main session and its subagent"),
  );
  assert.deepEqual([f.count, f.date], [1, "2026-10-20"]);
  // The hook's own session's subagent is not an earlier session either.
  const own = seed(t, [{ id: sid(0x6201), parent: OWN, entries: ["Tyres pressure checked"], at: FIRST_AT }]);
  silent(ask(own, "What is the right tyres pressure for the van today"), "the session's own subagent");
});

test("prompt: every other-script word up to 24 is counted, short specific words among long generic ones too", (t) => {
  // A measured prompt: with twelve words counted, glaze, kiln and cone (four letters or five) were never counted.
  const prompt =
    "Write the cone 6 glaze firing section of the new studio handout: every segment with its rate and target temperature, how long the kiln holds at peak, and how it cools. Use the concrete values.";
  const w = seed(t, [
    { entries: ["Kiln glaze schedule"], at: LATEST_AT },
    { entries: ["Cone chart"], at: FIRST_AT },
  ]);
  const f = facts(says(ask(w, prompt), "the short words counted"));
  assert.deepEqual([f.count, f.words, f.queries], [1, ["glaze", "kiln"], ["glaze kiln cone"]]);
});

/** Thirty distinct words: six short ones first in the prompt, then twenty-four longer ones. */
const SHORTS = Array.from({ length: 6 }, (_, i) => `wsh${String.fromCharCode(97 + i)}`);
const LONGS = Array.from({ length: 24 }, (_, i) => `wordlong${String.fromCharCode(97 + i)}`);

test("prompt: of thirty distinct words, the 24 longest are counted and the others are not", (t) => {
  const prompt = [...SHORTS, ...LONGS].join(" ");
  assert.ok(Buffer.byteLength(prompt) <= 400);
  // Two short words held together: not counted, so no line, though they come first in the prompt.
  silent(ask(seed(t, [{ entries: [`${SHORTS[0]} ${SHORTS[1]}`], at: FIRST_AT }], 40), prompt), "two short words");
  // The longest first and last, held together: both counted.
  const f = facts(says(ask(seed(t, [{ entries: [`${LONGS[0]} ${LONGS[23]}`], at: FIRST_AT }], 40), prompt), "long"));
  assert.deepEqual([f.words, f.queries], [[LONGS[0], LONGS[23]], [`${LONGS[0]} ${LONGS[23]}`]]);
});

/** Six words that each two sessions hold, of which only the last two in order are held together. */
const SLOW = ["alderwood", "bramblecot", "cinderfell", "duskmeadow", "emberglen", "fernhollow"];

test("prompt: the budget is AGENT_WHISKER_PROMPT_POINTER's whole number from 50 to 5000, else 1000; off says nothing", (t) => {
  assert.equal(promptBudget(undefined), 1000);
  for (const [value, budget] of [
    ["50", 50],
    ["5000", 5000],
    [" 1200 ", 1200],
    ["49", 1000],
    ["5001", 1000],
    ["abc", 1000],
    ["", 1000],
    ["12.5", 1000],
    ["-60", 1000],
  ] as const) {
    assert.equal(promptBudget(value), budget, JSON.stringify(value));
  }
  for (const off of ["off", " OFF ", "Off"]) assert.equal(promptBudget(off), null, off);
  // Every word rare and the only pair held together the last of 15: 21 counts in three calls, after the CLI has
  // loaded (about 100 ms from the process's start on the machine this was written on), so past 50 ms on any machine,
  // and well within 5000 ms on a loaded one.
  const solo = SLOW.slice(0, 4).flatMap((word, i): Spec[] => [
    { entries: [`Planted ${word} here`], at: new Date(Date.UTC(2026, 9, 1, 8, i)).toISOString() },
    { entries: [`Planted ${word} again`], at: new Date(Date.UTC(2026, 9, 2, 8, i)).toISOString() },
  ]);
  const last: Spec[] = [
    { entries: ["Planted emberglen alone"], at: FIRST_AT },
    { entries: ["Planted fernhollow alone"], at: FIRST_AT },
    { entries: ["Planted emberglen and fernhollow together"], at: LATEST_AT },
  ];
  const w = seed(t, [...solo, ...last], 40);
  const prompt = SLOW.join(" ");
  const f = facts(says(ask(w, prompt), "5000 ms"));
  assert.deepEqual([f.count, f.words], [1, ["emberglen", "fernhollow"]]);
  silent(ask(w, prompt, { session: sid(0x7001), extra: { AGENT_WHISKER_PROMPT_POINTER: "50" } }), "50 ms");
  silent(ask(w, prompt, { session: sid(0x7002), extra: { AGENT_WHISKER_PROMPT_POINTER: " Off " } }), "off");
});

test("prompt: the same history and prompt give the same line on three runs with fresh state", (t) => {
  const w = seed(t, [...TYRES, { entries: ["Tyres pressure and valve checks"], at: "2026-10-03T09:00:00.000Z" }]);
  const lines: string[] = [];
  for (let i = 0; i < 3; i++) {
    rmSync(join(w.store, "run", "hook"), { recursive: true, force: true });
    lines.push(says(ask(w, "Is the tyres pressure of the van fine given the valve"), `run ${i}`));
  }
  assert.equal(lines[1], lines[0]);
  assert.equal(lines[2], lines[0]);
});

/** Four distinct rare pairs, each in two sessions, and the prompt that names each. */
const PAIRS: [string, string][] = [
  ["tyres", "pressure"],
  ["brakes", "fluid"],
  ["valve", "gasket"],
  ["filter", "bracket"],
];
const pairsHistory = (): Spec[] =>
  PAIRS.flatMap(([a, b], i): Spec[] => [
    { entries: [`${a} ${b} first record. ${MARKER}`], at: `2026-10-0${i + 1}T09:00:00.000Z` },
    { entries: [`${a} ${b} second record. ${MARKER}`], at: `2026-10-1${i + 1}T09:00:00.000Z` },
  ]);
const pairPrompt = (i: number): string => `Please check ${(PAIRS[i] as [string, string]).join(" and ")} for the van`;

test("prompt: one line a pair in a session, three lines in a session, a fresh start for another; the state holds no record text", (t) => {
  const w = seed(t, pairsHistory());
  const dir = join(w.store, "run", "hook");
  assert.equal(existsSync(dir), false, "nothing before a line");
  const named = (run: HookRun, what: string) => facts(says(run, what)).words.sort().join(" ");
  assert.equal(named(ask(w, pairPrompt(0)), "pair 1"), "pressure tyres");
  assert.ok(existsSync(dir) && readdirSync(dir).length >= 1, "a state file appears under run/hook/");
  silent(ask(w, pairPrompt(0)), "pair 1 again");
  silent(ask(w, `Again: ${pairPrompt(0)}`), "pair 1 again, other words around it");
  assert.equal(named(ask(w, pairPrompt(1)), "pair 2"), "brakes fluid");
  assert.equal(named(ask(w, pairPrompt(2)), "pair 3"), "gasket valve");
  silent(ask(w, pairPrompt(3)), "a fourth distinct pair");
  silent(ask(w, pairPrompt(3)), "a fourth distinct pair, again");
  // The files hold the user's own words and no text of any entry.
  const text = readdirSync(dir, { recursive: true, encoding: "utf8" })
    .map((name) => join(dir, name))
    .filter((file) => statSync(file).isFile())
    .map((file) => readFileSync(file, "utf8"))
    .join("\n");
  assert.ok(text.includes("tyres") && text.includes("pressure"), "the first pair is kept");
  for (const word of MARKER.split(" ")) assert.ok(!text.includes(word), `no entry text in the state: ${word}`);
  assert.ok(!text.includes("record"), "no entry text in the state");
  // Another session starts fresh: the same pair and the fourth pair each get their line.
  const before = readdirSync(dir).length;
  assert.equal(named(ask(w, pairPrompt(0), { session: sid(0xe001) }), "other session, pair 1"), "pressure tyres");
  assert.equal(named(ask(w, pairPrompt(3), { session: sid(0xe001) }), "other session, pair 4"), "bracket filter");
  assert.ok(readdirSync(dir).length > before, "a file for the other session");
});

test("prompt: after a session's three lines, one that points at earlier work still gets a line, three more in all", (t) => {
  const more: [string, string][] = [
    ["lantern", "cobalt"],
    ["harbor", "ferry"],
    ["quartz", "chisel"],
    ["walnut", "varnish"],
  ];
  const w = seed(t, [
    ...pairsHistory(),
    ...more.map(([a, b], i): Spec => ({ entries: [`${a} ${b} record`], at: `2026-10-2${i}T09:00:00.000Z` })),
  ]);
  for (const i of [0, 1, 2]) says(ask(w, pairPrompt(i)), `ordinary ${i}`);
  silent(ask(w, "Please check lantern and cobalt for the van"), "ordinary, spent");
  silent(ask(w, "合并之前先检查 lantern cobalt gasket"), "before a coming step");
  says(ask(w, "Fix the lantern cobalt thing from last time"), "last time");
  says(ask(w, "上次那个 harbor ferry 的问题怎么修的"), "上次");
  says(ask(w, "我们之前说的 quartz chisel 方案呢"), "我们之前");
  silent(ask(w, "Same as last time for walnut varnish please"), "a fourth of these");
});

test("prompt: nothing from a record reaches the line; it holds the two words, digits, a date and the call", (t) => {
  const w = seed(t, TYRES);
  const line = says(
    ask(w, "Please check the tyres pressure for the van, and mention the garage"),
    "marker in the entries",
  );
  for (const word of MARKER.split(" ")) assert.ok(!line.includes(word), word);
  for (const word of [
    "dawn",
    "dusk",
    "Kettle",
    "shelf",
    "written",
    "noted",
    "garage",
    "Please",
    "mention",
    "van",
    "check",
  ]) {
    assert.ok(!line.includes(word), `the line holds only the two words: ${word}`);
  }
  assert.ok(Buffer.byteLength(line) < 300, line);
  facts(line);
});

/** The version of a database file's own header, set to v when given. */
function userVersion(file: string, set?: number): number {
  const db = new DatabaseSync(file);
  try {
    const was = Number(db.prepare("PRAGMA user_version").get()?.user_version);
    if (set !== undefined) db.exec(`PRAGMA user_version = ${set}`);
    return was;
  } finally {
    db.close();
  }
}

test("prompt: nothing and exit 0 without an index, with a newer one, with the agent off, a store that does not open", (t) => {
  const prompt = "What is the right tyres pressure for the van today";
  // The session index was never built.
  const unsynced = seed(t, TYRES, 70, { index: false });
  silent(ask(unsynced, prompt), "no session index");
  sync(unsynced);
  says(ask(unsynced, prompt, { session: sid(0xf001) }), "control: the index is built");

  // A newer derived session index, then newer retained sessions, then a newer journal.
  const index = join(unsynced.store, "derived", "sessions.db");
  const was = userVersion(index, 99);
  silent(ask(unsynced, prompt, { session: sid(0xf002) }), "a newer session index");
  userVersion(index, was);
  says(ask(unsynced, prompt, { session: sid(0xf003) }), "control: the index is back");
  const truth = join(unsynced.store, "truth", "sessions.db");
  const truthWas = userVersion(truth, 99);
  silent(ask(unsynced, prompt, { session: sid(0xf004) }), "newer retained sessions");
  userVersion(truth, truthWas);
  const journal = join(unsynced.store, "truth", "journal.db");
  const journalWas = userVersion(journal, 99);
  silent(ask(unsynced, prompt, { session: sid(0xf005) }), "a newer journal");
  userVersion(journal, journalWas);
  says(ask(unsynced, prompt, { session: sid(0xf006) }), "control: the store is back");

  // The agent program is off.
  silent(ask(unsynced, prompt, { session: sid(0xf007), extra: { AGENT_WHISKER_AGENTS: "codex" } }), "claude off");

  // A data directory that is not initialised, or does not exist.
  silent(ask(unsynced, prompt, { home: join(unsynced.root, "no-store") }), "no data directory");
  silent(ask(unsynced, prompt, { home: dirAt(unsynced.root, "empty-store") }), "an empty data directory");
  assert.equal(existsSync(join(unsynced.root, "no-store")), false);
});

test("prompt: input a hook cannot use gets nothing and exit 0, the same input with a prompt a line", (t) => {
  const w = seed(t, TYRES);
  const good = "What is the right tyres pressure for the van today";
  const base = { session_id: OWN, cwd: join(w.work, "garage"), hook_event_name: "UserPromptSubmit" };
  says(hook(w, JSON.stringify({ ...base, prompt: good }), { extra: LARGE }), "control");
  const bad: [string, string][] = [
    ["empty input", ""],
    ["not JSON", "not json"],
    ["an array", "[]"],
    ["null", "null"],
    ["an empty object", "{}"],
    ["no prompt", JSON.stringify(base)],
    ["prompt null", JSON.stringify({ ...base, prompt: null })],
    ["prompt a number", JSON.stringify({ ...base, prompt: 42 })],
    ["prompt an array", JSON.stringify({ ...base, prompt: [good] })],
    ["prompt an object", JSON.stringify({ ...base, prompt: { text: good } })],
    ["prompt empty", JSON.stringify({ ...base, prompt: "" })],
  ];
  for (const [what, input] of bad) silent(hook(w, input), what);
});

/** hooks.json's handlers at UserPromptSubmit, each with its shell line. */
function promptHandlers(): string[] {
  const file = JSON.parse(
    readFileSync(join(import.meta.dirname, "..", "..", "packages", "claude-plugin", "hooks", "hooks.json"), "utf8"),
  ) as { hooks: Record<string, { hooks: { type: string; command: string }[] }[]> };
  return (file.hooks.UserPromptSubmit ?? []).flatMap((group) => group.hooks.map((h) => h.command));
}

test("plugin: UserPromptSubmit runs the hook command beside the task state's; off starts nothing, unset starts it", {
  skip: process.platform === "win32" && "runs a /bin/sh launcher with POSIX PATH",
}, (t) => {
  const lines = promptHandlers();
  assert.ok(
    lines.some((line) => /taskstate hook prompt/.test(line)),
    "the task state's handler is still there",
  );
  const ours = lines.filter((line) => /\bagent-whisker hook claude\b/.test(line));
  assert.equal(ours.length, 1, "one handler runs agent-whisker hook claude at UserPromptSubmit");
  const command = ours[0] as string;

  const root = realpathSync(dirAt(world(t).root, "plugin"));
  const bin = dirAt(root, "bin");
  const marker = join(root, "started");
  // A launcher that records that it was started, and with which words; it answers nothing.
  writeFileSync(join(bin, "agent-whisker"), `#!/bin/sh\necho "$*" >> '${marker}'\nexit 0\n`, { mode: 0o755 });
  const run = (path: string, flag: string | undefined): { status: number | null; stdout: string } => {
    rmSync(marker, { force: true });
    const env: Record<string, string> = {
      PATH: path,
      HOME: root,
      CLAUDE_PLUGIN_ROOT: join(import.meta.dirname, "..", "..", "packages", "claude-plugin"),
    };
    if (flag !== undefined) env.AGENT_WHISKER_PROMPT_POINTER = flag;
    const r = spawnSync("/bin/sh", ["-c", command], {
      input: JSON.stringify({ session_id: OWN, hook_event_name: "UserPromptSubmit", prompt: "tyres pressure check" }),
      encoding: "utf8",
      timeout: 30_000,
      killSignal: "SIGKILL",
      env,
    });
    assert.equal(r.signal, null);
    return { status: r.status, stdout: r.stdout };
  };
  const withLauncher = `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`;
  for (const flag of ["off", " OFF "]) {
    const r = run(withLauncher, flag);
    assert.deepEqual([r.status, r.stdout, existsSync(marker)], [0, "", false], `flag ${JSON.stringify(flag)}`);
  }
  const on = run(withLauncher, undefined);
  assert.deepEqual([on.status, existsSync(marker)], [0, true], "unset starts the launcher");
  assert.deepEqual([run(withLauncher, "5000").status, existsSync(marker)], [0, true], "a budget starts it");
  assert.match(readFileSync(marker, "utf8"), /^hook claude$/m);
  // No launcher on the PATH: exit 0, nothing on standard output.
  const missing = run(`${dirname(process.execPath)}:/usr/bin:/bin`, undefined);
  assert.deepEqual([missing.status, missing.stdout, existsSync(marker)], [0, "", false], "no launcher");
});
