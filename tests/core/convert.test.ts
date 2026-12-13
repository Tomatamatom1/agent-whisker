import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, truncateSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import { crc32, deflateRawSync } from "node:zlib";
import { listBlobs } from "../../packages/core/src/blobs.ts";
import { CONVERTER_OUTPUT_MAX_BYTES, POPPLER_NEEDED, pdftotextMaker } from "../../packages/core/src/convert.ts";
import { StoreError } from "../../packages/core/src/errors.ts";
import {
  type ConvertedSection,
  type Extracted,
  extractionOf,
  MAX_SOURCE_FILE_BYTES,
  type Outline,
} from "../../packages/core/src/extract.ts";
import { EXTRACTORS, extractFile, extractorFor } from "../../packages/core/src/extractors.ts";
import { type Host, RUN_OUTPUT_MAX_BYTES, systemHost } from "../../packages/core/src/host.ts";
import type { IngestFileInput } from "../../packages/core/src/ingest-file.ts";
import { bookmarkSections, looseKey, matchKey, storedTitle } from "../../packages/core/src/pdf-bookmarks.ts";
import { openStore, type Store } from "../../packages/core/src/store.ts";
import { POPPLER_V } from "../helpers/poppler.ts";
import { fixtures, newStore, tempDir, wholeText } from "./store-helpers.ts";

const utf8 = (text: string): number => Buffer.byteLength(text, "utf8");

test("the extractor for .pdf and .docx is a converter's", () => {
  assert.equal(extractorFor("papers/a.pdf").name, "pdf-poppler@1");
  assert.equal(extractorFor("/abs/B.PDF").name, "pdf-poppler@1");
  assert.equal(extractorFor("notes/c.docx").name, "docx-pandoc@1");
  assert.equal(extractorFor("C:\\notes\\D.DocX").name, "docx-pandoc@1");
  assert.throws(
    () => extractorFor("a.doc"),
    (error: unknown) => (error as { code?: string }).code === "UnsupportedFormat",
  );
});

// Preserve converter plain text verbatim, including BOMs and line endings, and use its supplied sections without scanning.
// Each section ends at the next section of equal or lower level, or at EOF.
test("converted text keeps the converter's sections, each ending where the next one at its level or above starts", () => {
  const text = "\uFEFFcover\f# not a heading\nOne\nbody\fTwo\n";
  const one = utf8("\uFEFFcover\f# not a heading\n");
  const two = utf8("\uFEFFcover\f# not a heading\nOne\nbody\f");
  const converted: Extracted = {
    text,
    sections: [
      { level: 1, title: "Cover", start: 0 },
      { level: 1, title: "One", start: one },
      { level: 3, title: "Deep", start: one },
      { level: 2, title: "Two", start: two },
    ],
  };
  const extraction = extractionOf("pdf-poppler@1", converted);
  assert.equal(extraction.extractor, "pdf-poppler@1");
  assert.equal(extraction.text, text);
  assert.deepEqual([...extraction.textBytes], [...Buffer.from(text, "utf8")]);
  const bytes = utf8(text);
  assert.deepEqual(extraction.outline, {
    format: 1,
    bytes,
    sections: [
      { level: 1, title: "Cover", start: 0, end: one },
      { level: 1, title: "One", start: one, end: bytes },
      { level: 3, title: "Deep", start: one, end: two },
      { level: 2, title: "Two", start: two, end: bytes },
    ],
  });
  assert.equal(
    extraction.outlineText,
    `{"format":1,"bytes":${bytes},"sections":[{"level":1,"title":"Cover","start":0,"end":${one}},{"level":1,"title":"One","start":${one},"end":${bytes}},{"level":3,"title":"Deep","start":${one},"end":${two}},{"level":2,"title":"Two","start":${two},"end":${bytes}}]}`,
  );
  assert.deepEqual([...extraction.outlineBytes], [...Buffer.from(extraction.outlineText, "utf8")]);
});

// Treat converter Markdown as markdown@1: remove one BOM, normalize line endings, then scan for headings.
test("a converted Markdown result is read like a markdown@1 file", () => {
  const converted: Extracted = {
    markdown: "\uFEFF# Plan\r\n\r\n```\r\n# fenced\r\n```\r\n## Beans\r\n",
  };
  const extraction = extractionOf("docx-pandoc@1", converted);
  const text = "# Plan\n\n```\n# fenced\n```\n## Beans\n";
  assert.equal(extraction.extractor, "docx-pandoc@1");
  assert.equal(extraction.text, text);
  const beans = utf8("# Plan\n\n```\n# fenced\n```\n");
  assert.deepEqual(extraction.outline, {
    format: 1,
    bytes: utf8(text),
    sections: [
      { level: 1, title: "Plan", start: 0, end: utf8(text) },
      { level: 2, title: "Beans", start: beans, end: utf8(text) },
    ],
  });
});

// Converter tests with recorded Host.run output

const FIXTURES = join(fixtures, "convert");
const ORCHARD = join(FIXTURES, "orchard-handbook.pdf");
const RIVER = join(FIXTURES, "river-survey.pdf");
const SCANNED = join(FIXTURES, "scanned-page.pdf");
const GARDEN = join(FIXTURES, "garden-plan.docx");

/** Read a recorded result named <file>.<program>.<extension>. */
function recorded(path: string, suffix: "pdftotext.txt" | "qpdf.json" | "pandoc.md"): string {
  return readFileSync(`${path}.${suffix}`, "utf8");
}

const XPDF_V = "pdftotext version 4.06 [www.xpdfreader.com]\nCopyright 1996-2024 Glyph & Cog, LLC\n";

type RunAnswer = { code: number | null; stdout: string; stderr: string };
type RunCall = { command: string; args: readonly string[]; timeoutMs: number | undefined };

/**
 * Replay a recording by program and fixture, unless overrides supplies a response for that program; `pdftotext -v` answers
 * with version, Poppler's by default.
 * Return 127 for unrecognized commands and record every call in calls.
 */
function recordedRun(
  overrides: Partial<Record<string, (args: readonly string[]) => RunAnswer>> = {},
  version: RunAnswer = { code: 0, stdout: "", stderr: POPPLER_V },
): {
  run: Host["run"];
  calls: RunCall[];
} {
  const calls: RunCall[] = [];
  const run: Host["run"] = (command, args, options) => {
    calls.push({ command, args: [...args], timeoutMs: options?.timeoutMs });
    if (command === "pdftotext" && args[0] === "-v") return version;
    const override = overrides[command];
    if (override !== undefined) return override(args);
    const path = args.at(command === "pdftotext" ? -2 : -1) ?? "";
    if (command === "pdftotext") return { code: 0, stdout: recorded(path, "pdftotext.txt"), stderr: "" };
    if (command === "qpdf") return { code: 0, stdout: recorded(path, "qpdf.json"), stderr: "" };
    if (command === "pandoc") return { code: 0, stdout: recorded(path, "pandoc.md"), stderr: "" };
    return { code: 127, stdout: "", stderr: "" };
  };
  return { run, calls };
}

/**
 * Run a converting row's extract function as extractFile hands it a file (each program through run with the row's
 * deadline), returning the row's own result rather than the finished extraction. Converters read only the path.
 */
