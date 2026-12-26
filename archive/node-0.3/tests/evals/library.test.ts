import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  BASELINE_FORMAT,
  type Baseline,
  currentParams,
  currentRevs,
  type EvalReport,
  type GroupScore,
  groupList,
  METRICS,
  readBaseline,
  runLibraryEval,
} from "../../scripts/eval-lib.ts";

/** Eval directory, two levels above tests/evals; crossCheck reads questions/corpus directly, without eval-lib. */
const EVAL_DIR = join(import.meta.dirname, "..", "..", "evals", "library");

/** Failure guidance for mismatched revisions, parameters, counts, corpus, or baselines (final two paragraphs). */
const REWRITE =
  "the rules, parameters or evaluation set changed since the baseline was written: rerun " +
  "`node scripts/eval.ts --write-baseline` and record why in evals/library/README.md";

/** Formats a ratio as "three decimals (full value)" so failures show both readability and precise differences. */
function show(value: number): string {
  return `${value.toFixed(3)} (${value})`;
}

/**
 * Compares every groupList group and METRICS metric against baseline; returns one message per regression:
 * "<group> <metric> fell from <baseline> to <current>". Missing baseline groups also require a rewrite.
 * Comparison is exact: both sides are integer ratios in double precision, preserved by JSON without rounding.
 */
function dropsBelow(current: EvalReport, baseline: Baseline): string[] {
  const base = new Map<string, GroupScore>(groupList(baseline.groups));
  const drops: string[] = [];
  for (const [name, score] of groupList(current.groups)) {
    const was = base.get(name);
    if (was === undefined) {
      drops.push(`${name} is missing from the baseline`);
      continue;
    }
    for (const metric of METRICS) {
      const before = was.metrics[metric];
      const now = score.metrics[metric];
      if (!(now >= before)) drops.push(`${name} ${metric} fell from ${show(before)} to ${show(now)}`);
    }
  }
  return drops;
}

/**
 * Independently checks the report without eval-lib's hit detection, metrics, or question loader:
 * 1. Find evidence contains bytes with Buffer.indexOf. Assert no BOM or CR so file offsets equal extracted-text
 *    offsets; extraction otherwise removes BOM and normalizes CRLF/CR. If fixtures gain either, extract first.
 * 2. A block hits only if its source matches and [start, end) overlaps evidence; compare hit.evidence.
 * 3. Rank is first hit position plus one, or null; compare outcome.rank and question-ordered missed items.
 * 4. Compute group recall@k as the fraction with rank <= k, and mrr@8 as mean reciprocal rank (0 beyond 8).
 *    Allow 1e-12 error because summing per-question floats may differ from eval-lib's integer ratios.
 * Parses questions.jsonl independently; read-only.
 */
function crossCheck(report: EvalReport): void {
  type Question = { id: string; lang: string; style: string; evidence: { source: string; contains: string }[] };
  const questions = readFileSync(join(EVAL_DIR, "questions.jsonl"), "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Question);
  assert.deepEqual(
    report.outcomes.map((o) => o.id),
    questions.map((q) => q.id),
    "the report must hold one outcome per question, in file order",
  );

  const files = new Map<string, Buffer>();
  const fileBytes = (source: string): Buffer => {
    let bytes = files.get(source);
    if (bytes === undefined) {
      bytes = readFileSync(join(EVAL_DIR, "corpus", ...source.split("/")));
      assert.ok(!bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), `${source} starts with a BOM`);
      assert.ok(!bytes.includes(0x0d), `${source} contains \\r: its offsets differ from the extracted text`);
      files.set(source, bytes);
    }
    return bytes;
  };

  questions.forEach((q, qi) => {
    const outcome = report.outcomes[qi];
    assert.ok(outcome !== undefined);
    const ranges = q.evidence.map((e) => {
      const start = fileBytes(e.source).indexOf(Buffer.from(e.contains, "utf8"));
      assert.ok(start >= 0, `${q.id}: evidence not found in ${e.source}`);
      return { source: e.source, start, end: start + Buffer.byteLength(e.contains, "utf8") };
    });
    const expected = outcome.hits.map((h) =>
      ranges.some((r) => r.source === h.source && h.start < r.end && r.start < h.end),
    );
    assert.deepEqual(
      outcome.hits.map((h) => h.evidence),
      expected,
      `${q.id}: which returned chunks hit the evidence (${JSON.stringify(ranges)})`,
    );
    const first = expected.indexOf(true);
    assert.equal(outcome.rank, first === -1 ? null : first + 1, `${q.id}: rank of the first hit`);
  });
  assert.deepEqual(
    report.missed,
    report.outcomes.filter((o) => o.rank === null).map((o) => o.id),
    "missed must list the questions without a hit in the top 8",
  );

  const recount = (outcomes: EvalReport["outcomes"]): Record<(typeof METRICS)[number], number> => {
    const n = outcomes.length;
    const within = (k: number): number => outcomes.filter((o) => o.rank !== null && o.rank <= k).length / n;
    const rr = outcomes.reduce((sum, o) => sum + (o.rank === null ? 0 : 1 / o.rank), 0) / n;
    return { "recall@1": within(1), "recall@3": within(3), "recall@8": within(8), "mrr@8": rr };
  };
  const subsets: [string, EvalReport["outcomes"]][] = [
    ["all", report.outcomes],
    ...["zh", "en", "mixed"].map((l): [string, EvalReport["outcomes"]] => [
      `lang=${l}`,
      report.outcomes.filter((o) => o.lang === l),
    ]),
    ...["keyword", "question"].map((s): [string, EvalReport["outcomes"]] => [
      `style=${s}`,
      report.outcomes.filter((o) => o.style === s),
    ]),
  ];
  const groups = new Map(groupList(report.groups));
  for (const [name, outcomes] of subsets) {
    const group = groups.get(name);
    assert.ok(group !== undefined, `the report has no group ${name}`);
    assert.equal(group.questions, outcomes.length, `${name}: number of questions`);
    const want = recount(outcomes);
    for (const metric of METRICS) {
      const got: number = group.metrics[metric];
      assert.ok(
        Math.abs(got - want[metric]) <= 1e-12,
        `${name} ${metric}: report says ${got}, recounted ${want[metric]}`,
      );
    }
  }
}

