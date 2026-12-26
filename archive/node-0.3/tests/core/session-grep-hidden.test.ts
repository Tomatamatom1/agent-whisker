// Contract tests for what store.grepSessions leaves out and keeps by the session's identity: an entry that session
// search and read hide (a Claude Code local command's echo) is not searched, and a project's sessions include one
// recorded under a path the project owns outside its directory. Written from the contract. Made-up sessions only,
// synced into a temporary store.
//
// The hiding test is the SHOWN_ENTRY condition in sessions.ts, which visitRetainedSessions applies to the entry query:
// remove it from that query and the hidden-entry test fails, because the hidden entry then counts and is listed.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { openStore, type SessionRoots, type Store } from "../../packages/core/src/index.ts";
import { type MadeUp, writeClaude } from "../helpers/session-writers.ts";
import { newStore, tempDir } from "./store-helpers.ts";

type Step = MadeUp["steps"][number];
const user = (time: string, text: string): Step => ({ time, say: "user", text });
const assistant = (time: string, text: string): Step => ({ time, say: "assistant", text });

const MIXED = "1b000000-0000-4000-8000-000000000001";
const ONLY_HIDDEN = "1b000000-0000-4000-8000-000000000002";
const ELSEWHERE = "1b000000-0000-4000-8000-000000000004";
const OWNED = "1b000000-0000-4000-8000-000000000005";

const ECHO = (word: string): string => `<local-command-stdout>${word} echoed by a local command</local-command-stdout>`;

function setUp(t: TestContext): { roots: SessionRoots; root: string; store: Store } {
  const root = tempDir(t);
  const roots: SessionRoots = {
    claude: join(root, "agents", "claude"),
    codex: join(root, "agents", "codex"),
    pi: join(root, "agents", "pi"),
    antigravity: root,
    dsh: root,
  };
  for (const dir of [roots.claude, roots.codex, roots.pi]) mkdirSync(dir, { recursive: true });
  const home = newStore(root);
  const store = openStore({ home, yieldCheck: false });
  t.after(() => store.close());
  return { roots, root, store };
}

test("an entry that session search and read hide is not searched by grepSessions", (t) => {
  const { roots, store } = setUp(t);
  writeClaude(roots, {
    id: MIXED,
    cwd: "/made/up/orchard",
    steps: [
      user("2026-04-01T10:00:00.000Z", ECHO("zebrafinch")),
      user("2026-04-01T10:01:00.000Z", "The zebrafinch question that is shown"),
      assistant("2026-04-01T10:02:00.000Z", "an answer"),
    ],
  });
  writeClaude(roots, {
    id: ONLY_HIDDEN,
    cwd: "/made/up/orchard",
    steps: [user("2026-04-02T10:00:00.000Z", ECHO("zebrafinch"))],
  });
  store.syncSessions(roots);

  // The premise: search and read really hide it, so the test is about the same condition.
  const mixed = store.readSession({ session: MIXED, at: 0, before: 0, after: 0 }).session;
  assert.equal(store.readSession({ session: MIXED, at: 0, before: 0, after: 0 }).hiddenAt, 0);
  const found = store.searchSessions({ queries: ["zebrafinch"], subagents: true });
  assert.equal(found.mode, "hits");
  const searchHits = found.mode === "hits" ? found.hits : [];
  assert.deepEqual(
    searchHits.map((hit) => [hit.session, hit.at]),
    [[mixed, 1]],
    "search finds only the shown entry",
  );

  const answer = store.grepSessions({ pattern: "zebrafinch" });
  assert.equal(answer.entries, 1, "only the shown entry counts");
  assert.equal(answer.matched, 1);
  assert.equal(answer.returned, 1);
  assert.deepEqual(
    answer.sessions.map((s) => [s.session, s.matches.map((m) => m.text)]),
    [[mixed, ["The zebrafinch question that is shown"]]],
  );
  assert.equal(answer.searched, 2, "the shown entries of the mixed session are read; the hidden ones are not");
  assert.equal(answer.searchedSessions, 1, "a session that holds only hidden entries is not counted");
  // The same with the listing of sessions, and with a pattern only the hidden text holds.
  assert.equal(store.grepSessions({ pattern: "zebrafinch", list: "sessions" }).matched, 1);
  const none = store.grepSessions({ pattern: "echoed by a local command" });
  assert.equal(none.entries, 0);
  assert.equal(none.matched, 0);
  assert.deepEqual(none.sessions, []);
});

test("projectCwd keeps a registered project's sessions, including one recorded under a path the project owns", (t) => {
  const { roots, root, store } = setUp(t);
  const projectRoot = join(root, "renamed");
  mkdirSync(projectRoot);
  const { projectId } = store.addProject({ root: projectRoot, actor: "human", entry: "test" });
  const owned = "/made/up/old-name/compost";
  store.append({
    scope: `project:${projectId}`,
    tier: "open",
    stream: "registry",
    kind: "project.alias",
    subject: projectId,
    actor: "human",
    entry: "test",
    payload: { alias: { type: "path", value: owned, deviceId: store.identity().deviceId } },
  });
  const step = (n: number): Step[] => [user(`2026-04-0${n}T10:00:00.000Z`, "the quince valve")];
  writeClaude(roots, { id: OWNED, cwd: owned, steps: step(2) });
  writeClaude(roots, { id: ELSEWHERE, cwd: "/made/up/other", steps: step(3) });
  store.syncSessions(roots);

  const cwds = (query: { projectCwd?: string }): string[] =>
    store.grepSessions({ pattern: "quince", ...query }).sessions.map((s) => s.cwd);
  assert.deepEqual(cwds({}).sort(), [owned, "/made/up/other"].sort());
  const inProject = store.grepSessions({ pattern: "quince", projectCwd: projectRoot });
  assert.deepEqual(
    inProject.sessions.map((s) => s.cwd),
    [owned],
    "the session under the owned path, outside the directory's prefix, and not the other",
  );
  assert.equal(inProject.entries, 1);
  assert.equal(inProject.searchedSessions, 1);
  assert.equal(inProject.noProject, undefined, "a registered project matches");
});
