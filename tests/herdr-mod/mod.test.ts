// Tests Herdr status lines and invocation arguments as pure Node computations; application rendering is checked separately.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { Script } from "node:vm";

const root = join(import.meta.dirname, "..", "..");
const modDir = join(root, "packages", "herdr-plugin", "app-mod");
const fixtures = join(root, "tests", "fixtures", "status");

type Tone = "normal" | "warn" | "error";
type Line = { label: string; value: string; tone: Tone };
type Project = "asked" | "remote" | "none";
type Outcome =
  | { kind: "loading" }
  | { kind: "missing" }
  | { kind: "failed"; message: string }
  | { kind: "exit"; code: number; stderr: string }
  | { kind: "answer"; stdout: string };
type Call = { wrapper: string; command: string; args: string[]; timeoutMs: number; project: Project };

/** The four status.js exports; unknown parameters deliberately allow malformed inputs to test nonthrowing behavior. */
type StatusModule = {
  callOf(input: { home: string; focus: unknown; spaces: unknown }): Call;
  outcomeOf(input: { wrapperText?: string | null; result?: unknown; rejection?: unknown }): Outcome;
  linesOf(outcome: unknown, options: { project: unknown; timeOf: (ms: number) => string }): Line[];
  SAMPLE: { outcome: Outcome; project: Project };
};

/**
 * Loads status.js per test so missing/broken modules fail each test independently instead of crashing
 * at top level. Uses a dynamic import with a computed path.
 */
async function load(): Promise<StatusModule> {
  const loaded: unknown = await import(pathToFileURL(join(modDir, "status.js")).href);
  return loaded as StatusModule;
}

/** Reads exact fixture bytes, removing the final newline to match the CLI's one-line output. */
function fixture(name: string): string {
  return readFileSync(join(fixtures, `${name}.json`), "utf8").trim();
}

/** Parses a fixture, changes fields, and reserializes to test additional service/index/project combinations. */
function variant(name: string, change: (status: Record<string, unknown>) => void): string {
  const status = JSON.parse(fixture(name)) as Record<string, unknown>;
  change(status);
  return JSON.stringify(status);
}

/** Fake time formatter exposes raw milliseconds, proving linesOf passes service.lastRunMs to timeOf. */
const timeOf = (ms: number) => `T${ms}`;

const home = "/home/demo/.agent-whisker";
const unrecognised: Line[] = [
  { label: "Status", value: "unrecognised output from agent-whisker status", tone: "error" },
];

