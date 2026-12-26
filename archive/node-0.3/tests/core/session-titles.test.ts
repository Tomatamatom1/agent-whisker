// Tests a session's title (titleOf in packages/core/src/session-files.ts): the
// first user entry that does not start with `<`, else the first user entry the session's source shows, and never an
// entry the source hides (a Claude Code local command), so a listing or read never echoes a hidden entry's text. The
// hiding test is the one search and read apply (SHOWN_ENTRY in sessions.ts), checked here against a read of each
// entry; a resumed parse of a grown file chooses the title by the same rule. Answers show the stored title without the
// wrapper tags of pasted content (shownTitle), a title the 200-byte cut did not reach keeping its ending, and an entry
// that only quotes a hidden entry's tags inside pasted text or code is shown, may be the title and is found. Made-up
// session files only.
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import {
  hidesUserText,
  type SessionRoots,
  shownTitle,
  TITLE_BYTES,
  titleOf,
} from "../../packages/core/src/session-files.ts";
import { openStore, type Store } from "../../packages/core/src/store.ts";
import { newStore, tempDir } from "./store-helpers.ts";

const user = (text: string) => ({ role: "user" as const, text });

const COMMAND = "<command-name>/model</command-name>\n<command-message>model</command-message>";
const OUTPUT = " \t\r\n<local-command-stdout>output</local-command-stdout>";

test("the title never takes a user entry the session's source hides", () => {
  assert.equal(titleOf("claude", [user(COMMAND), user(OUTPUT)]), "", "no user entry may be shown");
  assert.equal(titleOf("claude", [{ role: "assistant", text: "an answer" }, user(COMMAND)]), "");
  assert.equal(titleOf("claude", []), "");
  assert.equal(
    titleOf("claude", [user(COMMAND), user("<other-tag>shown</other-tag>")]),
    "<other-tag>shown</other-tag>",
  );
  assert.equal(titleOf("claude", [user(COMMAND), user("<other-tag>x"), user("Plain  question")]), "Plain question");
  // Only Claude Code hides these: for Codex and pi the entry is shown, and may be the title.
  assert.equal(
    titleOf("codex", [user(COMMAND)]),
    "<command-name>/model</command-name> <command-message>model</command-message>",
  );
  assert.equal(titleOf("pi", [user(OUTPUT)]), "<local-command-stdout>output</local-command-stdout>");
});

/** A store over empty session roots under a temporary directory, with yielding off. */
function setUp(t: TestContext): { home: string; roots: SessionRoots; store: Store } {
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
  const home = newStore(root);
  const store = openStore({ home, yieldCheck: false });
  t.after(() => store.close());
  return { home, roots, store };
}

const NATIVE = "7a0e2d3c-0000-4000-8000-000000000007";

/** One Claude Code line of role at the given minute, as JSON. */
function claudeLine(minute: number, role: "user" | "assistant", text: string): string {
  const timestamp = new Date(Date.UTC(2026, 2, 3, 10, minute)).toISOString();
  const content = role === "user" ? text : [{ type: "text", text }];
  return JSON.stringify({ type: role, sessionId: NATIVE, cwd: "/tmp/commands", timestamp, message: { role, content } });
}

