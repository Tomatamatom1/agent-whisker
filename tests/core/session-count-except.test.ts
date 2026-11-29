// Tests the `exceptSession` field of store.countSessions: a session id (agent-whisker's) or a source's own id whose
// entries are not counted, so that a caller can leave out the session it is itself part of. Sessions are made-up files
// under a temporary directory; no real store or session is read.
import assert from "node:assert/strict";
import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import type { SessionRoots } from "../../packages/core/src/index.ts";
import { openStore, type Store } from "../../packages/core/src/store.ts";
import { writeClaude } from "../helpers/session-writers.ts";
import { newStore, tempDir } from "./store-helpers.ts";

const FIRST = "1a000000-0000-4000-8000-000000000001";
const SECOND = "1a000000-0000-4000-8000-000000000002";
const THIRD = "1a000000-0000-4000-8000-000000000003";
const FIRST_AT = Date.UTC(2026, 2, 1, 9, 0);
const SECOND_AT = Date.UTC(2026, 2, 5, 9, 0);

/** A synced store with two sessions that hold "tyres" and a third that holds neither word; each id as it is recorded. */
function setUp(t: TestContext): { store: Store; ids: Record<string, string> } {
  const root = realpathSync(tempDir(t));
  const homeDir = join(root, "home");
  const roots: SessionRoots = {
    claude: join(homeDir, ".claude", "projects"),
    codex: join(homeDir, ".codex", "sessions"),
    pi: join(homeDir, ".pi", "agent", "sessions"),
    antigravity: join(homeDir, ".gemini"),
    dsh: join(homeDir, ".dsh", "sessions"),
  };
  const cwd = join(root, "work", "garage");
  for (const dir of [cwd, roots.antigravity, roots.dsh]) mkdirSync(dir, { recursive: true });
  const store = openStore({ home: newStore(root, "store"), yieldCheck: false });
  t.after(() => store.close());
  const say = (id: string, time: Date, text: string) =>
    writeClaude(roots, { id, cwd, steps: [{ time: time.toISOString(), say: "user", text }] });
  say(FIRST, new Date(FIRST_AT), "Check the tyres before the trip");
  say(SECOND, new Date(SECOND_AT), "Swap the tyres on the van");
  say(THIRD, new Date(Date.UTC(2026, 2, 9, 9, 0)), "Oil the hinges");
  store.syncSessions(roots);
  const found = store.searchSessions({ limit: 100 });
  assert.equal(found.mode, "sessions");
  const sessions = found.mode === "sessions" ? found.sessions : [];
  assert.equal(sessions.length, 3);
  const ids: Record<string, string> = {};
  for (const s of sessions) {
    const title = s.title ?? "";
    if (title.includes("Check")) ids.first = s.session;
    if (title.includes("Swap")) ids.second = s.session;
  }
  assert.ok(ids.first && ids.second, "both sessions found by title");
  return { store, ids };
}

test("exceptSession leaves one session's entries out, named by its session id or by the source's own id", (t) => {
  const { store, ids } = setUp(t);
  const all = store.countSessions({ queries: ["tyres"] });
  assert.equal(all.sessions, 2);
  assert.equal(all.lastMs, SECOND_AT);
  for (const name of [ids.second as string, SECOND]) {
    const left = store.countSessions({ queries: ["tyres"], exceptSession: name });
    assert.equal(left.sessions, 1, name);
    assert.equal(left.lastMs, FIRST_AT, name);
    assert.equal(left.syncedMs, all.syncedMs, name);
  }
  for (const name of [ids.first as string, FIRST]) {
    const left = store.countSessions({ queries: ["tyres"], exceptSession: name });
    assert.equal(left.sessions, 1, name);
    assert.equal(left.lastMs, SECOND_AT, name);
  }
});

test("exceptSession naming no session excludes nothing and throws nothing", (t) => {
  const { store } = setUp(t);
  const all = store.countSessions({ queries: ["tyres"] });
  for (const name of ["no-such-session", "1a000000-0000-4000-8000-0000000000ff", "x".repeat(200)]) {
    assert.deepEqual(store.countSessions({ queries: ["tyres"], exceptSession: name }), all, name);
  }
  // The session named holds no word of the query: nothing changes either.
  assert.deepEqual(store.countSessions({ queries: ["tyres"], exceptSession: THIRD }), all);
});

test("left out, or set to undefined, countSessions counts as before", (t) => {
  const { store } = setUp(t);
  for (const queries of [["tyres"], ["tyres van"], ["hinges"], ["absentword"]]) {
    assert.deepEqual(
      store.countSessions({ queries, exceptSession: undefined }),
      store.countSessions({ queries }),
      queries.join(" "),
    );
  }
});
