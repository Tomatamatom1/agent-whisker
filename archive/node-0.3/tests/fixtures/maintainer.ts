// Child for barrier.test.ts: runs withMaintenance once as a maintainer.
// Usage: <home> <holdMs> <deadlineMs> <peer|alone>.
// holdMs is the synchronous time inside fn holding the exclusive lock (at most 10 s).
// deadlineMs bounds the wait for the exclusive lock.
// peer waits up to 10 s at fn entry for another .req in maintenance/ before counting holdMs,
// deterministically placing another maintainer in the queue while this one holds the lock; alone skips this.
// Synchronous output: "holding" at fn entry with the exclusive lock.
// Final JSON is { ok: true, start, end, sawPeer, request }; start/end are fn's Date.now() times,
// request is this maintainer's request filename. StoreError produces { ok: false, code }.
import { readdirSync, writeSync } from "node:fs";
import { basename, join } from "node:path";
import { withMaintenance } from "../../packages/core/src/barrier.ts";
import { sleepSync } from "../../packages/core/src/db.ts";
import { StoreError } from "../../packages/core/src/errors.ts";

const say = (line: string): void => {
  writeSync(1, `${line}\n`);
};

const [home = "", holdText = "0", deadlineText = "10000", peerMode = "alone"] = process.argv.slice(2);
const holdMs = Math.min(Number(holdText) || 0, 10_000);
const deadlineMs = Number(deadlineText);

try {
  const result = withMaintenance(
    home,
    (ctx) => {
      const start = Date.now();
      say("holding");
      const own = basename(ctx.requestFile);
      let sawPeer = false;
      if (peerMode === "peer") {
        // Bounded to 500 polls × 20 ms = 10 seconds.
        for (let i = 0; i < 500 && !sawPeer; i++) {
          sawPeer = readdirSync(join(home, "maintenance")).some((name) => name.endsWith(".req") && name !== own);
          if (!sawPeer) sleepSync(20);
        }
      }
      sleepSync(holdMs);
      return { start, end: Date.now(), sawPeer, request: own };
    },
    { deadlineMs },
  );
  say(JSON.stringify({ ok: true, ...result }));
} catch (error) {
  if (!(error instanceof StoreError)) throw error;
  say(JSON.stringify({ ok: false, code: error.code }));
}
