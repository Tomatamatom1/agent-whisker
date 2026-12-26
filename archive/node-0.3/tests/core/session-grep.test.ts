// Contract tests for store.grepSessions: every entry of the
// retained sessions whose text a pattern matches, counted whole and listed within a bound, read from the retained copy
// (truth/sessions.db) and never from the session index. Written from the contract, before the code.
// Every session is made up: five sessions of three agent programs and one subagent session are written to temporary
// roots and synced into a temporary store; nothing leaves the temporary directory.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { agentsSetting, openStore, type SessionRoots, type Store } from "../../packages/core/src/index.ts";
import { type MadeUp, writeClaude, writeCodex, writePi } from "../helpers/session-writers.ts";
import { newStore, tempDir, throwsStoreError } from "./store-helpers.ts";

/** Fixed current time: 2026-05-01T00:00:00Z. */
const NOW = Date.UTC(2026, 4, 1);

const ORCHARD = "/made/up/orchard";
const GARDEN = "/made/up/garden";
const SHED = "/made/up/orchard/shed";

const OLD = "1a000000-0000-4000-8000-000000000001";
const NEW = "1a000000-0000-4000-8000-000000000002";
const GARDEN_ID = "2c0e2d3c-0000-4000-8000-000000000003";
const PI_ID = "3c0e2d3c-0000-4000-8000-000000000004";
const SUB_ID = "1a000000-0000-4000-8000-000000000005";

type Step = MadeUp["steps"][number];
const user = (time: string, text: string): Step => ({ time, say: "user", text });
const assistant = (time: string, text: string): Step => ({ time, say: "assistant", text });

/**
 * The made-up archive. "valve" (smart case: any case) is in 8 entries of 5 sessions; newest session first they are:
 * the subagent session (1), NEW (2), GARDEN (2), OLD (2), PI (1).
 */
const OLD_STEPS: Step[] = [
  user("2026-04-01T10:00:00.000Z", "Plan the valve schedule"),
  assistant(
    "2026-04-01T10:01:00.000Z",
    "We agreed the valve schedule is every third day.\nSecond line: nothing here.\nThe VALVE_SCHEDULE() helper reads the interval.",
  ),
  { time: "2026-04-01T10:02:00.000Z", tool: "Bash", input: { command: "grep -rn zq9needle ./src" } },
  user("2026-04-01T10:03:00.000Z", "thanks, nothing relevant"),
];
const NEW_STEPS: Step[] = [
  user("2026-04-10T10:00:00.000Z", "valve timer question"),
  assistant("2026-04-10T10:01:00.000Z", "Notes:\n  The   valve   timer  uses the interval\nzq9needle appears here"),
  user("2026-04-10T10:05:00.000Z", "no more"),
];
const SUB_STEPS: Step[] = [assistant("2026-04-10T11:00:00.000Z", "subagent saw valve pressure")];
const GARDEN_STEPS: Step[] = [
  user("2026-04-05T12:00:00.000Z", "water the Valve garden"),
  assistant("2026-04-05T12:01:00.000Z", "no valves here"),
];
const PI_STEPS: Step[] = [
  user("2026-03-20T09:00:00.000Z", "valve check at the shed"),
  assistant("2026-03-20T09:01:00.000Z", "first a\\Sb"),
  user("2026-03-20T09:02:00.000Z", "second A\\sb"),
];

type Made = { roots: SessionRoots; home: string; store: Store; open: (agents?: string) => Store };