function convertFile(run: Host["run"], name: string, path: string): Extracted {
  const spec = EXTRACTORS.find((row) => row.name === name);
  assert.ok(spec !== undefined, name);
  const file = {
    raw: new Uint8Array(0),
    path,
    run: (program: string, args: readonly string[]) => run(program, args, { timeoutMs: spec.deadlineMs }),
    once: <T>(_key: string, compute: () => T): T => compute(),
  };
  return spec.extract(file, spec);
}

/** Return the UTF-8 byte offset of the first needle occurrence; needle must occur in the text. */
function byteAt(text: string, needle: string, from = 0): number {
  const index = text.indexOf(needle, from);
  assert.ok(index >= 0, `${JSON.stringify(needle)} is not in the text`);
  return utf8(text.slice(0, index));
}

/** Return the UTF-8 byte offset of one-based page n by counting n − 1 form feeds. */
function pageStart(text: string, page: number): number {
  let index = 0;
  for (let n = 1; n < page; n++) index = text.indexOf("\f", index) + 1;
  return utf8(text.slice(0, index));
}

// Run pdftotext with UTF-8, no layout flag, and unchanged form feeds. Read bookmarks with qpdf; each page-targeted bookmark becomes a section.
// Cap depth at six. Start at the title's line on the target page, or at the page start.
// Ignore URL bookmarks, sort by start, and give both Host.run calls 120 seconds.
test("a bookmarked PDF becomes its text with form feeds and one section per bookmark", () => {
  const { run, calls } = recordedRun();
  const converted = convertFile(run, "pdf-poppler@1", ORCHARD);
  assert.deepEqual(calls, [
    { command: "pdftotext", args: ["-v"], timeoutMs: 120_000 },
    { command: "pdftotext", args: ["-enc", "UTF-8", ORCHARD, "-"], timeoutMs: 120_000 },
    { command: "qpdf", args: ["--json", "--json-key=outlines", ORCHARD], timeoutMs: 120_000 },
  ]);
  const text = recorded(ORCHARD, "pdftotext.txt");
  assert.ok("text" in converted);
  assert.equal(converted.text, text);
  assert.equal(text.split("\f").length - 1, 3, "one form feed after each of the three pages");
  assert.deepEqual(converted.sections, orchardSections(text));
});

/**
 * Hand-calculated bookmark offsets for orchard-handbook.pdf. Cover falls back to the start of page one; Chapter One matches
 * its line without regard to case and spaces. Part A matches. Levels Three through Six fall back to page three's start;
 * Level Seven matches and is capped at six. Chapter Two matches; the website is ignored. Appendix on apples falls back to
 * page two's start and sorts after Cover.
 */
function orchardSections(text: string): ConvertedSection[] {
  return [
    { level: 1, title: "Cover", start: 0 },
    { level: 1, title: "Appendix on apples", start: pageStart(text, 2) },
    { level: 1, title: "CHAPTER   ONE", start: byteAt(text, "Chapter One") },
    { level: 2, title: "Part A", start: byteAt(text, "Part A") },
    { level: 3, title: "Level Three", start: pageStart(text, 3) },
    { level: 4, title: "Level Four", start: pageStart(text, 3) },
    { level: 5, title: "Level Five", start: pageStart(text, 3) },
    { level: 6, title: "Level Six", start: pageStart(text, 3) },
    { level: 1, title: "Chapter Two", start: byteAt(text, "Chapter Two") },
    { level: 6, title: "Level Seven", start: byteAt(text, "Level Seven") },
  ];
}

/** A qpdf outline entry with only the fields the converter reads. */
type Mark = { title: string; destpageposfrom1: number | null; kids: Mark[] };
const mark = (title: string, page: number | null, kids: Mark[] = []): Mark => ({ title, destpageposfrom1: page, kids });

// Lines compare without regard to case and whitespace. Two equal lines on the target page, or a line only on another
// page, leave the page start; one-character titles always do. Use UTF-8 byte offsets and cap deep outline levels at six.
test("a bookmark starts at its one matching line, else at the top of its page, and nests at most six deep", () => {
  const text =
    "前言 Preface\nIntro\n\f汉字 line\n  Results   AND\tDiscussion \nresults and discussion\n\fonly page three\n\f";
  const outlines = [
    mark("results and discussion", 2),
    mark("Intro", 2),
    mark("前言 preface", 1, [
      mark("a", 1, [mark("b", 1, [mark("c", 1, [mark("d", 1, [mark("e", 1, [mark("f", 1, [mark("g", 1)])])])])])]),
    ]),
  ];
  const { run } = recordedRun({
    pdftotext: () => ({ code: 0, stdout: text, stderr: "" }),
    qpdf: () => ({ code: 0, stdout: JSON.stringify({ version: 2, outlines }), stderr: "" }),
  });
  const converted = convertFile(run, "pdf-poppler@1", "/x/a.pdf");
  assert.ok("sections" in converted);
  const two = pageStart(text, 2);
  assert.deepEqual(converted.sections, [
    { level: 1, title: "前言 preface", start: 0 },
    { level: 2, title: "a", start: 0 },
    { level: 3, title: "b", start: 0 },
    { level: 4, title: "c", start: 0 },
    { level: 5, title: "d", start: 0 },
    { level: 6, title: "e", start: 0 },
    { level: 6, title: "f", start: 0 },
    { level: 6, title: "g", start: 0 },
    { level: 1, title: "results and discussion", start: two },
    { level: 1, title: "Intro", start: two },
  ]);
});

// Bookmarks name physical pages, so they use the same page breaks as search and page reads: the form feed that
// pdftotext writes inside page two for a glyph named uni0000000c (after U+0000) does not shift page three.
test("a bookmark finds its physical page past a form feed inside an earlier page", () => {
  const text = "Cover\n\n\fFigure \u0000\f\u0000x caption\n\n\fChapter Three\nBody text.\n\n\f";
  const outlines = [mark("Chapter Three", 3), mark("Not on the page", 3), mark("figure", 2)];
  const { run } = recordedRun({
    pdftotext: () => ({ code: 0, stdout: text, stderr: "" }),
    qpdf: () => ({ code: 0, stdout: JSON.stringify({ version: 2, outlines }), stderr: "" }),
  });
  const converted = convertFile(run, "pdf-poppler@1", "/x/a.pdf");
  assert.ok("sections" in converted);
  assert.deepEqual(converted.sections, [
    { level: 1, title: "figure", start: byteAt(text, "Figure") },
    { level: 1, title: "Chapter Three", start: byteAt(text, "Chapter Three") },
    { level: 1, title: "Not on the page", start: byteAt(text, "Chapter Three") },
  ]);
});

// Bookmark placement: one case per way a bookmark's title can stand on its target page (PLACEMENTS), then the edge
// cases. The in-page form feed before the target page is the test above. All text is made up.

/** pdftotext's shape for pages given as lines: each line ends with a newline, each page with a form feed. */
const pdfText = (pages: readonly (readonly string[])[]): string =>
  pages.map((lines) => `${lines.map((line) => `${line}\n`).join("")}\f`).join("");

/**
 * Byte offset of `line` on one-based `page` of pdfText(pages), which must hold that line exactly once; null gives the
 * page start. Page pages.length + 1 is the empty segment after the last form feed.
 */
