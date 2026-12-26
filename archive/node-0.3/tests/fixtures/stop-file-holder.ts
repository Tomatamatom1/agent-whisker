// Test child standing in for a running service on Windows: holds service.lock like the service and, when it finds
// run/stop, removes it and exits, releasing the lock. Takes an initialized data directory. Looks at most 750 times,
// 20 ms apart (15 s); never starts a process or touches anything outside that directory.
import { existsSync, mkdirSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const home = process.argv[2];
if (home === undefined) throw new Error("home is required");
mkdirSync(join(home, "run"), { recursive: true, mode: 0o700 });
const db = new DatabaseSync(join(home, "run", "service.lock"), { timeout: 0 });
db.exec("BEGIN EXCLUSIVE");
writeSync(1, "holding\n");
let looks = 0;
const timer = setInterval(() => {
  looks += 1;
  if (existsSync(join(home, "run", "stop")) || looks >= 750) {
    rmSync(join(home, "run", "stop"), { force: true });
    clearInterval(timer);
    db.close();
  }
}, 20);
