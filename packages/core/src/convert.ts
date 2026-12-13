import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { StoreError } from "./errors.ts";
import {
  type Extracted,
  type ExtractorSpec,
  MAX_OUTLINE_SECTIONS,
  MAX_SOURCE_FILE_BYTES,
  normalizeText,
  type SourceFile,
} from "./extract.ts";
import { RUN_NOT_STARTED_CODE, SYSTEM_PLATFORM } from "./host.ts";
import { pageBreaks, pageCount } from "./pages.ts";
import { bookmarkSections } from "./pdf-bookmarks.ts";
import { isPlainObject as isRecord } from "./validation.ts";

/**
 * stdout and stderr combined: a converted document may be as large as the largest Markdown file, instead of Host.run's
 * default 8 MiB.
 */
export const CONVERTER_OUTPUT_MAX_BYTES = MAX_SOURCE_FILE_BYTES;

/** qpdf exit code 3 means success with warnings; its bookmarks are still usable. */
const QPDF_WARNINGS = 3;

/** pandoc's own `Unknown option --sandbox.`, and getopt's `unrecognized option`. */
const UNKNOWN_OPTION = /\b(?:unknown|unrecognized) option\b/i;

/**
 * From `-v`, which both makers write to standard error: Poppler names itself, Xpdf prints its address
 * ("[www.xpdfreader.com]"); both carry a Glyph & Cog copyright line. Anything naming neither is never Poppler: text
 * stored under pdf-poppler@1 must be Poppler's.
 */
export function pdftotextMaker(versionText: string): "poppler" | "xpdf" | "other" {
  if (/poppler/i.test(versionText)) return "poppler";
  return /xpdf/i.test(versionText) ? "xpdf" : "other";
}

export const POPPLER_NEEDED =
  "the pdftotext on PATH did not identify itself as Poppler's (Git for Windows ships Xpdf's under the same name); PDFs are read only with Poppler's pdftotext, so install Poppler and put its pdftotext first on PATH";

/**
 * No -layout: preserve reading order, not layout. Form feeds are kept for pages.ts's page breaks. A missing or failed
 * qpdf means no sections, not failed ingestion.
 */
export function extractPdf(file: SourceFile, spec: ExtractorSpec): Extracted {
  const version = file.once("pdftotext -v", () => file.run("pdftotext", ["-v"]));
  if (version.code !== RUN_NOT_STARTED_CODE && pdftotextMaker(`${version.stdout}\n${version.stderr}`) !== "poppler") {
    throw new StoreError("NotAvailable", POPPLER_NEEDED, { details: { program: "pdftotext" } });
  }
  let text = normalizeText(runConverter(file, spec, "pdftotext", ["-enc", "UTF-8", file.path, "-"]));
  const ocr = spec.programs.some(({ program }) => program === "pdftoppm");
  if (ocr) text = recognizeScanPages(file, spec, text);
  if (!/\S/u.test(text)) {
    throw new StoreError(
      "NoTextLayer",
      ocr ? "OCR found no text in the PDF" : "the PDF has no text layer. Retry ingest with --ocr for local OCR",
    );
  }
  return { text, sections: bookmarkSections(text, outlinesOf(file)) };
}

/**
 * As pandoc's manual advises for input from others: a 1 GiB heap bound (GHC runtime options, since pandoc 1.9.4.2)
 * and `--sandbox` (since 2.15), under which its reader opens no file but the input. No run without the sandbox is tried.
 * A .docx is a zip, so 100 KB of file can hold 34 MB of document XML, which pandoc takes 3 GB to read; under the bound
 * it stops near 1 GiB with "Heap exhausted" (exit 251). The bound still reads made-up Word paragraphs of 960,000 words
 * (13 MB of XML). Neither option changes pandoc's output.
 */
const PANDOC_LIMITS = ["+RTS", "-M1g", "-RTS", "--sandbox"];

export function extractDocx(file: SourceFile, spec: ExtractorSpec): Extracted {
  return { markdown: runConverter(file, spec, "pandoc", [...PANDOC_LIMITS, "-f", "docx", "-t", "gfm", file.path]) };
}

/**
 * Host.run returns code null for both timeout and excess output; combined output size tells them apart, because
 * Host.run stops only at the limit.
 */
