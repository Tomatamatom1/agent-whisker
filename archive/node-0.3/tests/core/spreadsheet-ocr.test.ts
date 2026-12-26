import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { PYTHON, scanPages } from "../../packages/core/src/convert.ts";
import {
  extractFile,
  extractorFor,
  hasPages,
  isConverted,
  reuseConversion,
} from "../../packages/core/src/extractors.ts";
import type { Host } from "../../packages/core/src/host.ts";
import { asPoppler } from "../helpers/poppler.ts";
import { setupSearch } from "./search-helpers.ts";
import { throwsStoreError } from "./store-helpers.ts";

const view = { scopes: ["user"], maxTier: "open" } as const;
const target = { scope: "user", tier: "open" } as const;
const png = Buffer.from("89504e470d0a1a0a", "hex");
const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });

const workbook = `
import sys
from zipfile import ZipFile
with ZipFile(sys.argv[1], "w") as z:
    z.writestr("xl/workbook.xml", """<workbook xmlns:r="urn:rel"><sheets>
       <sheet name="清单" r:id="r2"/><sheet name="Details" r:id="r1"/>
    </sheets></workbook>""")
    z.writestr("xl/_rels/workbook.xml.rels", """<Relationships>
       <Relationship Id="r1" Target="worksheets/a.xml" Type="urn:r/worksheet"/>
       <Relationship Id="r2" Target="/xl/worksheets/b.xml" Type="urn:r/worksheet"/>
       <Relationship Id="r3" Target="sharedStrings.xml" Type="urn:r/sharedStrings"/>
    </Relationships>""")
    z.writestr("xl/sharedStrings.xml", "<sst><si><r><t>Green</t></r><r><t>house</t></r></si></sst>")
    z.writestr("xl/worksheets/b.xml", """<worksheet><sheetData>
       <row r="2"><c r="D2" t="inlineStr"><is><t>苹果</t></is></c><c r="G2"><v>48</v></c></row>
       <row r="12"><c r="A12"><f>SUM(G2:G11)</f><v>48</v></c><c r="B12"><f>NOT_RUN()</f></c></row>
    </sheetData></worksheet>""")
    z.writestr("xl/worksheets/a.xml", """<worksheet><sheetData>
       <row r="8"><c r="AB8" t="s"><v>0</v></c><c t="b"><v>1</v></c></row>
    </sheetData></worksheet>""")
`;

const runPython: Host["run"] = (program, args, options) => {
  assert.equal(program, PYTHON);
  assert.deepEqual(args.slice(0, 4), ["-I", "-S", "-X", "utf8"]);
  const { status, stdout, stderr, error } = spawnSync(program, args, {
    encoding: "utf8",
    timeout: options?.timeoutMs,
    maxBuffer: options?.maxOutputBytes,
  });
  assert.ifError(error);
  return { code: status, stdout, stderr };
};

test("workbook order, rich strings, sparse coordinates, formulas and worksheet reads survive indexing", (t) => {
  const { dir, store } = setupSearch(t);
  const path = join(dir, "库存.XLSX");
  const made = spawnSync(PYTHON, ["-I", "-S", "-X", "utf8", "-c", workbook, path], { encoding: "utf8" });
  assert.equal(made.status, 0, made.stderr);
  const input = { ...target, path };
  const { docId } = store.ingestFile(input, { homeDir: dir, run: runPython });
  const read = store.readSection({ ...view, docId, outline: true });
  assert.deepEqual(
    read.outline?.sections.map((s) => s.title),
    ["清单", "Details"],
  );
  const first = store.readSection({ ...view, docId, section: 0 }).text;
  assert.match(first, /D2=苹果\tG2=48/);
  assert.match(first, /A12=48 \[=SUM\(G2:G11\)\]\tB12=\[=NOT_RUN\(\)\]/);
  assert.doesNotMatch(first, /Greenhouse/);
  const hit = store.search({ ...view, queries: ["greenhouse"] }).hits[0];
  assert.deepEqual(hit?.headings, ["Details"]);
  assert.equal(hit?.section, 1);
  assert.match(hit?.text ?? "", /AB8=Greenhouse\tAC8=TRUE/);
  assert.equal(store.ingestFile(input, { homeDir: dir, run: () => assert.fail("cache missed") }).status, "unchanged");
  writeFileSync(path, "damaged");
  throwsStoreError(() => store.ingestFile(input, { homeDir: dir, run: runPython }), "ConvertFailed");
  assert.equal(store.readSection({ ...view, docId, section: 0 }).text, first);
});

