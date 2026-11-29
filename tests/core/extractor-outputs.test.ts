// Pins what store.ingestFile stores for every repository fixture: the three blob hashes, the extractor name, the
// version, the title and kind, the converter calls, and the error for each refused input. The expectations in
// tests/fixtures/extractor-outputs.json are recorded outputs, not hand-derived ones: any change to them changes stored
// versions, so it needs a new extractor name rather than an edit to that file.
// Uses only the public Store interface, so the pins hold across changes to how extractors are chosen and run.
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, readdirSync, readFileSync, truncateSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import { CONVERTER_OUTPUT_MAX_BYTES } from "../../packages/core/src/convert.ts";
import { StoreError } from "../../packages/core/src/errors.ts";
import { type Host, RUN_NOT_STARTED_CODE } from "../../packages/core/src/host.ts";
import { openStore, type Store } from "../../packages/core/src/store.ts";
import { POPPLER_V } from "../helpers/poppler.ts";
import { fixtures, newStore, tempDir } from "./store-helpers.ts";

const PINS = join(fixtures, "extractor-outputs.json");
const OUTLINE = join(fixtures, "outline");
const CONVERT = join(fixtures, "convert");

type RunAnswer = { code: number | null; stdout: string; stderr: string };
type Overrides = Partial<Record<string, (args: readonly string[]) => RunAnswer>>;

/** What one successful ingest stored, read back through the state reader. */
type Stored = {
  extractor: string;
  version: string;
  sourceHash: string;
  textHash: string;
  outlineHash: string;
  bytes: number;
  title: string;
  docKind: string;
  calls: (string | number | undefined)[][];
};

/** How one refused ingest failed: a StoreError's code, message and details, or a file-system error's code. */
type Refused = { code: string; message?: string; details?: unknown };

/**
 * One input: the file to ingest, its source (for a stored case, the label it is ingested under, which the default
 * title and kind are read from), the recording its converter calls replay, and optional overrides.
 */
type Case = { path: string; source: string; recording?: string; overrides?: Overrides; host?: false; title?: string };

/**
 * A Host.run that replays the recorded output of the fixture `recording` (`<file>.<program>.<extension>`) whatever
 * path it is handed, unless overrides answers for that program; any other program is absent (127). Every call is
 * recorded with the path replaced by `<path>`, so copies of a fixture under another name record the same calls.
 */
function replay(recording: string, path: string, overrides: Overrides = {}) {
  const calls: (string | number | undefined)[][] = [];
  const run: Host["run"] = (command, args, options) => {
    calls.push([command, ...args.map((arg) => (arg === path ? "<path>" : arg)), options?.timeoutMs]);
    const override = overrides[command];
    if (command === "pdftotext" && args[0] === "-v" && override?.(args).code !== RUN_NOT_STARTED_CODE) {
      return { code: 0, stdout: "", stderr: POPPLER_V };
    }
    if (override !== undefined) return override(args);
    const suffix = { pdftotext: "pdftotext.txt", qpdf: "qpdf.json", pandoc: "pandoc.md" }[command];
    if (suffix === undefined) return { code: 127, stdout: "", stderr: "" };
    return { code: 0, stdout: readFileSync(`${recording}.${suffix}`, "utf8"), stderr: "" };
  };
  return { run, calls };
}

const absent = (): RunAnswer => ({ code: 127, stdout: "", stderr: "" });
const headings = (count: number): string => "# h\n".repeat(count);

/** Every successful input: the outline fixtures as they are, the converter fixtures, and variants of them. */
function successCases(dir: string): Case[] {
  const cases: Case[] = [];
  for (const name of readdirSync(OUTLINE).sort()) {
    if (/\.(md|markdown|txt)$/i.test(name)) cases.push({ path: join(OUTLINE, name), source: `outline/${name}` });
  }
  for (const name of ["orchard-handbook.pdf", "river-survey.pdf", "garden-plan.docx"]) {
    const path = join(CONVERT, name);
    cases.push({ path, source: `convert/${name}`, recording: path });
  }
  const orchard = join(CONVERT, "orchard-handbook.pdf");
  const garden = join(CONVERT, "garden-plan.docx");
  const qpdfWarns = () => ({ code: 3, stdout: readFileSync(`${orchard}.qpdf.json`, "utf8"), stderr: "WARNING: x\n" });
  const copy = (from: string, name: string): string => {
    const to = join(dir, name);
    copyFileSync(from, to);
    return to;
  };
  cases.push(
    { path: orchard, source: "variants/no-qpdf.pdf", recording: orchard, overrides: { qpdf: absent } },
    { path: orchard, source: "variants/qpdf-warns.pdf", recording: orchard, overrides: { qpdf: qpdfWarns } },
    { path: orchard, source: "variants/titled.pdf", recording: orchard, title: "The Orchard Handbook" },
    { path: copy(orchard, "UPPER.PDF"), source: "variants/UPPER.PDF", recording: orchard },
    { path: copy(garden, "Mixed.DocX"), source: "variants/Mixed.DocX", recording: garden },
    { path: copy(join(OUTLINE, "nested-levels.md"), "nested.md.txt"), source: "variants/nested.md.txt" },
    { path: join(OUTLINE, "nested-levels.md"), source: "variants/untitled.md", title: "" },
  );
  return cases;
}

