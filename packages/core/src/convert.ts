// The extract functions of the rows that convert with external programs: pdf-poppler@1 (pdftotext for text, qpdf for
// bookmark sections, placed by pdf-bookmarks.ts) and docx-pandoc@1 (pandoc to Markdown). Owns invocation, output
// parsing, and error codes; returns only the two Extracted shapes from extract.ts. Rows, deadlines and programs are
// declared in extractors.ts.
//
// Runs programs only through the row's run (Host.run: no shell, the row's deadline, CONVERTER_OUTPUT_MAX_BYTES of
// combined output) so the CLI and MCP share one implementation; tests inject run without touching real tools. Core's only
// runtime dependency is jieba-wasm, so no JavaScript PDF library. Excess output, timeout, or nonzero exit fails this file, never truncates it:
// truncated text would look complete when it is not.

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
 * Cap on a converter run's stdout and stderr combined, which extractFile passes to Host.run: 64 MiB, the most text
 * ingestion takes from a file it reads itself (MAX_SOURCE_FILE_BYTES), so a converted document may be as large as the
 * largest Markdown or text file, at about the same memory, instead of Host.run's default 8 MiB.
 */
export const CONVERTER_OUTPUT_MAX_BYTES = MAX_SOURCE_FILE_BYTES;

/** qpdf exit code 3 means success with warnings; its bookmarks are still usable. */
const QPDF_WARNINGS = 3;

/**
 * How a program says it does not know an option: pandoc's own `Unknown option --sandbox.`, and getopt's `unrecognized
 * option`. For a program whose row names an oldest version, that means the program is older than it.
 */
const UNKNOWN_OPTION = /\b(?:unknown|unrecognized) option\b/i;

/**
 * Who made a pdftotext, from the text of its `-v`, which both makers write to standard error: Poppler names itself
 * ("The Poppler Developers"), Xpdf prints its address ("[www.xpdfreader.com]"). Both carry a Glyph & Cog copyright line,
 * so that line says nothing. Anything that names neither (an empty answer, an unknown program) is "other", never Poppler:
 * text stored under pdf-poppler@1 must be Poppler's. Pure.
 */
export function pdftotextMaker(versionText: string): "poppler" | "xpdf" | "other" {
  if (/poppler/i.test(versionText)) return "poppler";
  return /xpdf/i.test(versionText) ? "xpdf" : "other";
}

/** The sentence for a pdftotext that did not name Poppler: Xpdf's, an unknown program or no answer (NotAvailable message and doctor's warning). */
export const POPPLER_NEEDED =
  "the pdftotext on PATH did not identify itself as Poppler's (Git for Windows ships Xpdf's under the same name); PDFs are read only with Poppler's pdftotext, so install Poppler and put its pdftotext first on PATH";

/**
 * pdf-poppler@1's extract function: `pdftotext -enc UTF-8 <path> -` (no -layout: preserve reading order, not layout), then
 * normalizeText removes one BOM and normalizes line endings. Form feeds are kept: pages.ts's pageBreaks finds the page breaks
 * among them. Whitespace-only output throws NoTextLayer. Sections come from `qpdf --json --json-key=outlines <path>` bookmarks,
 * each starting at its heading line (bookmarkSections in pdf-bookmarks.ts); missing/failed qpdf or unrecognized output
 * means no sections, not failed ingestion.
 *
 * Parameters: `file.path` is passed unchanged to the programs (the caller first checks it is a regular file; see ingest-file.ts);
 * `spec` is this row, for its deadline and extension in messages.
 * Returns the `{ text, sections }` shape. Throws:
 * - NotAvailable: pdftotext is missing (Host.run returns 127), or `pdftotext -v`, asked once per Host (file.once), does
 *   not name Poppler (pdftotextMaker; an empty or unreadable answer counts as not Poppler's); details.program names it.
 * - ConvertFailed: pdftotext times out, is signaled, exceeds CONVERTER_OUTPUT_MAX_BYTES of output, or exits nonzero;
 *   details.program names it.
 * - NoTextLayer: no text can be extracted from the PDF.
 * Side effects: starts one or two child processes, both finished before return (Host.run contract). No other reads or writes.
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
 * What pandoc is given before its own arguments, as its manual advises for input from others: a heap bound of 1 GiB
 * (GHC runtime options, which pandoc accepts since 1.9.4.2) and `--sandbox` (since 2.15, the row's oldest; an older
 * pandoc refuses it, and runConverter says so), under which its reader opens no file but the input. No run without
 * the sandbox is tried.
 * A .docx is a zip, so 100 KB of file can hold 34 MB of document XML, which pandoc takes 3 GB to read; under the bound
 * it stops near 1 GiB with "Heap exhausted" (exit 251). The bound still reads made-up Word paragraphs of 960,000 words
 * (13 MB of XML). Neither option changes pandoc's output.
 */
const PANDOC_LIMITS = ["+RTS", "-M1g", "-RTS", "--sandbox"];

/**
 * docx-pandoc@1's extract function: `pandoc +RTS -M1g -RTS --sandbox -f docx -t gfm <path>` (PANDOC_LIMITS) produces
 * Markdown, read by markdown@1's rules.
 * Parameters and errors as for extractPdf, with pandoc in place of pdftotext and no NoTextLayer; a document that needs
 * more memory than the bound is ConvertFailed (pandoc exits with code 251), and so is a pandoc older than 2.15, with
 * a message saying that.
 * Side effects: starts one child process, finished before return.
 */
export function extractDocx(file: SourceFile, spec: ExtractorSpec): Extracted {
  return { markdown: runConverter(file, spec, "pandoc", [...PANDOC_LIMITS, "-f", "docx", "-t", "gfm", file.path]) };
}

/**
 * Run a program the row cannot do without and return stdout. Failure messages include the program and reason; the
 * NotAvailable message names the row's extensions, the ConvertFailed timeout message its deadline. A nonzero exit of a
 * program the row names an oldest version for, saying an option is unknown (UNKNOWN_OPTION), is ConvertFailed saying
 * the program is older than that version, in place of the program's own first line.
 * Host.run returns code null for both timeout and excess output; distinguish them by combined output size,
 * which reaches at least CONVERTER_OUTPUT_MAX_BYTES on overflow because Host.run stops only at the limit.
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

/**
 * Return qpdf bookmarks (the outlines array unchanged). Return an empty array if qpdf is missing, fails (exit code other than 0 or 3),
 * emits invalid JSON, or omits the outlines array: no sections, but ingestion still succeeds.
 */
function outlinesOf(file: SourceFile): unknown[] {
  const result = file.run("qpdf", ["--json", "--json-key=outlines", file.path]);
  if (result.code !== 0 && result.code !== QPDF_WARNINGS) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    // Treat parse failure as no bookmarks: sections are optional, and the text is already available for ingestion.
    return [];
  }
  return isRecord(parsed) && Array.isArray(parsed.outlines) ? parsed.outlines : [];
}
