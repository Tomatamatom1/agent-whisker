// The extractor table: which files can be ingested, and how each kind of file becomes extracted text and an outline.
// Everything else that depends on the kind of a file is derived from these rows: extension dispatch and the
// UnsupportedFormat message here, the CLI's directory walk and doctor's program rows through the public entry point,
// page locators in search and readSection, and which documents get the index view (index-db.ts).
// A row's name enters the version of every document it produces (encoding.ts's docVersion), so a row changes what it
// produces under the same name only at an on-disk format change, as format v1 does for pdf-poppler@1's bookmark
// placement; any other change in output needs a new row with a new name.
// packages/core/README.md says how to add a kind of file.

import { CONVERTER_OUTPUT_MAX_BYTES, extractDocx, extractPdf } from "./convert.ts";
import { InternalError, StoreError } from "./errors.ts";
import {
  decodeSource,
  type Extraction,
  type ExtractorSpec,
  extractionOf,
  normalizeText,
  type SourceFile,
} from "./extract.ts";
import type { Host } from "./host.ts";

/**
 * The rows, in the order the UnsupportedFormat message and doctor list them. Converted rows allow each program 120
 * seconds: the slowest pdftotext run across 846 real PDFs took 2 seconds.
 */
export const EXTRACTORS: readonly ExtractorSpec[] = [
  {
    name: "markdown@1",
    extensions: [".md", ".markdown"],
    programs: [],
    deadlineMs: 0,
    title: "first-heading",
    locator: "text",
    extract: ({ raw }) => ({ markdown: decodeSource(raw) }),
  },
  {
    name: "text@1",
    extensions: [".txt"],
    programs: [],
    deadlineMs: 0,
    title: "first-heading",
    locator: "text",
    extract: ({ raw }) => ({ text: normalizeText(decodeSource(raw)), sections: [] }),
  },
  {
    name: "pdf-poppler@1",
    extensions: [".pdf"],
    programs: [
      { program: "pdftotext", versionFlag: "-v" },
      { program: "qpdf", versionFlag: "--version", ifMissing: "PDF files are ingested without sections" },
    ],
    deadlineMs: 120_000,
    title: "file-stem",
    locator: "pages",
    extract: extractPdf,
  },
  {
    name: "docx-pandoc@1",
    extensions: [".docx"],
    programs: [{ program: "pandoc", versionFlag: "--version", oldest: "2.15" }],
    deadlineMs: 120_000,
    title: "file-stem",
    locator: "text",
    extract: extractDocx,
  },
];

const BY_EXTENSION = new Map(EXTRACTORS.flatMap((spec) => spec.extensions.map((extension) => [extension, spec])));
const BY_NAME = new Map(EXTRACTORS.map((spec) => [spec.name, spec]));

/** Every extension some row claims, in table order: what ingestFile accepts and the CLI's directory walk collects. */
export const INGEST_EXTENSIONS: readonly string[] = Object.freeze([...BY_EXTENSION.keys()]);

/**
 * doctor's rows: each program of each row, in table order, with its version flag, what is lost when it is missing
 * (the program's ifMissing, else that the row's extensions cannot be ingested), and the oldest version the row runs
 * with, when it has one.
 */
export const EXTRACTOR_PROGRAMS: readonly { program: string; versionFlag: string; missing: string; oldest?: string }[] =
  Object.freeze(
    EXTRACTORS.flatMap((spec) =>
      spec.programs.map(({ program, versionFlag, ifMissing, oldest }) => ({
        program,
        versionFlag,
        missing: ifMissing ?? `${spec.extensions.join(", ")} files cannot be ingested`,
        ...(oldest === undefined ? {} : { oldest }),
      })),
    ),
  );

const SUPPORTED = `${INGEST_EXTENSIONS.slice(0, -1).join(", ")} and ${INGEST_EXTENSIONS.at(-1)}`;