function startOf(pages: readonly (readonly string[])[], page: number, line: string | null): number {
  const before = utf8(pdfText(pages.slice(0, page - 1)));
  if (line === null) return before;
  const lines = pages[page - 1] ?? [];
  const at = lines.indexOf(line);
  assert.ok(at >= 0 && lines.lastIndexOf(line) === at, `${JSON.stringify(line)} is on page ${page} once`);
  return before + utf8(lines.slice(0, at).join("\n")) + (at === 0 ? 0 : 1);
}

/**
 * One placement case: the lines of each page, qpdf's outlines, and the sections in their final order as
 * [level, title, page, the line the section starts on or null for the page start].
 */
type Placement = {
  name: string;
  pages: string[][];
  outlines: unknown[];
  sections: [number, string, number, string | null][];
};

const PLACEMENTS: Placement[] = [
  {
    name: "a number prefix on the line only: loose line",
    pages: [["The estimator is consistent.", "3.2 Linear Maps", "linear in each argument and"]],
    outlines: [mark("Linear Maps", 1)],
    sections: [[1, "Linear Maps", 1, "3.2 Linear Maps"]],
  },
  {
    name: "a numbered title over two lines: run",
    pages: [["previous text", "3.2", "Linear Maps"]],
    outlines: [mark("3.2 Linear Maps", 1)],
    sections: [[1, "3.2 Linear Maps", 1, "3.2"]],
  },
  {
    name: "an unnumbered title below its number: line",
    pages: [["previous text", "3.2", "Linear Maps"]],
    outlines: [mark("Linear Maps", 1)],
    sections: [[1, "Linear Maps", 1, "Linear Maps"]],
  },
  {
    name: "a running header equal to the heading: two candidates",
    pages: [["2.3 ESTIMATION", "41", "2.3 Estimation"]],
    outlines: [mark("2.3 Estimation", 1)],
    sections: [[1, "2.3 Estimation", 1, null]],
  },
  {
    name: "a bulleted overview line keeps its bullet",
    pages: [["In this chapter:", "\uF0B7 Background", "Background"]],
    outlines: [mark("Background", 1)],
    sections: [[1, "Background", 1, "Background"]],
  },
  {
    name: "a bullet and a number on two lines: two loose candidates",
    pages: [["\uF0B7 Background", "4.1 Background"]],
    outlines: [mark("Background", 1)],
    sections: [[1, "Background", 1, null]],
  },
  {
    name: "a whole line beats a run",
    pages: [["error", "bounds", "Error Bounds"]],
    outlines: [mark("Error Bounds", 1)],
    sections: [[1, "Error Bounds", 1, "Error Bounds"]],
  },
  {
    name: "a letter-spaced heading",
    pages: [["previous text", "A B S T R A C T"]],
    outlines: [mark("Abstract", 1)],
    sections: [[1, "Abstract", 1, "A B S T R A C T"]],
  },
  {
    name: "a CJK heading with a space the title lacks",
    pages: [["previous text", "第二章 研究方法"]],
    outlines: [mark("第二章研究方法", 1)],
    sections: [[1, "第二章研究方法", 1, "第二章 研究方法"]],
  },
  {
    name: "a title of one code point",
    pages: [["Table 1", "A", "0.5"]],
    outlines: [mark("A", 1)],
    sections: [[1, "A", 1, null]],
  },
  {
    name: "U+001E in the title, a hyphen on the line",
    pages: [["previous text", "1-2 Scope"]],
    outlines: [mark("1\u001E2 Scope", 1)],
    sections: [[1, "1-2 Scope", 1, "1-2 Scope"]],
  },
  {
    name: "a child that finds no line on its parent's page takes the parent's start",
    pages: [["Running head", "Methods", "3.1 Setup"]],
    outlines: [mark("Methods", 1, [mark("Experimental Setup", 1)])],
    sections: [
      [1, "Methods", 1, "Methods"],
      [2, "Experimental Setup", 1, "Methods"],
    ],
  },
  {
    name: "a title over three lines and a table of sections that lists it without its number",
    pages: [
      [
        "Table of sections",
        "7-10",
        "7-15",
        "Scope of this part",
        "Rules for returns lodged after",
        "the due date",
        "7-15 Rules for",
        "returns lodged after",
        "the due date",
      ],
    ],
    outlines: [mark("7-15 Rules for returns lodged after the due date", 1)],
    sections: [[1, "7-15 Rules for returns lodged after the due date", 1, "7-15 Rules for"]],
  },
  {
    name: "body lines that share the title's first word",
    pages: [["The last section ended.", "The Model", "The model has two parts", "The end."]],
    outlines: [mark("The Model", 1)],
    sections: [[1, "The Model", 1, "The Model"]],
  },
  {
    name: "a bookmark one page before its heading",
    pages: [
      ["Body of section one.", "methods are described next"],
      ["Methods", "Body."],
    ],
    outlines: [mark("Methods", 1)],
    sections: [[1, "Methods", 1, null]],
  },
  {
    name: "a table of contents with dot leaders on the headings' page",
    pages: [
      ["Contents", "1 Introduction . . . 1", "2 Methods . . . 1", "1 Introduction", "Text.", "2 Methods", "Text."],
    ],
    outlines: [mark("Contents", 1), mark("1 Introduction", 1), mark("2 Methods", 1)],
    sections: [
      [1, "Contents", 1, "Contents"],
      [1, "1 Introduction", 1, "1 Introduction"],
      [1, "2 Methods", 1, "2 Methods"],
    ],
  },
  {
    name: "a table of contents with page numbers on their own lines on the headings' page",
    pages: [["Contents", "1 Introduction", "1", "2 Methods", "1", "1 Introduction", "Text.", "2 Methods", "Text."]],
    outlines: [mark("Contents", 1), mark("1 Introduction", 1), mark("2 Methods", 1)],
    sections: [
      [1, "Contents", 1, "Contents"],
      [1, "1 Introduction", 1, null],
      [1, "2 Methods", 1, null],
    ],
  },
  {
    name: "right-to-left text extracted in visual order",
    pages: [["previous text", "רקחמ תוטיש", "body"]],
    outlines: [mark("שיטות מחקר", 1)],
    sections: [[1, "שיטות מחקר", 1, null]],
  },
  {
    name: "a soft hyphen and ligatures on the line",
    pages: [["previous text", "Pro\u00AD\uFB01les and E\uFB00ects", "body"]],
    outlines: [mark("Profiles and Effects", 1)],
    sections: [[1, "Profiles and Effects", 1, "Pro\u00AD\uFB01les and E\uFB00ects"]],
  },
  {
    name: "final sigma in the title, medial sigma on the line, and the reverse across a run",
    pages: [
      ["previous text", "ΛΟΓΟΣ ΚΑΙ ΜΥΘΟΣ", "body"],
      ["previous text", "ΝΟΜΟΣ", "ΚΑΙ ΤΑΞΗ"],
    ],
    outlines: [mark("λογος και μυθος", 1), mark("ΝΟΜΟΣ ΚΑΙ ΤΑΞΗ", 2)],
    sections: [
      [1, "λογος και μυθος", 1, "ΛΟΓΟΣ ΚΑΙ ΜΥΘΟΣ"],
      [1, "ΝΟΜΟΣ ΚΑΙ ΤΑΞΗ", 2, "ΝΟΜΟΣ"],
    ],
  },
  {
    name: "a heading line repeated on its page",
    pages: [["previous text", "Exercises", "first list", "Exercises", "second list"]],
    outlines: [mark("Exercises", 1)],
    sections: [[1, "Exercises", 1, null]],
  },
  {
    name: "titles without letters match whole lines and runs only",
    pages: [
      ["previous text", "2.3", "body"],
      ["previous text", "41", "body"],
    ],
    outlines: [mark("2.3", 1), mark("2.4", 2)],
    sections: [
      [1, "2.3", 1, "2.3"],
      [1, "2.4", 2, null],
    ],
  },
  {
    name: "empty, blank and non-string titles",
    pages: [["previous text", "body"]],
    outlines: [mark("", 1), mark(" \u3000", 1), { title: 7, destpageposfrom1: 1 }, { destpageposfrom1: 1 }],
    sections: [
      [1, "", 1, null],
      [1, " \u3000", 1, null],
      [1, "", 1, null],
      [1, "", 1, null],
    ],
  },
  {
    name: "invalid pages make no section, their children do, under the nearest ancestor that made one",
    pages: [["previous text", "Part", "Kid text"]],
    outlines: [
      mark("Part", 1, [mark("Gone", 0, [mark("Kid", 1)])]),
      mark("Far", 3),
      mark("Link", null, [mark("Linked kid", 1)]),
      { title: "Half", destpageposfrom1: 1.5 },
      { title: "Text page", destpageposfrom1: "1" },
    ],
    sections: [
      [2, "Linked kid", 1, null],
      [1, "Part", 1, "Part"],
      [3, "Kid", 1, "Part"],
    ],
  },
  {
    name: "a bookmark on the empty segment after the last page break",
    pages: [["only page"]],
    outlines: [mark("End", 2)],
    sections: [[1, "End", 2, null]],
  },
  {
    name: "a child on an earlier page than its parent keeps its page",
    pages: [
      ["page one", "Intro Note"],
      ["Part Two", "body"],
    ],
    outlines: [mark("Part Two", 2, [mark("Intro Note", 1), mark("Aims", 1)])],
    sections: [
      [2, "Aims", 1, null],
      [2, "Intro Note", 1, "Intro Note"],
      [1, "Part Two", 2, "Part Two"],
    ],
  },
  {
    name: "a sibling that falls back after a placed sibling keeps the page start",
    pages: [["tail of previous", "Alpha", "alpha text", "beta text"]],
    outlines: [mark("Alpha", 1), mark("Beta", 1)],
    sections: [
      [1, "Beta", 1, null],
      [1, "Alpha", 1, "Alpha"],
    ],
  },
  {
    name: "equal starts keep bookmark order",
    pages: [["Chapter One", "body"]],
    outlines: [mark("Zeta", 1), mark("Chapter One", 1, [mark("Overview", 1)])],
    sections: [
      [1, "Zeta", 1, null],
      [1, "Chapter One", 1, "Chapter One"],
      [2, "Overview", 1, null],
    ],
  },
];

