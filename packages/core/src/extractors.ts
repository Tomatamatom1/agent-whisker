// The extractor table: which files can be ingested, and how each kind becomes extracted text and an outline.
// Everything else that depends on the kind of a file is derived from these rows.
// A row's name enters the version of every document it produces, so a row changes what it produces under the same
// name only at an on-disk format change; any other change in output needs a new row with a new name.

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

export const INGEST_EXTENSIONS: readonly string[] = Object.freeze([...BY_EXTENSION.keys()]);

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
 * A local path, not a source: both `/` and `\` separate. The extension rule matches Node's path.extname (a dotfile
 * has none). Only ASCII A-Z fold: toLowerCase maps U+212A KELVIN SIGN to k, letting `.mar\u212Adown` impersonate .markdown.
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

/** `host` may be omitted for rows without programs. */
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

/** null for a document without a version. */
export function hasPages(extractor: string | null): boolean {
  return extractor !== null && BY_NAME.get(extractor)?.locator === "pages";
}

/** Converted text gets the index view, which may repair its text layer (index-db.ts). */
export function isConverted(extractor: string): boolean {
  return (BY_NAME.get(extractor)?.programs.length ?? 0) > 0;
}
