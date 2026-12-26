// Holds each English document and its Chinese version (`<name>.zh-CN.md` beside `<name>.md`) together. The Chinese
// README once fell a whole section behind the English one, and review did not notice. Each pair must have the same
// sequence of heading levels, the same number of folded <details> blocks, the same fenced code blocks, compared
// line by line after a trailing `#` comment is removed, since comments are translated, and in each section the same
// inline code spans in any order, since a command, option, path or identifier is not translated. The prose itself is
// not compared: it is a translation. The pairs are listed here on purpose; a tracked `*.zh-CN.md` outside the list,
// or a package guide without a Chinese version, fails.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const root = join(import.meta.dirname, "..");

/** The English documents that have a Chinese version, as repository paths. English is the source. */
const ENGLISH: readonly string[] = [
  "README.md",
  "packages/core/README.md",
  "packages/service/README.md",
  "packages/herdr-plugin/README.md",
  "packages/pi-extension/README.md",
  "packages/claude-plugin/README.md",
  "packages/antigravity-plugin/README.md",
  "packages/dsh-plugin/README.md",
  "packages/cli/README.md",
  "packages/mcp/README.md",
  "docs/README.md",
  "docs/architecture.md",
  "docs/native.md",
  "docs/epistemic-retrieval.md",
  "docs/roadmap.md",
  "evals/content/README.md",
  "evals/flow/README.md",
];

/** The Chinese file beside an English one: `a/b.md` → `a/b.zh-CN.md`. */
function chineseOf(english: string): string {
  return english.replace(/\.md$/, ".zh-CN.md");
}

/**
 * Inline code spans a pair holds differently, each as `<English file> § <English heading>: <en|zh> <span>`, the side
 * that has the span the other lacks, with the reason. One that no longer differs fails, so the list stays true.
 */
const SPAN_EXCEPTIONS: ReadonlyMap<string, string> = new Map();

/**
 * What the two files of a pair must share: heading levels in order, the count of <details> blocks, the code blocks,
 * and each section's inline code spans (the text before the first heading is a section too) with its heading line.
 */
type Shape = {
  headings: number[];
  details: number;
  code: string[][];
  sections: { heading: string; spans: string[] }[];
};

/** A code line without a trailing `#` comment (one that starts the line or follows a space) and trailing spaces. */
function withoutComment(line: string): string {
  return line.replace(/(^|\s)#.*$/, "").trimEnd();
}

/**
 * The inline code spans of Markdown text outside fences, as CommonMark reads them: a run of backticks up to the next
 * run of the same length, line breaks read as spaces and one space stripped from each end when both ends have one.
 * A backslash outside a span escapes the next character; a run without its closing run is text.
 */
function spansOf(text: string): string[] {
  const spans: string[] = [];
  let at = 0;
  while (at < text.length) {
    if (text[at] === "\\") at += 2;
    else if (text[at] !== "`") at++;
    else {
      const run = /^`+/.exec(text.slice(at))?.[0] ?? "`";
      const close = new RegExp(`(?<!\`)${run}(?!\`)`, "g");
      close.lastIndex = at + run.length;
      const end = close.exec(text);
      if (end === null) at += run.length;
      else {
        const span = text.slice(at + run.length, end.index).replace(/\n/g, " ");
        spans.push(/^ .*[^ ].* $/.test(span) ? span.slice(1, -1) : span);
        at = end.index + run.length;
      }
    }
  }
  return spans;
}

/** The shape of one Markdown file: ATX headings, <details> and inline code outside fences, and the fenced lines. */
function shapeOf(name: string): Shape {
  const shape: Shape = { headings: [], details: 0, code: [], sections: [] };
  const prose: { heading: string; lines: string[] }[] = [{ heading: "(before the first heading)", lines: [] }];
  let fence: string | undefined;
  let block: string[] = [];
  for (const line of readFileSync(join(root, name), "utf8").split("\n")) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence === undefined && marker !== undefined) {
      fence = marker;
      block = [];
    } else if (fence !== undefined && marker?.startsWith(fence) && line.trim() === marker) {
      shape.code.push(block);
      fence = undefined;
    } else if (fence !== undefined) {
      const code = withoutComment(line);
      if (code !== "") block.push(code);
    } else {
      const level = /^ {0,3}(#{1,6})[ \t]/.exec(line)?.[1]?.length;
      if (level !== undefined) {
        shape.headings.push(level);
        prose.push({ heading: line.trim(), lines: [] });
      }
      if (/^\s*<details>/.test(line)) shape.details++;
      prose.at(-1)?.lines.push(line);
    }
  }
  shape.sections = prose.map(({ heading, lines }) => ({ heading, spans: spansOf(lines.join("\n")) }));
  return shape;
}

