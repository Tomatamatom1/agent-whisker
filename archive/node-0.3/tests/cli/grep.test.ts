// Tests for the grep command (packages/cli/src/commands/grep.ts) over store.grep, through runCli with a fake Host.
//
// The library is made up: two notes and a paper that goes through the made-up pdftotext of the helpers (a form feed
// right after a line feed ends a page), all ingested into the user scope with the fake home as its home directory,
// so their sources read `notes/reading-list.md`, `notes/syntax.md` and `papers/attention.pdf`. Text output is compared
// whole; --json is compared with what store.grep returns for the same query. Nothing leaves the temporary directory:
// no gateway, no converter, no real data directory.
import assert from "node:assert/strict";
import { rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { grepText, pathArgument } from "../../packages/cli/src/commands/grep.ts";
import { type GrepQuery, openStore, type Store } from "../../packages/core/src/index.ts";
import { observersFor } from "../core/observer-helpers.ts";
import { asPoppler } from "../helpers/poppler.ts";
import {
  assertExit,
  cli as baseCli,
  type CliResult,
  dirAt,
  fileAt,
  hostTracker,
  jsonOf,
  memoryKeyStore,
  tempRoot,
} from "./cli-helpers.ts";

const READING_LIST =
  "# Reading list\n\n- Attention is all you need (Vaswani et al.)\n- Deep residual learning\n- An Attention note about Residual blocks\n";
const SYNTAX = "alpha a+b beta\nplain ab here\nnothing\n-- flag --verbose here\n";
const PAPER_TEXT =
  "Attention Is All You Need\nAbstract text here\n\fWe propose a new network architecture,\nbased solely on attention mechanisms\n\f";

/** An initialised home with the three made-up documents, and a runner for the grep command. */
async function library(t: TestContext) {
  const root = tempRoot(t);
  const hosts = hostTracker(root);
  const homeDir = dirAt(root, "home");
  const host = hosts.host({ homeDir, env: { AGENT_WHISKER_RERANK: "off" } });
  const home = join(homeDir, ".agent-whisker");
  const opened = (fn: (store: Store) => void) => {
    const store = openStore({ observers: observersFor(t), home, yieldCheck: false });
    try {
      fn(store);
    } finally {
      store.close();
    }
  };
  assertExit(await baseCli(host, ["init"], { keyStore: memoryKeyStore(), observers: observersFor(t) }), 0, "init");
  const ids: Record<string, string> = {};
  fileAt(join(homeDir, "notes", "reading-list.md"), READING_LIST);
  fileAt(join(homeDir, "notes", "syntax.md"), SYNTAX);
  writeFileSync(join(dirAt(homeDir, "papers"), "attention.pdf"), "%PDF-fake");
  opened((store) => {
    for (const name of ["reading-list", "syntax"]) {
      ids[name] = store.ingestFile(
        { scope: "user", tier: "open", path: join(homeDir, "notes", `${name}.md`), entry: "test" },
        { homeDir },
      ).docId;
    }
    ids.attention = store.ingestFile(
      { scope: "user", tier: "open", path: join(homeDir, "papers", "attention.pdf"), entry: "test", docKind: "paper" },
      {
        homeDir,
        run: asPoppler((command) =>
          command === "pdftotext" ? { code: 0, stdout: PAPER_TEXT, stderr: "" } : { code: 127, stdout: "", stderr: "" },
        ),
      },
    ).docId;
  });
  const runIn = (cwd: string, args: readonly string[]): Promise<CliResult> =>
    baseCli(host, ["--cwd", cwd, "grep", ...args], { observers: observersFor(t), keyStore: memoryKeyStore() });
  const run = (args: readonly string[]): Promise<CliResult> => runIn(homeDir, args);
  const core = (query: Omit<GrepQuery, "scopes" | "maxTier">) => {
    let out: unknown;
    opened((store) => {
      out = JSON.parse(JSON.stringify(store.grep({ scopes: ["user"], maxTier: "personal", ...query })));
    });
    return out;
  };
  const id = (name: string): string => ids[name] ?? "";
  return { root, homeDir, hosts, run, runIn, core, id };
}

test("grep prints a block per document with pages and line numbers, and the counts", async (t) => {
  const { run, id, hosts } = await library(t);
  const result = await run(["attention"]);
  assertExit(result, 0, "grep attention");
  assert.equal(result.stderr, "");
  assert.equal(
    result.stdout,
    `~/notes/reading-list.md  [${id("reading-list")}]\n` +
      "3: - Attention is all you need (Vaswani et al.)\n" +
      "5: - An Attention note about Residual blocks\n" +
      "\n" +
      `~/papers/attention.pdf  [${id("attention")}]\n` +
      "p1: Attention Is All You Need\n" +
      "p2: based solely on attention mechanisms\n" +
      "\n" +
      "4 lines in 2 documents (3 searched)\n",
  );
  hosts.assertAll();
});

test("grep decides the case itself unless told: smart case, -i and -s", async (t) => {
  const { run, id, hosts } = await library(t);
  const lines = async (args: string[]): Promise<number> => {
    const result = await run([...args, "--json"]);
    assertExit(result, 0, args.join(" "));
    return (jsonOf(result) as { lines: number }).lines;
  };
  assert.equal(await lines(["attention"]), 4, "a lowercase pattern finds the capitalised word");
  assert.equal(await lines(["Attention"]), 3, "an uppercase letter makes case matter");
  assert.equal(await lines(["-i", "Attention"]), 4, "-i overrides it");
  assert.equal(await lines(["-s", "attention"]), 1, "-s makes a lowercase pattern exact");
  assert.equal(await lines(["-S", "attention"]), 4, "-S is smart case, the default");
  assert.equal(await lines(["attention\\W+is"]), 2, "the W of an escape is no uppercase letter: case is still ignored");
  assert.equal(await lines(["Attention\\W+is"]), 1, "a letter outside an escape still counts");
  assert.equal(await lines(["-s", "attention\\W+is"]), 0, "-s still makes it exact");
  const only = await run(["-s", "-l", "attention"]);
  assert.equal(only.stdout, `~/papers/attention.pdf  [${id("attention")}]\n\n1 line in 1 document (3 searched)\n`);
  hosts.assertAll();
});

test("grep -F takes metacharacters literally, -e takes a pattern that starts with a dash, -w matches words", async (t) => {
  const { run, id, hosts } = await library(t);
  const head = `~/notes/syntax.md  [${id("syntax")}]\n`;
  assert.equal(
    (await run(["-F", "a+b"])).stdout,
    `${head}1: alpha a+b beta\n\n1 line in 1 document (3 searched)\n`,
    "-F finds the text a+b",
  );
  assert.equal(
    (await run(["a+b\\b"])).stdout,
    `${head}2: plain ab here\n\n1 line in 1 document (3 searched)\n`,
    "as an expression it means one or more a, then b",
  );
  assert.equal(
    (await run(["-e", "--verbose"])).stdout,
    `${head}4: -- flag --verbose here\n\n1 line in 1 document (3 searched)\n`,
  );
  assert.equal((await run(["--regexp=--verbose"])).stdout, (await run(["-e", "--verbose"])).stdout);
  assert.equal((await run(["-e", "--verbose", "-l"])).code, 0, "-e before another option");
  assert.equal((await run(["--", "-F"])).code, 0, "a pattern after -- is a pattern");
  assert.equal((await run(["-w", "ab"])).stdout, `${head}2: plain ab here\n\n1 line in 1 document (3 searched)\n`);
  assert.equal((await run(["-w", "pla"])).stdout, "no matches in 3 documents\n");
  assert.match((await run(["pla"])).stdout, /plain ab here/);
  hosts.assertAll();
});

test("grep -l and -c list each document once, and keep the counts whole", async (t) => {
  const { run, id, hosts } = await library(t);
  const files = await run(["-l", "attention"]);
  assertExit(files, 0, "-l");
  assert.equal(
    files.stdout,
    `~/notes/reading-list.md  [${id("reading-list")}]\n` +
      `~/papers/attention.pdf  [${id("attention")}]\n` +
      "\n" +
      "4 lines in 2 documents (3 searched)\n",
  );
  const counts = await run(["-c", "attention"]);
  assert.equal(
    counts.stdout,
    `~/notes/reading-list.md  [${id("reading-list")}]  2\n` +
      `~/papers/attention.pdf  [${id("attention")}]  2\n` +
      "\n" +
      "4 lines in 2 documents (3 searched)\n",
  );
  const json = jsonOf(await run(["-c", "--json", "attention"])) as {
    documents: { matches: unknown[] }[];
    returned: number;
  };
  assert.equal(json.returned, 0, "-c asks core for no lines");
  assert.ok(json.documents.every((doc) => doc.matches.length === 0));
  assert.equal(json.documents.length, 2);
  hosts.assertAll();
});

test("grep -l and -c ask core to list documents, and --limit counts documents", async (t) => {
  const { run, core, id, hosts } = await library(t);
  assert.deepEqual(
    jsonOf(await run(["-l", "--json", "attention"])),
    core({ pattern: "attention", ignoreCase: true, list: "documents" }),
  );
  assert.deepEqual(
    jsonOf(await run(["-c", "--json", "--limit", "1", "attention"])),
    core({ pattern: "attention", ignoreCase: true, list: "documents", limit: 1 }),
  );
  const shown = `; 1 document shown: raise --limit, or narrow with --folder or --kind\n`;
  assert.equal(
    (await run(["-l", "--limit", "1", "attention"])).stdout,
    `~/notes/reading-list.md  [${id("reading-list")}]\n\n4 lines in 2 documents (3 searched)${shown}`,
  );
  assert.equal(
    (await run(["-c", "--limit", "1", "attention"])).stdout,
    `~/notes/reading-list.md  [${id("reading-list")}]  2\n\n4 lines in 2 documents (3 searched)${shown}`,
  );
  const both = (await run(["-l", "--limit", "2", "attention"])).stdout;
  assert.ok(both.endsWith("\n4 lines in 2 documents (3 searched)\n"), "both documents fit: nothing said");
  assert.ok(both.includes(`[${id("attention")}]`));
  assert.equal(
    (await run(["-l", "--limit", "0", "attention"])).stdout,
    "4 lines in 2 documents (3 searched); 0 documents shown: raise --limit, or narrow with --folder or --kind\n",
    "no listing, no empty line before the counts",
  );
  assert.ok(
    (await run(["-l", "-m", "1", "attention"])).stdout.endsWith("\n4 lines in 2 documents (3 searched)\n"),
    "-m has no effect on a document listing",
  );
  const many = await run(["-l", "--limit", "1", "-F", "Attention"]);
  assert.ok(many.stdout.endsWith("(3 searched); 1 document shown: raise --limit, or narrow with --folder or --kind\n"));
  hosts.assertAll();
});

test("grep -m and --limit shorten the listing and the last line says so", async (t) => {
  const { run, id, hosts } = await library(t);
  const perDocument = await run(["-m", "1", "attention"]);
  assert.equal(
    perDocument.stdout,
    `~/notes/reading-list.md  [${id("reading-list")}]\n` +
      "3: - Attention is all you need (Vaswani et al.)\n" +
      "\n" +
      `~/papers/attention.pdf  [${id("attention")}]\n` +
      "p1: Attention Is All You Need\n" +
      "\n" +
      "4 lines in 2 documents (3 searched); 2 shown\n",
    "-m cuts each document; nothing says to raise --limit",
  );
  const limited = await run(["--limit", "1", "attention"]);
  assert.equal(
    limited.stdout,
    `~/notes/reading-list.md  [${id("reading-list")}]\n` +
      "3: - Attention is all you need (Vaswani et al.)\n" +
      "\n" +
      "4 lines in 2 documents (3 searched); 1 shown: raise --limit, or narrow with --folder or --kind\n",
    "a document none of whose lines is listed has no block, and is still counted",
  );
  const three = await run(["--limit", "3", "attention"]);
  assert.equal(
    three.stdout,
    `~/notes/reading-list.md  [${id("reading-list")}]\n` +
      "3: - Attention is all you need (Vaswani et al.)\n" +
      "5: - An Attention note about Residual blocks\n" +
      "\n" +
      `~/papers/attention.pdf  [${id("attention")}]\n` +
      "p1: Attention Is All You Need\n" +
      "\n" +
      "4 lines in 2 documents (3 searched); 3 shown: raise --limit, or narrow with --folder or --kind\n",
  );
  const zero = await run(["--limit", "0", "attention"]);
  assert.equal(
    zero.stdout,
    "4 lines in 2 documents (3 searched); 0 shown: raise --limit, or narrow with --folder or --kind\n",
    "no block at all: the counts alone",
  );
  const exact = await run(["--limit", "4", "attention"]);
  assert.ok(exact.stdout.endsWith("\n4 lines in 2 documents (3 searched)\n"), "nothing left out, nothing said");
  const reached = await run(["-m", "1", "--limit", "2", "attention"]);
  assert.ok(
    reached.stdout.endsWith(
      "\n4 lines in 2 documents (3 searched); 2 shown: raise --limit, or narrow with --folder or --kind\n",
    ),
    "the limit was reached, so the advice is given",
  );
  const roomy = await run(["-m", "1", "--limit", "3", "attention"]);
  assert.ok(
    roomy.stdout.endsWith("\n4 lines in 2 documents (3 searched); 2 shown\n"),
    "-m alone cut the listing: shown, no advice",
  );
  hosts.assertAll();
});

test("grep -C, -A and -B print context lines, and an explicit -A or -B wins over -C", async (t) => {
  const { run, id, hosts } = await library(t);
  const head = `~/notes/reading-list.md  [${id("reading-list")}]\n`;
  const tail = "\n1 line in 1 document (3 searched)\n";
  assert.equal(
    (await run(["-C", "1", "residual learning"])).stdout,
    `${head}  | - Attention is all you need (Vaswani et al.)\n4: - Deep residual learning\n  | - An Attention note about Residual blocks\n${tail}`,
  );
  assert.equal(
    (await run(["-B", "1", "residual learning"])).stdout,
    `${head}  | - Attention is all you need (Vaswani et al.)\n4: - Deep residual learning\n${tail}`,
  );
  assert.equal(
    (await run(["-A", "1", "residual learning"])).stdout,
    `${head}4: - Deep residual learning\n  | - An Attention note about Residual blocks\n${tail}`,
  );
  assert.equal(
    (await run(["-C", "1", "-A", "0", "residual learning"])).stdout,
    `${head}  | - Attention is all you need (Vaswani et al.)\n4: - Deep residual learning\n${tail}`,
  );
  assert.equal(
    (await run(["-C2", "-B", "0", "residual learning"])).stdout,
    `${head}4: - Deep residual learning\n  | - An Attention note about Residual blocks\n${tail}`,
  );
  hosts.assertAll();
});

test("grep --kind keeps one kind of document", async (t) => {
  const { run, id, core, hosts } = await library(t);
  assert.equal(
    (await run(["--kind", "paper", "attention"])).stdout,
    `~/papers/attention.pdf  [${id("attention")}]\n` +
      "p1: Attention Is All You Need\n" +
      "p2: based solely on attention mechanisms\n" +
      "\n" +
      "2 lines in 1 document (1 searched)\n",
  );
  assert.deepEqual(
    jsonOf(await run(["--kind", "note", "--json", "attention"])),
    core({ pattern: "attention", ignoreCase: true, docKinds: ["note"] }),
  );
  hosts.assertAll();
});

test("grep takes a folder with --folder and as an argument: relative to the working directory, absolute under home, or elsewhere", async (t) => {
  const { run, runIn, id, homeDir, root, hosts } = await library(t);
  const inNotes =
    `~/notes/reading-list.md  [${id("reading-list")}]\n` +
    "3: - Attention is all you need (Vaswani et al.)\n" +
    "5: - An Attention note about Residual blocks\n" +
    "\n" +
    "2 lines in 1 document (2 searched)\n";
  assert.equal((await run(["--folder", "notes", "attention"])).stdout, inNotes);
  assert.equal((await run(["--folder", "~/notes/", "attention"])).stdout, inNotes);
  assert.equal((await run(["attention", "notes"])).stdout, inNotes, "relative to the working directory (home)");
  assert.equal((await run(["attention", join(homeDir, "notes")])).stdout, inNotes, "absolute, under home");
  assert.equal((await run(["-e", "attention", "notes"])).stdout, inNotes, "the folder after -e");
  assert.equal(
    (await runIn(join(homeDir, "papers"), ["attention", "../notes"])).stdout,
    inNotes,
    "a path with .. resolves against --cwd",
  );
  const whole = (await run(["attention"])).stdout;
  assert.ok(whole.includes("~/papers/attention.pdf") && whole.includes("~/notes/reading-list.md"));
  assert.equal(
    (await run(["attention", "."])).stdout,
    whole,
    "the working directory being home, which holds every file",
  );
  assert.equal((await run(["attention", homeDir])).stdout, whole, "the home directory, absolute");
  assert.equal((await run(["attention", `${homeDir}/`])).stdout, whole, "the home directory with a slash");
  assert.equal((await runIn(join(homeDir, "notes"), ["attention", ".."])).stdout, whole, "home reached through ..");
  assert.equal((await run(["-l", "attention", homeDir])).code, 0);
  const empty = await run(["attention", "elsewhere"]);
  assertExit(empty, 0, "a folder with no documents");
  assert.equal(empty.stdout, "no documents at elsewhere; without a path the whole library is searched\n");
  const outside = join(root, "elsewhere");
  assert.equal(
    (await run(["attention", outside])).stdout,
    `no documents at ${outside}; without a path the whole library is searched\n`,
  );
  hosts.assertAll();
});

test("grep takes one document's file as the path argument or with --folder", async (t) => {
  const { run, runIn, id, homeDir, root, hosts } = await library(t);
  const note =
    `~/notes/reading-list.md  [${id("reading-list")}]\n` +
    "3: - Attention is all you need (Vaswani et al.)\n" +
    "5: - An Attention note about Residual blocks\n" +
    "\n" +
    "2 lines in 1 document (1 searched)\n";
  const paper =
    `~/papers/attention.pdf  [${id("attention")}]\n` +
    "p1: Attention Is All You Need\n" +
    "p2: based solely on attention mechanisms\n" +
    "\n" +
    "2 lines in 1 document (1 searched)\n";
  assert.equal((await run(["attention", "notes/reading-list.md"])).stdout, note, "relative to the working directory");
  assert.equal(
    (await run(["attention", join(homeDir, "notes", "reading-list.md")])).stdout,
    note,
    "absolute, under home",
  );
  assert.equal((await run(["--folder", "notes/reading-list.md", "attention"])).stdout, note, "--folder with a source");
  assert.equal((await run(["--folder", "~/notes/reading-list.md", "attention"])).stdout, note, "--folder with ~/");
  assert.equal(
    (await runIn(join(homeDir, "notes"), ["attention", "reading-list.md"])).stdout,
    note,
    "relative to --cwd inside a folder",
  );
  assert.equal((await run(["attention", "papers/attention.pdf"])).stdout, paper, "a paged document");
  assert.equal((await run(["attention", join(homeDir, "papers", "attention.pdf")])).stdout, paper);
  assert.equal((await run(["--folder", "papers/attention.pdf", "attention"])).stdout, paper);
  assert.equal((await run(["-e", "attention", "papers/attention.pdf"])).stdout, paper, "the file after -e");

  const asJson = jsonOf(await run(["attention", "papers/attention.pdf", "--json"])) as { searched: number };
  assert.equal(asJson.searched, 1);

  const prefix = await run(["attention", "notes/reading"]);
  assertExit(prefix, 0, "a prefix of a source");
  assert.equal(prefix.stdout, "no documents at notes/reading; without a path the whole library is searched\n");
  const missing = await run(["attention", "notes/none.md"]);
  assert.equal(missing.stdout, "no documents at notes/none.md; without a path the whole library is searched\n");
  const outside = join(root, "elsewhere", "file.md");
  assert.equal(
    (await run(["attention", outside])).stdout,
    `no documents at ${outside}; without a path the whole library is searched\n`,
  );
  hosts.assertAll();
});

test("pathArgument: a place, relative to the working directory, ~ under home, absolute as it is", (t) => {
  const root = tempRoot(t);
  const home = dirAt(root, "home");
  const work = dirAt(home, "work", "orchard");
  assert.equal(pathArgument(".", home, home), home);
  assert.equal(pathArgument(home, join(home, "notes"), home), home);
  assert.equal(pathArgument("..", join(home, "notes"), home), home);
  assert.equal(pathArgument("notes", home, home), join(home, "notes"));
  assert.equal(pathArgument("a/b", home, home), join(home, "a", "b"));
  assert.equal(pathArgument("../x", home, home), join(root, "x"));
  assert.equal(pathArgument(join(home, "notes"), "/", home), join(home, "notes"));
  assert.equal(pathArgument("docs/plan.md", work, home), join(work, "docs", "plan.md"), "inside a project, no scope");
  assert.equal(pathArgument("~", work, home), home, "~ is the home directory");
  assert.equal(pathArgument("~/notes", work, home), join(home, "notes"));
  assert.equal(pathArgument("~notes", work, home), join(work, "~notes"), "~ followed by a name is a name");
});

test("pathArgument: a path that exists is taken as the file system resolves it, through a symbolic link", (t) => {
  const root = tempRoot(t);
  const home = dirAt(root, "home");
  dirAt(home, "notes");
  symlinkSync(join(home, "notes"), join(root, "shortcut"));
  assert.equal(pathArgument(join(root, "shortcut"), root, home), join(home, "notes"));
  assert.equal(pathArgument("shortcut/gone.md", root, home), join(home, "notes", "gone.md"));
});

test("grep --json prints what the store returns", async (t) => {
  const { run, core, id, hosts } = await library(t);
  const result = await run(["--json", "-C", "1", "-m", "1", "attention"]);
  assertExit(result, 0, "grep --json");
  const expected = core({ pattern: "attention", ignoreCase: true, before: 1, after: 1, perDocument: 1 });
  assert.deepEqual(jsonOf(result), expected);
  const documents = (expected as { documents: { docId: string; paged: boolean }[] }).documents;
  assert.deepEqual(
    documents.map((doc) => [doc.docId, doc.paged]),
    [
      [id("reading-list"), false],
      [id("attention"), true],
    ],
  );
  hosts.assertAll();
});

test("grep accepts and ignores the options grep and rg callers type by habit", async (t) => {
  const { run, hosts } = await library(t);
  const plain = await run(["attention"]);
  for (const habit of [
    ["-n"],
    ["--line-number"],
    ["-H"],
    ["--with-filename"],
    ["-r"],
    ["-R"],
    ["--recursive"],
    ["-S"],
    ["--smart-case"],
    ["--no-heading"],
    ["--heading"],
    ["-nHr", "--no-heading"],
  ]) {
    const result = await run([...habit, "attention"]);
    assertExit(result, 0, habit.join(" "));
    assert.equal(result.stdout, plain.stdout, habit.join(" "));
  }
  hosts.assertAll();
});

test("grep says so when nothing matches, and exits 0", async (t) => {
  const { run, hosts } = await library(t);
  const none = await run(["nosuchword"]);
  assertExit(none, 0, "no match");
  assert.equal(none.stdout, "no matches in 3 documents\n");
  assert.equal((await run(["-l", "nosuchword"])).stdout, "no matches in 3 documents\n");
  assert.equal((await run(["--kind", "web", "attention"])).stdout, "no matches in 0 documents\n");
  hosts.assertAll();
});

test("grep names -F when the pattern is no regular expression, and reports core's other errors with exit 1", async (t) => {
  const { run, hosts } = await library(t);
  const bad = await run(["(unclosed"]);
  assertExit(bad, 1, "an invalid regular expression");
  assert.match(bad.stderr, /^error: InvalidArgument: [^\n]*pass -F[^\n]*\n$/);
  assert.equal(bad.stdout, "");
  assertExit(await run(["-F", "(unclosed"]), 0, "-F takes it as it is");
  assert.match((await run(["-A", "25", "x"])).stderr, /-A\/--after-context must/);
  const tooMany = await run(["-m", "0", "x"]);
  assertExit(tooMany, 1, "-m 0");
  assert.match(tooMany.stderr, /^error: InvalidArgument: /);
  assertExit(await run(["--limit", "0", "attention"]), 0, "--limit 0 is allowed: the counts alone");
  hosts.assertAll();
});

test("grep reports usage errors with exit 2", async (t) => {
  const { run, hosts } = await library(t);
  for (const argv of [
    [],
    ["-e", "x", "notes", "more"],
    ["-i", "-s", "x"],
    ["-l", "-c", "x"],
    ["--folder", "notes", "x", "notes"],
    ["--folder", "notes/syntax.md", "x", "notes/syntax.md"],
    ["x", "a", "b"],
    ["--kind", "book", "x"],
    ["-m", "abc", "x"],
    ["-C", "1.5", "x"],
    ["--limit=-1", "x"],
    ["-A"],
    ["--no-such-option", "x"],
  ]) {
    const bad = await run(argv);
    assertExit(bad, 2, argv.join(" "));
    assert.match(bad.stderr, /^error: Usage: [^\n]+\nusage: agent-whisker grep\b/, argv.join(" "));
    assert.equal(bad.stdout, "");
  }
  const both = await run(["--folder", "notes", "x", "notes"]);
  assert.match(both.stderr, /^error: Usage: give the folder with --folder or a path as an argument, not both\n/);
  hosts.assertAll();
});

test("grep counts a document whose text cannot be read as not searched", async (t) => {
  const { run, homeDir, id, hosts } = await library(t);
  const store = openStore({ observers: observersFor(t), home: join(homeDir, ".agent-whisker"), yieldCheck: false });
  let hash: string | undefined;
  try {
    const doc = store.state.document({ scope: "user", docId: id("syntax"), maxTier: "sensitive" });
    hash = doc?.versions.find((v) => v.version === doc.currentVersion)?.textHash;
  } finally {
    store.close();
  }
  assert.ok(hash !== undefined, "premise: the document has a text blob");
  rmSync(join(homeDir, ".agent-whisker", "truth", "blobs", hash.slice(0, 2), hash.slice(2, 4), hash));
  const result = await run(["attention", "-l"]);
  assertExit(result, 0, "grep with an unreadable blob");
  assert.ok(
    result.stdout.endsWith("\n4 lines in 2 documents (2 searched); 1 not searched: text unreadable\n"),
    result.stdout,
  );
  assert.equal((await run(["nosuchword"])).stdout, "no matches in 2 documents; 1 not searched: text unreadable\n");
  hosts.assertAll();
});

test("grep text keeps control characters out of sources and lines, and shows an absolute source as it is", () => {
  const doc = (scope: string, source: string) => ({
    scope,
    docId: "do_x",
    version: "v",
    docKind: "note" as const,
    title: "t",
    source,
    paged: false,
    lines: 1,
    matches: [{ line: 7, start: 0, end: 1, text: "a\u001b[31mb", before: ["\u0007x"] }],
  });
  const result = {
    documents: [doc("user", "/abs/\u001bfile.md"), doc("user", "rel/f.md"), doc("proj_1", "rel/g.md")],
    searched: 3,
    matched: 3,
    lines: 3,
    returned: 3,
    unreadable: 0,
  };
  assert.deepEqual(grepText(result, "lines", undefined, 100), [
    "/abs/?file.md  [do_x]",
    "  | ?x",
    "7: a?[31mb",
    "",
    "~/rel/f.md  [do_x]",
    "  | ?x",
    "7: a?[31mb",
    "",
    "rel/g.md  [do_x]",
    "  | ?x",
    "7: a?[31mb",
    "",
    "3 lines in 3 documents (3 searched)",
  ]);
});

test("grep text: a document without a returned line gets no block, and shown follows the limit it ran with", () => {
  const doc = (docId: string, matches: number) => ({
    scope: "user",
    docId,
    version: "v",
    docKind: "note" as const,
    title: "t",
    source: `${docId}.md`,
    paged: false,
    lines: 2,
    matches: Array.from({ length: matches }, (_, i) => ({ line: i + 1, start: 0, end: 1, text: `l${i}` })),
  });
  const result = { documents: [doc("a", 1)], searched: 5, matched: 3, lines: 6, returned: 1, unreadable: 0 };
  assert.deepEqual(grepText(result, "lines", undefined, 1), [
    "~/a.md  [a]",
    "1: l0",
    "",
    "6 lines in 3 documents (5 searched); 1 shown: raise --limit, or narrow with --folder or --kind",
  ]);
  assert.deepEqual(grepText(result, "lines", undefined, 50), [
    "~/a.md  [a]",
    "1: l0",
    "",
    "6 lines in 3 documents (5 searched); 1 shown",
  ]);
  const none = { ...result, documents: [], returned: 0 };
  assert.deepEqual(grepText(none, "lines", undefined, 0), [
    "6 lines in 3 documents (5 searched); 0 shown: raise --limit, or narrow with --folder or --kind",
  ]);
  const listed = { ...result, documents: [doc("a", 0)], returned: 0 };
  assert.deepEqual(grepText(listed, "files", undefined, 1), [
    "~/a.md  [a]",
    "",
    "6 lines in 3 documents (5 searched); 1 document shown: raise --limit, or narrow with --folder or --kind",
  ]);
  assert.deepEqual(grepText({ ...listed, documents: [doc("a", 0), doc("b", 0), doc("c", 0)] }, "count", undefined, 3), [
    "~/a.md  [a]  2",
    "~/b.md  [b]  2",
    "~/c.md  [c]  2",
    "",
    "6 lines in 3 documents (5 searched)",
  ]);
  const empty = { documents: [], searched: 4, matched: 0, lines: 0, returned: 0, unreadable: 0 };
  assert.deepEqual(grepText(empty, "lines", undefined, 100), ["no matches in 4 documents"]);
});
