// What a search reveals about matching entries and sessions.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import { densestWord } from "../../packages/core/src/excerpt.ts";
import type { SessionHit, SessionRoots } from "../../packages/core/src/index.ts";
import { openStore, type Store } from "../../packages/core/src/store.ts";
import { newStore, tempDir } from "./store-helpers.ts";

type Said = readonly ["user" | "assistant", string] | readonly ["tool", string, string];

/**
 * A made-up Claude Code session: its native id, working directory, entries, optionally the title the user gave it (a
 * custom-title line after the entries) and one subagent's entries.
 */
type Made = { native: string; cwd?: string; title?: string; said: readonly Said[]; subagent?: readonly Said[] };

/** Claude Code lines for these entries, a minute apart on 2026-04-07; a tool entry is a tool_use with a command. */
function claudeLines(native: string, cwd: string, said: readonly Said[], extra: Record<string, unknown> = {}): string {
  return `${said
    .map((entry, i) => {
      const timestamp = new Date(Date.UTC(2026, 3, 7, 9, i)).toISOString();
      const base = { sessionId: native, cwd, timestamp, ...extra };
      if (entry[0] === "tool") {
        const content = [{ type: "tool_use", id: `toolu_${i}`, name: entry[1], input: { command: entry[2] } }];
        return JSON.stringify({ type: "assistant", ...base, message: { role: "assistant", content } });
      }
      const [role, text] = entry;
      const content = role === "user" ? text : [{ type: "text", text }];
      return JSON.stringify({ type: role, ...base, message: { role, content } });
    })
    .join("\n")}\n`;
}

/** A store holding these sessions under a temporary Claude Code root, synced. */
function storeOf(t: TestContext, sessions: readonly Made[]): Store {
  const root = tempDir(t);
  const roots: SessionRoots = {
    claude: join(root, "agents", "claude"),
    codex: join(root, "agents", "codex"),
    pi: join(root, "agents", "pi"),
    // An existing directory without an Antigravity install: present, holding no session.
    antigravity: root,
    // An existing directory without dsh sessions: present, holding none.
    dsh: root,
  };
  const write = (rel: string, content: string) => {
    const file = join(roots.claude, rel);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  };
  for (const { native, cwd = "/tmp/garden", title, said, subagent } of sessions) {
    const dir = cwd.replaceAll("/", "-");
    const named =
      title === undefined ? "" : `${JSON.stringify({ type: "custom-title", customTitle: title, sessionId: native })}\n`;
    write(join(dir, `${native}.jsonl`), claudeLines(native, cwd, said) + named);
    if (subagent !== undefined)
      write(
        join(dir, native, "subagents", "agent-a1b2c3.jsonl"),
        claudeLines(native, cwd, subagent, { agentId: "a1b2c3", isSidechain: true }),
      );
  }
  const store = openStore({ home: newStore(root), yieldCheck: false });
  t.after(() => store.close());
  store.syncSessions(roots);
  return store;
}

/** Native id number n. */
const native = (n: number) => `4d2a0c1e-0000-4000-8000-${String(n).padStart(12, "0")}`;

/** Words that hold no query word of these tests, to make an entry long. */
const FILLER = "The crates were stacked by the shed and counted twice before lunch. ";

/** The hits of a search with queries, in core's order. */
function hitsOf(store: Store, query: Parameters<Store["searchSessions"]>[0]): SessionHit[] {
  const found = store.searchSessions(query);
  assert.equal(found.mode, "hits");
  return found.mode === "hits" ? found.hits : [];
}

test("an entry that holds every word of a query ranks first, and a partial hit names the words it holds", (t) => {
  const store = storeOf(t, [
    { native: native(1), said: [["assistant", "Sensor 3 reads 4.1% high after the calibration."]] },
    {
      native: native(2),
      said: [["assistant", `${FILLER.repeat(12)}So quorum reads are rejected: they double the latency.`]],
    },
  ]);
  const hits = hitsOf(store, { queries: ["quorum reads"] });
  assert.deepEqual(
    hits.map((hit) => [hit.excerpt.includes("quorum") ? "complete" : "partial", hit.matched]),
    [
      ["complete", undefined],
      ["partial", ["reads"]],
    ],
  );
});

