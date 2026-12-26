// Rebuilds derived databases in a child for crash-matrix tests; errors print only their codes.
import { writeSync } from "node:fs";
import { StoreError } from "../../packages/core/src/errors.ts";
import { rebuildDerived } from "../../packages/core/src/recovery.ts";

const [home = "", op = ""] = process.argv.slice(2);
try {
  if (op !== "rebuild") throw new Error("unknown op");
  rebuildDerived({ home });
  writeSync(1, "result null\n");
} catch (error) {
  if (!(error instanceof StoreError)) throw error;
  writeSync(1, `error ${error.code}\n`);
  process.exit(2);
}
