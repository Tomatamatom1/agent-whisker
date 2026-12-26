// Takes the write lock of the SQLite database at argv[2] (BEGIN IMMEDIATE), prints "holding", keeps it for argv[3]
// milliseconds (at most 25 s) or until stdin closes when argv[3] is "stdin", then commits and exits.
import { writeSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const [path = "", holdText = "3000"] = process.argv.slice(2);
const db = new DatabaseSync(path, { timeout: 5_000 });
db.exec("BEGIN IMMEDIATE");
writeSync(1, "holding\n");

let released = false;
function release(): void {
  if (released) return;
  released = true;
  db.exec("COMMIT");
  db.close();
}

if (holdText === "stdin") {
  const timer = setTimeout(release, 25_000);
  process.stdin.resume();
  process.stdin.once("end", () => {
    clearTimeout(timer);
    release();
  });
} else {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(Number(holdText) || 3_000, 25_000));
  release();
}