/** Every refused input, each failing at a different check or in a different converter outcome. */
function refusedCases(dir: string): Record<string, Case> {
  const write = (name: string, content: string | Uint8Array): string => {
    const path = join(dir, name);
    writeFileSync(path, content);
    return path;
  };
  const sparse = (name: string, bytes = 64 * 1024 * 1024 + 1): string => {
    const path = write(name, "");
    truncateSync(path, bytes);
    return path;
  };
  const folder = join(dir, "folder.md");
  mkdirSync(folder);
  const orchard = join(CONVERT, "orchard-handbook.pdf");
  const garden = join(CONVERT, "garden-plan.docx");
  const scanned = join(CONVERT, "scanned-page.pdf");
  const pdf = (overrides: Overrides): Case => ({ path: orchard, source: "x.pdf", recording: orchard, overrides });
  const docx = (overrides: Overrides): Case => ({ path: garden, source: "x.docx", recording: garden, overrides });
  return {
    "unknown extension, file absent": { path: join(dir, "nothing.doc"), source: "x.doc" },
    "no extension": { path: join(OUTLINE, "README"), source: "x" },
    "expectation file": { path: join(OUTLINE, "bom.md.outline"), source: "x.outline" },
    dotfile: { path: write(".md", "# x\n"), source: "x.md" },
    "Kelvin sign in the extension": { path: write("x.mar\u212Adown", "# x\n"), source: "x.markdown" },
    directory: { path: folder, source: "x.md" },
    "text over 64 MiB": { path: sparse("big.txt"), source: "x.txt" },
    "PDF over 512 MiB, no host": { path: sparse("big.pdf", 512 * 1024 * 1024 + 1), source: "x.pdf", host: false },
    "PDF absent, no host": { path: join(dir, "gone.pdf"), source: "x.pdf", host: false },
    "Markdown not UTF-8": { path: write("bad.md", new Uint8Array([0x23, 0x20, 0xc0, 0x80])), source: "x.md" },
    "text not UTF-8": { path: write("bad.txt", new Uint8Array([0xff])), source: "x.txt" },
    "Markdown with too many headings": { path: write("many.md", headings(100_001)), source: "x.md" },
    "docx with too many headings": docx({ pandoc: () => ({ code: 0, stdout: headings(100_001), stderr: "" }) }),
    "PDF without a text layer": { path: scanned, source: "x.pdf", recording: scanned },
    "PDF, no host": { path: orchard, source: "x.pdf", host: false },
    "docx, no host": { path: garden, source: "x.docx", host: false },
    "pdftotext absent": pdf({ pdftotext: absent }),
    "pdftotext times out": pdf({ pdftotext: () => ({ code: null, stdout: "partial", stderr: "" }) }),
    "pdftotext writes too much": pdf({
      pdftotext: () => ({ code: null, stdout: "x".repeat(CONVERTER_OUTPUT_MAX_BYTES), stderr: "" }),
    }),
    "pdftotext exits 1": pdf({
      pdftotext: () => ({ code: 1, stdout: "", stderr: "\nSyntax Error: bad xref\nmore\n" }),
    }),
    "pandoc absent": docx({ pandoc: absent }),
    "pandoc exits 64": docx({ pandoc: () => ({ code: 64, stdout: "", stderr: "Unknown input format docx\n" }) }),
  };
}

function freshStore(t: TestContext): Store {
  const store = openStore({ home: newStore(tempDir(t)), yieldCheck: false });
  t.after(() => store.close());
  return store;
}

/** Ingests one case into user/open with homeDir as the home directory and returns the host's recorded calls with the result. */
function ingest(store: Store, c: Case, homeDir: string) {
  const host = c.host === false ? undefined : replay(c.recording ?? c.path, c.path, c.overrides);
  const result = store.ingestFile(
    { scope: "user", tier: "open", path: c.path, ...(c.title === undefined ? {} : { title: c.title }) },
    host === undefined ? { homeDir } : { run: host.run, homeDir },
  );
  return { result, calls: host?.calls ?? [] };
}

/** Ingests a copy of the case's file at dir/home/<source>, with dir/home as the home directory, so its label is c.source. */
function stored(store: Store, dir: string, c: Case): Stored {
  const home = join(dir, "home");
  const path = join(home, c.source);
  mkdirSync(dirname(path), { recursive: true });
  copyFileSync(c.path, path);
  const { result, calls } = ingest(store, { ...c, path, recording: c.recording ?? c.path }, home);
  const doc = store.state.document({ scope: "user", docId: result.docId, maxTier: "open" });
  const version = doc?.versions.find((v) => v.version === result.version);
  assert.ok(doc !== null && version !== undefined, c.source);
  const { extractor, sourceHash, textHash, outlineHash, bytes } = version;
  const { title, docKind } = doc;
  return { extractor, version: version.version, sourceHash, textHash, outlineHash, bytes, title, docKind, calls };
}

function refused(store: Store, dir: string, c: Case): Refused {
  try {
    ingest(store, c, dir);
  } catch (error) {
    if (error instanceof StoreError) {
      return {
        code: error.code,
        message: error.message,
        ...(error.details === undefined ? {} : { details: error.details }),
      };
    }
    return { code: String((error as NodeJS.ErrnoException).code) };
  }
  assert.fail(`${c.source} was ingested`);
}

test("every fixture is stored with its recorded blobs, version and title, and every refused input fails as recorded", (t) => {
  const dir = tempDir(t);
  const pins = JSON.parse(readFileSync(PINS, "utf8")) as {
    stored: Record<string, Stored>;
    refused: Record<string, Refused>;
  };
  const actual = { stored: {} as Record<string, Stored>, refused: {} as Record<string, Refused> };
  for (const c of successCases(dir)) actual.stored[c.source] = stored(freshStore(t), dir, c);
  for (const [label, c] of Object.entries(refusedCases(dir))) actual.refused[label] = refused(freshStore(t), dir, c);
  // One comparison of the whole record: a fixture added without a recorded expectation fails it too.
  assert.deepEqual(actual, pins);
});