test("the mod shows the right lines for every answer and every failure", async () => {
  // loading/missing/failed/exit/unrecognized answer each produce one line with the prescribed tone;
  // recognized answers must match every expected line and tone, with no extras or omissions.
  // Ignore unknown fields because wrapper and app-mod versions may differ; invalid JSON/object/schema is unrecognized.
  // Bad outcomes and throwing timeOf produce one error line, never throw. SAMPLE uses real answer rendering
  // and all three tones so the application check exercises the actual renderer, not a placeholder line.
  const { linesOf, SAMPLE } = await load();
  const answer = (stdout: string, project: Project = "asked") =>
    linesOf({ kind: "answer", stdout }, { project, timeOf });

  // Check the single-line outcome cases.
  assert.deepEqual(linesOf({ kind: "loading" }, { project: "none", timeOf }), [
    { label: "Status", value: "loading…", tone: "normal" },
  ]);
  assert.deepEqual(linesOf({ kind: "missing" }, { project: "asked", timeOf }), [
    {
      label: "Status",
      value: "the agent-whisker launcher was not found; run: agent-whisker install --apply wrapper",
      tone: "error",
    },
  ]);
  assert.deepEqual(linesOf({ kind: "failed", message: "timed out after 10000 ms" }, { project: "asked", timeOf }), [
    { label: "Status", value: "agent-whisker did not answer: timed out after 10000 ms", tone: "error" },
  ]);
  assert.deepEqual(
    linesOf({ kind: "exit", code: 1, stderr: "agent-whisker: permission denied" }, { project: "asked", timeOf }),
    [{ label: "Status", value: "agent-whisker: permission denied", tone: "error" }],
  );

  // Read all four fixtures as exact bytes.
  assert.deepEqual(answer(fixture("uninitialised")), [
    { label: "Directory", value: `${home} is not initialised; run: agent-whisker init`, tone: "warn" },
  ]);
  assert.deepEqual(answer(fixture("fresh")), [
    { label: "Directory", value: home, tone: "normal" },
    { label: "Device", value: "demo-laptop", tone: "normal" },
    { label: "Project", value: "no project for this directory", tone: "warn" },
    { label: "Index", value: "not built yet; the first search builds it", tone: "normal" },
    { label: "Service", value: "not running", tone: "warn" },
  ]);
  const full: Line[] = [
    { label: "Directory", value: home, tone: "normal" },
    { label: "Device", value: "demo-laptop", tone: "normal" },
    { label: "Project", value: "demo", tone: "normal" },
    { label: "Index", value: "4 documents", tone: "normal" },
    { label: "Service", value: "running, last run T1794000000000", tone: "normal" },
  ];
  assert.deepEqual(answer(fixture("full")), full);
  // A non-null error adds a status line and hides device/project/index, but still shows readable service status.
  assert.deepEqual(answer(fixture("unopenable")), [
    { label: "Directory", value: home, tone: "normal" },
    { label: "Status", value: "cannot be opened now: MaintenanceInProgress", tone: "error" },
    { label: "Service", value: "running, last run T1794000000000, last error Busy", tone: "error" },
  ]);

  // Ignore extra fields at top level and inside service/index/project.
  const extra = variant("full", (status) => {
    status.extra = { nested: true };
    status.version = "9.9.9";
    (status.service as Record<string, unknown>).pid = 1234;
    (status.index as Record<string, unknown>).high = 10;
    (status.project as Record<string, unknown>).tier = "personal";
  });
  assert.deepEqual(answer(extra), full);

  // Reject invalid JSON, non-object values, non-1 schemas (including missing/string values), and empty output.
  for (const stdout of ["", "not json", "{", "[]", "[1,2]", "null", "42", '"text"']) {
    assert.deepEqual(answer(stdout), unrecognised, `unrecognised: ${stdout}`);
  }
  for (const schema of [2, 0, "1", null, undefined]) {
    const changed = variant("full", (status) => {
      if (schema === undefined) delete status.schema;
      else status.schema = schema;
    });
    assert.deepEqual(answer(changed), unrecognised, `schema ${String(schema)}`);
  }
  // Even schema=1 requires all eight fields to have valid shapes; never render malformed values.
  for (const change of [
    (status: Record<string, unknown>) => {
      status.home = 5;
    },
    (status: Record<string, unknown>) => {
      status.initialised = "yes";
    },
    (status: Record<string, unknown>) => {
      status.service = null;
    },
    (status: Record<string, unknown>) => {
      status.index = { documents: "4", failed: 0, finished: true };
    },
    (status: Record<string, unknown>) => {
      status.project = { id: "p_x" };
    },
  ]) {
    assert.deepEqual(answer(variant("full", change)), unrecognised);
  }

  // For remote/none project arguments, ignore JSON project data because the command lacked this terminal's --cwd.
  const projectLine = (stdout: string, project: Project) =>
    answer(stdout, project).find((line) => line.label === "Project");
  assert.deepEqual(projectLine(fixture("full"), "remote"), {
    label: "Project",
    value: "not checked: the focused terminal is on another machine",
    tone: "normal",
  });
  assert.deepEqual(projectLine(fixture("fresh"), "none"), {
    label: "Project",
    value: "not checked: no focused terminal on this device",
    tone: "normal",
  });
  // Empty project names fall back to ID; missing names are represented by "", not null.
  const nameless = variant("full", (status) => {
    status.project = { id: "p_BBBBBBBBBBBBBBBBBBBBBB", name: "" };
  });
  assert.deepEqual(projectLine(nameless, "asked"), {
    label: "Project",
    value: "p_BBBBBBBBBBBBBBBBBBBBBB",
    tone: "normal",
  });
  // Unknown project arguments behave as none: do not throw or display another directory's project.
  assert.deepEqual(answer(fixture("full"), "elsewhere" as Project)[2], {
    label: "Project",
    value: "not checked: no focused terminal on this device",
    tone: "normal",
  });

  // Check background-service status combinations.
  const serviceLine = (service: Record<string, unknown>) =>
    answer(variant("full", (status) => Object.assign(status.service as Record<string, unknown>, service))).find(
      (line) => line.label === "Service",
    );
  assert.deepEqual(serviceLine({ running: true, lastRunMs: 5, lastError: null }), {
    label: "Service",
    value: "running, last run T5",
    tone: "normal",
  });
  assert.deepEqual(serviceLine({ running: true, lastRunMs: null, lastError: null }), {
    label: "Service",
    value: "running, first run not finished yet",
    tone: "normal",
  });
  assert.deepEqual(serviceLine({ running: false, lastRunMs: 5, lastError: null }), {
    label: "Service",
    value: "not running",
    tone: "warn",
  });
  assert.deepEqual(serviceLine({ running: false, lastRunMs: null, lastError: "Corrupt" }), {
    label: "Service",
    value: "not running, last error Corrupt",
    tone: "error",
  });
  assert.deepEqual(serviceLine({ running: true, lastRunMs: null, lastError: "Busy" }), {
    label: "Service",
    value: "running, first run not finished yet, last error Busy",
    tone: "error",
  });

  // Check index failures, unfinished runs, both together, and null.
  const indexLine = (index: Record<string, unknown> | null) =>
    answer(
      variant("full", (status) => {
        status.index = index;
      }),
    ).find((line) => line.label === "Index");
  assert.deepEqual(indexLine({ documents: 4, failed: 2, finished: true }), {
    label: "Index",
    value: "4 documents, 2 failed",
    tone: "warn",
  });
  assert.deepEqual(indexLine({ documents: 4, failed: 0, finished: false }), {
    label: "Index",
    value: "4 documents (last sync not finished)",
    tone: "warn",
  });
  assert.deepEqual(indexLine({ documents: 7, failed: 1, finished: false }), {
    label: "Index",
    value: "7 documents, 1 failed (last sync not finished)",
    tone: "warn",
  });
  assert.deepEqual(indexLine(null), {
    label: "Index",
    value: "not built yet; the first search builds it",
    tone: "normal",
  });
  assert.deepEqual(indexLine({ documents: 1, failed: 0, finished: true }), {
    label: "Index",
    value: "1 document",
    tone: "normal",
  });
  const deviceless = variant("full", (status) => {
    status.device = null;
  });
  assert.deepEqual(answer(deviceless)[1], { label: "Device", value: "unavailable", tone: "warn" });
  assert.deepEqual(linesOf({ kind: "exit", code: 3, stderr: "" }, { project: "asked", timeOf }), [
    { label: "Status", value: "agent-whisker exited with code 3 and said nothing", tone: "error" },
  ]);

  // Unknown outcomes and throwing timeOf must not throw.
  for (const outcome of [null, undefined, 7, {}, { kind: "weird" }, { kind: "answer" }, { kind: "exit" }]) {
    const lines = linesOf(outcome, { project: "asked", timeOf });
    assert.equal(lines.length, 1, `outcome ${JSON.stringify(outcome)}`);
    assert.equal(lines[0]?.tone, "error");
  }
  const throwing = () => {
    throw new Error("clock is broken");
  };
  const withBrokenClock = linesOf({ kind: "answer", stdout: fixture("full") }, { project: "asked", timeOf: throwing });
  assert.equal(withBrokenClock.length, full.length);
  assert.equal(withBrokenClock.find((line) => line.label === "Service")?.tone, "normal");

  // SAMPLE is a recognized answer using the same renderer with all three tones.
  assert.equal(SAMPLE.outcome.kind, "answer");
  const sample = linesOf(SAMPLE.outcome, { project: SAMPLE.project, timeOf });
  assert.deepEqual(new Set(sample.map((line) => line.tone)), new Set(["normal", "warn", "error"]));
  assert.notDeepEqual(sample, unrecognised);
  assert.ok(sample.some((line) => line.label === "Service"));
  assert.ok(
    sample.every((line) => !/approv|memor/i.test(line.label)),
    "no memory-approval row",
  );
  assert.ok(Object.isFrozen(SAMPLE) && Object.isFrozen(SAMPLE.outcome), "SAMPLE is frozen");
});