for (const { name, pages, outlines, sections } of PLACEMENTS) {
  test(`bookmark placement: ${name}`, () => {
    const text = pdfText(pages);
    const { run } = recordedRun({
      pdftotext: () => ({ code: 0, stdout: text, stderr: "" }),
      qpdf: () => ({ code: 0, stdout: JSON.stringify({ version: 2, outlines }), stderr: "" }),
    });
    const converted = convertFile(run, "pdf-poppler@1", "/x/a.pdf");
    assert.ok("sections" in converted);
    assert.equal(converted.text, text);
    assert.deepEqual(
      converted.sections,
      sections.map(([level, title, page, line]) => ({ level, title, start: startOf(pages, page, line) })),
    );
  });
}

// The comparison key's steps in order: U+001E to a hyphen; U+00AD and U+001F deleted; ligatures expanded; listed
// whitespace deleted; full lowercase, then final sigma folded. Lowercasing must come before the fold, or a capital
// sigma at the end would lowercase to a final sigma and stay one.
test("matchKey applies each step of the key, lowercasing before it folds final sigma", () => {
  assert.equal(matchKey("1\u001E2"), "1-2");
  assert.equal(matchKey("co\u00ADop\u001Ferate"), "cooperate");
  assert.equal(matchKey("\u001E\u001F"), "-");
  assert.equal(matchKey("\uFB00 \uFB01 \uFB02 \uFB03 \uFB04 \uFB05 \uFB06"), "fffiflffifflstst");
  const whitespace =
    "\t\n\v\f\r \u00A0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF";
  assert.equal(matchKey(`a${whitespace}b`), "ab");
  assert.equal(matchKey("a\u200Bb\u0085c\u180Ed"), "a\u200Bb\u0085c\u180Ed", "not whitespace in the key");
  assert.equal(matchKey("ÀÉ I\u0130"), "àéii\u0307", "full mapping, not a Turkish locale's");
  assert.equal(matchKey("ΟΡΟΣ"), "οροσ");
  assert.equal(matchKey("ορος"), "οροσ");
  assert.equal(matchKey("ΟΡΟΣ ΚΑΙ"), `${matchKey("ΟΡΟΣ")}${matchKey("ΚΑΙ")}`, "a run's joined keys equal the title's");
});

// loose works on a key, whose whitespace is already gone: a number prefix and the space after it go together.
test("looseKey drops the leading code points that are not letters, and only those", () => {
  assert.equal(looseKey(matchKey("3.2 Linear Maps")), "linearmaps");
  assert.equal(looseKey(matchKey("1\u001E2 Scope")), "scope");
  assert.equal(looseKey(matchKey("\uF0B7 Background")), "background");
  assert.equal(looseKey("§12.\u0301a1b"), "a1b", "punctuation, digits and a combining mark; later digits stay");
  assert.equal(looseKey("第二章"), "第二章");
  assert.equal(looseKey("2.3"), "");
  assert.equal(looseKey(""), "");
});

// The stored title: (a) a leading private-use code point followed by whitespace goes with that whitespace; (b) U+001E
// becomes a hyphen. Placement keys the stored title, so the removed bullet does not have to be on the line.
test("storedTitle drops a leading private-use bullet with its whitespace and turns U+001E into a hyphen", () => {
  assert.equal(storedTitle("\uF0B7 Background"), "Background");
  assert.equal(storedTitle("\uF0B7\u00A0\u3000\tBackground"), "Background");
  assert.equal(storedTitle("\u{F0000} Background"), "Background");
  assert.equal(storedTitle("\uF0B7Background"), "\uF0B7Background");
  assert.equal(storedTitle("\uF0B7\u200BBackground"), "\uF0B7\u200BBackground");
  assert.equal(storedTitle("\uF0B7 \uF0B7 Background"), "\uF0B7 Background");
  assert.equal(storedTitle("A \uF0B7 Background"), "A \uF0B7 Background");
  assert.equal(storedTitle("  Background "), "  Background ");
  assert.equal(storedTitle("1\u001E2 Scope"), "1-2 Scope");
  assert.equal(storedTitle("\uF0B7 1\u001E2 Scope"), "1-2 Scope");
  assert.equal(storedTitle(7), "");
  assert.equal(storedTitle(undefined), "");
  assert.equal(matchKey(storedTitle("\uF0B7 Background")), "background");
});

