// Child for init.test.ts: calls initStore on the supplied home and emits "done" on success.
// The parent sets AGENT_WHISKER_CRASH_AT to init.building, init.filled, or init.renamed.
// Only crashPoint reads the variable; it calls process.exit(137) at the selected point.
import { writeSync } from "node:fs";
import { initStore } from "../../packages/core/src/store.ts";

const home = process.argv[2] ?? "";
initStore({ home, deviceId: "crash-test" });
writeSync(1, "done\n");