// Search and read hide an entry by SQL; titleOf by hidesUserText. A read of each entry shows that the two agree, on
// the leading characters skipped and on case.
test("the title's hiding test is the one a read applies", (t) => {
  const { roots, store } = setUp(t);
  const texts = [
    COMMAND,
    OUTPUT,
    "\n\n<local-command-caveat>caveat</local-command-caveat>",
    " <command-name>/clear</command-name>",
    "<Command-Name>/clear</Command-Name>",
    "x <command-name>/clear</command-name>",
    "<other-tag>shown</other-tag>",
  ];
  const file = join(roots.claude, "-tmp-commands", `${NATIVE}.jsonl`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${texts.map((text, i) => claudeLine(i, "user", text)).join("\n")}\n`);
  store.syncSessions(roots);
  for (const [at, text] of texts.entries()) {
    const hidden = store.readSession({ session: NATIVE, at }).hiddenAt === at;
    assert.equal(hidesUserText("claude", text), hidden, JSON.stringify(text));
  }
});

// A session whose user entries are all local commands has an empty title, in a full parse and when the file grows
// (the retained entries and the new ones together); a shown user entry added later becomes the title.
test("a session of local commands only has an empty title, also after its file grows", (t) => {
  const { home, roots, store } = setUp(t);
  const file = join(roots.claude, "-tmp-commands", `${NATIVE}.jsonl`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${[claudeLine(0, "user", COMMAND), claudeLine(1, "assistant", "Model set.")].join("\n")}\n`);
  store.syncSessions(roots);
  const listed = () => {
    const result = store.searchSessions({});
    assert.equal(result.mode, "sessions");
    return result.mode === "sessions" ? result.sessions.map((session) => session.title) : [];
  };
  assert.deepEqual(listed(), [""]);
  assert.equal(store.readSession({ session: NATIVE }).title, "");
  const session = store.readSession({ session: NATIVE }).session;
  {
    using kept = new DatabaseSync(join(home, "truth", "sessions.db"), { readOnly: true });
    const checkpoint = kept.prepare("SELECT 1 AS found FROM session_prefixes WHERE id = ?").get(session);
    assert.equal(checkpoint?.found, 1, "the grown file is read on from a checkpoint");
  }
  appendFileSync(file, `${[claudeLine(2, "user", OUTPUT), claudeLine(3, "assistant", "Done.")].join("\n")}\n`);
  store.syncSessions(roots);
  assert.deepEqual(listed(), [""]);
  assert.equal(store.readSession({ session: NATIVE }).title, "");
  appendFileSync(file, `${claudeLine(4, "user", "Which model is set now?")}\n`);
  store.syncSessions(roots);
  assert.deepEqual(listed(), ["Which model is set now?"]);
});

/** Write a made-up Claude Code session under roots with these entries, one minute apart. */
function writeClaude(roots: SessionRoots, native: string, entries: ["user" | "assistant", string][]): void {
  const file = join(roots.claude, "-tmp-commands", `${native}.jsonl`);
  mkdirSync(dirname(file), { recursive: true });
  const lines = entries.map(([role, text], minute) =>
    claudeLine(minute, role, text).replace(`"sessionId":"${NATIVE}"`, `"sessionId":"${native}"`),
  );
  writeFileSync(file, `${lines.join("\n")}\n`);
}

/** The titles of every listed session, sorted. */
function listedTitles(store: Store): string[] {
  const result = store.searchSessions({});
  assert.equal(result.mode, "sessions");
  return result.mode === "sessions" ? result.sessions.map((session) => session.title).sort() : [];
}

// Claude Code wraps pasted text in <pasted_content id="..."> and </pasted_content>. The stored title keeps them, so
// that sessions already stored need no new parse; listings, hits and reads drop them and keep the words inside, also
// when the 200-byte cut ended inside the opening tag.
test("answers show a title without the wrapper tags of pasted content", (t) => {
  const { home, roots, store } = setUp(t);
  const sessions: [string, string, string][] = [
    [
      "7a0e2d3c-0000-4000-8000-0000000000a1",
      'Look at this <pasted_content id="ab12">\nThe weir log for April\n</pasted_content> please',
      "Look at this The weir log for April please",
    ],
    [
      "7a0e2d3c-0000-4000-8000-0000000000a2",
      '<pasted_content id="cd34">\nnotes on the weir boards\n</pasted_content>',
      "notes on the weir boards",
    ],
    [
      "7a0e2d3c-0000-4000-8000-0000000000a3",
      `${"weir ".repeat(38)}<pasted_content id="ef56">\nthe rest\n</pasted_content>`,
      `${"weir ".repeat(38).trim()}…`,
    ],
  ];
  for (const [native, first] of sessions)
    writeClaude(roots, native, [
      ["user", first],
      ["assistant", "Noted the weir."],
    ]);
  store.syncSessions(roots);
  const shown = sessions.map(([, , title]) => title).sort();
  assert.deepEqual(listedTitles(store), shown);
  const found = store.searchSessions({ queries: ["weir"], role: "assistant" });
  assert.deepEqual(found.mode === "hits" ? found.hits.map((hit) => hit.title).sort() : [], shown);
  const grouped = store.searchSessions({ queries: ["weir"], role: "assistant", group: "session" });
  assert.deepEqual(grouped.mode === "groups" ? grouped.groups.map((group) => group.title).sort() : [], shown);
  for (const [native, , title] of sessions) assert.equal(store.readSession({ session: native }).title, title);
  using kept = new DatabaseSync(join(home, "truth", "sessions.db"), { readOnly: true });
  const stored = kept
    .prepare("SELECT title FROM sessions ORDER BY title")
    .all()
    .map((row) => String(row.title));
  assert.ok(
    stored.every((title) => title.includes("<pasted_")),
    `stored titles keep the tags: ${stored}`,
  );
  assert.ok(
    stored.some((title) => title.endsWith(" <pasted_co")),
    `one is cut inside the tag: ${stored}`,
  );
});