test("only Excel workbooks refresh the conversion cache and older workbooks keep the converted index view", () => {
  for (const ext of ["xlsx", "xlsm"]) {
    assert.equal(extractorFor(`a.${ext}`).name, `${ext}-python@2`);
    const old = { extractor: `${ext}-python@1`, textBytes: Buffer.from("B2=46369") };
    assert.equal(isConverted(old.extractor), true);
    assert.equal(
      reuseConversion(extractorFor(`a.${ext}`), (names) => (names.includes(old.extractor) ? old : null)),
      null,
    );
  }
  for (const ext of ["csv", "tsv"]) assert.equal(extractorFor(`a.${ext}`).name, `${ext}-python@1`);
});

function dateBook(path: string, epoch: string, styles = "") {
  const source = `
import sys
from zipfile import ZipFile, ZIP_DEFLATED
with ZipFile(sys.argv[1], "w", ZIP_DEFLATED) as z:
    z.writestr("xl/workbook.xml", f"""<workbook xmlns:r="urn:rel">
       <workbookPr date1904="{sys.argv[2]}"/><sheets><sheet name="单据" r:id="r1"/></sheets>
    </workbook>""")
    z.writestr("xl/_rels/workbook.xml.rels", """<Relationships>
       <Relationship Id="r1" Target="worksheets/sales.xml" Type="urn:r/worksheet"/>
       <Relationship Id="r2" Target="/xl/formats.xml" Type="urn:r/styles"/>
    </Relationships>""")
    style = """<styleSheet xmlns="urn:types"><numFmts>
       <numFmt numFmtId="164" formatCode="yyyy-mm-dd"/>
       <numFmt numFmtId="165" formatCode="yyyy-mm-dd h:mm:ss"/>
       <numFmt numFmtId="166" formatCode="0 &quot;days&quot;"/>
       <numFmt numFmtId="167" formatCode="[Red]yyyy-mm-dd;0"/>
       <numFmt numFmtId="169" formatCode="LONGCODE"/>
       <numFmt numFmtId="168" formatCode="yyyy&quot;年&quot;m&quot;月&quot;d&quot;日&quot;"/>
    </numFmts><cellStyleXfs><xf numFmtId="14"/></cellStyleXfs><cellXfs>"""
    style = style.replace("LONGCODE", " " * 128 + "yyyy-mm-dd")
    style += "".join(f'<xf numFmtId="{n}"/>' for n in [0, 14, 22, 164, 165, 166, 167, 168, 20, 169])
    style += '<xf numFmtId="14" applyNumberFormat="0"/>'
    if sys.argv[3] == "large":
        style += " " * (4 * 1024 * 1024)
    if sys.argv[3] == "many":
        style += '<xf/>' * 65536
    z.writestr("xl/formats.xml", style + "</cellXfs></styleSheet>")
    z.writestr("xl/worksheets/sales.xml", """<worksheet><sheetData>
       <row r="1"><c s="1"><v>0</v></c><c s="1"><v>1</v></c><c s="1"><v>59</v></c>
       <c s="1"><v>60</v></c><c s="1"><v>61</v></c></row>
       <row r="2"><c s="2"><v>46369.59375</v></c><c s="3"><v>46369</v></c>
       <c s="4"><f>NOW()</f><v>46369.50001157407</v></c><c s="7"><v>46369</v></c>
       <c s="8"><v>0.59375</v></c></row>
       <row r="3"><c><v>46369</v></c><c s="0"><v>46369</v></c><c s="5"><v>46369</v></c>
       <c s="6"><v>46369</v></c><c s="99"><v>46369</v></c><c t="str" s="1"><v>46369</v></c>
       <c s="1"><v>1E300</v></c><c s="1"><v>9999999</v></c>
       <c s="9"><v>46369</v></c><c s="10"><v>46369</v></c></row>
    </sheetData></worksheet>""")
`;
  const made = spawnSync(PYTHON, ["-I", "-S", "-X", "utf8", "-c", source, path, epoch, styles], { encoding: "utf8" });
  assert.equal(made.status, 0, made.stderr);
}

