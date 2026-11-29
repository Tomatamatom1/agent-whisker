// Generates converter fixtures and records real pdftotext, qpdf, and pandoc output; run manually, not in check.
// Writes committed fixtures only in this directory:
// - orchard-handbook.pdf: three pages; bookmarks nested seven levels, a URL-only bookmark, and an out-of-order
//   backward page target; body includes a line starting with #.
// - river-survey.pdf: two pages, no bookmarks, also with a body line starting with #.
// - scanned-page.pdf: one page with a square and no text layer.
// - garden-plan.docx: pandoc-generated Markdown with level-one and level-two headings.
// - <filename>.pdftotext.txt, .qpdf.json, .pandoc.md: recorded stdout used by fake Host.run.
// PDFs are written byte by byte using built-in Helvetica, no embedded fonts or PDF library, and are only 1–2 KB.
// Rerun after upgrading poppler/qpdf/pandoc to update recordings. Unit tests use recordings;
// separate tests run the real programs. Requires pdftotext, qpdf, and pandoc:
// node tests/fixtures/convert/make-fixtures.ts
// Covers converter acceptance.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HERE = import.meta.dirname;

/** Bookmark title, one-based page (null for a URL without a page), and child bookmarks. */
type Bookmark = { title: string; page: number | null; kids: Bookmark[] };

/** Escapes the three special PDF string-literal characters; fixtures use ASCII only. */
function pdfString(text: string): string {
  return `(${text.replace(/[\\()]/g, (c) => `\\${c}`)})`;
}

/**
 * Writes PDF text lines in 12-point Helvetica with 14-point leading; empty strings leave blank lines.
 * bookmarks defines the outline; a null page draws a square without text. Objects are numbered in order,
 * and cross-reference entries use actual byte offsets so qpdf reads without warnings.
 */
function writePdf(path: string, pages: (string[] | null)[], bookmarks: Bookmark[]): void {
  const objects: string[] = [];
  const add = (body: string): number => {
    objects.push(body);
    return objects.length;
  };
  const set = (id: number, body: string): void => {
    objects[id - 1] = body;
  };
  const catalog = add("");
  const pagesId = add("");
  const font = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
  const pageIds: number[] = [];
  for (const lines of pages) {
    const ops =
      lines === null
        ? "0.5 g 72 600 200 100 re f"
        : `BT /F1 12 Tf 14 TL 72 720 Td ${lines.map((line) => (line === "" ? "T*" : `${pdfString(line)} Tj T*`)).join(" ")} ET`;
    const content = add(`<< /Length ${Buffer.byteLength(ops)} >>\nstream\n${ops}\nendstream`);
    pageIds.push(
      add(
        `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${content} 0 R >>`,
      ),
    );
  }
  set(pagesId, `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageIds.length} >>`);
  let outlinesRef = "";
  if (bookmarks.length > 0) {
    const root = add("");
    const level = (items: Bookmark[], parent: number): { first: number; last: number; count: number } => {
      const ids = items.map(() => add(""));
      let count = 0;
      items.forEach((item, i) => {
        const id = ids[i] ?? 0;
        const target =
          item.page === null
            ? "/A << /S /URI /URI (https://example.org/orchard) >>"
            : `/Dest [${pageIds[item.page - 1]} 0 R /XYZ 0 792 0]`;
        const links = [
          i > 0 ? `/Prev ${ids[i - 1]} 0 R` : "",
          i < ids.length - 1 ? `/Next ${ids[i + 1]} 0 R` : "",
        ].join(" ");
        let children = "";
        if (item.kids.length > 0) {
          const sub = level(item.kids, id);
          children = `/First ${sub.first} 0 R /Last ${sub.last} 0 R /Count ${sub.count}`;
          count += sub.count;
        }
        count += 1;
        set(id, `<< /Title ${pdfString(item.title)} /Parent ${parent} 0 R ${links} ${children} ${target} >>`);
      });
      return { first: ids[0] ?? 0, last: ids.at(-1) ?? 0, count };
    };
    const top = level(bookmarks, root);
    set(root, `<< /Type /Outlines /First ${top.first} 0 R /Last ${top.last} 0 R /Count ${top.count} >>`);
    outlinesRef = ` /Outlines ${root} 0 R /PageMode /UseOutlines`;
  }
  set(catalog, `<< /Type /Catalog /Pages ${pagesId} 0 R${outlinesRef} >>`);

  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(Buffer.byteLength(out));
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out);
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) out += `${String(offset).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root ${catalog} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  writeFileSync(path, out, "latin1");
}

/** Runs a program, requires exit code 0, and returns stdout. */
function record(command: string, args: string[]): string {
  const result = spawnSync(command, args, { encoding: "utf8", timeout: 60_000 });
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} exited ${result.status}: ${result.stderr}`);
  return result.stdout;
}

