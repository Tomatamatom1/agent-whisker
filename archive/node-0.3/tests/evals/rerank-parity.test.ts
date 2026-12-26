import { execFileSync } from "node:child_process";
import { test } from "node:test";

test("the Python scorer sends the same UTF-8 body as the production TypeScript reranker", () => {
  execFileSync(
    process.platform === "win32" ? "python" : "python3",
    [
      "-I",
      "-B",
      "-m",
      "unittest",
      "discover",
      "-s",
      "evals/content/tools",
      "-p",
      "test_saved_scores.py",
      "-k",
      "test_body_matches_rerank_ts_byte_for_byte",
    ],
    { cwd: new URL("../../", import.meta.url), stdio: "pipe" },
  );
});