function runConverter(file: SourceFile, spec: ExtractorSpec, program: string, args: readonly string[]): string {
  const result = file.run(program, args);
  if (result.code === RUN_NOT_STARTED_CODE) {
    const kind = spec.extensions.join(", ");
    throw new StoreError(
      "NotAvailable",
      `${program} is not installed (or could not be started), so ${kind} files cannot be ingested; install ${program === "pdftotext" ? "Poppler (poppler on Homebrew, poppler-utils on Debian/Ubuntu)" : program} and ingest again`,
      { details: { program } },
    );
  }
  if (result.code === null) {
    const written = Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr);
    const why =
      written >= CONVERTER_OUTPUT_MAX_BYTES
        ? `wrote more than ${CONVERTER_OUTPUT_MAX_BYTES} bytes and was stopped; the output is not cut short, so the file is not ingested`
        : `did not finish within ${spec.deadlineMs / 1000} seconds (or was killed by a signal) and was stopped`;
    throw new StoreError("ConvertFailed", `${program} ${why}`, { details: { program } });
  }
  if (result.code !== 0) {
    const oldest = spec.programs.find((declared) => declared.program === program)?.oldest;
    if (oldest !== undefined && UNKNOWN_OPTION.test(result.stderr)) {
      throw new StoreError(
        "ConvertFailed",
        `${program} is older than ${oldest}, so ${spec.extensions.join(", ")} files cannot be ingested; install ${program} ${oldest} or later and ingest again`,
        { details: { program, code: result.code } },
      );
    }
    const first = result.stderr.split("\n").find((line) => line.trim() !== "");
    const detail = first === undefined ? "" : `: ${first.trim().slice(0, 200)}`;
    throw new StoreError("ConvertFailed", `${program} exited with code ${result.code}${detail}`, {
      details: { program, code: result.code },
    });
  }
  return result.stdout;
}

function outlinesOf(file: SourceFile): unknown[] {
  const result = file.run("qpdf", ["--json", "--json-key=outlines", file.path]);
  if (result.code !== 0 && result.code !== QPDF_WARNINGS) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    // Sections are optional; the text is already there.
    return [];
  }
  return isRecord(parsed) && Array.isArray(parsed.outlines) ? parsed.outlines : [];
}

export const PYTHON = SYSTEM_PLATFORM === "win32" ? "python" : "python3";

export function extractSpreadsheet(file: SourceFile, spec: ExtractorSpec): Extracted {
  const script = fileURLToPath(new URL("./spreadsheet.py", import.meta.url));
  const output = normalizeText(runConverter(file, spec, PYTHON, ["-I", "-S", "-X", "utf8", script, file.path]));
  const sheets = output.split("\f", MAX_OUTLINE_SECTIONS + 1);
  if (sheets.length > MAX_OUTLINE_SECTIONS) throw new StoreError("ConvertFailed", "too many worksheets");
  let start = 0;
  const sections = sheets.map((sheet) => {
    const newline = sheet.indexOf("\n");
    if (newline <= 0) throw new StoreError("ConvertFailed", "missing worksheet name");
    const section = { level: 1, title: sheet.slice(0, newline), start };
    start += Buffer.byteLength(sheet);
    return section;
  });
  return { text: sheets.join(""), sections };
}

function recognize(file: SourceFile, spec: ExtractorSpec, path: string): string {
  const available = file.once(
    "tesseract --list-langs",
    () => new Set(runConverter(file, spec, "tesseract", ["--list-langs"]).split(/\s+/u)),
  );
  const chinese = available.has("chi_sim") ? "chi_sim" : "chi_tra";
  const languages = file.ocrLang ?? [chinese, "eng"].filter((name) => available.has(name)).join("+");
  if (!languages) throw new StoreError("NotAvailable", "install eng, chi_sim or chi_tra language data for Tesseract");
  for (const language of languages.split("+")) {
    if (!available.has(language) || language === "osd")
      throw new StoreError("NotAvailable", `Tesseract has no OCR language ${language}. Check its language data.`);
  }
  const text = runConverter(file, spec, "tesseract", [path, "stdout", "-l", languages]);
  return normalizeText(text)
    .replaceAll("\f", "\n")
    .replace(/(?<=\p{Script=Han})[ \t]+(?=\p{Script=Han})/gu, "")
    .trim();
}

