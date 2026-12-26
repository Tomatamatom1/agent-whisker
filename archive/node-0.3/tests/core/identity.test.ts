// Test that store.identity returns the device id of the temporary store. init, install's init step and doctor print it.
import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { initStore, openStore } from "../../packages/core/src/store.ts";
import { tempDir, throwsStoreError } from "./store-helpers.ts";

// identity holds the device id init stored and nothing else. Closed handles fail with Closed, and a journal without a
// device id reports Corrupt for journal.db without returning partial data.
test("identity reports the device", (t) => {
  const home = join(tempDir(t), "home");
  initStore({ home, deviceId: "probe-device" });

  const store = openStore({ home, yieldCheck: false });
  try {
    assert.deepEqual(store.identity(), { deviceId: "probe-device" });

    // Remove the device id through an independent connection to simulate corruption; identity must fail rather than
    // return partial data.
    const raw = new DatabaseSync(join(home, "truth", "journal.db"));
    try {
      raw.prepare("DELETE FROM meta WHERE key = 'device_id'").run();
    } finally {
      raw.close();
    }
    throwsStoreError(() => store.identity(), "Corrupt", { file: "journal.db" });
  } finally {
    store.close();
  }
  throwsStoreError(() => store.identity(), "Closed");
});