test("the mod asks for the focused local folder and for nothing else", async () => {
  // Pass directories as --cwd, not exec cwd, because a missing exec directory rejects the whole call.
  // Local focus with a directory yields project=asked and --cwd. A remote machine yields remote without --cwd,
  // since its path has no local meaning. Missing focus/directory/space yields none; unknown locality cannot supply cwd.
  // Invoke the absolute <home>/.local/bin/agent-whisker wrapper with a 10-second deadline;
  // status skips quick_check to fit that deadline.
  // outcomeOf: missing wrapper skips exec; rejection is failed with a 200-character reason;
  // nonzero exit is exit with stderr's first line capped at 200 characters; zero is answer with unchanged stdout.
  const status = await load();
  // Export exactly the four specified names used by main.js; extras would add untested contracts.
  assert.deepEqual(Object.keys(status).sort(), ["SAMPLE", "callOf", "linesOf", "outcomeOf"]);
  const { callOf, outcomeOf } = status;
  const userHome = "/home/demo";
  const wrapper = "/home/demo/.local/bin/agent-whisker";
  const spaces = [
    { id: "s1", machine: null, folder: "/home/demo/work" },
    { id: "mini/s2", machine: "mini", folder: "/Users/someone/elsewhere" },
  ];

  const local = callOf({ home: userHome, focus: { space: "s1", tab: "t1", cwd: "/home/demo/work/app" }, spaces });
  assert.deepEqual(local, {
    wrapper,
    command: wrapper,
    args: ["status", "--json", "--cwd", "/home/demo/work/app"],
    timeoutMs: 10000,
    project: "asked",
  });

  const remote = callOf({ home: userHome, focus: { space: "mini/s2", tab: "t9", cwd: "/Users/someone/x" }, spaces });
  assert.deepEqual(remote, {
    wrapper,
    command: wrapper,
    args: ["status", "--json"],
    timeoutMs: 10000,
    project: "remote",
  });

  for (const focus of [
    null,
    undefined,
    { space: "s1", tab: "t1", cwd: null },
    { space: "s1", tab: "t1", cwd: "" },
    { space: "s1", tab: "t1" },
    { space: "gone", tab: "t1", cwd: "/home/demo/work" },
  ]) {
    assert.deepEqual(
      callOf({ home: userHome, focus, spaces }),
      { wrapper, command: wrapper, args: ["status", "--json"], timeoutMs: 10000, project: "none" },
      `focus ${JSON.stringify(focus)}`,
    );
  }
  // Malformed spaces (not an array) cannot throw; locality is unknown, so use none.
  assert.equal(callOf({ home: userHome, focus: { space: "s1", cwd: "/home/demo" }, spaces: null }).project, "none");

  // Only null means missing; an empty wrapper file still exists and must be handed to exec.
  assert.deepEqual(outcomeOf({ wrapperText: null }), { kind: "missing" });
  assert.deepEqual(outcomeOf({ wrapperText: null, result: { code: 0, stdout: "{}", stderr: "" } }), {
    kind: "missing",
  });

  // failed uses Error.message, a string unchanged, or string conversion; cap at 200 characters without splitting a character.
  assert.deepEqual(outcomeOf({ wrapperText: "#!/bin/sh", rejection: new Error("timed out") }), {
    kind: "failed",
    message: "timed out",
  });
  assert.deepEqual(outcomeOf({ wrapperText: "", rejection: "no such file" }), {
    kind: "failed",
    message: "no such file",
  });
  assert.deepEqual(outcomeOf({ wrapperText: "x", rejection: 42 }), { kind: "failed", message: "42" });
  assert.deepEqual(outcomeOf({ wrapperText: "x", rejection: "  " }), { kind: "failed", message: "no reason given" });
  assert.deepEqual(outcomeOf({ wrapperText: "x", result: { stdout: "" } }), {
    kind: "failed",
    message: "unrecognised exec result",
  });
  const long = outcomeOf({ wrapperText: "x", rejection: new Error("长".repeat(300)) });
  assert.deepEqual(long, { kind: "failed", message: "长".repeat(200) });
  const emoji = outcomeOf({ wrapperText: "x", rejection: "😀".repeat(201) });
  assert.equal(emoji.kind === "failed" && Array.from(emoji.message).length, 200);
  // Even a reason whose string conversion throws, such as a null-prototype object, cannot make outcomeOf throw.
  assert.equal(outcomeOf({ wrapperText: "x", rejection: Object.create(null) }).kind, "failed");
  // Rejection takes precedence: wrapper-read rejection gives no wrapperText.
  assert.deepEqual(outcomeOf({ rejection: new Error("read failed") }), { kind: "failed", message: "read failed" });

  // exit uses stderr's first line, capped at 200 characters.
  assert.deepEqual(
    outcomeOf({ wrapperText: "x", result: { code: 3, stdout: "", stderr: "first line\nsecond line\n" } }),
    {
      kind: "exit",
      code: 3,
      stderr: "first line",
    },
  );
  assert.deepEqual(
    outcomeOf({ wrapperText: "x", result: { code: 1, stdout: "", stderr: `${"e".repeat(250)}\nmore` } }),
    {
      kind: "exit",
      code: 1,
      stderr: "e".repeat(200),
    },
  );

  // answer preserves stdout on exit 0; linesOf, not outcomeOf, parses and recognizes it.
  const stdout = `${fixture("full")}\n`;
  assert.deepEqual(outcomeOf({ wrapperText: "x", result: { code: 0, stdout, stderr: "warning\n" } }), {
    kind: "answer",
    stdout,
  });

  // Malformed exec results yield failed rather than throwing.
  assert.equal(outcomeOf({ wrapperText: "x", result: { stdout: "" } }).kind, "failed");
  assert.equal(outcomeOf({ wrapperText: "x" }).kind, "failed");
});

