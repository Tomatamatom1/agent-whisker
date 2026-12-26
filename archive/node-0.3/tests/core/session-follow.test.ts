// followSessionFile: a session's file found under its root by the
// session id, its version as the row's reader stamps it, and the entries its reader makes of it, counted read-only and
// in memory: resumed after an append, unchanged by lines that make no entry, parsed again after a rewrite. Made-up
// Claude Code and Codex files, and an Antigravity database written at test time, changing through its -wal while a
// writer holds it open. No store is opened.
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { followSessionFile } from "../../packages/core/src/index.ts";
import { parseSessionFile, sessionIdOf } from "../../packages/core/src/session-files.ts";
import { appendSteps, assistantStep, userStep, writeConversation, writeSummaries } from "./antigravity-fixtures.ts";
import { tempDir } from "./store-helpers.ts";

const NATIVE = "5f5f5f5f-0000-4000-8000-00000000005f";
const T0 = Date.UTC(2026, 10, 20, 9);

/** A Claude Code line of entry i: user and assistant in turn. */
function claudeLine(i: number): string {
  const user = i % 2 === 0;
  return JSON.stringify({
    type: user ? "user" : "assistant",
    sessionId: NATIVE,
    timestamp: new Date(T0 + i * 1000).toISOString(),
    cwd: "/made/up/orchard",
    isSidechain: false,
    uuid: `u-${i}`,
    parentUuid: null,
    message: user
      ? { role: "user", content: `Prune row ${i}?` }
      : { role: "assistant", content: [{ type: "text", text: `Row ${i} is pruned.` }] },
  });
}

const lines = (from: number, n: number): string =>
  Array.from({ length: n }, (_, k) => `${claudeLine(from + k)}\n`).join("");

/** A Claude Code root holding one session of n entries; its path, rel and session id. */
function claudeRoot(root: string, n: number): { path: string; rel: string; id: string } {
  const rel = `-made-up-orchard/${NATIVE}.jsonl`;
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, lines(0, n));
  return { path, rel, id: sessionIdOf("claude", rel) };
}

test("follow: the file is found by the session id under the root, and none for another id", (t) => {
  const root = tempDir(t);
  const { path, id } = claudeRoot(root, 4);
  const followed = followSessionFile("claude", root, id, Date.now);
  assert.equal(followed?.path, path);
  assert.equal(followSessionFile("claude", root, "claude-0000000000000000", Date.now), null);
  assert.equal(followSessionFile("claude", join(root, "absent"), id, Date.now), null);
});

test("follow: entries are a full parse's count, grow with an append, and lines that make no entry change nothing", (t) => {
  const root = tempDir(t);
  const { path, rel, id } = claudeRoot(root, 4);
  const followed = followSessionFile("claude", root, id, Date.now);
  assert.ok(followed !== null);
  assert.equal(followed.entries(), parseSessionFile("claude", path, rel, id, Date.now())?.session?.entries.length);
  assert.equal(followed.entries(), 4);
  const before = followed.version();
  appendFileSync(path, lines(4, 2));
  assert.notDeepEqual(followed.version(), before);
  assert.equal(followed.entries(), 6);
  // A system line and an attachment line, as Claude Code writes them beside entries, make none.
  appendFileSync(
    path,
    `${JSON.stringify({ type: "system", sessionId: NATIVE, cwd: "/made/up/orchard", timestamp: new Date(T0 + 7000).toISOString() })}\n`,
  );
  appendFileSync(path, `${JSON.stringify({ type: "attachment", sessionId: NATIVE, cwd: "/made/up/orchard" })}\n`);
  assert.equal(followed.entries(), 6);
  // Half a line is held back, as sync holds it back, until its newline comes.
  const half = claudeLine(6);
  appendFileSync(path, half.slice(0, 40));
  assert.equal(followed.entries(), 6);
  appendFileSync(path, `${half.slice(40)}\n`);
  assert.equal(followed.entries(), 7);
  // A rewritten file is parsed again in full.
  writeFileSync(path, lines(0, 3));
  assert.equal(followed.entries(), 3);
  rmSync(path);
  assert.equal(followed.version(), null);
  assert.equal(followed.entries(), null);
});

test("follow: a Codex file grows by its response items, not by its event lines", (t) => {
  const root = tempDir(t);
  const rel = `2026/11/20/rollout-2026-11-20T09-00-00-${NATIVE}.jsonl`;
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  const item = (i: number, role: "user" | "assistant") =>
    `${JSON.stringify({
      timestamp: new Date(T0 + i * 1000).toISOString(),
      type: "response_item",
      payload: {
        type: "message",
        role,
        content: [{ type: role === "user" ? "input_text" : "output_text", text: `Graft ${i}` }],
      },
    })}\n`;
  const meta = JSON.stringify({
    timestamp: new Date(T0).toISOString(),
    type: "session_meta",
    payload: { id: NATIVE, timestamp: new Date(T0).toISOString(), cwd: "/made/up/orchard" },
  });
  writeFileSync(path, `${meta}\n${item(1, "user")}${item(2, "assistant")}`);
  const followed = followSessionFile("codex", root, sessionIdOf("codex", rel), Date.now);
  assert.ok(followed !== null);
  assert.equal(followed.entries(), 2);
  appendFileSync(
    path,
    `${JSON.stringify({ timestamp: new Date(T0 + 3000).toISOString(), type: "event_msg", payload: { type: "token_count" } })}\n`,
  );
  assert.equal(followed.entries(), 2);
  appendFileSync(path, item(4, "assistant"));
  assert.equal(followed.entries(), 3);
});

test("follow: an Antigravity database changes through its -wal; its stamp and its entries follow, unfinished steps held back", (t) => {
  const root = tempDir(t);
  const conversation = "a2000000-0000-4000-8000-000000000002";
  const install = join(root, "antigravity-cli");
  const rel = `antigravity-cli/conversations/${conversation}.db`;
  const path = join(root, rel);
  const minute = (m: number) => T0 + m * 60_000;
  writeConversation(path, [
    userStep(minute(0), "Which rootstock for the pears?"),
    assistantStep(minute(1), { reply: "Quince A suits them." }),
  ]);
  writeSummaries(install, [{ id: conversation, title: "Pear rootstock", workspace: "file:///made/up/orchard" }]);
  const clock = { now: Date.now() };
  const followed = followSessionFile("antigravity", root, sessionIdOf("antigravity", rel), () => clock.now);
  assert.ok(followed !== null);
  assert.equal(followed.entries(), 2);
  const before = followed.version();
  const main = statSync(path);
  // A writer that keeps the database open: what it adds is in the -wal, and the database file itself is unchanged.
  const writer = new DatabaseSync(path);
  t.after(() => writer.close());
  appendSteps(
    writer,
    [userStep(minute(2), "And the spacing?"), assistantStep(minute(3), { reply: "Four metres apart." })],
    2,
  );
  assert.ok(existsSync(`${path}-wal`));
  assert.deepEqual([statSync(path).size, statSync(path).mtimeMs], [main.size, main.mtimeMs]);
  assert.notDeepEqual(followed.version(), before);
  assert.equal(followed.entries(), 4);
  // A step the client has not finished is held back while the database keeps changing, then taken once it is quiet.
  appendSteps(writer, [userStep(minute(4), "One more thing", "both", 2)], 4);
  assert.equal(followed.entries(), 4);
  clock.now += 24 * 60 * 60 * 1000;
  assert.equal(followed.entries(), 5);
});