/** A synced store holding the archive; open reopens the same data directory, with the agent programs named on. */
function archive(t: TestContext): Made {
  const root = tempDir(t);
  const roots: SessionRoots = {
    claude: join(root, "agents", "claude"),
    codex: join(root, "agents", "codex"),
    pi: join(root, "agents", "pi"),
    antigravity: join(root, "agents", "antigravity"),
    dsh: join(root, "agents", "dsh"),
  };
  for (const dir of Object.values(roots)) mkdirSync(dir, { recursive: true });
  const home = newStore(root);
  const open = (agents?: string): Store => {
    const setting = agents === undefined ? undefined : agentsSetting(agents);
    const handle = openStore({
      home,
      now: () => NOW,
      yieldCheck: false,
      ...(setting?.ok ? { agents: setting } : {}),
    });
    t.after(() => handle.close());
    return handle;
  };
  writeClaude(roots, { id: OLD, cwd: ORCHARD, steps: OLD_STEPS });
  writeClaude(roots, { id: NEW, cwd: ORCHARD, steps: NEW_STEPS });
  writeClaude(roots, { id: SUB_ID, cwd: ORCHARD, steps: SUB_STEPS }, { id: NEW, agent: "a1" });
  writeCodex(roots, { id: GARDEN_ID, cwd: GARDEN, steps: GARDEN_STEPS });
  writePi(roots, { id: PI_ID, cwd: SHED, steps: PI_STEPS });
  const store = open();
  store.syncSessions(roots);
  return { roots, home, store, open };
}

/** The stable id of the session that the source's own id names. */
function stable(store: Store, native: string): string {
  return store.readSession({ session: native, at: 0, before: 0, after: 0 }).session;
}

/** The stable ids of the five main-or-sub sessions, newest last entry first: sub, new, garden, old, pi. */
function order(store: Store): string[] {
  return [`agent-a1`, NEW, GARDEN_ID, OLD, PI_ID].map((native) => stable(store, native));
}

type Answer = ReturnType<Store["grepSessions"]>;

/** The matching entries of an answer as `<session>#<at>`, in the answer's order. */
function listed(answer: Answer): string[] {
  return answer.sessions.flatMap((s) => s.matches.map((m) => `${s.session}#${m.at}`));
}

/** Entries and sessions that searchSessions' listing counts for the same filters. */
function listing(store: Store, filters: Record<string, unknown>): { entries: number; sessions: number } {
  const found = store.searchSessions({ ...filters });
  assert.equal(found.mode, "sessions");
  const sessions = found.mode === "sessions" ? found.sessions : [];
  return { entries: sessions.reduce((sum, s) => sum + s.entries, 0), sessions: sessions.length };
}

/** `at` is the number readSession takes: reading there finds the matched text (whitespace as one space). */
function assertAtReads(store: Store, session: string, match: { at: number; role: string; text: string }): void {
  const read = store.readSession({ session, at: match.at, before: 0, after: 0 });
  const item = read.items.find((it) => it.at === match.at);
  assert.ok(item !== undefined, `readSession finds entry ${match.at} of ${session}`);
  assert.equal(item.role, match.role);
  const flat = item.text.replace(/\s+/gu, " ");
  const shown = match.text.replace(/^…/u, "").replace(/…$/u, "");
  assert.ok(flat.includes(shown), `entry ${match.at} of ${session} holds ${JSON.stringify(shown)}: ${flat}`);
}

const bytes = (text: string): number => Buffer.byteLength(text);