// Missing bookmarks or unavailable or failed qpdf leave sections empty without blocking ingest.
// Exit 3 denotes success with warnings, so the bookmarks remain usable.
test("a PDF without bookmarks, or without a working qpdf, has no sections", () => {
  const plain = convertFile(recordedRun().run, "pdf-poppler@1", RIVER);
  assert.deepEqual(plain, { text: recorded(RIVER, "pdftotext.txt"), sections: [] });
  const broken: [string, RunAnswer][] = [
    ["qpdf is not installed", { code: 127, stdout: "", stderr: "" }],
    ["qpdf fails", { code: 2, stdout: "", stderr: "qpdf: a.pdf: not a PDF file\n" }],
    ["qpdf is stopped", { code: null, stdout: "{", stderr: "" }],
    ["qpdf writes something that is not JSON", { code: 0, stdout: "{ not json", stderr: "" }],
    ["qpdf writes JSON of another shape", { code: 0, stdout: '{"outlines": {"title": "x"}}', stderr: "" }],
  ];
  for (const [label, answer] of broken) {
    const converted = convertFile(recordedRun({ qpdf: () => answer }).run, "pdf-poppler@1", ORCHARD);
    assert.deepEqual(converted, { text: recorded(ORCHARD, "pdftotext.txt"), sections: [] }, label);
  }
  const warned = convertFile(
    recordedRun({ qpdf: () => ({ code: 3, stdout: recorded(ORCHARD, "qpdf.json"), stderr: "WARNING: x\n" }) }).run,
    "pdf-poppler@1",
    ORCHARD,
  );
  assert.ok("sections" in warned);
  assert.equal(warned.sections.length, 10);
});

// Whitespace-only extracted text fails with NoTextLayer and recommends OCR. The recording contains only a form feed.
test("a PDF without a text layer is refused with NoTextLayer", () => {
  assert.equal(recorded(SCANNED, "pdftotext.txt"), "\f");
  const { run, calls } = recordedRun();
  assert.throws(
    () => convertFile(run, "pdf-poppler@1", SCANNED),
    (error: unknown) => error instanceof StoreError && error.code === "NoTextLayer" && /OCR/.test(error.message),
  );
  assert.deepEqual(
    calls.map((call) => call.command),
    ["pdftotext", "pdftotext"],
  );
});

// Missing tools produce NotAvailable and identify the program. Timeouts, failures, and output overflow produce ConvertFailed with the tool and reason.
// Timeout and overflow have a null exit code. Overflow is not treated as usable truncated output.
test("a missing or failing converter is NotAvailable or ConvertFailed", () => {
  const cases: [string, string, string, RunAnswer, string, RegExp][] = [
    [
      "pdftotext missing",
      "pdf-poppler@1",
      "pdftotext",
      { code: 127, stdout: "", stderr: "" },
      "NotAvailable",
      /pdftotext.*\.pdf/,
    ],
    [
      "pandoc missing",
      "docx-pandoc@1",
      "pandoc",
      { code: 127, stdout: "", stderr: "" },
      "NotAvailable",
      /pandoc.*\.docx/,
    ],
    [
      "pdftotext times out",
      "pdf-poppler@1",
      "pdftotext",
      { code: null, stdout: "partial", stderr: "" },
      "ConvertFailed",
      /pdftotext.*120 seconds/,
    ],
    [
      "pdftotext writes too much",
      "pdf-poppler@1",
      "pdftotext",
      { code: null, stdout: "x".repeat(CONVERTER_OUTPUT_MAX_BYTES), stderr: "" },
      "ConvertFailed",
      /pdftotext.*67108864 bytes/,
    ],
    [
      "pdftotext exits 1",
      "pdf-poppler@1",
      "pdftotext",
      { code: 1, stdout: "", stderr: "Syntax Error: Couldn't read xref table\nmore\n" },
      "ConvertFailed",
      /pdftotext exited with code 1: Syntax Error: Couldn't read xref table$/,
    ],
    [
      "pandoc exits 64",
      "docx-pandoc@1",
      "pandoc",
      { code: 64, stdout: "", stderr: "Unknown input format docx\n" },
      "ConvertFailed",
      /pandoc exited with code 64: Unknown input format docx$/,
    ],
    // A pandoc before 2.15 does not know --sandbox: what pandoc 3.10.2 prints for an option it does not know, and
    // the getopt form of the same refusal.
    [
      "pandoc does not know --sandbox",
      "docx-pandoc@1",
      "pandoc",
      { code: 6, stdout: "", stderr: "Unknown option --sandbox.\nTry pandoc --help for more information.\n" },
      "ConvertFailed",
      /^pandoc is older than 2\.15, so \.docx files cannot be ingested; install pandoc 2\.15 or later and ingest again$/,
    ],
    [
      "pandoc refuses --sandbox as unrecognized",
      "docx-pandoc@1",
      "pandoc",
      { code: 2, stdout: "", stderr: "pandoc: unrecognized option `--sandbox'\n" },
      "ConvertFailed",
      /^pandoc is older than 2\.15, so \.docx files cannot be ingested; install pandoc 2\.15 or later and ingest again$/,
    ],
  ];
  for (const [label, extractor, program, answer, code, message] of cases) {
    const { run } = recordedRun({ [program]: () => answer });
    assert.throws(
      () => convertFile(run, extractor, extractor === "pdf-poppler@1" ? ORCHARD : GARDEN),
      (error: unknown) => {
        assert.ok(error instanceof StoreError, label);
        assert.equal(error.code, code, label);
        assert.match(error.message, message, label);
        assert.equal(error.details?.program, program, label);
        return true;
      },
    );
  }
});

