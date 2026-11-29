// What a made-up pdftotext must answer to `pdftotext -v`: extractPdf asks once per Host and accepts only a pdftotext that
// names Poppler. `asPoppler` wraps a fake Host.run so that its made-up pdftotext does.
import type { Host } from "../../packages/core/src/host.ts";

/** What Poppler's pdftotext writes to standard error for `-v`. */
export const POPPLER_V =
  "pdftotext version 26.03.0\nCopyright 2005-2026 The Poppler Developers - http://poppler.freedesktop.org\nCopyright 1996-2011, 2022 Glyph & Cog, LLC\n";

/** `run`, except that `pdftotext -v` answers as Poppler's does. */
export function asPoppler(run: Host["run"]): Host["run"] {
  return (command, args, options) =>
    command === "pdftotext" && args[0] === "-v"
      ? { code: 0, stdout: "", stderr: POPPLER_V }
      : run(command, args, options);
}