// The start of a wrapper tag at the end of a title is what the 200-byte cut left only when the title is as long as the
// cut leaves one; a shorter title was never cut and keeps such an ending in listings, hits and reads.
test("a title that was not cut keeps an ending that looks like the start of a wrapper tag", (t) => {
  const { roots, store } = setUp(t);
  const sessions: [string, string][] = [
    ["7a0e2d3c-0000-4000-8000-0000000000c1", "Why does the weir parser stop at </"],
    ["7a0e2d3c-0000-4000-8000-0000000000c2", "Close the weir table before <p"],
    ["7a0e2d3c-0000-4000-8000-0000000000c3", "Search the weir log for <pasted_con"],
  ];
  for (const [native, first] of sessions)
    writeClaude(roots, native, [
      ["user", first],
      ["assistant", "Noted the weir."],
    ]);
  store.syncSessions(roots);
  const titles = sessions.map(([, first]) => first).sort();
  assert.deepEqual(listedTitles(store), titles);
  const found = store.searchSessions({ queries: ["weir"], role: "assistant" });
  assert.deepEqual(found.mode === "hits" ? found.hits.map((hit) => hit.title).sort() : [], titles);
  for (const [native, first] of sessions) assert.equal(store.readSession({ session: native }).title, first);
  // A cut leaves TITLE_BYTES bytes, or up to three fewer when it backs off to a character boundary.
  const words = (bytes: number) => "w".repeat(bytes);
  // A title that long was cut, so it also ends with a mark.
  assert.equal(shownTitle(`${words(TITLE_BYTES - 6)}</`), `${words(TITLE_BYTES - 6)}</`);
  assert.equal(shownTitle(`${words(TITLE_BYTES - 5)}</`), `${words(TITLE_BYTES - 5)}…`);
  assert.equal(shownTitle(`${words(TITLE_BYTES - 2)}</`), `${words(TITLE_BYTES - 2)}…`);
});

// A real local command entry is hidden and never a title. A user entry that quotes <command-name>/clear</command-name>
// or <system-reminder> inside pasted feedback, or cites them inside a code block, starts with neither tag: it is shown,
// may be the title, and a search for /clear finds it.
test("an entry quoting a command tag or a reminder in pasted text or code is shown, titled and found", (t) => {
  const { roots, store } = setUp(t);
  const CLEAR =
    "<command-name>/clear</command-name>\n<command-message>clear</command-message>\n<command-args></command-args>";
  const PASTED =
    '<pasted_content id="aa11">\nFeedback from the other agent: after <command-name>/clear</command-name> the <system-reminder> block came back.\n</pasted_content>';
  const CODE = "```\n<command-name>/clear</command-name>\n<system-reminder>\n```\nWhy does this show up after a clear?";
  const sessions: [string, string][] = [
    ["7a0e2d3c-0000-4000-8000-0000000000b1", PASTED],
    ["7a0e2d3c-0000-4000-8000-0000000000b2", CODE],
  ];
  for (const [native, quoted] of sessions) {
    writeClaude(roots, native, [
      ["user", CLEAR],
      ["user", quoted],
      ["assistant", "That is a marker Claude Code writes."],
    ]);
  }
  store.syncSessions(roots);
  const listed = listedTitles(store);
  for (const [native, quoted] of sessions) {
    const read = store.readSession({ session: native, whole: true });
    assert.deepEqual(
      read.items.map((item) => item.at),
      [1, 2],
      "the local command entry is hidden, the quoting entry shown",
    );
    assert.equal(read.items[0]?.text, quoted);
    // The quoting entry is the title (whatever is shown of a pasted-content wrapper around it), in a read and a listing.
    const inside = quoted.includes("Feedback") ? "Feedback from the other agent: after" : "``` <command-name>/clear";
    assert.ok(read.title.includes(inside), read.title);
    assert.ok(read.title.includes("<command-name>/clear</command-name>"), read.title);
    assert.ok(listed.includes(read.title), `${read.title} is listed: ${listed}`);
  }
  const found = store.searchSessions({ queries: ["/clear"] });
  assert.deepEqual(
    found.mode === "hits" ? found.hits.map((hit) => [hit.title.includes("Feedback"), hit.at]).sort() : [],
    [
      [false, 1],
      [true, 1],
    ],
    "a search for /clear finds each quoting entry and no local command entry",
  );
});