// PDF headings come only from bookmarks; hash-prefixed lines in the two samples are part of their text.
test("lines that begin with # in a PDF do not become sections", () => {
  for (const path of [ORCHARD, RIVER]) {
    const converted = convertFile(recordedRun().run, "pdf-poppler@1", path);
    assert.ok("sections" in converted);
    assert.match(converted.text, /[\n\f]# /);
    const extraction = extractionOf("pdf-poppler@1", converted);
    assert.ok(
      extraction.outline.sections.every((section) => !section.title.startsWith("#")),
      path,
    );
    assert.ok(!extraction.outline.sections.some((section) => /hash|readings/.test(section.title)), path);
  }
});

/** What pandoc is given before its own arguments: a 1 GiB heap bound and its sandbox. */
const PANDOC_LIMITS = ["+RTS", "-M1g", "-RTS", "--sandbox"];

// Convert DOCX to GitHub-flavored Markdown with pandoc, under its heap bound and sandbox, then use Word headings as sections.
test("a docx becomes Markdown and its Word headings become sections", () => {
  const { run, calls } = recordedRun();
  const converted = convertFile(run, "docx-pandoc@1", GARDEN);
  assert.deepEqual(calls, [
    { command: "pandoc", args: [...PANDOC_LIMITS, "-f", "docx", "-t", "gfm", GARDEN], timeoutMs: 120_000 },
  ]);
  assert.deepEqual(converted, { markdown: recorded(GARDEN, "pandoc.md") });
  const extraction = extractionOf("docx-pandoc@1", converted);
  assert.deepEqual(
    extraction.outline.sections.map(({ level, title }) => ({ level, title })),
    [
      { level: 1, title: "Garden Plan" },
      { level: 2, title: "Tomatoes" },
      { level: 2, title: "Beans" },
      { level: 1, title: "Watering" },
    ],
  );
});

// Live converter tests (skip unavailable programs)

/** Probe each converter's version with a ten-second deadline. Code 127 means unavailable; all children have exited on return. */
function missingPrograms(run: Host["run"]): string[] {
  const asks: [string, string][] = [
    ["pdftotext", "-v"],
    ["qpdf", "--version"],
    ["pandoc", "--version"],
  ];
  return asks.filter(([program, flag]) => run(program, [flag], { timeoutMs: 10_000 }).code === 127).map(([p]) => p);
}

// Convert the four fixtures with real programs and compare page breaks, bookmark alignment, missing text layers, and Word headings.
// Do not require byte-for-byte output because program versions can differ in blank lines.
test("the real pdftotext, qpdf and pandoc convert the fixtures by the same rules", (t: TestContext) => {
  const run = systemHost().run;
  const missing = missingPrograms(run);
  if (missing.length > 0) {
    t.skip(`not installed: ${missing.join(", ")}`);
    return;
  }
  const orchard = convertFile(run, "pdf-poppler@1", ORCHARD);
  assert.ok("sections" in orchard);
  assert.equal(orchard.text.split("\f").length - 1, 3);
  assert.deepEqual(orchard.sections, orchardSections(orchard.text));
  const river = convertFile(run, "pdf-poppler@1", RIVER);
  assert.ok("sections" in river);
  assert.deepEqual(river.sections, []);
  assert.match(river.text, /Survey of the Willow River/);
  assert.throws(
    () => convertFile(run, "pdf-poppler@1", SCANNED),
    (error: unknown) => error instanceof StoreError && error.code === "NoTextLayer",
  );
  const garden = extractionOf("docx-pandoc@1", convertFile(run, "docx-pandoc@1", GARDEN));
  assert.deepEqual(
    garden.outline.sections.map(({ level, title }) => ({ level, title })),
    [
      { level: 1, title: "Garden Plan" },
      { level: 2, title: "Tomatoes" },
      { level: 2, title: "Beans" },
      { level: 1, title: "Watering" },
    ],
  );
});

/**
 * Write a made-up .docx, a zip of three deflated entries, whose document holds `paragraphs` copies of one short
 * paragraph: about 100 KB of file for a million paragraphs, which hold 34 MB of document XML.
 */
function repeatedDocx(path: string, paragraphs: number): void {
  const w = "http://schemas.openxmlformats.org";
  const files: [string, string][] = [
    [
      "[Content_Types].xml",
      `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="${w}/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`,
    ],
    [
      "_rels/.rels",
      `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="${w}/package/2006/relationships"><Relationship Id="rId1" Type="${w}/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`,
    ],
    [
      "word/document.xml",
      `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="${w}/wordprocessingml/2006/main"><w:body>${"<w:p><w:r><w:t>a</w:t></w:r></w:p>".repeat(paragraphs)}</w:body></w:document>`,
    ],
  ];
  const parts: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of files) {
    const data = Buffer.from(text, "utf8");
    const packed = deflateRawSync(data);
    const nameBytes = Buffer.from(name, "utf8");
    // The fields the local and the central header share, from "version needed" (2.0) to the extra field's length;
    // method 8 is deflate.
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0);
    common.writeUInt16LE(8, 4);
    common.writeUInt32LE(crc32(data), 10);
    common.writeUInt32LE(packed.length, 14);
    common.writeUInt32LE(data.length, 18);
    common.writeUInt16LE(nameBytes.length, 22);
    const local = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), common, nameBytes]);
    // The central header's own tail: comment length, disk, attributes, then the local header's offset.
    const central = Buffer.alloc(14);
    central.writeUInt32LE(offset, 10);
    directory.push(Buffer.from([0x50, 0x4b, 0x01, 0x02, 20, 0]), common, central, nameBytes);
    parts.push(local, packed);
    offset += local.length + packed.length;
  }
  const listing = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(listing.length, 12);
  end.writeUInt32LE(offset, 16);
  writeFileSync(path, Buffer.concat([...parts, listing, end]));
}

// pandoc's heap bound and sandbox change nothing in what it makes of an ordinary file, and the bound stops a file of
// about 100 KB whose repeated paragraphs would take pandoc some 3 GB without it: pandoc ends with "Heap exhausted"
// near 1 GiB, after about six seconds on an Apple M-series machine.
test("the real pandoc converts the fixture alike under its heap bound and stops a small file that needs gigabytes", (t: TestContext) => {
  const run = systemHost().run;
  if (run("pandoc", ["--version"], { timeoutMs: 10_000 }).code === 127) {
    t.skip("pandoc is not installed");
    return;
  }
  const plain = run("pandoc", ["-f", "docx", "-t", "gfm", GARDEN], { timeoutMs: 120_000 });
  assert.equal(plain.code, 0, plain.stderr);
  assert.deepEqual(convertFile(run, "docx-pandoc@1", GARDEN), { markdown: plain.stdout });
  const repeated = join(tempDir(t), "repeated.docx");
  repeatedDocx(repeated, 1_000_000);
  assert.throws(
    () => convertFile(run, "docx-pandoc@1", repeated),
    (error: unknown) =>
      error instanceof StoreError && error.code === "ConvertFailed" && /Heap exhausted/.test(error.message),
  );
});

// File ingestion with recorded converter output

/** Open a new temporary store with yielding disabled. Close the handle and remove the store at teardown. */
function setUp(t: TestContext): { home: string; store: Store } {
  const home = newStore(tempDir(t));
  const store = openStore({ home, yieldCheck: false });
  t.after(() => store.close());
  return { home, store };
}

/**
 * Ingest a fixture in user/open, with tests/fixtures as the home directory so its label is `convert/<filename>`. The
 * converter uses only the supplied host's run method.
 */
function ingestFixture(store: Store, path: string, host: Pick<Host, "run"> | undefined, title?: string) {
  const input: IngestFileInput = { scope: "user", tier: "open", path, ...(title === undefined ? {} : { title }) };
  return store.ingestFile(input, { ...host, homeDir: dirname(FIXTURES) });
}

/** The outline of a user document's current version, as readSection gives it with outline. */
function outlineOf(store: Store, docId: string): Outline {
  const { outline } = store.readSection({ scopes: ["user"], docId, maxTier: "open", outline: true });
  assert.ok(outline !== undefined, "readSection gives the outline asked for");
  return outline;
}

/** The whole extracted text of a user document's current version (wholeText in the user scope at open). */
function textOf(store: Store, docId: string): string {
  return wholeText(store, { scope: "user", docId, maxTier: "open" });
}

/** Count blobs in the temporary store. */
function blobCount(home: string): number {
  return listBlobs(join(home, "truth", "blobs")).length;
}

