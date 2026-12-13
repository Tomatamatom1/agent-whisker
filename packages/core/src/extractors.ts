// Extractor names enter document versions. Change the name when extraction changes.
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  CONVERTER_OUTPUT_MAX_BYTES,
  extractImage,
  extractOffice,
  extractPdf,
  extractSpreadsheet,
  PYTHON,
  scanPages,
} from "./convert.ts";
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

const IMAGE: ExtractorSpec = {
  name: "image-tesseract@1",
  extensions: [".png", ".jpg", ".jpeg", ".webp", ".tif", ".tiff"],
  programs: [{ program: "tesseract", versionFlag: "--version", ifMissing: "image and PDF OCR are unavailable" }],
  deadlineMs: 120_000,
  title: "file-stem",
  locator: "text",
  extract: extractImage,
};

const VISION: ExtractorSpec = {
  ...IMAGE,
  name: "image-vision@1",
  programs: [{ program: "/usr/bin/osascript", versionFlag: "-h" }],
};

const SHEETS = Object.entries({ xlsx: 2, xlsm: 2, csv: 1, tsv: 1 }).map(
  ([format, revision]): ExtractorSpec => ({
    name: `${format}-python@${revision}`,
    extensions: [`.${format}`],
    programs: [
      { program: PYTHON, versionFlag: "--version", oldest: "3.8", ifMissing: "spreadsheet ingestion is unavailable" },
    ],
    deadlineMs: 120_000,
    title: "file-stem",
    locator: "text",
    extract: extractSpreadsheet,
  }),
);

const PDF: ExtractorSpec = {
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
};

const RENDER = { program: "pdftoppm", versionFlag: "-v", ifMissing: "scanned PDF pages cannot be recognized" };
const PREVIOUS_PDF_OCR = "pdf-poppler-ocr@1";
const PDF_OCR: ExtractorSpec = {
  ...PDF,
  name: "pdf-poppler-ocr@2",
  programs: [...PDF.programs, RENDER, ...IMAGE.programs],
};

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
  PDF,
  ...["docx", "pptx"].map(
    (format): ExtractorSpec => ({
      name: `${format}-pandoc@1`,
      extensions: [`.${format}`],
      programs: [{ program: "pandoc", versionFlag: "--version", oldest: "2.15" }],
      deadlineMs: 120_000,
      title: "file-stem",
      locator: "text",
      extract: extractOffice,
    }),
  ),
  ...SHEETS,
  IMAGE,
];

const BY_EXTENSION = new Map(EXTRACTORS.flatMap((spec) => spec.extensions.map((extension) => [extension, spec])));
const BY_NAME = new Map([...EXTRACTORS, PDF_OCR, VISION].map((spec) => [spec.name, spec]));
BY_NAME.set(PREVIOUS_PDF_OCR, PDF_OCR);
for (const spec of SHEETS) BY_NAME.set(spec.name.replace(/@\d+$/u, "@1"), spec);

export const IMAGE_EXTENSIONS = Object.freeze(IMAGE.extensions);
export const INGEST_EXTENSIONS: readonly string[] = Object.freeze([...BY_EXTENSION.keys()]);

export const EXTRACTOR_PROGRAMS: readonly { program: string; versionFlag: string; missing: string; oldest?: string }[] =
  Object.freeze(
    [...EXTRACTORS, PDF_OCR]
      .flatMap((spec) =>
        spec.programs.map(({ program, versionFlag, ifMissing, oldest }) => ({
          program,
          versionFlag,
          missing: ifMissing ?? `${spec.extensions.join(", ")} files cannot be ingested`,
          ...(oldest === undefined ? {} : { oldest }),
        })),
      )
      .filter((item, index, all) => all.findIndex((entry) => entry.program === item.program) === index),
  );

const SUPPORTED = `${INGEST_EXTENSIONS.slice(0, -1).join(", ")} and ${INGEST_EXTENSIONS.at(-1)}`;

