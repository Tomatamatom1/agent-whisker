// Checks the links in the repository's own Markdown: README.md, README.zh-CN.md, AGENTS.md, everything under docs/,
// each package's README.md and README.zh-CN.md, and the same pair of the content and flow evaluations under evals/.
// A relative link must name a file or directory inside the repository, and a #anchor, in the same file or another,
// must name a heading of that Markdown file. Review does not catch this: a link added by one pull request and a
// heading renamed by another, merged the same day, broke an anchor unnoticed.
// evals/library/corpus/ is not read: it is a frozen copy of older documents.
//
// Anchors follow GitHub's rule for headings: the heading's text lowercased, every character dropped that is not a
// letter, mark, decimal digit, connector punctuation, hyphen or space, each space turned into a hyphen, and a repeated
// anchor numbered -1, -2 in order. The text is taken from the source line, with a link reduced to its text and inline
// code kept as its content (its backticks are punctuation). Not checked: emphasis inside headings, HTML anchors,
// setext headings, reference-style links, and links in other Markdown files.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { test } from "node:test";

const root = join(import.meta.dirname, "..");

/** The Markdown files this test covers, as absolute paths. */
function markdownFiles(): string[] {
  const top = ["README.md", "README.zh-CN.md", "AGENTS.md"].map((name) => join(root, name));
  const docs = readdirSync(join(root, "docs"), { recursive: true, encoding: "utf8" })
    .filter((path) => path.endsWith(".md"))
    .map((path) => join(root, "docs", path));
  const packages = readdirSync(join(root, "packages"))
    .flatMap((name) => ["README.md", "README.zh-CN.md"].map((file) => join(root, "packages", name, file)))
    .filter((path) => existsSync(path));
  const evals = ["content", "flow"].flatMap((name) =>
    ["README.md", "README.zh-CN.md"].map((file) => join(root, "evals", name, file)),
  );
  return [...top, ...docs, ...packages, ...evals];
}

/** The lines of a Markdown file outside fenced code blocks (``` or ~~~, closed by a fence at least as long). */
function proseLines(path: string): string[] {
  const lines: string[] = [];
  let fence: string | undefined;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence === undefined && marker !== undefined) fence = marker;
    else if (fence !== undefined && marker?.startsWith(fence) && line.trim() === marker) fence = undefined;
    else if (fence === undefined) lines.push(line);
  }
  return lines;
}

/** The anchors GitHub gives the ATX headings of a Markdown file. */
function anchorsOf(path: string): Set<string> {
  const anchors = new Set<string>();
  const seen = new Map<string, number>();
  for (const line of proseLines(path)) {
    const heading = /^ {0,3}#{1,6}[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/.exec(line)?.[1];
    if (heading === undefined) continue;
    const text = heading.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1");
    const base = text
      .toLowerCase()
      .replace(/[^\p{L}\p{M}\p{Nd}\p{Pc} -]/gu, "")
      .replace(/ /g, "-");
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    anchors.add(count === 0 ? base : `${base}-${count}`);
  }
  return anchors;
}

test("relative links and anchors in the repository's Markdown resolve", () => {
  const broken: string[] = [];
  const anchorCache = new Map<string, Set<string>>();
  for (const file of markdownFiles()) {
    const name = relative(root, file);
    for (const line of proseLines(file)) {
      for (const match of line.replace(/(`+).*?\1/g, "").matchAll(/\]\(([^)\s]+)(?:\s[^)]*)?\)/g)) {
        const link = match[1] ?? "";
        if (/^[a-z][a-z0-9+.-]*:/i.test(link)) continue;
        const hash = link.indexOf("#");
        const pathPart = decodeURIComponent(hash === -1 ? link : link.slice(0, hash));
        const target = pathPart === "" ? file : resolve(dirname(file), pathPart);
        if (!(target === root || target.startsWith(`${root}${sep}`)) || !existsSync(target)) {
          broken.push(`${name}: ${link} (no such file)`);
          continue;
        }
        if (hash === -1) continue;
        const anchor = decodeURIComponent(link.slice(hash + 1));
        if (!target.endsWith(".md")) {
          broken.push(`${name}: ${link} (anchor into a file that is not Markdown)`);
          continue;
        }
        let anchors = anchorCache.get(target);
        if (anchors === undefined) {
          anchors = anchorsOf(target);
          anchorCache.set(target, anchors);
        }
        if (!anchors.has(anchor)) broken.push(`${name}: ${link} (no such heading)`);
      }
    }
  }
  assert.deepEqual(broken, []);
});