test("an entry that holds every word is found beyond the 50 candidates of the any-word match", (t) => {
  const short = (word: string, n: number): Made => ({
    native: native(n),
    said: Array.from({ length: 20 }, (_, i): Said => ["assistant", `${word} ${word} ${word} ${i}`]),
  });
  const store = storeOf(t, [
    ...[10, 11, 12].map((n) => short("export", n)),
    ...[13, 14, 15].map((n) => short("batch", n)),
    {
      native: native(16),
      said: [["assistant", `${FILLER.repeat(30)} the export ran in one batch. ${FILLER.repeat(30)}`]],
    },
  ]);
  const [first] = hitsOf(store, { queries: ["export batch"], limit: 3 });
  assert.equal(first?.matched, undefined);
  assert.ok(first?.excerpt.includes("the export ran in one batch"), String(first?.excerpt));
});

test("a Chinese compound prefers adjacent words without changing the matches or the partial fallback", (t) => {
  const together = "缓存数据库重启后需要重新校验索引和磁盘上的元数据。";
  const apart = "清理缓存，备份数据库。";
  const split = "缓 存 数 据 库";
  const store = storeOf(t, [
    { native: native(1), said: [["assistant", apart]] },
    { native: native(2), said: [["assistant", together]] },
    { native: native(3), said: [["assistant", "清理缓存"]] },
    { native: native(4), said: [["assistant", split]] },
  ]);
  const search = (q: string) => hitsOf(store, { queries: [q] });
  assert.deepEqual(
    search("缓存数据库").map((hit) => [hit.excerpt, hit.matched]),
    [
      [together, undefined],
      [apart, undefined],
      ["清理缓存", ["缓存"]],
    ],
  );
  assert.equal(store.countSessions({ queries: ["缓存数据库"] }).sessions, 2);
  assert.equal(search("缓存 数据库")[0]?.excerpt, apart);
  assert.deepEqual(new Set(search("“缓存数据库”").map((hit) => hit.excerpt)), new Set([together, split]));
});

test("a session full of intact compounds still makes room for other sessions and respects the query budget", (t) => {
  const queries = ["断线重连"];
  const store = storeOf(t, [
    { native: native(1), said: Array.from({ length: 210 }, (_, i): Said => ["assistant", `断线重连 ${i}`]) },
    { native: native(2), said: [["assistant", "网络断线，请尝试重连。"]] },
  ]);
  const hits = hitsOf(store, { queries });
  assert.deepEqual(
    hits.map((hit) => hit.nativeId),
    [native(1), native(1), native(1), native(2)],
  );
  const one = hitsOf(store, { queries, session: native(1), limit: 100 });
  assert.equal(new Set(one.map((hit) => hit.at)).size, 50);
});

test("an answer counts the hits a larger limit adds and those the cap of three per session left out", (t) => {
  const store = storeOf(t, [
    { native: native(20), said: Array.from({ length: 5 }, (_, i): Said => ["assistant", `pear pear ${i}`]) },
    ...[21, 22, 23].map((n): Made => ({ native: native(n), said: [["user", `a pear in the bowl, number ${n}`]] })),
  ]);
  const found = store.searchSessions({ queries: ["pear"], limit: 4 });
  assert.equal(found.mode, "hits");
  if (found.mode !== "hits") return;
  const top = found.hits[0]?.session ?? "";
  assert.deepEqual(
    [found.hits.filter((hit) => hit.session === top).length, found.more, found.capped],
    [3, 2, { [top]: 2 }],
  );
  // Nothing left out: no field.
  const all = store.searchSessions({ queries: ["bowl"] });
  assert.deepEqual([all.mode === "hits" && all.more, all.mode === "hits" && all.capped], [undefined, undefined]);
  const grouped = store.searchSessions({ queries: ["pear"], group: "session", limit: 1 });
  assert.equal(grouped.mode, "groups");
  if (grouped.mode === "groups") assert.deepEqual([grouped.more, grouped.capped], [3, { [top]: 2 }]);
});