/**
 * A local path, not a source: both `/` and `\` separate. The extension rule matches Node's path.extname (a dotfile
 * has none). Only ASCII A-Z fold: toLowerCase maps U+212A KELVIN SIGN to k, letting `.mar\u212Adown` impersonate .markdown.
 */
export function extractorFor(path: unknown, ocr = false, vision = false): ExtractorSpec {
  if (typeof path !== "string") throw new StoreError("InvalidEvent", "path must be a string");
  const name = path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);
  const dot = name.lastIndexOf(".");
  const extension = dot > 0 ? name.slice(dot).replace(/[A-Z]/g, (c) => c.toLowerCase()) : "";
  const spec = BY_EXTENSION.get(extension);
  if (vision && spec === IMAGE) return VISION;
  if (spec !== undefined) return ocr && spec === PDF ? PDF_OCR : spec;
  throw new StoreError("UnsupportedFormat", `only ${SUPPORTED} files can be ingested`, { details: { extension } });
}

/** A regular directory walk keeps the most recent OCR result. A request for OCR upgrades a partial text layer. */
export function reuseConversion<T extends Pick<Extraction, "extractor" | "textBytes">>(
  spec: ExtractorSpec,
  lookup: (names: readonly string[]) => T | null,
): T | null {
  if (spec === PDF) return lookup([PDF.name, PDF_OCR.name, PREVIOUS_PDF_OCR]);
  if (spec !== PDF_OCR) return lookup([spec.name]);
  const cached = lookup([PDF_OCR.name, PDF.name]);
  if (cached?.extractor === PDF.name && !scanPages(cached.textBytes).next().done) return null;
  return cached;
}

const ASKED = new WeakMap<object, Map<string, unknown>>();

export function extractFile(
  spec: ExtractorSpec,
  path: string,
  raw: Uint8Array,
  host?: Partial<Pick<Host, "run" | "homeDir" | "env">>,
  ocrLang?: string,
): Extraction {
  if (spec.programs.length > 0 && host?.run === undefined) {
    throw new StoreError(
      "NotAvailable",
      `this caller cannot run external programs, so it cannot ingest ${spec.name} files`,
      { details: { extractor: spec.name } },
    );
  }
  let rendered = false;
  const run: SourceFile["run"] = (program, args) => {
    if (host?.run === undefined || !spec.programs.some((declared) => declared.program === program)) {
      throw new InternalError(`${spec.name} ran ${program}, which its row does not declare`);
    }
    if (program === RENDER.program) rendered = true;
    if (program === "tesseract" && host.homeDir && !host.env?.TESSDATA_PREFIX) {
      const dir = join(host.homeDir, ".local", "share", "agent-whisker", "tessdata");
      const local = once("tesseract data", () =>
        ["eng", "chi_sim", "chi_tra"].some((name) => existsSync(join(dir, `${name}.traineddata`))),
      );
      if (local) args = [...args, "--tessdata-dir", dir];
    }
    return host.run(program, args, { timeoutMs: spec.deadlineMs, maxOutputBytes: CONVERTER_OUTPUT_MAX_BYTES });
  };
  const answers = (host !== undefined && ASKED.get(host)) || new Map<string, unknown>();
  if (host !== undefined) ASKED.set(host, answers);
  const once = <T>(key: string, compute: () => T): T => {
    if (!answers.has(key)) answers.set(key, compute());
    return answers.get(key) as T;
  };
  const extracted = spec.extract({ raw, path, run, once, ...(ocrLang === undefined ? {} : { ocrLang }) }, spec);
  return extractionOf(spec === PDF_OCR && !rendered ? PDF.name : spec.name, extracted);
}

/** null for a document without a version. */
export function hasPages(extractor: string | null): boolean {
  return extractor !== null && BY_NAME.get(extractor)?.locator === "pages";
}

/** Converted text gets the index view, which may repair its text layer (index-db.ts). */
export function isConverted(extractor: string): boolean {
  return (BY_NAME.get(extractor)?.programs.length ?? 0) > 0;
}