test("a 256 MiB PDF source is ingested when its extracted text is small", (t) => {
  const { store } = setUp(t);
  const dir = tempDir(t);
  const path = join(dir, "illustrated.PDF");
  writeFileSync(path, "%PDF-1.4\n");
  truncateSync(path, 256 * 1024 * 1024);
  const text = "One page of an illustrated book.\n";
  const host = recordedRun({
    pdftotext: () => ({ code: 0, stdout: text, stderr: "" }),
    qpdf: () => ({ code: 127, stdout: "", stderr: "" }),
  });
  const result = store.ingestFile({ path, scope: "user", tier: "open" }, { run: host.run, homeDir: dir });
  assert.equal(result.status, "added");
  assert.equal(textOf(store, result.docId), text);
});

// After ingesting a bookmarked PDF, read by bookmark section and count one form feed per page. Reingesting it is unchanged and appends nothing.
// Without a title override, use the filename stem. Record sourceHash and the extractor without storing raw PDF bytes as a blob.
test("a bookmarked PDF is ingested, read by its sections, and unchanged when ingested again", (t: TestContext) => {
  const { store } = setUp(t);
  const host = recordedRun();
  const first = ingestFixture(store, ORCHARD, host);
  assert.equal(first.status, "added");
  const doc = store.state.document({ scope: "user", docId: first.docId, maxTier: "open" });
  assert.ok(doc !== null);
  assert.equal(doc.title, "orchard-handbook");
  assert.equal(doc.source, "convert/orchard-handbook.pdf");
  assert.equal(doc.versions.length, 1);
  const version = doc.versions[0];
  assert.equal(version?.extractor, "pdf-poppler@1");
  assert.equal(version?.sourceHash, createHash("sha256").update(readFileSync(ORCHARD)).digest("hex"));
  assert.equal(store.blobs.has(version?.sourceHash ?? ""), false);

  const text = textOf(store, first.docId);
  assert.equal(text, recorded(ORCHARD, "pdftotext.txt"));
  assert.equal(text.split("\f").length - 1, 3, "three pages, three form feeds");
  const outline = outlineOf(store, first.docId);
  assert.deepEqual(
    outline.sections.map(({ level, title }) => ({ level, title })),
    orchardSections(text).map(({ level, title }) => ({ level, title })),
  );
  const read = (title: string): string => {
    const section = outline.sections.findIndex((s) => s.title === title);
    return store.readSection({ scopes: ["user"], docId: first.docId, maxTier: "open", section }).text;
  };
  assert.equal(
    read("CHAPTER   ONE"),
    "Chapter One\nApples grow on trees in the orchard.\n# this line begins with a hash and is not a heading\n" +
      "Pears ripen later than apples.\nPart A\nPlums need pruning in winter.\n\n\fOrchard Handbook page 3\n",
  );
  // Part A ends at the next heading at level two or lower, Chapter Two, not at deeper bookmarks at the start of page three.
  assert.equal(read("Part A"), "Part A\nPlums need pruning in winter.\n\n\fOrchard Handbook page 3\n");
  assert.equal(
    read("Chapter Two"),
    "Chapter Two\nCherries are picked in early summer.\nLevel Seven\nDeep nesting ends here.\n\n\f",
  );

  const again = ingestFixture(store, ORCHARD, recordedRun());
  assert.deepEqual(again, { ...first, status: "unchanged" });
  const titled = ingestFixture(store, ORCHARD, recordedRun(), "The Orchard Handbook");
  assert.deepEqual(titled, { ...first, status: "updated" });
  assert.equal(store.state.document({ scope: "user", docId: first.docId, maxTier: "open" })?.versions.length, 1);
});

// PDFs without bookmarks, or with qpdf unavailable, ingest with an empty outline.
test("a PDF without bookmarks, or with qpdf missing, is ingested with no sections", (t: TestContext) => {
  const { store } = setUp(t);
  const plain = ingestFixture(store, RIVER, recordedRun());
  assert.deepEqual(outlineOf(store, plain.docId).sections, []);
  assert.equal(textOf(store, plain.docId), recorded(RIVER, "pdftotext.txt"));
  const noQpdf = recordedRun({ qpdf: () => ({ code: 127, stdout: "", stderr: "" }) });
  const bookmarked = ingestFixture(store, ORCHARD, noQpdf);
  assert.equal(bookmarked.status, "added");
  assert.deepEqual(outlineOf(store, bookmarked.docId).sections, []);
  assert.equal(textOf(store, bookmarked.docId), recorded(ORCHARD, "pdftotext.txt"));
});

// No text layer, missing tools, and conversion failures leave no document, events, or blobs. The handle still accepts later files.
// Conversion-dependent formats report NotAvailable without an injected Host to run tools.
test("a file whose conversion fails is refused, nothing is written, and the next file goes in", (t: TestContext) => {
  const { home, store } = setUp(t);
  const cases: [string, string, Pick<Host, "run"> | undefined, string][] = [
    ["no text layer", SCANNED, recordedRun(), "NoTextLayer"],
    [
      "pdftotext missing",
      ORCHARD,
      recordedRun({ pdftotext: () => ({ code: 127, stdout: "", stderr: "" }) }),
      "NotAvailable",
    ],
    [
      "pdftotext times out",
      ORCHARD,
      recordedRun({ pdftotext: () => ({ code: null, stdout: "", stderr: "" }) }),
      "ConvertFailed",
    ],
    [
      "pdftotext exits 1",
      ORCHARD,
      recordedRun({ pdftotext: () => ({ code: 1, stdout: "", stderr: "bad\n" }) }),
      "ConvertFailed",
    ],
    [
      "pdftotext writes too much",
      ORCHARD,
      recordedRun({ pdftotext: () => ({ code: null, stdout: "x".repeat(CONVERTER_OUTPUT_MAX_BYTES), stderr: "" }) }),
      "ConvertFailed",
    ],
    ["pandoc missing", GARDEN, recordedRun({ pandoc: () => ({ code: 127, stdout: "", stderr: "" }) }), "NotAvailable"],
    ["no Host given", ORCHARD, undefined, "NotAvailable"],
  ];
  for (const [label, path, host, code] of cases) {
    assert.throws(
      () => ingestFixture(store, path, host),
      (error: unknown) => error instanceof StoreError && error.code === code,
      label,
    );
    assert.deepEqual(store.state.documents({ scope: "user", maxTier: "sensitive" }), [], label);
    assert.equal(blobCount(home), 0, label);
  }
  const next = ingestFixture(store, RIVER, recordedRun());
  assert.equal(next.status, "added");
  assert.equal(store.state.documents({ scope: "user", maxTier: "sensitive" }).length, 1);
});