test("the README publishes the baseline revisions, every group's metrics and ranks, and all missed questions", () => {
  const baseline = readBaseline();
  const readme = readFileSync(join(EVAL_DIR, "README.md"), "utf8");
  const section = /^## Baseline\n([\s\S]*?)^### Baseline history$/m.exec(readme)?.[1];
  assert.ok(section, "expected the current baseline before its history");
  assert.ok(section.includes(`Tokenizer \`${baseline.revs.tokenizerRev}\`, chunker \`${baseline.revs.chunkerRev}\``));
  const lines = section.trim().split("\n");
  const rows = groupList(baseline.groups).map(([name, group]) => {
    const label = name === "all" ? name : `\`${name}\``;
    const values = METRICS.map((metric) => group.metrics[metric].toFixed(3));
    return `| ${[label, group.questions, ...values, group.firstHit.join(", ")].join(" | ")} |`;
  });
  assert.deepEqual(
    lines.filter((line) => line.startsWith("| ") && !line.startsWith("| Group |") && !line.startsWith("| ---")),
    rows,
  );
  assert.deepEqual(
    lines.filter((line) => line.startsWith("Missed in the top")),
    [`Missed in the top ${baseline.params.limit} (${baseline.missed.length}): ${baseline.missed.join(", ")}.`],
  );
});

test("a deep evaluation records its own candidate depth and preserves the baseline parameters", () => {
  const deep = runLibraryEval({ deep: true });
  assert.deepEqual(deep.params, { ...readBaseline().params, searchPerQuery: 200 });
  crossCheck(deep);
});

test("the library evaluation does not fall below its baseline", (t) => {
  // Put all scoring workspaces here; an empty parent after each run proves runLibraryEval cleaned up.
  const tmpRoot = mkdtempSync(join(tmpdir(), "agent-whisker-v7b-"));
  t.after(() => rmSync(tmpRoot, { recursive: true, force: true }));
  const leftovers = (): string[] => readdirSync(tmpRoot);

  // Check baseline revisions and parameters before scoring: changed rules may legitimately change scores,
  // so reporting a regression first would misdiagnose the failure.
  const baseline = readBaseline();
  assert.equal(baseline.format, BASELINE_FORMAT, `baseline.json has format ${baseline.format}; ${REWRITE}`);
  assert.deepStrictEqual(baseline.revs, currentRevs(), `tokenizerRev or chunkerRev differ from the code; ${REWRITE}`);
  assert.deepStrictEqual(
    baseline.params,
    currentParams(),
    `search or chunking parameters differ from the code; ${REWRITE}`,
  );

  // Two runs must produce bit-identical scores and clean their temporary directories.
  const first = runLibraryEval({ tmpRoot });
  assert.deepEqual(leftovers(), [], "the first run left files behind in its temporary directory");
  const second = runLibraryEval({ tmpRoot });
  assert.deepEqual(leftovers(), [], "the second run left files behind in its temporary directory");
  assert.deepStrictEqual(
    second,
    first,
    "two runs over the same code and corpus differ (scores, ranks, or the order of tied chunks); " +
      "see scripts/eval-lib.ts, 为什么是确定的",
  );

  // Hits, ranks, and metrics must match the independent calculation.
  crossCheck(first);

  // Questions and corpus must match the baseline.
  assert.equal(first.questions, baseline.questions, `the number of questions changed; ${REWRITE}`);
  assert.deepStrictEqual(first.corpus, baseline.corpus, `the corpus or its chunk count changed; ${REWRITE}`);

  // No metric may fall below baseline.
  const drops = dropsBelow(first, baseline);
  assert.deepEqual(drops, [], `the evaluation fell below evals/library/baseline.json:\n  ${drops.join("\n  ")}`);

  // Errors must also remove temporary directories. Missing evidence throws after ingest and index creation,
  // while store/handle are already open; finally must close the handle and remove the directory.
  assert.throws(
    () =>
      runLibraryEval({
        tmpRoot,
        questions: [
          {
            id: "broken",
            lang: "en",
            style: "keyword",
            queries: ["anything"],
            evidence: [{ source: "architecture.md", contains: "a sentence that is nowhere in the corpus" }],
          },
        ],
      }),
    /occurs 0 times in the extracted text of architecture\.md/,
  );
  assert.deepEqual(leftovers(), [], "a failed run left files behind in its temporary directory");
});
