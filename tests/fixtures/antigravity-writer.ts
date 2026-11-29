// Stands in for the Antigravity client writing to a conversation database: opens the database at argv[2], appends
// one user step for each further argument (its text) at times one minute apart from 2026-04-01 09:00 UTC on, without
// checkpointing, prints "wrote", and keeps the connection open for argv[3] milliseconds (at most 20 s) before it
// closes. Killed while holding, it leaves the -wal with data and the -shm beside the database, as a client that crashed.
import { writeSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { appendSteps, userStep } from "../core/antigravity-fixtures.ts";

const [path = "", holdText = "3000", ...texts] = process.argv.slice(2);
const db = new DatabaseSync(path, { timeout: 5_000 });
db.exec("PRAGMA journal_mode=WAL");
db.exec("PRAGMA wal_autocheckpoint=0");
const next = Number(db.prepare("SELECT coalesce(max(idx) + 1, 0) AS n FROM steps").get()?.n ?? 0);
const start = Date.UTC(2026, 3, 1, 9);
appendSteps(
  db,
  texts.map((text, i) => userStep(start + (next + i) * 60_000, text)),
  next,
);
writeSync(1, "wrote\n");
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(Number(holdText) || 3_000, 20_000));
db.close();