test("grepSessions answers every matching entry, newest session first, with the counts of all of them", (t) => {
  const { store } = archive(t);
  const [sub, fresh, garden, old, pi] = order(store);
  const answer = store.grepSessions({ pattern: "valve" });
  assert.deepEqual(
    answer.sessions.map((s) => s.session),
    [sub, fresh, garden, old, pi],
  );
  assert.deepEqual(
    answer.sessions.map((s) => s.entries),
    [1, 2, 2, 2, 1],
  );
  assert.deepEqual(
    answer.sessions.map((s) => s.matches.length),
    [1, 2, 2, 2, 1],
  );
  assert.equal(answer.matched, 5);
  assert.equal(answer.entries, 8);
  assert.equal(answer.returned, 8);
  const everything = listing(store, {});
  assert.equal(answer.searched, everything.entries, "searched counts the entries read");
  assert.equal(answer.searchedSessions, everything.sessions);
  assert.equal(answer.searchedSessions, 5);
  assert.ok(answer.searched >= 13, `at least the 13 message entries of the archive: ${answer.searched}`);
  assert.deepEqual(Object.keys(answer).sort(), [
    "entries",
    "matched",
    "returned",
    "searched",
    "searchedSessions",
    "sessions",
  ]);
  // Session fields.
  const byId = new Map(answer.sessions.map((s) => [s.session, s]));
  assert.deepEqual(Object.keys(byId.get(old as string) ?? {}).sort(), [
    "cwd",
    "entries",
    "firstMs",
    "harness",
    "lastMs",
    "matches",
    "session",
    "subagent",
    "title",
  ]);
  assert.equal(byId.get(old as string)?.harness, "claude");
  assert.equal(byId.get(old as string)?.cwd, ORCHARD);
  assert.equal(byId.get(old as string)?.subagent, false);
  assert.equal(byId.get(old as string)?.firstMs, Date.parse("2026-04-01T10:00:00.000Z"));
  assert.equal(byId.get(old as string)?.lastMs, Date.parse("2026-04-01T10:03:00.000Z"));
  assert.equal(typeof byId.get(old as string)?.title, "string");
  assert.equal(byId.get(garden as string)?.harness, "codex");
  assert.equal(byId.get(pi as string)?.harness, "pi");
  assert.equal(byId.get(pi as string)?.cwd, SHED);
  assert.equal(byId.get(sub as string)?.subagent, true);
  // Entries of a session in their order in the session, with role, time and the line of the first match.
  const oldMatches = byId.get(old as string)?.matches ?? [];
  assert.deepEqual(
    oldMatches.map((m) => [m.role, m.timeMs, m.text]),
    [
      ["user", Date.parse("2026-04-01T10:00:00.000Z"), "Plan the valve schedule"],
      ["assistant", Date.parse("2026-04-01T10:01:00.000Z"), "We agreed the valve schedule is every third day."],
    ],
  );
  assert.ok((oldMatches[0]?.at ?? 1) < (oldMatches[1]?.at ?? 0), "entries come in their order in the session");
  for (const m of oldMatches) assert.deepEqual(Object.keys(m).sort(), ["at", "role", "text", "timeMs"]);
  // Whitespace runs are one space; the text is the line of the first match, not the whole entry.
  const freshMatches = byId.get(fresh as string)?.matches ?? [];
  assert.equal(freshMatches[1]?.text, "The valve timer uses the interval");
  assert.equal(freshMatches[1]?.role, "assistant");
  assert.deepEqual(
    byId.get(garden as string)?.matches.map((m) => m.text),
    ["water the Valve garden", "no valves here"],
  );
});

test("at is the number readSession takes, for every role and harness", (t) => {
  const { store } = archive(t);
  for (const query of [{ pattern: "valve" }, { pattern: "zq9needle" }, { pattern: "a\\Sb", fixed: true }]) {
    const answer = store.grepSessions(query);
    assert.ok(answer.entries > 0, JSON.stringify(query));
    for (const session of answer.sessions)
      for (const match of session.matches) assertAtReads(store, session.session, match);
  }
});

test("an entry with several matches counts once, and text is the line its first match starts on", (t) => {
  const { store } = archive(t);
  const old = stable(store, OLD);
  // The assistant entry of OLD holds "valve" on its first and third lines.
  const answer = store.grepSessions({ pattern: "valve", session: old });
  assert.equal(answer.entries, 2);
  assert.equal(answer.sessions[0]?.matches[1]?.text, "We agreed the valve schedule is every third day.");
  // Only the third line holds this: that line is the text.
  const third = store.grepSessions({ pattern: "interval", session: old });
  assert.equal(third.entries, 1);
  assert.equal(third.sessions[0]?.matches[0]?.text, "The VALVE_SCHEDULE() helper reads the interval.");
  // A match of no characters is not a match.
  const empty = store.grepSessions({ pattern: "x*zzzz?" });
  assert.equal(empty.entries, 0);
});

