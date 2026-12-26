// A session whose user entries are all Claude Code local commands, over MCP: no part of a session_read answer around
// a hidden entry, nor of a session_search listing, carries the hidden entries' text; the title is empty.
// Made-up session files under a temporary home only.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import { sessionRoots } from "../../packages/core/src/index.ts";
import { library, startServer, withStore } from "./mcp-helpers.ts";

const NATIVE = "7b0e2d3c-0000-4000-8000-000000000007";

/** Text that only the hidden entries hold. */
const SENTINEL = "zebrasentinel";

/** One Claude Code line of role at the given minute, as JSON. */
function claudeLine(minute: number, role: "user" | "assistant", text: string): string {
  const timestamp = new Date(Date.UTC(2026, 2, 3, 10, minute)).toISOString();
  const content = role === "user" ? text : [{ type: "text", text }];
  return JSON.stringify({ type: role, sessionId: NATIVE, cwd: "/tmp/commands", timestamp, message: { role, content } });
}

test("session_read around a hidden entry of a commands-only session carries none of its text, title included", async (t: TestContext) => {
  const lib = library(t);
  const file = join(lib.homeDir, ".claude", "projects", "-tmp-commands", `${NATIVE}.jsonl`);
  mkdirSync(dirname(file), { recursive: true });
  const lines = [
    claudeLine(0, "user", `<command-name>/${SENTINEL}</command-name>\n<command-message>${SENTINEL}</command-message>`),
    claudeLine(1, "assistant", "Model set."),
    claudeLine(2, "user", `<local-command-stdout>${SENTINEL} output</local-command-stdout>`),
    claudeLine(3, "assistant", "Done."),
  ];
  writeFileSync(file, `${lines.join("\n")}\n`);
  withStore(lib.home, (store) => store.syncSessions(sessionRoots({}, lib.homeDir)));
  const client = startServer(t, lib.host(lib.elsewhere));
  await client.initialize();
  for (const at of [0, 2]) {
    const read = await client.call("session_read", { session: NATIVE, at, before: 1, after: 1 });
    assert.equal(read.isError, false, read.text);
    assert.equal((read.value as { title: string }).title, "");
    assert.ok(!read.text.includes(SENTINEL), read.text);
  }
  const listed = await client.call("session_search", {});
  assert.equal(listed.isError, false, listed.text);
  assert.ok(!listed.text.includes(SENTINEL), listed.text);
  await client.end();
});
