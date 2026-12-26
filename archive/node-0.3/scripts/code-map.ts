// Generate the code map from anchors; retain old rows with warnings for unavailable external sources, but strictly check repository anchors.
// --check verifies without writing; unmatched available sources and stale tables fail.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve as absolute, dirname, join } from "node:path";

const root = join(import.meta.dirname, "..");
/**
 * Prefer an explicit path, otherwise query npm with a deadline. Treat discovery failure as unavailable external
 * source; never guess machine paths.
 */
function piDirectory(): string | undefined {
  if (process.env.PI_PKG_DIR !== undefined) return process.env.PI_PKG_DIR;
  try {
    const global = execFileSync("npm", ["root", "-g"], {
      encoding: "utf8",
      timeout: 10_000,
      killSignal: "SIGKILL",
      maxBuffer: 64 * 1024,
    }).trim();
    return global === "" ? undefined : join(global, "@earendil-works/pi-coding-agent");
  } catch {
    return undefined;
  }
}
const piDir = piDirectory();
const mapPath = join(root, "docs", "code-map.md");
const begin = "<!-- anchors:begin -->";
const end = "<!-- anchors:end -->";
const current = readFileSync(mapPath, "utf8");
const from = current.indexOf(begin);
const to = current.indexOf(end);
const previous = new Map<string, string>();
for (const row of current.slice(from + begin.length, to).split("\n")) {
  const match = /^\| `(.+):\d+` \| (.*) \|$/.exec(row);
  if (match) previous.set(JSON.stringify([match[1], match[2]]), row);
}

function referenceDirectory(): string {
  if (process.env.REFERENCE_DIR !== undefined) return absolute(root, process.env.REFERENCE_DIR);
  const local = join(root, "reference");
  if (existsSync(local)) return local;
  try {
    const common = execFileSync("git", ["rev-parse", "--git-common-dir"], {
      cwd: root,
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return join(dirname(absolute(root, common)), "reference");
  } catch {
    return local;
  }
}

const referenceDir = referenceDirectory();

function unavailable(path: string): string | undefined {
  if (path.startsWith("reference/")) {
    if (!existsSync(referenceDir)) return `reference directory unavailable: ${referenceDir}`;
    const project = path.split("/")[1] ?? "";
    if (!existsSync(join(referenceDir, project))) return `reference project unavailable: ${project}`;
  }
  if (path.startsWith("@pi/") && (piDir === undefined || !existsSync(piDir))) {
    return `pi package directory unavailable: ${piDir ?? "npm discovery failed; set PI_PKG_DIR"}`;
  }
  return undefined;
}

function resolve(path: string): string {
  if (path.startsWith("reference/")) return join(referenceDir, path.slice(10));
  if (path.startsWith("@pi/")) {
    if (piDir === undefined) throw new Error("pi package directory unavailable");
    return join(piDir, path.slice(4));
  }
  return join(root, path);
}

const sections = new Map<string, string[]>();
const problems: string[] = [];
const skipped = new Map<string, number>();
const rows = readFileSync(join(root, "docs", "code-map.anchors.tsv"), "utf8")
  .split("\n")
  .filter((line) => line !== "" && !line.startsWith("#"));

for (const row of rows) {
  const [section, path, pattern, note] = row.split("\t");
  if (!section || !path || !pattern || !note) {
    problems.push(`bad row: ${row}`);
    continue;
  }
  const list = sections.get(section) ?? [];
  sections.set(section, list);
  const reason = unavailable(path);
  if (reason) {
    const old = previous.get(JSON.stringify([path, note]));
    if (!old) problems.push(`no existing row: ${path} | ${note}`);
    else {
      list.push(old);
      skipped.set(reason, (skipped.get(reason) ?? 0) + 1);
    }
    continue;
  }
  let lines: string[];
  try {
    lines = readFileSync(resolve(path), "utf8").split("\n");
  } catch {
    problems.push(`missing file: ${path}`);
    continue;
  }
  const matcher = new RegExp(pattern);
  const index = lines.findIndex((line) => matcher.test(line));
  if (index < 0) {
    problems.push(`no match: ${path} /${pattern}/`);
    continue;
  }
  list.push(`| \`${path}:${index + 1}\` | ${note} |`);
}

const rendered = [...sections]
  .map(
    ([section, list]) =>
      `### ${section}\n\n| Location | What is there, and how it is used here |\n| --- | --- |\n${list.join("\n")}\n`,
  )
  .join("\n");

if (from < 0 || to < from) problems.push(`docs/code-map.md has no ${begin} ... ${end} block`);

const unverified = [...skipped.values()].reduce((sum, count) => sum + count, 0);
if (unverified > 0) {
  console.error(`code map: warning: ${unverified} anchors not verified; reused existing rows`);
  for (const [reason, count] of skipped) console.error(`  ${count}: ${reason}`);
}

if (problems.length > 0) {
  console.error(problems.join("\n"));
  process.exit(1);
}

const next = `${current.slice(0, from + begin.length)}\n\n${rendered}\n${current.slice(to)}`;
if (process.argv.includes("--check")) {
  if (next !== current) {
    console.error("docs/code-map.md is stale: run `node scripts/code-map.ts`");
    process.exit(1);
  }
  console.log(`code map: ${rows.length - unverified} anchors resolve, ${unverified} reused`);
} else {
  writeFileSync(mapPath, next);
  console.log(`code map: wrote ${rows.length} anchors in ${sections.size} sections`);
}