test("a space in the pattern stands for any run of whitespace, line breaks included", (t) => {
  const { store } = archive(t);
  const fresh = stable(store, NEW);
  const answer = store.grepSessions({ pattern: "valve timer uses", session: fresh });
  assert.equal(answer.entries, 1);
  const across = store.grepSessions({ pattern: "Notes: The valve", session: fresh });
  assert.equal(across.entries, 1, "a line break and indentation are one space");
});

test("smart case: no uppercase letter ignores case, the letter of an escape does not count, ignoreCase overrides", (t) => {
  const { store } = archive(t);
  const entries = (query: Parameters<Store["grepSessions"]>[0]): number => store.grepSessions(query).entries;
  assert.equal(entries({ pattern: "valve" }), 8, "lowercase: any case");
  assert.equal(entries({ pattern: "Valve" }), 1, "an uppercase letter: case matters (only the garden's Valve)");
  assert.equal(entries({ pattern: "Valve", ignoreCase: true }), 8);
  assert.equal(entries({ pattern: "valve", ignoreCase: false }), 7, "exact: the garden's Valve is left out");
  // valve\S: the S of the escape is no uppercase letter, so case is ignored (VALVE_ and valves match).
  assert.equal(entries({ pattern: "valve\\S" }), 2);
  assert.equal(entries({ pattern: "valve\\S", ignoreCase: false }), 1, "only valves");
  assert.equal(entries({ pattern: "VALVE\\S" }), 1, "a real uppercase letter outside the escape: exact");
  // With fixed the S is a letter to find: a\Sb is exact, and A\sb is another text.
  assert.equal(entries({ pattern: "a\\Sb", fixed: true }), 1);
  assert.equal(entries({ pattern: "a\\Sb", fixed: true, ignoreCase: true }), 2);
  assert.equal(
    entries({ pattern: "a\\sb", fixed: true }),
    2,
    "no uppercase letter: any case, so a\\sb finds a\\Sb and A\\sb",
  );
});

test("fixed takes the pattern literally and word needs word boundaries", (t) => {
  const { store } = archive(t);
  assert.equal(store.grepSessions({ pattern: "valve.", fixed: true }).entries, 0, "a literal dot");
  assert.equal(store.grepSessions({ pattern: "valv.s" }).entries, 1, "a dot is any character: valves");
  assert.equal(store.grepSessions({ pattern: "(valve|zq9needle)" }).entries, 9);
  // word: "no valves here" and "VALVE_SCHEDULE" alone do not match; the entry of OLD also holds "valve schedule".
  assert.equal(store.grepSessions({ pattern: "valve", word: true }).entries, 7);
  assert.equal(store.grepSessions({ pattern: "valve", word: true, fixed: true }).entries, 7);
});

test("the listing is bounded by limit and the counts are not", (t) => {
  const { store } = archive(t);
  const [sub, fresh, garden] = order(store);
  const whole = store.grepSessions({ pattern: "valve" });
  const three = store.grepSessions({ pattern: "valve", limit: 3 });
  assert.equal(three.returned, 3);
  assert.deepEqual(
    three.sessions.map((s) => [s.session, s.matches.length, s.entries]),
    [
      [sub, 1, 1],
      [fresh, 2, 2],
    ],
    "a session is listed only if one of its entries is returned; the next one is not",
  );
  for (const key of ["searched", "searchedSessions", "matched", "entries"] as const) {
    assert.equal(three[key], whole[key], key);
  }
  const two = store.grepSessions({ pattern: "valve", limit: 2 });
  assert.equal(two.returned, 2);
  assert.deepEqual(
    two.sessions.map((s) => [s.session, s.matches.length, s.entries]),
    [
      [sub, 1, 1],
      [fresh, 1, 2],
    ],
    "entries is the session's whole count, matches the listed ones",
  );
  assert.deepEqual(listed(two), listed(whole).slice(0, 2));
  const none = store.grepSessions({ pattern: "valve", limit: 0 });
  assert.deepEqual(none.sessions, []);
  assert.equal(none.returned, 0);
  assert.equal(none.entries, 8);
  assert.equal(none.matched, 5);
  assert.equal(none.searched, whole.searched);
  // perSession
  const per = store.grepSessions({ pattern: "valve", perSession: 1 });
  assert.deepEqual(
    per.sessions.map((s) => [s.matches.length, s.entries]),
    [
      [1, 1],
      [1, 2],
      [1, 2],
      [1, 2],
      [1, 1],
    ],
  );
  assert.equal(per.returned, 5);
  assert.equal(per.entries, 8);
  const perLimited = store.grepSessions({ pattern: "valve", perSession: 1, limit: 3 });
  assert.deepEqual(
    perLimited.sessions.map((s) => s.session),
    [sub, fresh, garden],
  );
  assert.equal(perLimited.returned, 3);
});