/**
 * Select the row for a local file path by its extension.
 *
 * `path`: local file path, possibly absolute; both `/` and `\` are separators (Windows uses `\`).
 * This is not source and does not pass through checkSource.
 *
 * Extension rules (the common definition, matching Node's path.extname):
 * - Take the final component after the last `/` or `\`. A trailing separator gives an empty component and no extension.
 * - The extension starts at its last `.`, unless that dot is first (dotfiles such as .md or .txt). No dot also means no extension.
 *   Thus a.md.txt has .txt and a.md.bak has .bak.
 * - Case-insensitivity folds only ASCII A-Z: toLowerCase maps U+212A KELVIN SIGN to ASCII k, letting `.mar\u212Adown` impersonate
 *   .markdown. Extensions are ASCII, so ASCII-only folding suffices and does not depend on Unicode versions.
 *
 * Returns the row. No side effects.
 * Throws UnsupportedFormat for an extension no row claims, including no extension (details.extension, folded);
 * InvalidEvent if path is not a string.
 */
export function extractorFor(path: unknown): ExtractorSpec {
  if (typeof path !== "string") throw new StoreError("InvalidEvent", "path must be a string");
  const name = path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);
  const dot = name.lastIndexOf(".");
  const extension = dot > 0 ? name.slice(dot).replace(/[A-Z]/g, (c) => c.toLowerCase()) : "";
  const spec = BY_EXTENSION.get(extension);
  if (spec !== undefined) return spec;
  throw new StoreError("UnsupportedFormat", `only ${SUPPORTED} files can be ingested`, { details: { extension } });
}

/** What `SourceFile.once` kept, per Host. */
const ASKED = new WeakMap<object, Map<string, unknown>>();

/**
 * Extract a file with its row: check that the caller can run the row's programs, run the row's extract function, and
 * turn its result into the blobs' contents (extract.ts's extractionOf).
 *
 * Parameters: `spec` comes from extractorFor; `path` is the file's local path, handed to programs; `raw` is all of its
 * bytes, left unchanged; `host` supplies run and may be omitted for rows without programs.
 * Returns Extraction with spec.name as its extractor. Throws NotAvailable (details.extractor) when the row has programs
 * and host is omitted, before anything runs; otherwise whatever the row throws, and extractionOf's UnsupportedFormat for
 * more than 100,000 Markdown headings. Side effects: only the row's child processes, all exited on return.
 */
export function extractFile(spec: ExtractorSpec, path: string, raw: Uint8Array, host?: Pick<Host, "run">): Extraction {
  if (spec.programs.length > 0 && host === undefined) {
    throw new StoreError(
      "NotAvailable",
      `this caller cannot run external programs, so it cannot ingest ${spec.name} files`,
      { details: { extractor: spec.name } },
    );
  }
  const run: SourceFile["run"] = (program, args) => {
    if (host === undefined || !spec.programs.some((declared) => declared.program === program)) {
      throw new InternalError(`${spec.name} ran ${program}, which its row does not declare`);
    }
    return host.run(program, args, { timeoutMs: spec.deadlineMs, maxOutputBytes: CONVERTER_OUTPUT_MAX_BYTES });
  };
  const answers = (host !== undefined && ASKED.get(host)) || new Map<string, unknown>();
  if (host !== undefined) ASKED.set(host, answers);
  const once = <T>(key: string, compute: () => T): T => {
    if (!answers.has(key)) answers.set(key, compute());
    return answers.get(key) as T;
  };
  return extractionOf(spec.name, spec.extract({ raw, path, run, once }, spec));
}

/**
 * Whether a stored version's extractor gives physical pages (its row's locator is `pages`). Takes any stored name, or null
 * for a document without a version; a name no row has gives false. Pure function.
 */
export function hasPages(extractor: string | null): boolean {
  return extractor !== null && BY_NAME.get(extractor)?.locator === "pages";
}

/**
 * Whether a stored version's text came from an external converter (its row runs programs), so the index view may repair
 * the converted text layer (index-db.ts). A name no row has gives false. Pure function.
 */
export function isConverted(extractor: string): boolean {
  return (BY_NAME.get(extractor)?.programs.length ?? 0) > 0;
}