test("Excel dates retain raw values, distinguish epochs and make the calendar date searchable", (t) => {
  const { dir, store } = setupSearch(t);
  const load = (file: string, epoch: string) => {
    const path = join(dir, file);
    dateBook(path, epoch);
    const { docId } = store.ingestFile({ ...target, path }, { homeDir: dir, run: runPython });
    return { docId, rows: store.readSection({ ...view, docId }).text.split("\n") };
  };
  const { docId, rows } = load("receipts.xlsx", "0");
  assert.equal(rows[1], "A1=0\tB1=1 [1900-01-01]\tC1=59 [1900-02-28]\tD1=60\tE1=61 [1900-03-01]");
  assert.equal(
    rows[2],
    "A2=46369.59375 [2026-12-13 14:15]\tB2=46369 [2026-12-13]\tC2=46369.50001157407 [2026-12-13 12:00:01] [=NOW()]\tD2=46369 [2026-12-13]\tE2=0.59375 [14:15]",
  );
  assert.equal(
    rows[3],
    "A3=46369\tB3=46369\tC3=46369\tD3=46369\tE3=46369\tF3=46369\tG3=1E300\tH3=9999999\tI3=46369\tJ3=46369",
  );
  for (const query of ["2026-12-13", "46369.59375", "14:15"])
    assert.equal(store.search({ ...view, queries: [query] }).hits[0]?.docId, docId);
  const mac = load("ledger.xlsm", "true");
  assert.equal(
    mac.rows[1],
    "A1=0 [1904-01-01]\tB1=1 [1904-01-02]\tC1=59 [1904-02-29]\tD1=60 [1904-03-01]\tE1=61 [1904-03-02]",
  );
  assert.match(mac.rows[2] ?? "", /B2=46369 \[2030-12-14\]/);
});

test("Excel dates fall back to raw values for oversized style parts or excessive cell formats", (t) => {
  const { dir, store } = setupSearch(t);
  for (const mode of ["large", "many"]) {
    const path = join(dir, `${mode}.xlsx`);
    dateBook(path, "1", mode);
    const { docId } = store.ingestFile({ ...target, path }, { homeDir: dir, run: runPython });
    assert.match(store.readSection({ ...view, docId }).text, /B2=46369\tC2=46369.50001157407 \[=NOW\(\)\]/);
  }
});

test("workbooks reject DTDs and report malformed contents without quoting cell data", (t) => {
  const { dir, store } = setupSearch(t);
  const path = join(dir, "broken.xlsm");
  for (const [body, expected] of [
    [workbook.replace("<worksheet>", "<!DOCTYPE worksheet><worksheet>"), /document types/],
    [workbook.replace('row r="2"', 'row r="private-cell-value"'), /invalid workbook/],
  ] as const) {
    const made = spawnSync(PYTHON, ["-I", "-S", "-X", "utf8", "-c", body, path], { encoding: "utf8" });
    assert.equal(made.status, 0, made.stderr);
    assert.throws(
      () => store.ingestFile({ ...target, path }, { homeDir: dir, run: runPython }),
      (error) => {
        assert.match(String(error), expected);
        assert.doesNotMatch(String(error), /private-cell-value/);
        return true;
      },
    );
  }
});

test("CSV and TSV with identical bytes use separate decoders and keep quoted fields and row numbers", (t) => {
  const { dir, store } = setupSearch(t);
  const from = (ext: string, body: string) => {
    const path = join(dir, `data.${ext}`);
    writeFileSync(path, body);
    const { docId } = store.ingestFile({ ...target, path }, { homeDir: dir, run: runPython });
    return store.readSection({ ...view, docId }).text;
  };
  const body = "\ufeffa,b\tc\r\n";
  assert.match(from("csv", body), /A1=a\tB1=b c/);
  assert.match(from("tsv", body), /A1=a,b\tB1=c/);
  assert.match(from("csv", 'first,second\n\n"two,\nlines","hi ""there"""\n'), /A3=two, lines\tB3=hi "there"/);
});

