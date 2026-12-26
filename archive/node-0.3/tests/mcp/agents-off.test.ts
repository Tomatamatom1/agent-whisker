// Tests for a program left out of the agent list the MCP server is given (the CLI gives it the one in force, from
// AGENT_WHISKER_AGENTS or the launcher's line): the instructions' session map leaves it out, session_search neither
// finds nor lists it and says so when asked for it by name, and session_read does not open its sessions. Every session
// file and store is made up.
import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { agentsSetting, sessionRoots } from "../../packages/core/src/index.ts";
import { claudeSession, codexSession, type World } from "../cli/hook-helpers.ts";
import { type Library, library, startServer, withStore } from "./mcp-helpers.ts";

const CWD = "/work/orchard";

/** A library with one Claude Code and one Codex session naming a lantern, synced with every program on. */
function orchard(t: TestContext): Library & { codexId: string } {
  const lib = library(t);
  const w = { homeDir: lib.homeDir } as World;
  claudeSession(w, {
    native: "c1",
    cwd: CWD,
    title: "the lantern by the gate",
    entries: 2,
    start: "2026-03-01T10:00:00.000Z",
  });
  codexSession(w, {
    native: "x1",
    cwd: CWD,
    title: "a lantern for the shed",
    entries: 2,
    start: "2026-03-02T10:00:00.000Z",
  });
  const codexId = withStore(lib.home, (store) => {
    store.syncSessions(sessionRoots({}, lib.homeDir));
    const listed = store.searchSessions({ harness: "codex" });
    return listed.mode === "sessions" ? (listed.sessions[0]?.session ?? "") : "";
  });
  return { ...lib, codexId };
}

test("with codex off, the map, session_search and session_read leave Codex out", async (t) => {
  const lib = orchard(t);
  // The server goes by the list it is given (every program here), never by the variable in its environment.
  const every = startServer(t, lib.host("/work", { env: { AGENT_WHISKER_AGENTS: "claude" } }));
  const shown = (await every.initialize({ roots: false })) as { result: { instructions: string } };
  assert.match(shown.result.instructions, /^- Codex: 1 session, /m);

  const client = startServer(t, lib.host("/work"), { agents: agentsSetting("claude") });
  const init = (await client.initialize({ roots: false })) as { result: { instructions: string } };
  assert.doesNotMatch(init.result.instructions, /^- Codex:/m);
  assert.match(init.result.instructions, /^- Claude Code: 1 session, /m);

  const found = await client.call("session_search", { queries: ["lantern"] });
  assert.equal(found.isError, false, found.text);
  assert.ok(found.text.includes("the lantern by the gate") && !found.text.includes("for the shed"), found.text);
  const named = await client.call("session_search", { queries: ["lantern"], harness: "codex" });
  const note = (named.value as { note?: string }).note ?? "";
  assert.ok(
    note.includes(
      "Codex is off for agent-whisker on this machine (AGENT_WHISKER_AGENTS), so its sessions are not searched.",
    ),
    note,
  );
  const missed = await client.call("session_search", { queries: ["zeppelin"] });
  const miss = (missed.value as { note?: string }).note ?? "";
  assert.ok(miss.includes("Claude Code") && !miss.includes("Codex"), miss);
  const read = await client.call("session_read", { session: lib.codexId });
  assert.equal(read.isError, true);
  assert.match(read.text, /it is a Codex session, and Codex is off for agent-whisker on this machine/);
});