test('list "sessions" lists the first limit matching sessions with their counts and no entries', (t) => {
  const { store } = archive(t);
  const [sub, fresh] = order(store);
  const all = store.grepSessions({ pattern: "valve", list: "sessions" });
  assert.equal(all.sessions.length, 5);
  assert.ok(all.sessions.every((s) => s.matches.length === 0));
  assert.deepEqual(
    all.sessions.map((s) => s.entries),
    [1, 2, 2, 2, 1],
  );
  assert.equal(all.returned, 0);
  assert.equal(all.entries, 8);
  assert.equal(all.matched, 5);
  const two = store.grepSessions({ pattern: "valve", list: "sessions", limit: 2 });
  assert.deepEqual(
    two.sessions.map((s) => s.session),
    [sub, fresh],
  );
  assert.equal(two.returned, 0);
  assert.equal(two.matched, 5, "the counts are of all sessions");
  assert.equal(two.entries, 8);
  const zero = store.grepSessions({ pattern: "valve", list: "sessions", limit: 0 });
  assert.deepEqual(zero.sessions, []);
  assert.equal(zero.matched, 5);
  // Entries are the default.
  assert.deepEqual(store.grepSessions({ pattern: "valve", list: "entries" }), store.grepSessions({ pattern: "valve" }));
});

test("the default limit is 100 entries", (t) => {
  const root = tempDir(t);
  const roots: SessionRoots = {
    claude: join(root, "agents", "claude"),
    codex: join(root, "agents", "codex"),
    pi: join(root, "agents", "pi"),
    antigravity: join(root, "agents", "antigravity"),
    dsh: join(root, "agents", "dsh"),
  };
  for (const dir of Object.values(roots)) mkdirSync(dir, { recursive: true });
  const store = openStore({ home: newStore(root), now: () => NOW, yieldCheck: false });
  t.after(() => store.close());
  const steps: Step[] = Array.from({ length: 130 }, (_, n) =>
    user(new Date(Date.UTC(2026, 3, 2, 10, 0, n)).toISOString(), `note number ${n} mentions the quince`),
  );
  writeClaude(roots, { id: OLD, cwd: ORCHARD, steps });
  store.syncSessions(roots);
  const answer = store.grepSessions({ pattern: "quince" });
  assert.equal(answer.entries, 130);
  assert.equal(answer.returned, 100);
  assert.equal(answer.sessions[0]?.matches.length, 100);
  assert.equal(answer.sessions[0]?.entries, 130);
  assert.deepEqual(
    answer.sessions[0]?.matches.map((m) => m.at),
    [...(answer.sessions[0]?.matches.map((m) => m.at) ?? [])].sort((a, b) => a - b),
  );
  assert.equal(store.grepSessions({ pattern: "quince", limit: 130 }).returned, 130);
});