const chain = (titles: string[], page: number): Bookmark[] => {
  const [first, ...rest] = titles;
  return first === undefined ? [] : [{ title: first, page, kids: chain(rest, page) }];
};

writePdf(
  join(HERE, "orchard-handbook.pdf"),
  [
    ["Orchard Handbook", "A fixture for the PDF converter"],
    [
      "Orchard Handbook page 2",
      "",
      "Chapter One",
      "Apples grow on trees in the orchard.",
      "# this line begins with a hash and is not a heading",
      "Pears ripen later than apples.",
      "",
      "Part A",
      "Plums need pruning in winter.",
    ],
    [
      "Orchard Handbook page 3",
      "",
      "Chapter Two",
      "Cherries are picked in early summer.",
      "",
      "Level Seven",
      "Deep nesting ends here.",
    ],
  ],
  [
    { title: "Cover", page: 1, kids: [] },
    {
      title: "CHAPTER   ONE",
      page: 2,
      kids: [
        {
          title: "Part A",
          page: 2,
          kids: chain(["Level Three", "Level Four", "Level Five", "Level Six", "Level Seven"], 3),
        },
      ],
    },
    { title: "Chapter Two", page: 3, kids: [] },
    { title: "Project website", page: null, kids: [] },
    { title: "Appendix on apples", page: 2, kids: [] },
  ],
);
writePdf(
  join(HERE, "river-survey.pdf"),
  [
    ["Survey of the Willow River", "Water levels were measured at three bridges."],
    ["# readings in centimetres", "The north bridge read forty, the south bridge read thirty-five."],
  ],
  [],
);
writePdf(join(HERE, "scanned-page.pdf"), [null], []);

const scratch = mkdtempSync(join(tmpdir(), "convert-fixtures-"));
try {
  const markdown = join(scratch, "garden-plan.md");
  writeFileSync(
    markdown,
    "# Garden Plan\n\nRaised beds along the south fence.\n\n## Tomatoes\n\nSix plants, staked in May.\n\n## Beans\n\nClimbing beans on the trellis.\n\n# Watering\n\nDrip lines on a timer.\n",
  );
  record("pandoc", ["-f", "markdown", "-t", "docx", "-o", join(HERE, "garden-plan.docx"), markdown]);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

for (const name of ["orchard-handbook.pdf", "river-survey.pdf", "scanned-page.pdf"]) {
  const path = join(HERE, name);
  writeFileSync(join(HERE, `${name}.pdftotext.txt`), record("pdftotext", ["-enc", "UTF-8", path, "-"]));
  writeFileSync(join(HERE, `${name}.qpdf.json`), record("qpdf", ["--json", "--json-key=outlines", path]));
}
writeFileSync(
  join(HERE, "garden-plan.docx.pandoc.md"),
  record("pandoc", ["+RTS", "-M1g", "-RTS", "--sandbox", "-f", "docx", "-t", "gfm", join(HERE, "garden-plan.docx")]),
);