test("a session's capped count is every entry of it the search read and does not show, whatever left it out", (t) => {
  // Five entries of each session hold plum; the first session's (plum twice, short) score above the second's. capped
  // counts what the limit left out of an answered session as well as what its cap of three did, so shown + capped is
  // what was read of it; more still counts the hits within the cap that a larger limit adds.
  const plums = (n: number, text: (i: number) => string): Made => ({
    native: native(n),
    said: Array.from({ length: 5 }, (_, i): Said => ["assistant", text(i)]),
  });
  const strong = plums(90, (i) => `plum plum ${i}`);
  const weak = plums(91, (i) => `a plum on the sill, number ${i}`);
  const counts = (found: ReturnType<Store["searchSessions"]>) => {
    if (found.mode === "sessions") return assert.fail("a search with queries");
    const shown = new Map<string, number>();
    const hits = found.mode === "hits" ? found.hits : found.groups.flatMap((group) => group.hits.map(() => group));
    for (const hit of hits) shown.set(hit.session, (shown.get(hit.session) ?? 0) + 1);
    return { shown: Object.fromEntries(shown), more: found.more, capped: found.capped };
  };

  const alone = storeOf(t, [strong]);
  const id = hitsOf(alone, { queries: ["plum"], limit: 1 })[0]?.session ?? "";
  assert.deepEqual(counts(alone.searchSessions({ queries: ["plum"], limit: 1 })), {
    shown: { [id]: 1 },
    more: 2,
    capped: { [id]: 4 },
  });
  // Kept to the session, nothing is capped and none is answered beside it: more counts what the limit left out.
  assert.deepEqual(counts(alone.searchSessions({ queries: ["plum"], session: id, limit: 1 })), {
    shown: { [id]: 1 },
    more: 4,
    capped: undefined,
  });

  const both = storeOf(t, [strong, weak]);
  const first = hitsOf(both, { queries: ["plum"], limit: 1 })[0]?.session ?? "";
  const second = hitsOf(both, { queries: ["sill"], limit: 1 })[0]?.session ?? "";
  assert.notEqual(first, second);
  assert.deepEqual(counts(both.searchSessions({ queries: ["plum"], limit: 4 })), {
    shown: { [first]: 3, [second]: 1 },
    more: 2,
    capped: { [first]: 2, [second]: 4 },
  });
  assert.deepEqual(counts(both.searchSessions({ queries: ["plum"], group: "session", limit: 1 })), {
    shown: { [first]: 3 },
    more: 3,
    capped: { [first]: 2 },
  });
});

test("an entry that two queries retrieve is fused with both ranks even where its session's room left it out", (t) => {
  // More than 50 entries hold each word, so each list keeps at most three of a session. In the first session three
  // entries hold alpha more often and three beta, so the entry holding both once is that session's fourth in each
  // list. With both lists' ranks it outranks every entry that one list retrieved.
  const fill = (word: string, n: number): Made => ({
    native: native(n),
    said: Array.from({ length: 3 }, (_, i): Said => ["user", `${word} ${FILLER} ${i}`]),
  });
  const store = storeOf(t, [
    {
      native: native(95),
      said: [
        ...[0, 1, 2].map((i): Said => ["assistant", `alpha alpha alpha ${i}`]),
        ...[0, 1, 2].map((i): Said => ["assistant", `beta beta beta ${i}`]),
        ["assistant", "alpha beta"],
      ],
    },
    ...Array.from({ length: 20 }, (_, i) => fill("alpha", 100 + i)),
    ...Array.from({ length: 20 }, (_, i) => fill("beta", 200 + i)),
  ]);
  const hits = hitsOf(store, { queries: ["alpha", "beta"] });
  assert.equal(hits[0]?.excerpt, "alpha beta", JSON.stringify(hits.map((hit) => hit.excerpt)));
  assert.equal(hits.filter((hit) => hit.session === hits[0]?.session).length, 3);
});

