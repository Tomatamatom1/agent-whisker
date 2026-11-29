// Crash-lock test child: holds service.lock independently so lock release is not judged by the service under test.
// Takes an initialized data directory; the parent uses startChild's SIGKILL deadline and awaits exit during cleanup.
// Also exits after 15 seconds; never runs launchctl, reads user settings, or writes outside the temporary data directory.
import { mkdirSync, writeSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const home = process.argv[2];
if (home === undefined) throw new Error("home is required");
mkdirSync(join(home, "run"), { recursive: true, mode: 0o700 });
const db = new DatabaseSync(join(home, "run", "service.lock"), { timeout: 0 });
db.exec("BEGIN EXCLUSIVE");
writeSync(1, "holding\n");
setTimeout(() => {
  db.close();
}, 15_000);
