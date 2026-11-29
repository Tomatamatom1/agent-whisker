// How each kind of connection syncs: truth/ commits with synchronous = FULL, derived files with NORMAL, both with
// F_FULLFSYNC on macOS. Read from the connections the code opens: the
// handle's, truth/sessions.db's, and the read-only peeks.
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
  openKeptSessionsDb,
  peekIndexDb,
  peekKeptSessionsDb,
  peekSessionsDb,
  storePaths,
} from "../../packages/core/src/db.ts";
import { asHandle, openStore } from "../../packages/core/src/store.ts";
import { newStore, tempDir } from "./store-helpers.ts";

const fullfsync = process.platform === "darwin" ? 1 : 0;
/** PRAGMA synchronous: 2 is FULL, 1 is NORMAL; derived files skip fullfsync since they rebuild from truth/. */
const TRUTH = { synchronous: 2, fullfsync, checkpoint_fullfsync: fullfsync };
const DERIVED = { synchronous: 1, fullfsync: 0, checkpoint_fullfsync: 0 };

function settings(db: DatabaseSync | null): Record<string, number> {
  assert.ok(db !== null, "the file exists and is initialized");
  const read = (name: string) => Number(db.prepare(`PRAGMA ${name}`).get()?.[name]);
  return {
    synchronous: read("synchronous"),
    fullfsync: read("fullfsync"),
    checkpoint_fullfsync: read("checkpoint_fullfsync"),
  };
}

test("truth/ connections sync each commit and derived connections only their checkpoints", (t) => {
  const home = newStore(tempDir(t));
  const paths = storePaths(home);
  const store = openStore({ home, yieldCheck: false });
  t.after(() => store.close());
  asHandle(store).run((ctx) => {
    assert.deepEqual(settings(ctx.journal), TRUTH, "journal.db");
    assert.deepEqual(settings(ctx.state), DERIVED, "state.db");
    assert.deepEqual(settings(ctx.index()), DERIVED, "index.db");
    assert.deepEqual(settings(ctx.sessions()), DERIVED, "derived/sessions.db");
    const kept = openKeptSessionsDb(paths.keptSessions, { check: true });
    try {
      assert.deepEqual(settings(kept), TRUTH, "truth/sessions.db");
    } finally {
      kept.close();
    }
    for (const [file, peek, expected] of [
      ["index.db", () => peekIndexDb(paths.index, { check: true }), DERIVED],
      ["derived/sessions.db", () => peekSessionsDb(paths.sessions, { check: true }), DERIVED],
      ["truth/sessions.db", () => peekKeptSessionsDb(paths.keptSessions, { check: true }), TRUTH],
    ] as const) {
      const db = peek();
      try {
        assert.deepEqual(settings(db), expected, `${file} peeked`);
      } finally {
        db?.close();
      }
    }
  });
});