test("the filters mean what they mean for searchSessions, and the counts follow them", (t) => {
  const { store } = archive(t);
  const [sub = "", fresh = "", garden = "", old = "", pi = ""] = order(store);
  type Filters = Omit<Parameters<Store["grepSessions"]>[0], "pattern">;
  const sessions = (query: Filters): string[] =>
    store.grepSessions({ pattern: "valve", ...query }).sessions.map((s) => s.session);
  // Every role and subagent sessions by default; subagents false leaves them out.
  assert.deepEqual(sessions({ subagents: false }), [fresh, garden, old, pi]);
  assert.equal(store.grepSessions({ pattern: "valve", subagents: false }).entries, 7);
  assert.deepEqual(sessions({ subagents: true }), [sub, fresh, garden, old, pi]);
  assert.deepEqual(sessions({ harness: "codex" }), [garden]);
  assert.deepEqual(sessions({ harness: "pi" }), [pi]);
  assert.deepEqual(sessions({ harness: "claude" }), [sub, fresh, old]);
  assert.deepEqual(sessions({ cwd: ORCHARD }), [sub, fresh, old, pi], "a directory and below it");
  assert.deepEqual(sessions({ cwd: SHED }), [pi]);
  assert.deepEqual(sessions({ projectCwd: GARDEN }), [garden], "no registered project: the directory and below");
  assert.deepEqual(sessions({ session: old }), [old]);
  assert.deepEqual(sessions({ session: OLD }), [old], "a session as readSession takes it: the source's own id");
  assert.deepEqual(sessions({ parent: fresh }), [sub]);
  assert.deepEqual(sessions({ parent: NEW }), [sub]);
  throwsStoreError(() => store.grepSessions({ pattern: "valve", parent: "no-such-parent" }), "NoSuchSession");
  // Times filter entries: since is inclusive, until includes its instant.
  assert.deepEqual(sessions({ since: "2026-04-05T00:00:00Z" }), [sub, fresh, garden]);
  assert.deepEqual(sessions({ since: "2026-04-05T00:00:00Z", until: "2026-04-05T23:59:59Z" }), [garden]);
  assert.deepEqual(sessions({ until: "2026-04-01T23:59:59Z" }), [old, pi]);
  // The counts are of what the filters leave.
  const cases: Filters[] = [{ harness: "codex" }, { cwd: ORCHARD }, { session: old }, { parent: fresh }];
  for (const filters of cases) {
    const answer = store.grepSessions({ pattern: "valve", ...filters });
    const expected = listing(store, filters);
    assert.equal(answer.searched, expected.entries, JSON.stringify(filters));
    assert.equal(answer.searchedSessions, expected.sessions, JSON.stringify(filters));
  }
  const main = store.grepSessions({ pattern: "valve", subagents: false });
  assert.equal(main.searchedSessions, 4);
  assert.equal(main.searched, listing(store, { subagents: false }).entries);
  // A session that is searched but holds no match is counted as searched only.
  const nothing = store.grepSessions({ pattern: "valve", session: old, since: "2026-04-01T10:02:00Z" });
  assert.equal(nothing.matched, 0);
  assert.equal(nothing.searchedSessions, 1);
});

test("role narrows the entries searched: user, assistant, tool and dialogue", (t) => {
  const { store } = archive(t);
  const old = stable(store, OLD);
  const fresh = stable(store, NEW);
  const rolesOf = (answer: Answer): string[] => answer.sessions.flatMap((s) => s.matches.map((m) => m.role));
  assert.deepEqual(rolesOf(store.grepSessions({ pattern: "valve", role: "user" })), ["user", "user", "user", "user"]);
  assert.equal(store.grepSessions({ pattern: "valve", role: "assistant" }).entries, 4);
  // Every role by default: the tool call of OLD and the assistant entry of NEW both hold the needle.
  const both = store.grepSessions({ pattern: "zq9needle" });
  assert.deepEqual(
    both.sessions.map((s) => [s.session, s.matches.map((m) => m.role)]),
    [
      [fresh, ["assistant"]],
      [old, ["tool"]],
    ],
  );
  const tool = store.grepSessions({ pattern: "zq9needle", role: "tool" });
  assert.deepEqual(
    tool.sessions.map((s) => s.session),
    [old],
  );
  assertAtReads(store, old, tool.sessions[0]?.matches[0] as { at: number; role: string; text: string });
  assert.deepEqual(
    store.grepSessions({ pattern: "zq9needle", role: "dialogue" }).sessions.map((s) => s.session),
    [fresh],
  );
  assert.equal(store.grepSessions({ pattern: "valve", role: "dialogue" }).entries, 8);
  throwsStoreError(() => store.grepSessions({ pattern: "valve", role: "robot" as never }), "InvalidArgument");
});

