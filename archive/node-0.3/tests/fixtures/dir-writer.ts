// Child launched indirectly by helpers.test.ts via helper-cleanup-case.ts: continuously writes to a directory.
// Models writers that recreate deleted subdirectories, proving tempDir stops children before removing files.
// Usage: <directory> <lifetimeMs>, with lifetime 1..60000 ms.
// Each iteration recursively creates <directory>/written, recreating its parents if removed, then writes
// <directory>/written/<i % 64>, keeping at most 64 small files. Emits "writing" synchronously after the first write.
// ENOENT during deletion starts another iteration; other errors propagate (exit 1).
// Stops after at most 10000000 iterations or lifetimeMs (exit 0); the parent also sets a SIGKILL deadline.
// This local deadline still applies if helper-cleanup-case.ts dies first and its deadline no longer protects us.
import { mkdirSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";

const dir = process.argv[2] ?? "";
const lifetimeMs = Number(process.argv[3]);
if (dir === "" || !Number.isInteger(lifetimeMs) || lifetimeMs < 1 || lifetimeMs > 60_000) {
  throw new Error("usage: dir-writer.ts <dir> <lifetime between 1 and 60000 ms>");
}

const deadline = Date.now() + lifetimeMs;
const written = join(dir, "written");
let announced = false;
for (let i = 0; i < 10_000_000 && Date.now() < deadline; i++) {
  try {
    mkdirSync(written, { recursive: true });
    writeFileSync(join(written, String(i % 64)), `write ${i}\n`);
  } catch (error) {
    if ((error as { code?: unknown }).code === "ENOENT") continue;
    throw error;
  }
  if (!announced) {
    writeSync(1, "writing\n");
    announced = true;
  }
}