test("a long excerpt opens at the matched identifier or phrase, away from scattered distractors", (t) => {
  const text = `Partial risk under audit. ${FILLER.repeat(10)}See parse_http_response for the audit risk report.`;
  const store = storeOf(t, [{ native: native(33), said: [["assistant", text]] }]);
  for (const query of ["parseHTTPResponse", '"audit risk"', "“audit risk”"]) {
    const [hit] = hitsOf(store, { queries: [query] });
    assert.ok(hit?.excerpt.includes("parse_http_response for the audit risk report"), hit?.excerpt ?? "missing hit");
  }
  assert.deepEqual(densestWord("parse check then parseHTTPResponse", ["parse_http_response"], 5), {
    at: 17,
    length: 17,
  });
});

test("excerpts keep source offsets for fullwidth forms, ligatures, combining marks and astral symbols", (t) => {
  assert.deepEqual(densestWord("ﬂ中𝑎", ["中"], 20), { at: 1, length: 1 });
  assert.deepEqual(densestWord("🚲 ﬂower", ["flower"], 20), { at: 2, length: 5 });
  assert.deepEqual(densestWord("🚲 e\u0301 🚲", ["é"], 20), { at: 2, length: 2 });
  assert.deepEqual(densestWord("İ 🚲 ﬂow", ["flow"], 20), { at: 4, length: 3 });
  assert.deepEqual(densestWord("ab ab abc", ["ab abc"], 1), { at: 0, length: 2 });
  const text = `${"🚲 前缀 ".repeat(120)}ＦＵＬＬＷＩＤＴＨ ＮＯＴＥ`;
  const store = storeOf(t, [{ native: native(32), said: [["assistant", text]] }]);
  const [hit] = hitsOf(store, { queries: ['"fullwidth note"'] });
  assert.ok(hit?.excerpt.endsWith("ＦＵＬＬＷＩＤＴＨ ＮＯＴＥ"));
  assert.equal(hit?.excerpt.isWellFormed(), true);
});

test("an excerpt of a longer entry gives the entry's length and shows where the query's words are densest", (t) => {
  const long = `The leader asked for numbers. ${FILLER.repeat(10)}Our decision: leader reads win over quorum.`;
  const store = storeOf(t, [
    { native: native(30), said: [["assistant", long]] },
    { native: native(31), said: [["user", "Which reads does the leader serve?"]] },
  ]);
  const hits = hitsOf(store, { queries: ["leader reads decision"] });
  const longHit = hits.find((hit) => hit.chars !== undefined);
  assert.equal(longHit?.chars, [...long].length);
  assert.ok(longHit?.excerpt.includes("decision: leader reads win"), longHit?.excerpt);
  assert.equal(hits.find((hit) => hit !== longHit)?.chars, undefined);
});

test("a hit carries its session's first and last entry time and entry count, as a listing gives them", (t) => {
  const store = storeOf(t, [
    {
      native: native(40),
      said: [
        ["user", "Plant the garlic."],
        ["assistant", "The garlic is planted."],
        ["user", "Thanks."],
      ],
    },
  ]);
  const [hit] = hitsOf(store, { queries: ["garlic"] });
  const listed = store.searchSessions({});
  assert.equal(listed.mode, "sessions");
  const session = listed.mode === "sessions" ? listed.sessions[0] : undefined;
  assert.deepEqual([hit?.firstMs, hit?.lastMs, hit?.entries], [session?.firstMs, session?.lastMs, session?.entries]);
});

test("a search asked to counts the entries holding every word that its role and subagent filters left out", (t) => {
  const store = storeOf(t, [
    {
      native: native(50),
      said: [
        ["user", "Undo the last migration."],
        ["tool", "Bash", "git revert 9f3c2ab # the marmalade migration"],
      ],
      subagent: [["assistant", "The marmalade migration touched two tables."]],
    },
  ]);
  const found = store.searchSessions({
    queries: ["marmalade migration"],
    role: "dialogue",
    subagents: false,
    countOutside: true,
  });
  assert.equal(found.mode, "hits");
  if (found.mode === "hits") assert.deepEqual(found.outside, { otherRoles: 1, subagents: 1, both: 0 });
  // Not asked: no count.
  const plain = store.searchSessions({ queries: ["marmalade migration"], role: "dialogue", subagents: false });
  assert.equal(plain.mode === "hits" && plain.outside, undefined);
});