test("OCR uses a user pack for discovery and recognition unless TESSDATA_PREFIX is set", (t) => {
  const { dir } = setupSearch(t);
  const data = join(dir, ".local", "share", "agent-whisker", "tessdata");
  mkdirSync(data, { recursive: true });
  writeFileSync(join(data, "chi_sim.traineddata"), "fixture");
  for (const custom of [false, true]) {
    const calls: string[][] = [];
    const run: Host["run"] = (_, args) => {
      calls.push([...args]);
      return ok(args[0] === "--list-langs" ? "chi_sim" : "识别");
    };
    const result = extractFile(extractorFor("a.png"), "a.png", png, {
      homeDir: dir,
      run,
      env: custom ? { TESSDATA_PREFIX: dir } : {},
    });
    assert.equal(result.text, "识别");
    assert.equal(calls.length, 2);
    for (const call of calls) {
      if (custom) assert.ok(!call.includes("--tessdata-dir"));
      else assert.deepEqual(call.slice(-2), ["--tessdata-dir", data]);
    }
  }
});

test("choose one Chinese script by default, accept installed languages and preserve prior OCR on failure", (t) => {
  const { dir, store } = setupSearch(t);
  const path = join(dir, "receipt.png");
  writeFileSync(path, png);
  const calls: string[] = [];
  const run: Host["run"] = (_, args) => {
    if (args[0] === "--list-langs") return ok("eng\nchi_sim\nchi_tra\nosd");
    const lang = args[3] ?? "";
    calls.push(lang);
    return ok(lang === "chi_tra+eng" ? "項目" : "项目");
  };
  const host = { run, homeDir: dir };
  const input = { ...target, path };
  const first = store.ingestFile(input, host);
  const trad = store.ingestFile({ ...input, ocrLang: "chi_tra+eng" }, host);
  assert.equal(trad.status, "updated");
  assert.equal(trad.docId, first.docId);
  throwsStoreError(() => store.ingestFile({ ...input, ocrLang: "jpn" }, host), "NotAvailable");
  throwsStoreError(() => store.ingestFile({ ...input, ocrLang: "../chi_sim" }, host), "InvalidEvent");
  assert.equal(store.ingestFile(input, host).version, trad.version);
  assert.equal(store.readSection({ ...view, docId: first.docId }).text, "項目");
  assert.deepEqual(calls, ["chi_sim+eng", "chi_tra+eng"]);
});

test("image OCR sees a temporary snapshot, skips non-images and never stores a partial conversion", (t) => {
  const { dir, store } = setupSearch(t);
  const path = join(dir, "receipt.PNG");
  const input = { ...target, path };
  let snapshot = "";
  let calls = 0;
  const run: Host["run"] = (program, args) => {
    assert.equal(program, "tesseract");
    calls++;
    if (args[0] === "--list-langs") return ok("eng\nchi_sim\nosd\n");
    snapshot = String(args[0]);
    assert.notEqual(snapshot, path);
    assert.deepEqual(readFileSync(snapshot), png);
    assert.deepEqual(args.slice(1), ["stdout", "-l", "chi_sim+eng"]);
    return ok("数 据 分 析\nOrchard receipt\n");
  };
  writeFileSync(path, "list of files");
  throwsStoreError(() => store.ingestFile(input, { run, homeDir: dir }), "ConvertFailed");
  assert.equal(calls, 0);
  writeFileSync(path, png);
  const host = { run, homeDir: dir };
  const { docId } = store.ingestFile(input, host);
  assert.equal(existsSync(snapshot), false);
  assert.equal(store.search({ ...view, queries: ["数据分析"] }).hits[0]?.docId, docId);
  assert.equal(store.ingestFile(input, host).status, "unchanged");
  assert.equal(calls, 2);
  assert.equal(store.ingestFile({ ...input, refresh: true }, host).status, "unchanged");
  assert.equal(calls, 3);
  const refreshed = store.ingestFile(
    { ...input, refresh: true },
    {
      homeDir: dir,
      run: (_, args) => ok(args[0] === "--list-langs" ? "eng" : "Better reading"),
    },
  );
  assert.equal(refreshed.status, "updated");
  assert.equal(refreshed.docId, docId);
  assert.equal(store.readSection({ ...view, docId }).text, "Better reading");
  assert.equal(store.ingestFile(input, host).version, refreshed.version);
  const spec = extractorFor(path);
  throwsStoreError(() => extractFile(spec, path, png, { run: () => ok("osd") }), "NotAvailable");
  throwsStoreError(
    () =>
      extractFile(spec, path, png, {
        run: (_, args) => {
          if (args[0] === "--list-langs") return ok("eng");
          snapshot = String(args[0]);
          return { code: null, stdout: "partial", stderr: "" };
        },
      }),
    "ConvertFailed",
  );
  assert.equal(existsSync(snapshot), false);
});

