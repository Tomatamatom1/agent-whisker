// `node scripts/eval.ts`: run and print the library-search evaluation.
// CLI only: parse options, call runLibraryEval, print and optionally write a baseline.
// Scoring, disposable-store cleanup and baseline shapes live in eval-lib.ts, also called directly by tests.
//
// Usage:
//   node scripts/eval.ts                    Print scores and questions missing the top eight.
//   node scripts/eval.ts --verbose          Also list each question's first-hit rank.
//   node scripts/eval.ts --json             Print only the full EvalReport as JSON to stdout.
//   node scripts/eval.ts --write-baseline   Also atomically replace evals/library/baseline.json.
// Options combine; --json suppresses tables/verbose and sends baseline notices to stderr.
// JSON already includes per-question ranks and top-eight blocks.
// Exit 0 on success; 1 for evaluation/core errors (invalid inputs/evidence or incomplete/stale/dropped results),
// reported on stderr; 2 for unknown arguments. Temporary work is created/removed under system temp.
// Only --write-baseline replaces repository data, at evals/library/baseline.json.
import { join, relative } from "node:path";
import {
  BASELINE_PATH,
  EVAL_LIMIT,
  type EvalReport,
  groupList,
  loadQuestions,
  METRICS,
  runLibraryEval,
  writeBaseline,
} from "./eval-lib.ts";

const USAGE = "usage: node scripts/eval.ts [--verbose] [--json] [--write-baseline]";
const OPTIONS = new Set(["--verbose", "--json", "--write-baseline"]);
const REPO_ROOT = join(import.meta.dirname, "..");

/**
 * Parse options. --help/-h prints usage and exits 0; skip a standalone -- passed through by some pnpm versions.
 * Unknown arguments print usage to stderr and exit 2.
 */
function parseArgs(argv: readonly string[]): Set<string> {
  const given = new Set<string>();
  for (const arg of argv) {
    if (arg === "--") continue;
    if (arg === "--help" || arg === "-h") {
      console.log(USAGE);
      process.exit(0);
    }
    if (!OPTIONS.has(arg)) {
      console.error(`eval: unknown argument ${arg}\n${USAGE}`);
      process.exit(2);
    }
    given.add(arg);
  }
  return given;
}

/** Format a ratio to three decimals for tables; JSON/baselines retain full precision. */
const ratio = (value: number): string => value.toFixed(3);

/**
 * Print one row per group with question count/four metrics, followed by missed IDs. groupList
 * defines names. Fixed space-aligned widths make output easy to paste and compare.
 */
function formatTable(report: EvalReport): string {
  const header = ["group".padEnd(16), "questions".padStart(9), ...METRICS.map((m) => m.padStart(9))].join(" ");
  const rows = groupList(report.groups).map(([name, score]) =>
    [
      name.padEnd(16),
      String(score.questions).padStart(9),
      ...METRICS.map((m) => ratio(score.metrics[m]).padStart(9)),
    ].join(" "),
  );
  const missed = report.missed.length === 0 ? "(none)" : report.missed.join(" ");
  return [
    `corpus: ${report.corpus.files} files, ${report.corpus.chunks} chunks; ${report.questions} questions; limit ${EVAL_LIMIT}`,
    header,
    ...rows,
    `not in the top ${EVAL_LIMIT} (${report.missed.length}): ${missed}`,
  ].join("\n");
}

/** Verbose output: one row per question with ID, language/style, first-hit rank (or -) and subqueries. */
function formatRanks(report: EvalReport, queries: ReadonlyMap<string, readonly string[]>): string {
  return report.outcomes
    .map((o) => {
      const rank = o.rank === null ? "-" : String(o.rank);
      return `${o.id.padEnd(5)} ${`${o.lang}/${o.style}`.padEnd(16)} rank ${rank.padStart(2)}  ${JSON.stringify(queries.get(o.id) ?? [])}`;
    })
    .join("\n");
}

/**
 * Parse, evaluate, print tables/JSON and optionally write the baseline. On evaluation failure,
 * print the message to stderr and exit 1 without writing a baseline; runLibraryEval already cleaned up.
 */
function main(): void {
  const options = parseArgs(process.argv.slice(2));
  let report: EvalReport;
  try {
    report = runLibraryEval();
  } catch (error) {
    console.error(`eval: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }

  if (options.has("--json")) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatTable(report));
    if (options.has("--verbose")) {
      // Reread subqueries only for display; runLibraryEval does not duplicate them in its report.
      const queries = new Map(loadQuestions().map((q) => [q.id, q.queries] as const));
      console.log(`\n${formatRanks(report, queries)}`);
    }
  }

  if (options.has("--write-baseline")) {
    writeBaseline(report);
    const note = `wrote ${relative(REPO_ROOT, BASELINE_PATH)}`;
    if (options.has("--json")) console.error(note);
    else console.log(note);
  }
}

main();