/** The spans of `ours` beyond those of `theirs`, counting repeats: a multiset difference. */
function beyond(ours: string[], theirs: string[]): string[] {
  const left = [...theirs];
  return ours.filter((span) => {
    const index = left.indexOf(span);
    if (index >= 0) left.splice(index, 1);
    return index < 0;
  });
}

/** The inline code spans of a pair that differ, section by section, each as SPAN_EXCEPTIONS writes it. */
function differingSpans(en: string, enShape: Shape, zhShape: Shape): string[] {
  return enShape.sections.flatMap(({ heading, spans }, index) => {
    const other = zhShape.sections[index]?.spans ?? [];
    return [
      ...beyond(spans, other).map((span) => `${en} § ${heading}: en ${span}`),
      ...beyond(other, spans).map((span) => `${en} § ${heading}: zh ${span}`),
    ];
  });
}

for (const en of ENGLISH) {
  const zh = chineseOf(en);
  test(`${zh} has the structure and the commands of ${en}`, () => {
    assert.ok(existsSync(join(root, en)), `${en} does not exist`);
    assert.ok(existsSync(join(root, zh)), `${zh} does not exist: every listed document has a Chinese version`);
    const enShape = shapeOf(en);
    const zhShape = shapeOf(zh);
    assert.deepEqual(zhShape.headings, enShape.headings, "different heading levels, or a section is missing");
    assert.equal(zhShape.details, enShape.details, "a different number of <details> blocks");
    assert.deepEqual(zhShape.code, enShape.code, "a code block differs (comments aside)");
    assert.deepEqual(
      differingSpans(en, enShape, zhShape).filter((key) => !SPAN_EXCEPTIONS.has(key)),
      [],
      "inline code differs in a section: correct the page, or add the span to SPAN_EXCEPTIONS with the reason",
    );
  });
}

test("every inline code exception still differs", () => {
  const found = new Set(ENGLISH.flatMap((en) => differingSpans(en, shapeOf(en), shapeOf(chineseOf(en)))));
  assert.deepEqual(
    [...SPAN_EXCEPTIONS.keys()].filter((key) => !found.has(key)),
    [],
    "these spans no longer differ: take them out of SPAN_EXCEPTIONS",
  );
});

test("every tracked Chinese document is a listed pair, and every package guide has one", () => {
  const listed = new Set(ENGLISH.map(chineseOf));
  const tracked = execFileSync("git", ["ls-files", "-z", "--", "*.zh-CN.md"], { cwd: root, encoding: "utf8" })
    .split("\0")
    .filter((path) => path !== "");
  const problems: string[] = [];
  for (const zh of tracked) {
    const en = zh.replace(/\.zh-CN\.md$/, ".md");
    if (!existsSync(join(root, en))) problems.push(`${zh} has no English file beside it`);
    else if (!listed.has(zh)) problems.push(`${zh} is not in this test's list of pairs`);
  }
  for (const name of readdirSync(join(root, "packages"))) {
    const en = `packages/${name}/README.md`;
    if (existsSync(join(root, en)) && !ENGLISH.includes(en)) problems.push(`${en} has no Chinese version listed here`);
  }
  assert.deepEqual(problems, []);
});