test("OCR fills a blank page and preserves native text, page numbering and cache separation", (t) => {
  const { dir, store } = setupSearch(t);
  const path = join(dir, "mixed.pdf");
  writeFileSync(path, "%PDF-mixed");
  const rendered: string[] = [];
  const run = asPoppler((program, args) => {
    if (program === "pdftotext") return ok("First page.\n\f\fThird page.\n\f");
    if (program === "qpdf") return ok("{}");
    if (program === "pdftoppm") {
      assert.deepEqual(args.slice(0, 4), ["-f", "2", "-l", "2"]);
      rendered.push(`${args.at(-1)}.png`);
      return ok("");
    }
    assert.equal(program, "tesseract");
    if (args[0] === "--list-langs") return ok("eng");
    assert.equal(args[0], rendered.at(-1));
    return ok("Page two contract\f\n");
  });
  const host = { run, homeDir: dir };
  const original = store.ingestFile({ ...target, path }, host);
  assert.deepEqual(rendered, []);
  const scanned = store.ingestFile({ ...target, path, ocr: true }, host);
  assert.equal(scanned.docId, original.docId);
  assert.notEqual(scanned.version, original.version);
  assert.equal(store.ingestFile({ ...target, path, ocr: true }, host).status, "unchanged");
  assert.equal(store.ingestFile({ ...target, path }, host).version, scanned.version);
  assert.equal(rendered.length, 1);
  const page = (page: number) => store.readSection({ ...view, docId: original.docId, page }).text.trim();
  assert.deepEqual([page(1), page(2), page(3)], ["First page.", "Page two contract", "Third page."]);
  assert.equal(store.search({ ...view, queries: ["contract"] }).hits[0]?.docId, scanned.docId);
});

test("switching OCR on or off keeps a text-only PDF version and skips needless conversion", (t) => {
  const { dir, store } = setupSearch(t);
  const path = join(dir, "digital.pdf");
  writeFileSync(path, "%PDF-digital");
  let conversions = 0;
  const run = asPoppler((program) => {
    if (program === "qpdf") return ok("{}");
    assert.equal(program, "pdftotext");
    conversions++;
    return ok("A first page.\n\fAnother page.\n\f");
  });
  const host = { run, homeDir: dir };
  const input = { ...target, path };
  const first = store.ingestFile(input, host);
  assert.equal(store.ingestFile({ ...input, ocr: true }, host).version, first.version);
  assert.equal(conversions, 1);
  assert.equal(store.ingestFile({ ...input, ocr: true, refresh: true }, host).version, first.version);
  assert.equal(conversions, 2);
});

test("converted PDF and DOCX words split across lines are searchable without rewriting the source", (t) => {
  const { dir, store } = setupSearch(t);
  for (const extension of ["docx", "pdf"]) {
    const path = join(dir, `notes.${extension}`);
    writeFileSync(path, extension);
    const run = asPoppler((program) =>
      program === "qpdf" ? ok("{}") : ok(`${extension} inter-\nnational research\n数 据 分 析\n`),
    );
    store.ingestFile({ ...target, path }, { run, homeDir: dir });
  }
  const results = store.search({ ...view, queries: ["international"] });
  assert.equal(results.hits.length, 2);
  for (const hit of results.hits) assert.match(hit.text, /inter-\nnational/);
  const chinese = store.search({ ...view, queries: ["数据分析"] });
  assert.equal(chinese.hits.length, 2);
  for (const hit of chinese.hits) assert.match(hit.text, /数 据 分 析/);
});

test("a scan's numeric fraction needs the physical page and the actual total", () => {
  const pages = (s: string) => [...scanPages(Buffer.from(s))].map((page) => page.page);
  assert.deepEqual(pages("1 / 1\n\f"), [1]);
  assert.deepEqual(pages("1/100\n\f2 ／ 4\n\f2/4\n\f4/4\n\f"), [2, 4]);
  assert.deepEqual(pages("2/2\n\f1/2\n\f"), []);
  assert.deepEqual(pages("1/1\nFootnote\n\f"), []);
});

