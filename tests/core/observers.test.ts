// Observers are handle-local; empty or omitted options preserve behavior, and callers handle callback errors.
import assert from "node:assert/strict";
import { test } from "node:test";
import { StoreError } from "../../packages/core/src/errors.ts";
import { openStore } from "../../packages/core/src/store.ts";
import { newStore, tempDir } from "./store-helpers.ts";

test("operation observers are explicit and isolated between handles", (t) => {
  const home = newStore(tempDir(t));
  let reads = 0;
  const watched = openStore({
    home,
    yieldCheck: false,
    observers: { index: { afterStateRead: () => reads++ } },
  });
  const ordinary = openStore({ home, yieldCheck: false });
  const empty = openStore({ home, yieldCheck: false, observers: {} });
  t.after(() => {
    watched.close();
    ordinary.close();
    empty.close();
  });
  ordinary.syncIndex();
  empty.syncIndex();
  assert.equal(reads, 0);
  watched.syncIndex();
  assert.equal(reads, 1);
  ordinary.syncIndex();
  assert.equal(reads, 1);
});

test("an observer error propagates without affecting an uninjected handle", (t) => {
  const home = newStore(tempDir(t));
  const failure = new StoreError("Busy", "injected observation failure");
  const watched = openStore({
    home,
    yieldCheck: false,
    observers: {
      index: {
        afterStateRead: () => {
          throw failure;
        },
      },
    },
  });
  const ordinary = openStore({ home, yieldCheck: false });
  t.after(() => {
    watched.close();
    ordinary.close();
  });
  assert.throws(
    () => watched.syncIndex(),
    (error) => error === failure,
  );
  assert.doesNotThrow(() => ordinary.syncIndex());
});

test("blob I/O observation uses an explicit Host and stays isolated", (t) => {
  const home = newStore(tempDir(t));
  let writes = 0;
  const failure = new Error("injected file observation failure");
  const watched = openStore({
    home,
    yieldCheck: false,
    observers: { host: { storeIO: { blobs: { beforeRename: () => writes++ } } } },
  });
  const ordinary = openStore({ home, yieldCheck: false });
  const empty = openStore({ home, yieldCheck: false, observers: { host: { storeIO: {} } } });
  const failing = openStore({
    home,
    yieldCheck: false,
    observers: {
      host: {
        storeIO: {
          blobs: {
            beforeRename: () => {
              throw failure;
            },
          },
        },
      },
    },
  });
  t.after(() => {
    watched.close();
    ordinary.close();
    empty.close();
    failing.close();
  });
  ordinary.blobs.put(Buffer.from("ordinary"));
  empty.blobs.put(Buffer.from("empty"));
  assert.equal(writes, 0);
  watched.blobs.put(Buffer.from("watched"));
  assert.equal(writes, 1);
  assert.throws(
    () => failing.blobs.put(Buffer.from("failing")),
    (error) => error === failure,
  );
  assert.doesNotThrow(() => ordinary.blobs.put(Buffer.from("after failure")));
  assert.equal(writes, 1);
});
