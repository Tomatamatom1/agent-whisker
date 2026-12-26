// Intentionally failing node:test child for helpers.test.ts, run directly with node, not the --test dispatcher.
// node:test still reports results and exits 1. The name lacks .test.ts so the normal test glob excludes it.
// Reproduces the cleanup hazard store-helpers.ts prevents: tempDir(t) registers a directory before
// startChild(t, …) starts dir-writer.ts writing continuously, then the test fails.
// Node 26.13.1 runs t.after in registration order, so tempDir must stop and await live children before
// deleting the directory; otherwise dir-writer recreates it during removal.
// Usage: <report file>. After writing starts but before failing, writes { pid, dir } to that file.
// After this child exits, the parent uses the report to check writer exit and directory removal.
// dir-writer and startChild each have 20-second limits; startup waits at most 10 seconds.
// The parent also sets a SIGKILL deadline for this process.
import { writeFileSync } from "node:fs";
import { test } from "node:test";
import { startChild, tempDir } from "../core/store-helpers.ts";

const reportPath = process.argv[2] ?? "";
if (reportPath === "") throw new Error("usage: helper-cleanup-case.ts <report file>");

test("a test fails while its child keeps writing into its temporary directory", async (t) => {
  const dir = tempDir(t);
  const child = startChild(t, "dir-writer.ts", [dir, "20000"], { lifetimeMs: 20_000 });
  await child.waitForLine((line) => line === "writing", 10_000);
  writeFileSync(reportPath, JSON.stringify({ pid: child.proc.pid, dir }));
  throw new Error("deliberate failure while the child is still writing");
});