test("OCR fills pages with just a folio, preserving the native number and leaving short content alone", (t) => {
  const { dir, store } = setupSearch(t);
  const path = join(dir, "footers.pdf");
  writeFileSync(path, "%PDF-footers");
  const rendered: string[] = [];
  const data = ["1", "Page 2 of 7", "第 3 页", "2026", "短句", "6\nNotes", "— ７ —"];
  const host = {
    homeDir: dir,
    run: asPoppler((program, args) => {
      if (program === "pdftotext") return ok(data.map((s) => `${s}\n\n\f`).join(""));
      if (program === "qpdf") return ok("{}");
      if (program === "pdftoppm") {
        rendered.push(String(args[1]));
        return ok("");
      }
      assert.equal(program, "tesseract");
      if (args[0] === "--list-langs") return ok("eng");
      return ok(
        ({ 1: "BLUEBERRY\n1", 2: "Page 2 of 7\n正文", 3: "苹果", 7: "" } as Record<string, string>)[
          String(rendered.at(-1))
        ] ?? "",
      );
    }),
  };
  const input = { ...target, path };
  const before = store.ingestFile(input, host);
  const after = store.ingestFile({ ...input, ocr: true }, host);
  assert.deepEqual(rendered, ["1", "2", "3", "7"]);
  assert.equal(after.docId, before.docId);
  const pages = data.map((_, i) => store.readSection({ ...view, docId: after.docId, page: i + 1 }).text.trim());
  for (const [i, text] of pages.entries()) assert.equal(text.split(data[i] as string).length, 2);
  assert.match(pages[0] ?? "", /BLUEBERRY/);
  assert.match(pages[1] ?? "", /正文/);
  assert.match(pages[2] ?? "", /苹果/);
  assert.deepEqual(pages.slice(3), data.slice(3));
  assert.equal(store.search({ ...view, queries: ["BLUEBERRY"] }).hits[0]?.docId, after.docId);
  assert.equal(store.ingestFile({ ...input, ocr: true }, host).status, "unchanged");
  assert.equal(store.ingestFile(input, host).version, after.version);
  assert.equal(rendered.length, 4);
});

test("previous PDF OCR remains readable and reusable until an OCR upgrade", () => {
  const old = { extractor: "pdf-poppler-ocr@1", textBytes: Buffer.from("1\n\fOCR\n\f") };
  const lookup = (names: readonly string[]) => (names.includes(old.extractor) ? old : null);
  assert.equal(hasPages(old.extractor), true);
  assert.equal(isConverted(old.extractor), true);
  assert.equal(reuseConversion(extractorFor("x.pdf"), lookup), old);
  assert.equal(reuseConversion(extractorFor("x.pdf", true), lookup), null);
});

test("macOS reads the image snapshot with Vision and explicit languages select Tesseract", (t) => {
  const { dir, store } = setupSearch(t);
  const path = join(dir, "ink.png");
  writeFileSync(path, png);
  const calls: string[] = [];
  const run: Host["run"] = (program, args) => {
    calls.push(program);
    if (program === "tesseract") return ok(args[0] === "--list-langs" ? "eng" : "ink");
    assert.equal(program, "/usr/bin/osascript");
    assert.deepEqual(args.slice(0, 3), ["-l", "JavaScript", "-e"]);
    const snapshot = String(args.at(-1));
    assert.notEqual(snapshot, path);
    assert.deepEqual(readFileSync(snapshot), png);
    return ok("蓝黑墨水\n");
  };
  const input = { ...target, path };
  const host = { run, homeDir: dir, platform: "darwin" as const };
  const original = store.ingestFile(input, host);
  assert.equal(store.readSection({ ...view, docId: original.docId }).text, "蓝黑墨水");
  assert.equal(store.ingestFile(input, host).status, "unchanged");
  const other = store.ingestFile({ ...input, ocrLang: "eng" }, host);
  assert.notEqual(other.version, original.version);
  assert.equal(store.ingestFile(input, host).version, original.version);
  assert.deepEqual(calls, ["/usr/bin/osascript", "tesseract", "tesseract"]);
});
