// Child for crashpoints.test.ts: calls crashPoint for each command-line name in order.
// Emits "passed <name>" after each surviving call, then "done" after all calls.
// Exit 137 and the last passed name locate a crash; exit 0 with "done" means no crash.
// InternalError emits "internal <name>" and exits 3, distinct from both outcomes.
// The parent sets AGENT_WHISKER_CRASH_AT; only crashPoint reads it.
import { writeSync } from "node:fs";
import { type CrashPointName, crashPoint } from "../../packages/core/src/crashpoints.ts";
import { InternalError } from "../../packages/core/src/errors.ts";

// Write synchronously: process.exit(137) does not flush async stdout, so console.log to a pipe may lose lines.
const say = (line: string): void => {
  writeSync(1, `${line}\n`);
};

for (const name of process.argv.slice(2)) {
  try {
    crashPoint(name as CrashPointName);
  } catch (error) {
    if (error instanceof InternalError) {
      say(`internal ${name}`);
      process.exit(3);
    }
    throw error;
  }
  say(`passed ${name}`);
}
say("done");
