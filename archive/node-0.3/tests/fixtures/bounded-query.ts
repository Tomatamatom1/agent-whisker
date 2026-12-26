// Runs one recursive query whose length is bounded by argv[2]. Used to test the kill deadline.
import { DatabaseSync } from "node:sqlite";

const bound = Number(process.argv[2]);
if (!Number.isInteger(bound) || bound <= 0 || bound > 100_000_000) {
  throw new Error("bound must be an integer between 1 and 100000000");
}
const db = new DatabaseSync(":memory:");
const row = db
  .prepare("WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < ?) SELECT count(*) AS n FROM c")
  .get(bound);
console.log(row?.n);