test("a title cut at its retained length ends with a mark, a shorter one does not", (t) => {
  const long = `Plan the orchard: ${"rows of pear and apple trees along the wall ".repeat(8)}`;
  const store = storeOf(t, [
    { native: native(60), said: [["user", long]] },
    { native: native(61), said: [["user", "Plan the orchard rows."]] },
  ]);
  const titles = hitsOf(store, { queries: ["orchard"] }).map((hit) => hit.title);
  assert.ok(titles.some((title) => title.endsWith("…") && Buffer.byteLength(title) <= 203));
  assert.ok(titles.includes("Plan the orchard rows."));
});

test("weak CJK coverage is reported for both Chinese and mixed-script queries", (t) => {
  const store = storeOf(t, [
    { native: native(70), said: [["assistant", "ISA 240：我们复制了文件，然后检查了日志。"]] },
  ]);
  const weak = store.searchSessions({ queries: ["复制延迟告警", "ISA 240 舞弊风险"] });
  assert.equal(weak.mode === "hits" && weak.hits.length, 1);
  assert.deepEqual(weak.mode === "hits" && weak.weakCjk, [0, 1]);
  const strong = store.searchSessions({ queries: ["复制了文件"] });
  assert.equal(strong.mode === "hits" && strong.weakCjk, undefined);
});

test("a session holding more complete entries than a query takes leaves room for another session that answers", (t) => {
  const store = storeOf(t, [
    { native: native(80), said: Array.from({ length: 60 }, (_, i): Said => ["assistant", `quorum lease ${i}`]) },
    { native: native(81), said: [["user", `${FILLER.repeat(3)}We renewed the quorum lease.`]] },
  ]);
  const found = store.searchSessions({ queries: ["quorum lease"] });
  assert.equal(found.mode, "hits");
  if (found.mode !== "hits") return;
  const big = found.hits[0]?.session ?? "";
  assert.deepEqual(
    [new Set(found.hits.map((hit) => hit.session)).size, found.hits.filter((hit) => hit.session === big).length],
    [2, 3],
  );
  // The cap left out the session's other 57 entries holding the words, which a search kept to it shows.
  assert.deepEqual([found.capped, found.more], [{ [big]: 57 }, undefined]);
  const one = store.searchSessions({ queries: ["quorum lease"], session: big, limit: 100 });
  assert.equal(one.mode === "hits" && one.hits.length, 50);
});

test("a hit labelled as holding every word of a query ranks with the hits that do", (t) => {
  // "lease" alone fills its 50 places with short entries of 20 sessions; the long entry holding it, and "quorum", is
  // retrieved only by the any-word list of "quorum vote", where short entries holding "vote" rank above it.
  const store = storeOf(t, [
    ...Array.from(
      { length: 20 },
      (_, n): Made => ({
        native: native(100 + n),
        said: Array.from({ length: 3 }, (_, i): Said => ["assistant", `lease lease ${i}`]),
      }),
    ),
    { native: native(130), said: [["user", "The quorum vote passed."]] },
    { native: native(131), said: Array.from({ length: 3 }, (_, i): Said => ["user", `vote vote ${i}`]) },
    { native: native(132), said: [["assistant", `${FILLER.repeat(20)}a quorum read renews the lease ${FILLER}`]] },
  ]);
  const hits = hitsOf(store, { queries: ["lease", "quorum vote"], limit: 100 });
  const long = hits.find((hit) => hit.excerpt.includes("renews the lease"));
  assert.equal(long?.matched, undefined);
  const lastComplete = hits.findLastIndex((hit) => hit.matched === undefined);
  const firstPartial = hits.findIndex((hit) => hit.matched !== undefined);
  assert.ok(firstPartial > lastComplete, JSON.stringify(hits.map((hit) => hit.matched ?? "complete")));
});

