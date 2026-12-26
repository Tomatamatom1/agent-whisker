// A session read whose refresh cannot write, because another process holds the write lock on truth/sessions.db,
// answers from the retained copy with an optional marker saying it was not refreshed, instead of failing Busy. The lock
// is held by a child process (BEGIN IMMEDIATE) with a kill deadline. The read first waits out SQLite's busy timeout
// (about five seconds), so the test allows for it. The marker's name is not fixed by the contract: the test finds it
// as the key the busy answer has and the answer after the lock is released does not.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { openStore, type SessionReadResult, type SessionRoots } from "../../packages/core/src/index.ts";
import { type MadeUp, type Step, writeClaude } from "../helpers/session-writers.ts";
import { newStore, startChild, tempDir } from "./store-helpers.ts";

const NOW = Date.UTC(2026, 4, 1);

const say = (n: number, role: "user" | "assistant", text: string): Step => ({
  time: `2026-03-01T12:00:${String(n).padStart(2, "0")}.000Z`,
  say: role,
  text,
});

const GROWING: MadeUp = {
  id: "5e0e2d3c-0000-4000-8000-0000000000a1",
  cwd: "/made/up/orchard",
  steps: [say(1, "user", "Which pears ripen first?"), say(2, "assistant", "The early pears ripen first.")],
};
const STEADY: MadeUp = {
  id: "5e0e2d3c-0000-4000-8000-0000000000b2",
  cwd: "/made/up/meadow",
  steps: [say(1, "user", "Where do the bees sleep?"), say(2, "assistant", "The bees sleep in the hive.")],
};

test("a read that cannot refresh answers from the retained copy and says so", {
  timeout: 90_000,
}, async (t: TestContext) => {
  const root = tempDir(t);
  const roots: SessionRoots = {
    claude: join(root, "agents", "claude", "projects"),
    codex: join(root, "agents", "codex", "sessions"),
    pi: join(root, "agents", "pi", "agent", "sessions"),
    antigravity: join(root, "agents", "antigravity"),
    dsh: join(root, "agents", "dsh"),
  };
  for (const dir of Object.values(roots)) mkdirSync(dir, { recursive: true });
  const home = newStore(root);
  const store = openStore({ home, now: () => NOW, yieldCheck: false });
  t.after(() => store.close());

  writeClaude(roots, GROWING);
  writeClaude(roots, STEADY);
  store.syncSessions(roots);
  const retained = store.readSession({ session: GROWING.id, whole: true });
  assert.equal(retained.entries, 2);
  const steadyRetained = store.readSession({ session: STEADY.id, whole: true });
  const keysBefore = new Set(Object.keys(retained));

  // The source grows by one entry; its retained copy does not know it yet.
  writeClaude(roots, {
    ...GROWING,
    steps: [...GROWING.steps, say(3, "assistant", "The grownentrymarker pears come last.")],
  });

  const holder = startChild(t, "hold-write-lock.ts", [join(home, "truth", "sessions.db"), "stdin"], {
    lifetimeMs: 30_000,
    stdin: "pipe",
  });
  await holder.waitForLine((line) => line === "holding", 10_000);

  // A read of an unchanged session needs no refresh and is unaffected: no marker, same entries.
  const steady = store.readSession({ session: STEADY.id, whole: true });
  assert.deepEqual(steady, steadyRetained, "an unchanged session reads as before, with no marker");

  // The grown session: no error, the retained entries, and a marker.
  let answer: SessionReadResult | undefined;
  assert.doesNotThrow(() => {
    answer = store.readSession({ session: GROWING.id, whole: true });
  }, "a read that cannot write does not throw");
  assert.ok(answer, "an answer");
  assert.equal(answer.entries, 2, "the answer is the retained copy");
  assert.ok(
    answer.items.every((item) => !item.text.includes("grownentrymarker")),
    "the grown entry is absent",
  );
  const extra = Object.keys(answer).filter((key) => !keysBefore.has(key));
  assert.ok(extra.length >= 1, `the answer carries a marker; its keys: ${Object.keys(answer).join(", ")}`);
  const marker = extra[0] as string;
  assert.ok((answer as Record<string, unknown>)[marker], `marker ${marker} is set`);

  // After the child releases the lock, the next read refreshes: the grown entry appears and no marker is set.
  holder.proc.stdin?.end();
  const exit = await holder.exited;
  assert.equal(exit.code, 0, holder.stderr());
  const fresh = store.readSession({ session: GROWING.id, whole: true });
  assert.equal(fresh.entries, 3);
  assert.ok(
    fresh.items.some((item) => item.text.includes("grownentrymarker")),
    "the grown entry is included",
  );
  assert.equal((fresh as Record<string, unknown>)[marker], undefined, "no marker once refreshed");
  assert.deepEqual(
    Object.keys(fresh).filter((key) => !keysBefore.has(key)),
    [],
    "no extra key",
  );
});