function withImage<T>(convert: (base: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "agent-whisker-ocr-"));
  try {
    return convert(join(dir, "page"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const vision = `
ObjC.import("Vision");
ObjC.import("AppKit");
function run(argv) {
  const request = $.VNRecognizeTextRequest.alloc.init;
  request.recognitionLevel = 0;
  request.recognitionLanguages = $(["zh-Hans", "en-US"]);
  const image = $.VNImageRequestHandler.alloc.initWithURLOptions($.NSURL.fileURLWithPath(argv[0]), $());
  if (!image.performRequestsError($([request]), null)) throw Error("Vision could not read the image");
  const lines = [];
  for (let i = 0; i < request.results.count; i++) {
    const candidates = request.results.objectAtIndex(i).topCandidates(1);
    if (candidates.count) lines.push(ObjC.unwrap(candidates.objectAtIndex(0).string));
  }
  return lines.join("\\n");
}`;

export function extractImage(file: SourceFile, spec: ExtractorSpec): Extracted {
  const head = Buffer.from(file.raw.subarray(0, 12)).toString("hex");
  if (!/^(?:89504e470d0a1a0a|ffd8ff|49492a00|4d4d002a|52494646.{8}57454250)/u.test(head))
    throw new StoreError("ConvertFailed", "expected a PNG, JPEG, TIFF or WebP image");
  const text = withImage((path) => {
    writeFileSync(path, file.raw, { mode: 0o600 });
    if (spec.programs[0]?.program === "/usr/bin/osascript")
      return normalizeText(
        runConverter(file, spec, "/usr/bin/osascript", ["-l", "JavaScript", "-e", vision, path]),
      ).trim();
    return recognize(file, spec, path);
  });
  if (!text) throw new StoreError("NoTextLayer", "OCR found no text in the image");
  return { text, sections: [] };
}

// Bare numbers must match the physical page. Don't OCR a page containing just a year, price or short title.
function isFolio(text: string, page: number, total: number) {
  if (text.length > 48) return false;
  const value = text.normalize("NFKC").replace(/\s+/gu, "");
  const fraction = /^(\d{1,6})\/(\d{1,6})$/u.exec(value);
  if (fraction) return Number(fraction[1]) === page && Number(fraction[2]) === total;
  const number = /^[-–—]?(\d{1,6})[-–—]?$/u.exec(value);
  if (number) return Number(number[1]) === page;
  return /^(?:page\d{1,6}(?:of\d{1,6})?|第\d{1,6}[页頁](?:共\d{1,6}[页頁])?)$/iu.test(value);
}

export function* scanPages(bytes: Uint8Array) {
  const breaks = pageBreaks(bytes);
  const count = pageCount(bytes, breaks);
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < count; i++) {
    const start = (breaks[i - 1] ?? -1) + 1;
    const end = breaks[i] ?? bytes.length;
    const marker = buffer.toString("utf8", start, end).trim();
    if (!marker || isFolio(marker, i + 1, count)) yield { start, end, page: i + 1, marker };
  }
}

function recognizeScanPages(file: SourceFile, spec: ExtractorSpec, text: string): string {
  const bytes = Buffer.from(text);
  let size = bytes.length;
  const parts: string[] = [];
  let from = 0;
  for (const { start, end, page, marker } of scanPages(bytes)) {
    const n = String(page);
    let layer = withImage((base) => {
      runConverter(file, spec, "pdftoppm", [
        "-f",
        n,
        "-l",
        n,
        "-singlefile",
        "-scale-to",
        "2000",
        "-gray",
        "-png",
        file.path,
        base,
      ]);
      return recognize(file, spec, `${base}.png`);
    });
    if (marker) {
      if (layer.startsWith(`${marker}\n`)) layer = layer.slice(marker.length).trim();
      if (layer.endsWith(`\n${marker}`)) layer = layer.slice(0, -marker.length).trim();
      if (!layer || layer === marker) continue;
      layer += `\n${marker}`;
    }
    if (!layer) continue;
    size += Buffer.byteLength(layer) + 1 - (end - start);
    if (size > CONVERTER_OUTPUT_MAX_BYTES) throw new StoreError("ConvertFailed", "OCR text exceeds 64 MiB");
    parts.push(bytes.toString("utf8", from, start), layer, "\n");
    from = end;
  }
  return parts.length ? parts.join("") + bytes.toString("utf8", from) : text;
}