test("a long line is cut to 240 bytes around the first match, with … at a cut end", (t) => {
  const root = tempDir(t);
  const roots: SessionRoots = {
    claude: join(root, "agents", "claude"),
    codex: join(root, "agents", "codex"),
    pi: join(root, "agents", "pi"),
    antigravity: join(root, "agents", "antigravity"),
    dsh: join(root, "agents", "dsh"),
  };
  for (const dir of Object.values(roots)) mkdirSync(dir, { recursive: true });
  const store = openStore({ home: newStore(root), now: () => NOW, yieldCheck: false });
  t.after(() => store.close());
  const filler = "lorem ipsum dolor sit amet ".repeat(20);
  const cjk = "果園的水閥".repeat(100);
  writeClaude(roots, {
    id: OLD,
    cwd: ORCHARD,
    steps: [
      user("2026-04-01T10:00:00.000Z", `${filler}needlemid ${filler}`),
      user("2026-04-01T10:01:00.000Z", `needlehead ${filler}`),
      user("2026-04-01T10:02:00.000Z", `${filler}needletail`),
      user("2026-04-01T10:03:00.000Z", `${cjk}目標${cjk}`),
      user("2026-04-01T10:04:00.000Z", "short needleshort line"),
    ],
  });
  store.syncSessions(roots);
  const text = (pattern: string): string => store.grepSessions({ pattern }).sessions[0]?.matches[0]?.text ?? "";
  for (const pattern of ["needlemid", "needlehead", "needletail", "目標", "needleshort"]) {
    const found = text(pattern);
    assert.ok(found.includes(pattern), `${pattern}: ${found}`);
    assert.ok(bytes(found) <= 240, `${pattern} is ${bytes(found)} bytes`);
  }
  assert.ok(text("needlemid").startsWith("…") && text("needlemid").endsWith("…"));
  assert.ok(!text("needlehead").startsWith("…") && text("needlehead").endsWith("…"));
  assert.ok(text("needletail").startsWith("…") && !text("needletail").endsWith("…"));
  assert.ok(text("目標").startsWith("…") && text("目標").endsWith("…"));
  assert.equal(text("needleshort"), "short needleshort line");
});

test("a forgotten session and a session whose agent program is off are not searched", (t) => {
  const { store, open } = archive(t);
  const [, , garden, old] = order(store);
  store.forgetSession(old as string);
  const afterForget = store.grepSessions({ pattern: "valve" });
  assert.ok(!afterForget.sessions.some((s) => s.session === old));
  assert.equal(afterForget.entries, 6);
  assert.equal(afterForget.searchedSessions, 4);
  assert.equal(afterForget.searchedSessions, listing(store, {}).sessions);
  // codex off: its sessions are not searched, as everywhere else.
  const claudeAndPi = open("claude,pi");
  const without = claudeAndPi.grepSessions({ pattern: "valve" });
  assert.ok(!without.sessions.some((s) => s.session === garden));
  assert.ok(without.sessions.length > 0);
  assert.equal(without.searchedSessions, listing(claudeAndPi, {}).sessions);
});

test("it reads the retained copy: no session index is needed, and none is built", (t) => {
  const { home, store, open } = archive(t);
  store.close();
  const derived = join(home, "derived");
  // Take the session index away, as a rebuild would; the retained copy in truth/ stays.
  for (const suffix of ["", "-wal", "-shm"]) rmSync(join(derived, `sessions.db${suffix}`), { force: true });
  const fresh = open();
  const answer = fresh.grepSessions({ pattern: "valve" });
  assert.equal(answer.entries, 8);
  assert.equal(answer.searchedSessions, 5);
  assert.equal(existsSync(join(derived, "sessions.db")), false, "grepSessions builds no session index");
});

