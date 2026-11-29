// Child for replay.test.ts: opens a store, reads store.state.projects once in the sensitive view, then closes.
// The parent selects project.written or project.committed with AGENT_WHISKER_CRASH_AT.
// Only crashPoint reads it; the chosen projector crash exits 137.
// A surviving read emits "read <project count>" and exits 0, showing that projection did not reach the crash point.
// The parent's startChild sets a SIGKILL deadline; there are no loops here.
import { writeSync } from "node:fs";
import { openStore } from "../../packages/core/src/store.ts";

const home = process.argv[2] ?? "";
const store = openStore({ home, yieldCheck: false });
const projects = store.state.projects({ maxTier: "sensitive" });
store.close();
// Write synchronously, as in crash-point.ts: process.exit does not flush async stdout.
writeSync(1, `read ${projects.length}\n`);
