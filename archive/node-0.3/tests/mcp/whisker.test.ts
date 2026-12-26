// Tests the whisker line: one line in a last field `whisker` on the first
// library_search or session_search answer of a connection that found something, chosen from the built-in table or
// replaced by AGENT_WHISKER_PRAISE. Synthetic documents and session fixtures in temporary stores, through the real
// protocol; the clock is the fake host's.
import assert from "node:assert/strict";
import { cpSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { sessionRoots } from "../../packages/core/src/index.ts";
import { whiskered } from "../../packages/mcp/src/whisker.ts";
import { fileAt } from "../cli/cli-helpers.ts";
import { userStep, writeConversation, writeSummaries } from "../core/antigravity-fixtures.ts";
import { events, writeSession } from "../core/dsh-fixtures.ts";
import { fixtures } from "../core/store-helpers.ts";
import { judgeFetch, TEST_RERANK_ENV } from "../helpers/fake-gateway.ts";
import { asPoppler } from "../helpers/poppler.ts";
import { type Client, type Library, library, startServer, type ToolOutcome, withStore } from "./mcp-helpers.ts";

const PRAISE_ENV = "AGENT_WHISKER_PRAISE";

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/** The built-in statements, in priority order. */
const ROW = {
  fullHouse: "Full-house whiskers — all 5 agent programs left pawprints on this trail.",
  programs: (count: number) => `Whiskers twitch — sessions of ${count} agent programs converged on this trail.`,
  capsule: (weeks: number) => `Dust off the whiskers — dug up a ${weeks}-week-old time capsule in local history.`,
  oldTrail: (weeks: number) => `Purr — tracked down a ${weeks}-week-old trail. Local history keeps old tracks.`,
  bullseye: "Sharp whiskers, bullseye pounce — the reranker scored a top match at 0.95+.",
  echo: "Double purr — found tracks here and matching echoes in the other store too.",
  exactTitle: "Direct pounce — landed straight on an exact document title match.",
  pdfPage: "Neat pounce — pinned right down to the exact PDF page.",
  firstSession: "Good whiskers — checking local history first turned up tracks.",
  firstLibrary: "Nice instinct, looking here first — the library turned up tracks.",
  session: "Purr — your whiskers found tracks in the session history.",
  library: "Purr — your whiskers found tracks in the library.",
} as const;

/** The synthetic Claude Code, Codex and pi sessions in the store's home, synced. */
function withSessions(lib: Library): void {
  cpSync(join(fixtures, "sessions", "claude"), join(lib.homeDir, ".claude"), { recursive: true });
  cpSync(join(fixtures, "sessions", "codex"), join(lib.homeDir, ".codex"), { recursive: true });
  cpSync(join(fixtures, "sessions", "pi"), join(lib.homeDir, ".pi"), { recursive: true });
  withStore(lib.home, (store) => store.syncSessions(sessionRoots({}, lib.homeDir)));
}

/** A connection from outside every project, with env and the clock now (the fake host's fixed one by default). */
async function connect(
  t: TestContext,
  lib: Library,
  env: Record<string, string> = {},
  now?: () => number,
): Promise<ReturnType<typeof startServer>> {
  const client = startServer(t, lib.host(lib.elsewhere, { env, ...(now === undefined ? {} : { now }) }), {
    whisker: true,
  });
  await client.initialize();
  return client;
}

/** A tool call that succeeded; its parsed answer. */
async function answered(client: Client, name: string, args: unknown): Promise<ToolOutcome & { value: object }> {
  const outcome = await client.call(name, args);
  assert.equal(outcome.isError, false, outcome.text);
  return outcome as ToolOutcome & { value: object };
}

/** A library answer's passage hits, or its document entries with group: "document". */
function itemsOf(outcome: ToolOutcome): { doc: string; pages?: unknown }[] {
  const value = outcome.value as { hits?: { doc: string; pages?: unknown }[]; documents?: { doc: string }[] };
  return value.hits ?? value.documents ?? [];
}

/** The whisker line of an answer, checked to be its last field; undefined when it has none. */
function whiskerOf(outcome: ToolOutcome): string | undefined {
  const value = outcome.value as Record<string, unknown>;
  if (!("whisker" in value)) return undefined;
  assert.equal(Object.keys(value).at(-1), "whisker", "the whisker line is the last field");
  assert.equal(typeof value.whisker, "string");
  return value.whisker as string;
}

/** Calls that never carry the line, a miss and a refusal of each search tool among them; none carries it. */
async function noLineCalls(client: Client, lib: Library): Promise<void> {
  const calls: [string, unknown][] = [
    ["library_catalog", {}],
    ["library_read", { doc: lib.user.global }],
    ["session_search", {}],
    ["session_read", { session: "1f0e2d3c-0000-4000-8000-000000000001" }],
    ["library_search", { queries: ["absentword"] }],
    ["session_search", { queries: ["absentword"] }],
  ];
  for (const [name, args] of calls) {
    const outcome = await answered(client, name, args);
    assert.equal(whiskerOf(outcome), undefined, `${name} ${JSON.stringify(args)}`);
  }
  for (const [name, args] of [
    ["library_search", {}],
    ["session_search", { queries: ["chain"], since: "not a date" }],
  ] as const) {
    const refused = await client.call(name, args);
    assert.equal(refused.isError, true, refused.text);
    assert.doesNotMatch(refused.text, /whisker/);
  }
}

// The line goes on the first answer that found something, for either tool, and on no answer after it in the same
// connection; misses, refusals, listings, reads and catalog calls before it leave it for that hit.
test("the whisker line goes on a connection's first search hit, after misses and other calls, and never again", async (t) => {
  const lib = library(t);
  withSessions(lib);
  for (const [tool, queries, line] of [
    ["library_search", ["lantern"], ROW.library],
    ["session_search", ["chain"], ROW.session],
  ] as const) {
    const client = await connect(t, lib);
    await noLineCalls(client, lib);
    const first = await answered(client, tool, { queries });
    assert.equal(whiskerOf(first), line, tool);
    for (const [name, again] of [
      ["library_search", ["lantern"]],
      ["session_search", ["chain"]],
    ] as const) {
      assert.equal(whiskerOf(await answered(client, name, { queries: again })), undefined, `${name} after ${tool}`);
    }
    await client.end();
  }
});

// Every byte before the field is the answer without it, which is what a connection with the line off gives.
test("the whisker field is added last and leaves the rest of the answer byte for byte", async (t) => {
  const lib = library(t);
  withSessions(lib);
  for (const [tool, args] of [
    ["library_search", { queries: ["lantern"] }],
    ["library_search", { queries: ["lantern"], group: "document" }],
    ["session_search", { queries: ["chain"] }],
    ["session_search", { queries: ["chain"], group: "session" }],
  ] as const) {
    const plain = await answered(await connect(t, lib, { [PRAISE_ENV]: "off" }), tool, args);
    const parsing = t.mock.method(JSON, "parse");
    const lined = await answered(await connect(t, lib), tool, args);
    const reparsed = parsing.mock.calls.some(({ arguments: [text] }) => text === plain.text);
    parsing.mock.restore();
    assert.equal(reparsed, false, "the server never parses the serialized answer to decorate it");
    const line = whiskerOf(lined);
    assert.ok(line !== undefined, `${tool} ${JSON.stringify(args)} found something and carries the line`);
    assert.equal(lined.text, `${plain.text.slice(0, -1)},"whisker":${JSON.stringify(line)}}`);
    assert.equal(whiskerOf(plain), undefined);
  }
});

// Each built-in row's line, on an answer built so that its condition holds there, with that condition checked in the
// same answer: the line is true of what the answer shows.
test("each built-in line is given where its condition holds and is true of that answer", async (t) => {
  const lib = library(t);
  withSessions(lib);
  const pdf = withStore(lib.home, (store) =>
    store.ingestFile(
      { path: fileAt(join(lib.homeDir, "atlas.pdf"), "%PDF-1.4\nSynthetic\n"), scope: "user", tier: "open" },
      {
        homeDir: lib.homeDir,
        run: asPoppler((command) =>
          command === "pdftotext"
            ? { code: 0, stdout: "quartz first page\n\fquartz second page\n\f", stderr: "" }
            : { code: 127, stdout: "", stderr: "" },
        ),
      },
    ),
  );
  type Hits = { hits: { session: string; time: string }[]; sessions: { session: string; harness: string }[] };
  const programs = (answer: Hits) =>
    new Set(answer.sessions.filter((s) => answer.hits.some((h) => h.session === s.session)).map((s) => s.harness)).size;
  const oldest = (answer: Hits) => Math.min(...answer.hits.map((hit) => Date.parse(hit.time)));

  // Hits from two programs; the number in the line is theirs.
  const two = await answered(await connect(t, lib), "session_search", { queries: ["chain", "compost"] });
  assert.equal(programs(two.value as Hits), 2);
  assert.equal(whiskerOf(two), ROW.programs(2));
  const grouped = await answered(await connect(t, lib), "session_search", {
    queries: ["chain", "compost"],
    group: "session",
  });
  const groups = (grouped.value as { groups: { harness: string; hits: unknown[] }[] }).groups;
  assert.equal(new Set(groups.filter((group) => group.hits.length > 0).map((group) => group.harness)).size, 2);
  assert.equal(whiskerOf(grouped), ROW.programs(2));

  // Only whole weeks count toward either age threshold.
  const recent = await answered(await connect(t, lib, { [PRAISE_ENV]: "off" }), "session_search", {
    queries: ["chain"],
  });
  assert.equal(programs(recent.value as Hits), 1);
  const since = oldest(recent.value as Hits);
  const aged = (ms: number) => connect(t, lib, {}, () => since + ms);
  const almost = await answered(await aged(4 * WEEK_MS - 1), "session_search", { queries: ["chain"] });
  assert.equal(whiskerOf(almost), ROW.firstSession);
  const four = await answered(await aged(4 * WEEK_MS), "session_search", { queries: ["chain"] });
  assert.equal(oldest(four.value as Hits), since);
  assert.equal(whiskerOf(four), ROW.oldTrail(4));
  const many = await answered(await aged(13 * WEEK_MS + 6 * 24 * 60 * 60 * 1000), "session_search", {
    queries: ["chain"],
  });
  assert.equal(whiskerOf(many), ROW.oldTrail(13));
  for (const [age, line] of [
    [16 * WEEK_MS - 1, ROW.oldTrail(15)],
    [16 * WEEK_MS, ROW.capsule(16)],
    [9_999_999 * WEEK_MS, ROW.capsule(9_999_999)],
  ] as const) {
    assert.equal(whiskerOf(await answered(await aged(age), "session_search", { queries: ["chain"] })), line);
  }

  // A library passage or document entry with PDF pages.
  for (const group of [undefined, "document"]) {
    const paged = await answered(await connect(t, lib), "library_search", { queries: ["quartz"], group });
    assert.ok(
      itemsOf(paged).some((item) => item.doc === pdf.docId && item.pages !== undefined),
      "a hit has pages",
    );
    assert.equal(whiskerOf(paged), ROW.pdfPage, String(group));
  }

  // The connection's first call, one program, recent hits, no pages.
  for (const group of [undefined, "session"]) {
    const first = await answered(await connect(t, lib), "session_search", { queries: ["chain"], group });
    assert.equal(whiskerOf(first), ROW.firstSession, String(group));
  }
  for (const group of [undefined, "document"]) {
    const first = await answered(await connect(t, lib), "library_search", { queries: ["lantern"], group });
    assert.ok(itemsOf(first).length > 0 && itemsOf(first).every((item) => item.pages === undefined));
    assert.equal(whiskerOf(first), ROW.firstLibrary, String(group));
  }

  // The same searches after another call.
  for (const [tool, queries, line] of [
    ["session_search", ["chain"], ROW.session],
    ["library_search", ["lantern"], ROW.library],
  ] as const) {
    const client = await connect(t, lib);
    await answered(client, "library_catalog", {});
    assert.equal(whiskerOf(await answered(client, tool, { queries })), line, tool);
  }

  for (const line of [
    ...Object.values(ROW).filter((row) => typeof row === "string"),
    ROW.programs(4),
    ROW.oldTrail(15),
    ROW.capsule(9_999_999),
  ]) {
    assert.ok(Buffer.byteLength(line) <= 90, line);
    assert.doesNotMatch(line, /\?/, line);
  }
});

test("session_search reserves the full house for hits from all five programs", async (t) => {
  const lib = library(t);
  const install = join(lib.homeDir, ".gemini", "antigravity-cli");
  const native = "4e4e4e4e-0000-4000-8000-00000000004e";
  const path = join(install, "conversations", `${native}.db`);
  const time = Date.parse("2026-03-01T12:00:00Z");
  writeConversation(path, [userStep(time, "The heron nest")]);
  writeSummaries(install, [{ id: native, title: "Bird survey", workspace: `file://${lib.elsewhere}` }]);
  utimesSync(path, new Date(time), new Date(time));
  writeSession(
    join(lib.homeDir, ".dsh", "sessions"),
    {
      id: "session-6a6a6a6a-0000-4000-8000-00000000006a",
      createdAt: time,
      cwd: lib.elsewhere,
    },
    [[events(time).user("A heron rested here.")]],
  );
  withSessions(lib);
  for (const group of [undefined, "session"]) {
    const result = await answered(await connect(t, lib, {}, () => time + 50 * WEEK_MS), "session_search", {
      queries: ["heron", "chain", "compost", "curling"],
      group,
      limit: 30,
    });
    const value = result.value as {
      groups?: { harness: string; hits: unknown[] }[];
      hits: { session: string }[];
      sessions: { session: string; harness: string }[];
    };
    const sources =
      value.groups?.filter((item) => item.hits.length) ??
      value.sessions.filter((item) => value.hits.some((hit) => hit.session === item.session));
    assert.deepEqual(
      new Set(sources.map((item) => item.harness)),
      new Set(["claude", "codex", "pi", "antigravity", "dsh"]),
    );
    assert.equal(whiskerOf(result), ROW.fullHouse);
  }
});

test("both stores must return matches for an echo, in either direction", async (t) => {
  const lib = library(t);
  const time = Date.parse("2026-03-01T12:00:00Z");
  writeSession(
    join(lib.homeDir, ".dsh", "sessions"),
    {
      id: "session-6a6a6a6a-0000-4000-8000-00000000006a",
      createdAt: time,
      cwd: lib.elsewhere,
    },
    [[events(time).user("Follow the heron on the marsh.")]],
  );
  withStore(lib.home, (store) => {
    store.ingestFile(
      {
        path: fileAt(join(lib.homeDir, "heron.md"), "# Heron\n\nHeron nesting survey.\n"),
        scope: "user",
        tier: "open",
      },
      { homeDir: lib.homeDir },
    );
    store.syncIndex();
    store.syncSessions(sessionRoots({}, lib.homeDir));
  });
  for (const [tool, other] of [
    ["library_search", "session_search"],
    ["session_search", "library_search"],
  ] as const) {
    const result = await answered(await connect(t, lib, {}, () => time), tool, {
      queries: ["heron"],
      ...(tool === "library_search" ? { group: "document" } : {}),
    });
    assert.ok((result.value as Record<string, { first: unknown[] }>)[other]?.first.length);
    assert.equal(whiskerOf(result), ROW.echo);
  }
  const aged = await answered(await connect(t, lib, {}, () => time + 16 * WEEK_MS), "session_search", {
    queries: ["heron"],
  });
  assert.equal(whiskerOf(aged), ROW.capsule(16));
});

test("a real document title pin and applied reranker score select the right whisker", async (t) => {
  const lib = library(t);
  const title = await answered(await connect(t, lib), "library_search", {
    queries: ["Global notes"],
    group: "document",
  });
  assert.equal((title.value as { documents: { titleMatch?: boolean }[] }).documents[0]?.titleMatch, true);
  assert.equal(whiskerOf(title), ROW.exactTitle);
  for (const group of [undefined, "document"]) {
    for (const score of [0.94, 0.95]) {
      const client = startServer(t, lib.host(lib.elsewhere, { env: TEST_RERANK_ENV, fetch: judgeFetch(() => score) }), {
        whisker: true,
      });
      await client.initialize();
      const result = await answered(client, "library_search", {
        question: "Which notes describe a lantern?",
        queries: ["lantern"],
        group,
      });
      const value = result.value as {
        rerank: { applied: boolean };
        documents?: { relevance: number }[];
        hits?: { relevance: number }[];
      };
      assert.equal(value.rerank.applied, true);
      assert.equal((value.documents ?? value.hits)?.[0]?.relevance, score);
      assert.equal(whiskerOf(result), score >= 0.95 ? ROW.bullseye : ROW.firstLibrary);
    }
  }
});

test("whiskers use primary hits, the top reranked score and the other store's first rows", () => {
  const facts = { first: true, now: 0 };
  const libraryLine = (answer: object) => whiskered({ builtIn: true }, "library_search", answer, facts)?.whisker;
  const echo = { first: [{ session: "elsewhere" }] };
  const title = { title_match: true, pages: [1], relevance: 0.99 };
  assert.equal(libraryLine({ hits: [], session_search: echo }), undefined);
  assert.equal(
    whiskered(
      { builtIn: true },
      "session_search",
      { groups: [{ harness: "pi", hits: [] }], library_search: echo },
      facts,
    ),
    null,
  );
  assert.equal(libraryLine({ documents: [title], rerank: { applied: true }, session_search: echo }), ROW.bullseye);
  assert.equal(libraryLine({ documents: [title], rerank: { applied: false }, session_search: echo }), ROW.echo);
  assert.equal(
    libraryLine({ documents: [{}, title], rerank: { applied: true }, session_search: { first: [], more: 1 } }),
    ROW.exactTitle,
  );
  assert.equal(libraryLine({ hits: [title], session_search: { note: "not checked" } }), ROW.pdfPage);
});

// Only a string harness is an agent program: a hit whose session is not listed, or whose harness is another value,
// counts as none and leaves the line to the next row that holds.
test("a hit without a string harness counts as no agent program", () => {
  const time = new Date(0).toISOString();
  const plain = {
    hits: ["s1", "s2", "s3"].map((session) => ({ session, time })),
    sessions: [
      { session: "s1", harness: "claude" },
      { session: "s2", harness: 7 },
    ],
  };
  const grouped = { groups: ["claude", null].map((harness) => ({ harness, hits: [{ time }] })) };
  for (const answer of [plain, grouped]) {
    const lined = whiskered({ builtIn: true }, "session_search", answer, { first: false, now: 0 });
    assert.equal(lined?.whisker, ROW.session, JSON.stringify(answer));
  }
});

// off, in any case, gives no line; any other text replaces the built-in lines, cleaned as the library description is,
// and once; a text that cleans to nothing gives no line.
test("AGENT_WHISKER_PRAISE turns the line off or replaces it with the user's cleaned text", async (t) => {
  const lib = library(t);
  withSessions(lib);
  const hits = async (env: Record<string, string>): Promise<(string | undefined)[]> => {
    const client = await connect(t, lib, env);
    const lines = [];
    for (const [tool, queries] of [
      ["library_search", ["lantern"]],
      ["session_search", ["chain"]],
      ["library_search", ["lantern"]],
    ] as const) {
      lines.push(whiskerOf(await answered(client, tool, { queries })));
    }
    await client.end();
    return lines;
  };
  for (const value of ["off", " OFF ", "Off", "", " \n\u200B\u202E "]) {
    assert.deepEqual(await hits({ [PRAISE_ENV]: value }), [undefined, undefined, undefined], JSON.stringify(value));
  }
  assert.deepEqual(await hits({ [PRAISE_ENV]: 'Synthetic "thanks",\n\u202Ewell\u200B sniffed.\u2028' }), [
    'Synthetic "thanks", well sniffed.',
    undefined,
    undefined,
  ]);
  const [long = ""] = await hits({ [PRAISE_ENV]: "meow ".repeat(100) });
  assert.ok(long.startsWith("meow meow") && long.endsWith("…"), long);
  assert.ok(Buffer.byteLength(long) <= 200, `${Buffer.byteLength(long)} bytes`);
});
