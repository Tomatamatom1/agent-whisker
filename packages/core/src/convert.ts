// The extract functions of the rows that convert with external programs: pdf-poppler@1 and docx-pandoc@1.
// Core's only runtime dependency is jieba-wasm, so no JavaScript PDF library. Excess output, timeout, or nonzero exit
// fails the file, never truncates it: truncated text would look complete when it is not.

import { StoreError } from "./errors.ts";
import {
  type Extracted,
  type ExtractorSpec,
  MAX_SOURCE_FILE_BYTES,
  normalizeText,
  type SourceFile,
} from "./extract.ts";
import { RUN_NOT_STARTED_CODE } from "./host.ts";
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
  const text = normalizeText(runConverter(file, spec, "pdftotext", ["-enc", "UTF-8", file.path, "-"]));
  if (!/\S/u.test(text)) {
    throw new StoreError(
      "NoTextLayer",
      "the PDF has no text layer (it is probably a scan); it needs OCR before it can be ingested",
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
      `${program} is not installed (or could not be started), so ${kind} files cannot be ingested; install ${program === "pdftotext" ? "Poppler (poppler on Homebrew, poppler-utils on Debian/Ubuntu)" : "pandoc"} and ingest again`,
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