test("a session whose title holds every word of a query is found, and the answer says the title matched", (t) => {
  // The third session's title is its first prompt, which its entry holds: it is found by that entry or not at all.
  const store = storeOf(t, [
    { native: native(140), title: "Irrigation of the orchard", said: [["user", "Water the trees along the wall."]] },
    { native: native(141), title: "Irrigation pumps", said: [["user", "The irrigation pump hums."]] },
    { native: native(142), said: [["user", "Plant the beans."]] },
    { native: native(143), cwd: "/tmp/shed", title: "Irrigation schedule", said: [["user", "Water at dawn."]] },
  ]);
  const first = store.searchSessions({ queries: ["beans"], limit: 1, role: "assistant" });
  assert.deepEqual(first.mode === "hits" && [first.hits, first.titled, first.more], [[], undefined, undefined]);
  const found = store.searchSessions({ queries: ["irrigation"] });
  assert.equal(found.mode, "hits");
  if (found.mode !== "hits") return;
  // A session with a hit is shown by its hit, whatever its title holds.
  assert.deepEqual(
    found.hits.map((hit) => hit.title),
    ["Irrigation pumps"],
  );
  assert.deepEqual(found.titled?.map((session) => [session.title, session.titleMatch, session.entries]).sort(), [
    ["Irrigation of the orchard", true, 1],
    ["Irrigation schedule", true, 1],
  ]);
  // They take only the places the hits leave, the others counted in more, and none when the hits fill limit.
  const room = store.searchSessions({ queries: ["irrigation"], limit: 2 });
  assert.deepEqual(room.mode === "hits" && [room.hits.length, room.titled?.length, room.more], [1, 1, 1]);
  const full = store.searchSessions({ queries: ["irrigation"], limit: 1 });
  assert.deepEqual(full.mode === "hits" && [full.hits.length, full.titled, full.more], [1, undefined, undefined]);
  // A title holding only some of a query's words does not match; neither does one outside the filters.
  const partial = store.searchSessions({ queries: ["irrigation beans"] });
  assert.equal(partial.mode === "hits" && partial.titled, undefined);
  const elsewhere = store.searchSessions({ queries: ["orchard"], cwd: "/tmp/elsewhere" });
  assert.equal(elsewhere.mode === "hits" && elsewhere.titled, undefined);
  const grouped = store.searchSessions({ queries: ["orchard"], group: "session" });
  assert.deepEqual(grouped.mode === "groups" && [grouped.groups, grouped.titled?.map((session) => session.title)], [
    [],
    ["Irrigation of the orchard"],
  ]);
});

test("the outside counts include subagent sessions the search covers, and tool entries of subagent sessions", (t) => {
  const store = storeOf(t, [
    {
      native: native(150),
      said: [
        ["user", "Undo the last migration."],
        ["tool", "Bash", "git revert 9f3c2ab # the marmalade migration"],
      ],
      subagent: [
        ["assistant", "The marmalade migration touched two tables."],
        ["tool", "Bash", "psql -c 'select 1' # marmalade migration check"],
      ],
    },
  ]);
  const outside = (query: Parameters<Store["searchSessions"]>[0]) => {
    const found = store.searchSessions({ queries: ["marmalade migration"], countOutside: true, ...query });
    return found.mode === "hits" ? found.outside : undefined;
  };
  assert.deepEqual(outside({ role: "dialogue", subagents: false }), { otherRoles: 1, subagents: 1, both: 1 });
  assert.deepEqual(outside({ role: "dialogue", session: "a1b2c3" }), { otherRoles: 1, subagents: 0, both: 0 });
  assert.deepEqual(outside({ role: "dialogue", parent: native(150) }), { otherRoles: 1, subagents: 0, both: 0 });
  assert.deepEqual(outside({ role: "dialogue" }), { otherRoles: 2, subagents: 0, both: 0 });
});

test("a focused answer outranks scattered matches without losing the distant words", (t) => {
  const long = `orchard ${FILLER.repeat(100)} irrigation ${FILLER.repeat(100)} records`;
  const short = "The orchard irrigation runs at sunrise.";
  const store = storeOf(t, [
    { native: native(1), said: [["assistant", long]] },
    { native: native(2), said: [["assistant", short]] },
  ]);
  const hits = hitsOf(store, { queries: ["orchard irrigation records"] });
  assert.equal(hits[0]?.excerpt, short);
  assert.equal(hits[1]?.nativeId, native(1));
  assert.equal(hits[1]?.matched, undefined);
});