/** Module names in static from "x" and import "x" declarations; dynamic import is checked separately. */
function specifiers(source: string): string[] {
  const names: string[] = [];
  for (const match of source.matchAll(/\bfrom\s*["']([^"']*)["']/g)) names.push(match[1] ?? "");
  for (const match of source.matchAll(/\bimport\s*["']([^"']*)["']/g)) names.push(match[1] ?? "");
  return names;
}

/**
 * Rewrites module source into a class static block and asks V8 to compile, not run it.
 * await is reserved at static-block top level but remains valid inside nested async functions,
 * precisely detecting top-level await rather than guessing from indentation.
 * Remove imports (module-top-level only) and export keywords; unresolved names do not matter without execution.
 * Any compilation failure, including other syntax errors, fails with V8's original diagnostic.
 */
function assertNoTopLevelAwait(name: string, source: string): void {
  const body = source.replace(/^import\s[^;]*;/gm, "").replace(/^export\s+(?:default\s+)?/gm, "");
  assert.doesNotThrow(
    () => new Script(`class TopLevelOf {\nstatic {\n${body}\n}\n}`, { filename: name }),
    `${name} has a top-level await or a syntax error`,
  );
}

test("the mod's files keep to what the Herdr app allows", () => {
  // main.js may import only gpui-kit, gpui-base, herdr, and ./status.js; status.js imports nothing.
  // Neither file may dynamically import, use timer APIs, require, process, node modules, or top-level await.
  // Text checks include comments/strings, deliberately stricter than stripping them; comments must avoid those spellings.
  // Approximate text checks prevent retaining bare cx by assignment, object property, array push, or return;
  // cx members and synchronous argument passing are allowed.
  // Also check theme-only colors, closeOverlay(props().overlay), SAMPLE during checking(), and checking branches.
  // Compare mod.json exactly and main.js's first-line ownership marker used by install.
  // Exactly three app-mod files are tracked; generated application-check files stay git-ignored.
  const main = readFileSync(join(modDir, "main.js"), "utf8");
  const status = readFileSync(join(modDir, "status.js"), "utf8");

  assert.equal(main.split("\n")[0], "// agent-whisker mod for the Herdr app");

  const allowed = new Set(["gpui-kit", "gpui-base", "herdr", "./status.js"]);
  const mainImports = specifiers(main);
  assert.ok(mainImports.length > 0);
  for (const name of mainImports) assert.ok(allowed.has(name), `main.js imports ${name}`);
  assert.doesNotMatch(main, /\bimport\s*\(/);
  assert.doesNotMatch(status, /\bimport\b/, "status.js imports nothing");
  assert.doesNotMatch(status, /\bfrom\s*["']/, "status.js re-exports nothing");

  for (const [name, source] of [
    ["main.js", main],
    ["status.js", status],
  ] as const) {
    assert.doesNotMatch(source, /\bsetTimeout\b/, `${name}: setTimeout`);
    assert.doesNotMatch(source, /\bsetInterval\b/, `${name}: setInterval`);
    assert.doesNotMatch(source, /\brequire\s*\(/, `${name}: require(`);
    assert.doesNotMatch(source, /\bprocess\s*\./, `${name}: process.`);
    assert.doesNotMatch(source, /["'`]node:/, `${name}: a node: module`);
    assert.doesNotMatch(source, /(?:=>?|:|\bpush\(|\breturn\b)\s*cx\b(?![\w$]|\s*[.(])/, `${name}: keeps cx`);
    assertNoTopLevelAwait(name, source);
  }

  // Colors must use theme names: muted, foreground, ansi3, and ansi1; no hard-coded colors.
  for (const color of ["muted", "foreground", "ansi3", "ansi1"]) assert.match(main, new RegExp(`\\.${color}\\b`));
  assert.doesNotMatch(main, /["'`]#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?)\(/, "main.js hard-codes a colour");
  // Every text the mod shows is English: the subtitle and both buttons, and no Chinese anywhere in either file.
  for (const text of ['"Status on this device"', '"Refresh"', '"Close"'])
    assert.ok(main.includes(`.child(${text})`), text);
  for (const [name, source] of [
    ["main.js", main],
    ["status.js", status],
  ] as const) {
    assert.doesNotMatch(source, /\p{Script=Han}/u, `${name}: Chinese text`);
  }
  assert.match(main, /closeOverlay\(props\(\)\.overlay\)/);
  assert.match(main, /\bchecking\(\)/);
  assert.match(main, /\bSAMPLE\b/);

  assert.deepEqual(JSON.parse(readFileSync(join(modDir, "mod.json"), "utf8")), {
    place: "none",
    title: "agent-whisker",
    overlay: { kind: "dialog", width: 560, height: 360 },
  });

  const tracked = execFileSync("git", ["ls-files", "-z", "--", "packages/herdr-plugin/app-mod"], {
    cwd: root,
    encoding: "utf8",
    timeout: 10_000,
    killSignal: "SIGKILL",
  })
    .split("\0")
    .filter((path) => path !== "")
    .sort();
  assert.deepEqual(tracked, [
    "packages/herdr-plugin/app-mod/main.js",
    "packages/herdr-plugin/app-mod/mod.json",
    "packages/herdr-plugin/app-mod/status.js",
  ]);
});