// Word headings become sections, but the document title comes from the filename stem rather than the first Markdown heading.
test("a docx is ingested and its Word headings become its sections", (t: TestContext) => {
  const { store } = setUp(t);
  const result = ingestFixture(store, GARDEN, recordedRun());
  const doc = store.state.document({ scope: "user", docId: result.docId, maxTier: "open" });
  assert.equal(doc?.title, "garden-plan");
  assert.equal(doc?.versions[0]?.extractor, "docx-pandoc@1");
  const outline = outlineOf(store, result.docId);
  const extracted = extractFile(extractorFor(GARDEN), GARDEN, new Uint8Array(readFileSync(GARDEN)), recordedRun());
  assert.deepEqual(Buffer.from(textOf(store, result.docId)), Buffer.from(extracted.textBytes));
  assert.deepEqual(outline, extracted.outline);
  assert.deepEqual(
    outline.sections.map(({ level, title }) => ({ level, title })),
    [
      { level: 1, title: "Garden Plan" },
      { level: 2, title: "Tomatoes" },
      { level: 2, title: "Beans" },
      { level: 1, title: "Watering" },
    ],
  );
  const beans = outline.sections.findIndex((s) => s.title === "Beans");
  assert.equal(
    store.readSection({ scopes: ["user"], docId: result.docId, maxTier: "open", section: beans }).text,
    "## Beans\n\nClimbing beans on the trellis.\n\n",
  );
});

/**
 * A made-up pdftotext: a real child process, run through systemHost's run with the options ingestion gives the
 * converter, that writes `bytes` bytes of text ending in the word "zephyrquill". qpdf is absent, so no sections.
 */
function writingConverter(bytes: number): Pick<Host, "run"> {
  const run = systemHost().run;
  const script = `const tail = "\\nzephyrquill\\n"; const line = "willow river survey notes\\n";
process.stdout.write(line.repeat(Math.ceil(${bytes} / line.length)).slice(0, ${bytes} - tail.length) + tail);`;
  return {
    run: (command, args, options) => {
      if (command === "pdftotext" && args[0] === "-v") return { code: 0, stdout: "", stderr: POPPLER_V };
      return command === "pdftotext"
        ? run(process.execPath, ["-e", script], options)
        : { code: 127, stdout: "", stderr: "" };
    },
  };
}

// A converter may write as much text as ingestion takes from a file it reads itself (64 MiB), not only Host.run's
// default 8 MiB: such a document is ingested and indexed whole, and more than that is refused naming the limit.
test("a converted document over 8 MiB is ingested and indexed whole, and one over 64 MiB is refused", (t: TestContext) => {
  const { store } = setUp(t);
  const dir = tempDir(t);
  const path = join(dir, "large.pdf");
  writeFileSync(path, "%PDF-1.4 made up\n");
  const input: IngestFileInput = { scope: "user", tier: "open", path };
  const bytes = RUN_OUTPUT_MAX_BYTES + 1024 * 1024;
  const result = store.ingestFile(input, { ...writingConverter(bytes), homeDir: dir });
  const doc = store.state.document({ scope: "user", docId: result.docId, maxTier: "open" });
  assert.equal(doc?.versions[0]?.bytes, bytes);
  assert.deepEqual(store.syncIndex(), { added: 1, replaced: 0, removed: 0, failed: 0 });
  const hit = store.search({ scopes: ["user"], maxTier: "open", queries: ["zephyrquill"], limit: 1 }).hits[0];
  assert.equal(hit?.docId, result.docId);
  assert.ok((hit?.start ?? 0) > RUN_OUTPUT_MAX_BYTES, "the hit lies past the first 8 MiB");
  writeFileSync(path, "%PDF-1.4 made up oversized\n");
  assert.throws(
    () => store.ingestFile(input, { ...writingConverter(MAX_SOURCE_FILE_BYTES + 1), homeDir: dir }),
    (error: unknown) =>
      error instanceof StoreError &&
      error.code === "ConvertFailed" &&
      error.message.includes(`more than ${MAX_SOURCE_FILE_BYTES} bytes`),
  );
});

// Only a pdftotext that names Poppler reads PDFs: text stored under pdf-poppler@1 must be Poppler's. Xpdf (exit 99 for -v),
// an empty answer and an unknown program are refused with one sentence; a missing program stays the ordinary NotAvailable.
test("a pdftotext that is not Poppler's is refused, and a missing one is reported as missing", () => {
  const answers: [string, RunAnswer, string][] = [
    ["Poppler's", { code: 0, stdout: "", stderr: POPPLER_V }, ""],
    ["Xpdf's, exit 99", { code: 99, stdout: "", stderr: XPDF_V }, POPPLER_NEEDED],
    ["an empty answer", { code: 0, stdout: "", stderr: "" }, POPPLER_NEEDED],
    ["an unknown program", { code: 0, stdout: "frobnicate 1.0\n", stderr: "" }, POPPLER_NEEDED],
    ["a missing program", { code: 127, stdout: "", stderr: "" }, "pdftotext is not installed"],
  ];
  for (const [name, answer, refusal] of answers) {
    const { run } = recordedRun(answer.code === 127 ? { pdftotext: () => answer } : {}, answer);
    if (refusal === "") {
      assert.ok("text" in convertFile(run, "pdf-poppler@1", ORCHARD), name);
      continue;
    }
    assert.throws(
      () => convertFile(run, "pdf-poppler@1", ORCHARD),
      (error: unknown) =>
        error instanceof StoreError &&
        error.code === "NotAvailable" &&
        error.message.startsWith(refusal) &&
        (error.details as { program?: string }).program === "pdftotext",
      name,
    );
  }
  assert.deepEqual([POPPLER_V, XPDF_V, ""].map(pdftotextMaker), ["poppler", "xpdf", "other"]);
});

// The question is asked once per Host, not once per file.
test("pdftotext -v is asked once for two PDFs on one Host", () => {
  const { run, calls } = recordedRun();
  const host = { run };
  const spec = extractorFor(ORCHARD);
  for (let n = 0; n < 2; n++) extractFile(spec, ORCHARD, new Uint8Array(0), host);
  assert.equal(calls.filter((call) => call.args[0] === "-v").length, 1);
  extractFile(spec, ORCHARD, new Uint8Array(0), { run });
  assert.equal(calls.filter((call) => call.args[0] === "-v").length, 2, "another Host asks again");
});

test("adversarial PDF bookmarks finish in bounded time (< 300 ms instead of > 5 s)", () => {
  const pageText = "a\n".repeat(20_000);
  const outlines = Array.from({ length: 20 }, (_, i) => ({
    title: `${"a".repeat(3_999)}b${i}`,
    destpageposfrom1: 1,
    kids: [],
  }));
  const tb = performance.now();
  const sections = bookmarkSections(pageText, outlines);
  assert.equal(sections.length, 20);
  assert.ok(performance.now() - tb < 300, `bookmarkSections took ${Math.round(performance.now() - tb)} ms`);
});

test("PowerPoint uses the sandboxed presentation reader and indexes slide headings", () => {
  const path = "talk.PPTX";
  const spec = extractorFor(path);
  const result = extractFile(spec, path, Buffer.from("deck"), {
    run(program, args) {
      assert.equal(program, "pandoc");
      assert.deepEqual(args, ["+RTS", "-M1g", "-RTS", "--sandbox", "-f", "pptx", "-t", "gfm", path]);
      return { code: 0, stdout: "# Habitat\n\n湿地恢复", stderr: "" };
    },
  });
  assert.equal(result.extractor, "pptx-pandoc@1");
  assert.equal(result.outline.sections[0]?.title, "Habitat");
  assert.match(result.text, /湿地恢复/u);
});