test("a call is refused when its fields are not the contract's", (t) => {
  const { store } = archive(t);
  const refuse = (query: unknown): void => {
    throwsStoreError(() => store.grepSessions(query as never), "InvalidArgument");
  };
  refuse({ pattern: "valve", surprise: true });
  refuse({ pattern: "valve", after: "x" });
  refuse({ pattern: "valve", queries: ["valve"] });
  refuse({});
  refuse({ pattern: "" });
  refuse({ pattern: "   " });
  refuse({ pattern: 7 });
  refuse({ pattern: "(" });
  refuse({ pattern: "valve", list: "documents" });
  refuse({ pattern: "valve", limit: -1 });
  refuse({ pattern: "valve", limit: 1.5 });
  refuse({ pattern: "valve", limit: "3" });
  refuse({ pattern: "valve", perSession: 0 });
  refuse({ pattern: "valve", perSession: 1.5 });
  refuse({ pattern: "valve", fixed: "yes" });
  refuse({ pattern: "valve", ignoreCase: 1 });
  refuse({ pattern: "valve", word: "yes" });
  refuse({ pattern: "valve", subagents: "no" });
  refuse({ pattern: "valve", since: "2026-04-05T00:00:00Z", until: "2026-04-01T00:00:00Z" });
  // The edges that are valid.
  assert.equal(store.grepSessions({ pattern: "valve", limit: 0 }).returned, 0);
  assert.equal(store.grepSessions({ pattern: "valve", perSession: 1 }).returned, 5);
});

test("deadline: a spent budget stops the search between two entries, says so, and counts what was searched", (t) => {
  const { store } = archive(t);
  const [sub, , , old] = order(store);
  const whole = store.grepSessions({ pattern: "valve" });
  assert.equal(whole.stopped, undefined, "without deadlineMs the search never stops");
  assert.equal(store.grepSessions({ pattern: "valve", deadlineMs: 60_000 }).stopped, undefined, "a budget not spent");
  // A budget of 0 is spent from the start: the first entry is read, and the search stops before the next one.
  for (const list of ["entries", "sessions"] as const) {
    const first = store.grepSessions({ pattern: "valve", deadlineMs: 0, list });
    assert.equal(first.stopped, true, list);
    assert.deepEqual([first.searched, first.searchedSessions, first.matched, first.entries], [1, 1, 1, 1], list);
    assert.deepEqual(
      first.sessions.map((s) => [s.session, s.entries]),
      [[sub, 1]],
      list,
    );
  }
  // Inside a session: OLD has two matching entries, and only its first entry is read and counted.
  const inside = store.grepSessions({ pattern: "valve", session: OLD, deadlineMs: 0 });
  assert.equal(inside.stopped, true);
  assert.deepEqual(
    inside.sessions.map((s) => [s.session, s.entries, s.matches.map((m) => m.at)]),
    [[old, 1, [0]]],
  );
  assert.equal(inside.searched, 1);
  // Nothing is left after the only entry in scope, so nothing stopped.
  const one = store.grepSessions({ pattern: "valve", session: String(sub), deadlineMs: 0 });
  assert.equal(one.stopped, undefined);
  assert.equal(one.entries, 1);
  for (const deadlineMs of [-1, 1.5, "10", null])
    throwsStoreError(() => store.grepSessions({ pattern: "valve", deadlineMs } as never), "InvalidArgument");
});

test("the answer is the same for a pattern the index's tokenizer would fold away", (t) => {
  const { store } = archive(t);
  // Punctuation and a half word: a token index finds neither, a scan of the text finds both.
  const answer = store.grepSessions({ pattern: "VALVE_SCHEDULE()", fixed: true });
  assert.equal(answer.entries, 1);
  assert.equal(answer.sessions[0]?.matches[0]?.text, "The VALVE_SCHEDULE() helper reads the interval.");
  assert.equal(
    store.grepSessions({ pattern: "alve sched", fixed: true }).entries,
    2,
    "a half word, in OLD's user and assistant entries",
  );
});
