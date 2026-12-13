import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { runCli } from "../../packages/cli/src/index.ts";
import { App, taskstateArgv } from "../../packages/cli/src/tui/app.ts";
import { hostRunner, type Runner } from "../../packages/cli/src/tui/data/call.ts";
import { TABLES } from "../../packages/cli/src/tui/i18n.ts";
import { confirmArgv } from "../../packages/cli/src/tui/model.ts";
import { documentParentDir, tilde } from "../../packages/cli/src/tui/pages/common.ts";
import { doctorRows } from "../../packages/cli/src/tui/pages/system.ts";
import { expectationRows, taskDetailRows } from "../../packages/cli/src/tui/pages/tasks.ts";
import { runTui } from "../../packages/cli/src/tui/run.ts";
import { ESC_WAIT_MS, KeyDecoder } from "../../packages/cli/src/tui/term/keys.ts";
import { encodeRow, flush } from "../../packages/cli/src/tui/term/screen.ts";
import { ENTER, LEAVE, Terminal } from "../../packages/cli/src/tui/term/term.ts";
import { displayWidth, fit, sanitize, sliceColumns, wrap } from "../../packages/cli/src/tui/term/width.ts";
import { hintBar, shellQuote } from "../../packages/cli/src/tui/ui/widgets.ts";
import { storeStamp, systemHost } from "../../packages/core/src/index.ts";
import { type FakeHost, fakeHost } from "../helpers/fake-host.ts";
import { writeClaude } from "../helpers/session-writers.ts";
import { VirtualTerminal } from "../helpers/virtual-terminal.ts";
import { assertExit, cli, dirAt, jsonOf, memoryKeyStore, tempRoot } from "./cli-helpers.ts";

const TASKSTATE = join(import.meta.dirname, "..", "..", "packages", "claude-plugin", "bin", "taskstate");
const SESSION_VAR = ["AGENT_WHISKER_TASK", "SESSION"].join("_");
const NATIVE = "c3f2aaaa-1111-2222-3333-444455556666";
const keyStore = memoryKeyStore();

// ---------------------------------------------------------------------------
// Fixture: a store with documents and a session, and taskstate with three tasks
// ---------------------------------------------------------------------------

type Fixture = {
  root: string;
  homeDir: string;
  taskHome: string;
  work: string;
  host: (env?: Record<string, string>) => FakeHost;
};

/** taskstate run as the real script, its state in taskHome, as session (when given). */
function taskstate(taskHome: string, cwd: string, args: string[], session: string | null = NATIVE) {
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, AGENT_WHISKER_TASK_HOME: taskHome };
  if (session) env[SESSION_VAR] = session;
  return spawnSync(process.execPath, [TASKSTATE, ...args], { cwd, env, encoding: "utf8" });
}

async function fixture(t: TestContext, options: { tasks?: boolean; store?: boolean } = {}): Promise<Fixture> {
  const root = tempRoot(t);
  const homeDir = dirAt(root, "home");
  const taskHome = dirAt(root, "tasks");
  const work = dirAt(homeDir, "work", "api");
  const host = (env: Record<string, string> = {}) =>
    fakeHost({
      homeDir,
      cwd: work,
      env: { AGENT_WHISKER_TASK_HOME: taskHome, TERM: "xterm-256color", LANG: "en_US.UTF-8", ...env },
      // taskstate runs as the real script; every other program is absent (127), as fakeHost answers.
      fallback: (call) => {
        if (call.args[0] !== TASKSTATE) return undefined;
        const answer = spawnSync(process.execPath, call.args, {
          cwd: call.cwd ?? work,
          env: { PATH: process.env.PATH, AGENT_WHISKER_TASK_HOME: taskHome },
          encoding: "utf8",
        });
        return { code: answer.status, stdout: answer.stdout, stderr: answer.stderr };
      },
    });
  if (options.store !== false) {
    const h = host();
    assertExit(await cli(h, ["init"], { keyStore }), 0, "init");
    const notes = dirAt(homeDir, "notes", "research");
    writeFileSync(
      join(notes, "login.md"),
      "# Login draft v3\n\nAfter 30s the server returns 401; the client retries once.\n",
    );
    writeFileSync(join(dirAt(notes, "private"), "minutes.md"), "# Old minutes\n\nlogin meeting notes timeout\n");
    writeFileSync(join(dirAt(homeDir, "papers"), "api.md"), "# API cheat\n\ntimeout default 30 login\n");
    assertExit(await cli(h, ["ingest", join(homeDir, "notes"), "--tier", "personal"], { keyStore }), 0, "ingest notes");
    assertExit(await cli(h, ["ingest", join(homeDir, "papers"), "--tier", "open"], { keyStore }), 0, "ingest papers");
    const roots = { claude: join(homeDir, ".claude", "projects"), codex: "", pi: "", antigravity: "", dsh: "" };
    writeClaude(roots, {
      id: NATIVE,
      cwd: work,
      steps: [
        {
          time: "2025-12-31T23:00:00Z",
          say: "user",
          text: "why no 401 \u001b]52;c;ZXZpbA==\u0007 after 30s \u001b[2J timeout",
        },
        { time: "2025-12-31T23:01:00Z", say: "assistant", text: "the timeout branch goes to retry 修复登录超时" },
      ],
    });
    assertExit(await cli(h, ["sessions", "sync"], { keyStore }), 0, "sessions sync");
  }
  if (options.tasks !== false) {
    writeFileSync(join(work, "auth.ts"), "first");
    const ts = (...args: string[]) => {
      const answer = taskstate(taskHome, work, args);
      assert.ok(answer.status === 0 || args[0] === "run", `taskstate ${args.join(" ")}: ${answer.stderr}`);
      return answer.stdout.trim();
    };
    ts("open", "修复登录超时 fix login timeout");
    ts("expect", "登录 30 秒后应返回 401", "--core");
    ts("run", "--for", "E1", "--", "echo green");
    ts("expect", "retry only once");
    ts("run", "--for", "E2", "--target", "auth.ts", "--", "true");
    ts("expect", "no regression");
    ts("run", "--for", "E3", "--", "true");
    ts("conclude", "E3", "met", "--basis", "R3");
    ts("run", "--for", "E3", "--", "true");
    writeFileSync(join(work, "auth.ts"), "changed after the run");
    ts("conclude", "E2", "not-verified", "--basis", "R2");
    ts("gap", "concurrent login \u001b]52;c;ZXZpbA==\u0007 not covered", "--check", "npm test -- concurrent");
    ts("claim", "added the timeout retry");
    ts("open", "迁移 jieba 词典");
    ts("open", "评测集扩容");
    ts("park", "T3");
  }
  return { root, homeDir, taskHome, work, host };
}

/**
 * Starts the interface on vt; returns its exit promise and the host it ran on. When the test ends (a failed assertion
 * included), Ctrl+C ends an interface still running, so no timer keeps the test file alive.
 */
function startTui(
  t: TestContext,
  f: Fixture,
  vt: VirtualTerminal,
  env: Record<string, string> = {},
  argv: string[] = [],
) {
  const host = f.host(env);
  const done = runCli(["tui", ...argv], { ...host, tty: vt }, { keyStore });
  t.after(async () => {
    vt.hungUp = false;
    vt.type("\x03");
    await done;
  });
  return { host, done };
}

/** Types keys and waits for the screen to settle. */
async function press(vt: VirtualTerminal, ...keys: string[]): Promise<void> {
  for (const key of keys) {
    vt.type(key);
    await vt.settle(key === "\x1b" ? ESC_WAIT_MS + 150 : 150);
  }
}

/** The terminal is as it was before the interface: main screen, cooked mode, cursor shown, nothing subscribed. */
function assertRestored(vt: VirtualTerminal): void {
  assert.equal(vt.altScreen, false, "left the alternate screen");
  assert.equal(vt.rawMode, false, "raw mode off");
  assert.equal(vt.cursorVisible, true, "cursor shown");
  assert.equal(vt.autowrap, true, "autowrap on");
  assert.equal(vt.paste, false, "bracketed paste off");
  assert.equal(vt.listening, 0, "every listener removed");
}

function assertClean(vt: VirtualTerminal, budget = 0.04): void {
  assert.deepEqual(vt.violations, [], vt.screen());
  assert.ok(vt.maxColour <= budget, `coloured cells ${vt.maxColour} > ${budget}`);
}

/** Invariant 6: a full redraw (a resize to the same size) gives the screen the incremental frames left. */
async function assertRedrawSame(vt: VirtualTerminal): Promise<void> {
  const before = vt.screen();
  vt.resize(vt.cols, vt.rows);
  await vt.settle();
  assert.equal(vt.screen(), before);
}

/** An end-to-end test of the interface, bounded so a hang fails the test instead of the run. */
const tuiTest = (name: string, fn: (t: TestContext) => Promise<void>) => test(name, { timeout: 60_000 }, fn);

// ---------------------------------------------------------------------------
// Kernel units
// ---------------------------------------------------------------------------

test("width: clusters, wide, zero-width and ambiguous characters, and slicing never halves a character", () => {
  assert.equal(displayWidth("中文", 1), 4);
  assert.equal(displayWidth("é", 1), 1);
  assert.equal(displayWidth("🇨🇳", 1), 2);
  assert.equal(displayWidth("👨‍👩‍👧", 1), 2);
  assert.equal(displayWidth("◆◇◎●◯─│", 1), 7);
  assert.equal(displayWidth("◆◇◎●◯─│", 2), 14);
  assert.equal(sliceColumns("a中b", 0, 2, 1), "a ");
  assert.equal(sliceColumns("中b", 1, 2, 1), " b");
  assert.equal(fit("修复登录超时", 7, 1), "修复登…");
  assert.equal(displayWidth(fit("修复登录超时", 6, 1), 1), 6);
  assert.deepEqual(wrap("中文中文中", 4, 1), ["中文", "中文", "中"]);
  assert.deepEqual(wrap("ab cdefghij k", 4, 1), ["ab", "cdef", "ghij", "k"]);
  assert.equal(sanitize("a\u001b]52;c;ZXZp\u0007b\tc\u009b"), "a?]52;c;ZXZp?b c?");
});

test("sanitize keeps newlines for wrapping views, and a row drawn on one line shows them as spaces", () => {
  assert.equal(sanitize("a\r\nb\rc\u202ed"), "a\nb\nc?d");
  assert.equal(encodeRow([{ text: "a\nb\u0007" }], 5, { ambiguous: 1, colour: false }), "a b? ");
  assert.equal(fit("abcdefghij", 5, 2), "abc…");
  assert.equal(displayWidth(fit("abcdefghij", 5, 2), 2), 5, "the ellipsis is two columns on a wide-ambiguous terminal");
});

test("the runner keeps a JSON answer a failing command still printed (doctor exits 1 when a check fails)", async () => {
  const runner = hostRunner(
    fakeHost({ homeDir: "/nowhere" }),
    async (_argv, host) => {
      host.out('{"checks":[{"id":"store","status":"fail","detail":"x"}]}\n');
      return 1;
    },
    "/nowhere/taskstate",
    "/nowhere",
  );
  const answer = await runner.cli(["doctor"]);
  assert.equal(answer.ok, true);
  const failing = hostRunner(
    fakeHost({ homeDir: "/nowhere" }),
    async (_argv, host) => {
      host.out('{"schema":1,"error":{"code":"NotAStore","message":"no store"}}\n');
      host.err("error: NotAStore: no store\n");
      return 3;
    },
    "/nowhere/taskstate",
    "/nowhere",
  );
  assert.deepEqual(await failing.cli(["catalog"]), { ok: false, code: "NotAStore", message: "no store", exit: 3 });
});

test("keys: split sequences, a lone Esc after its wait, modifiers, paste and the cursor report", () => {
  const decoder = new KeyDecoder();
  assert.deepEqual(decoder.feed("\x1b[A\x1b[1;5C", 0), [{ name: "up" }, { name: "right", ctrl: true }]);
  assert.deepEqual(decoder.feed("\x1b[", 0), []);
  assert.deepEqual(decoder.feed("B", 1), [{ name: "down" }]);
  assert.deepEqual(decoder.feed("\x1b", 10), []);
  assert.deepEqual(decoder.flush(10 + ESC_WAIT_MS - 1), []);
  assert.deepEqual(decoder.flush(10 + ESC_WAIT_MS), [{ name: "escape" }]);
  assert.deepEqual(decoder.feed("\x1b[200~q\x1b[2J\x1b[201~x", 50), [
    { name: "paste", paste: "q\x1b[2J" },
    { name: "x" },
  ]);
  assert.deepEqual(decoder.feed("\x0b\x03\r\x7f中", 60), [
    { name: "k", ctrl: true },
    { name: "c", ctrl: true },
    { name: "enter" },
    { name: "backspace" },
    { name: "中" },
  ]);
  const reports: number[] = [];
  decoder.onReport = (report) => reports.push(report.col);
  assert.deepEqual(decoder.feed("\x1b[1;3R", 70), []);
  assert.deepEqual(reports, [3]);
});

test("keys: a Windows console's keys never arrive as letters (F1–F5 as \\x1b[[A–E, Backspace as \\x08)", () => {
  const decoder = new KeyDecoder();
  // libuv's Windows console reader (when the console has no VT input) sends the Linux console's F1–F5; their last
  // letter must not reach the pages as A, C or E (add a path, close a task, exclude a folder).
  assert.deepEqual(decoder.feed("\x1b[[A\x1b[[C\x1b[[E", 0), [{ name: "f1" }, { name: "f3" }, { name: "f5" }]);
  assert.deepEqual(decoder.feed("\x1b[[", 1), [], "split across reads: wait for the letter");
  assert.deepEqual(decoder.feed("B", 2), [{ name: "f2" }]);
  assert.deepEqual(decoder.feed("\x1b[[Z", 3), [{ name: "unknown" }]);
  assert.deepEqual(decoder.feed("\x08\x1b[1~\x1b[4~\x1b[3~", 4), [
    { name: "backspace" },
    { name: "home" },
    { name: "end" },
    { name: "delete" },
  ]);
});

test("screen: rows are encoded to exact width and only changed rows are written, inside a synchronized update", () => {
  const paint = { ambiguous: 1 as const, colour: true };
  const row = encodeRow([{ text: "ok ", style: { fg: "green" } }, { text: "中文中文中文" }], 8, paint);
  assert.equal(row, "\x1b[32mok \x1b[0m中文 ");
  const a = [encodeRow([{ text: "one" }], 5, paint), encodeRow([{ text: "two" }], 5, paint)];
  const b = [a[0] ?? "", encodeRow([{ text: "TWO" }], 5, paint)];
  const bytes = flush(b, a);
  assert.equal(bytes, "\x1b[?2026h\x1b[2;1HTWO\x1b[0m\x1b[K\x1b[?2026l");
  assert.equal(flush(b, b), "");
  assert.ok(flush(b, null).startsWith("\x1b[?2026h\x1b[0m\x1b[2J"));
  assert.equal(encodeRow([{ text: "x", style: { fg: "red" } }], 2, { ...paint, colour: false }), "x ");
});

test("hint bar: packed by priority, never wider than the terminal, in both languages", () => {
  const hints = Object.entries(TABLES.en)
    .slice(0, 14)
    .map(([key, label], index) => ({ key: key.slice(0, 2), label, prio: index % 5 }));
  for (const width of [40, 57, 72, 120]) {
    const row = hintBar(hints, width, 1, "more");
    assert.equal(displayWidth(row.map((span) => span.text).join(""), 1), width);
  }
  const zh = hintBar(
    [
      { key: "x", label: "隐藏", prio: 9 },
      { key: "E", label: "排除目录", prio: 1 },
    ],
    12,
    1,
    "更多",
  );
  assert.equal(displayWidth(zh.map((span) => span.text).join(""), 1), 12);
  assert.match(zh.map((span) => span.text).join(""), /\? 更多/u);
  assert.deepEqual(Object.keys(TABLES.en).sort(), Object.keys(TABLES["zh-CN"]).sort());
});

test("terminal: enter sets the modes, restore is idempotent and undoes them, Ctrl+Z restores before stopping", () => {
  const vt = new VirtualTerminal(40, 12);
  const term = new Terminal(vt, { setTimeout, clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout) }, () =>
    Date.now(),
  );
  term.enter({ input() {}, resize() {}, resume() {}, exit() {} });
  assert.ok(vt.written.startsWith(ENTER));
  assert.equal(vt.altScreen && vt.rawMode && !vt.cursorVisible && !vt.autowrap && vt.paste, true);
  term.suspend();
  assert.equal(vt.suspended, 1);
  assert.equal(vt.altScreen, false);
  vt.signal("SIGCONT");
  assert.equal(vt.altScreen, true, "entered again on SIGCONT");
  term.close();
  term.close();
  term.restore();
  assert.equal(vt.written.split(LEAVE).length - 1, 2, "LEAVE once per entry, never twice for one");
  assertRestored(vt);
});

// Windows has no SIGTSTP: process.kill(pid, "SIGTSTP") throws ERR_UNKNOWN_SIGNAL there, so Ctrl+Z must not leave the
// session on the main screen in cooked mode waiting for a SIGCONT that never comes.
test("terminal: Ctrl+Z where the process cannot stop itself enters again at once and asks for a full redraw", () => {
  const vt = new VirtualTerminal(40, 12);
  vt.suspend = () => {
    vt.suspended++;
    throw Object.assign(new TypeError("Unknown signal: SIGTSTP"), { code: "ERR_UNKNOWN_SIGNAL" });
  };
  const term = new Terminal(vt, { setTimeout, clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout) }, () =>
    Date.now(),
  );
  let resumed = 0;
  term.enter({ input() {}, resize() {}, resume: () => resumed++, exit() {} });
  const before = vt.written.length;
  term.suspend();
  assert.equal(vt.suspended, 1, "the stop was tried");
  assert.equal(vt.written.slice(before), LEAVE + ENTER, "left, then entered again at once");
  assert.equal(
    vt.altScreen && vt.rawMode && !vt.cursorVisible && vt.paste,
    true,
    "back in raw mode on the alternate screen",
  );
  assert.equal(term.active, true);
  assert.equal(resumed, 1, "the app is asked to redraw the whole screen");
  vt.signal("SIGCONT");
  assert.equal(resumed, 1, "a stray SIGCONT while entered changes nothing");
  term.close();
  assertRestored(vt);
});

test("the confirmation bar shows exactly the argv it runs, with the toggle and the chosen tier", () => {
  const confirm = {
    title: "x",
    runner: "cli" as const,
    argv: ["exclude", "add", "/tmp/my notes"],
    toggle: { label: "hide", flag: "--hide-ingested", on: true },
    yOnly: false,
    page: "library" as const,
    doneText: "x",
  };
  assert.deepEqual(confirmArgv(confirm), ["exclude", "add", "/tmp/my notes", "--hide-ingested"]);
  assert.equal(App.commandLine(confirm), "agent-whisker exclude add '/tmp/my notes' --hide-ingested");
  assert.equal(shellQuote(["a'b", "c"]), `'a'\\''b' c`);
  assert.deepEqual(taskstateArgv("close", "T1"), ["close", "T1"]);
  assert.equal(
    documentParentDir({ scope: "user", source: "Notes/private/a.md" }, "C:\\Users\\sam", null),
    "C:\\Users\\sam\\Notes\\private",
  );
  assert.equal(documentParentDir({ scope: "user", source: "top.md" }, "C:\\Users\\sam", null), null);
  assert.equal(documentParentDir({ scope: "user", source: "C:\\top.md" }, "C:\\Users\\sam", null), null);
  // A Windows home in another case is still the home: E on a file right under it offers no folder to exclude.
  assert.equal(documentParentDir({ scope: "user", source: "c:\\users\\demo\\top.md" }, "C:\\Users\\demo", null), null);
  assert.equal(
    documentParentDir({ scope: "user", source: "c:\\users\\demo\\top.md" }, "C:\\Users\\demo\\", null),
    null,
  );
  assert.equal(
    documentParentDir({ scope: "user", source: "c:\\users\\demo\\Notes\\a.md" }, "C:\\Users\\demo", null),
    "c:\\users\\demo\\Notes",
  );
  assert.equal(
    documentParentDir({ scope: "user", source: "C:\\Users\\demo2\\a.md" }, "C:\\Users\\demo", null),
    "C:\\Users\\demo2",
    "a sibling whose name begins with the home's is not the home",
  );
  // A POSIX home keeps its case: /home/Demo is another folder than /home/demo.
  assert.equal(documentParentDir({ scope: "user", source: "/home/Demo/a.md" }, "/home/demo", null), "/home/Demo");
  assert.equal(documentParentDir({ scope: "user", source: "/home/demo/a.md" }, "/home/demo", null), null);
  assert.equal(
    tilde({ homeDir: "C:\\Users\\sam" } as Parameters<typeof tilde>[0], "C:\\Users\\sam\\Notes\\private"),
    "~/Notes/private",
  );
});

/** An App with no store behind it (every call fails), for a page drawn from a model a test sets itself. */
function bareApp(
  homeDir: string,
  page: "tasks" | "library" | "doctor",
  env: Record<string, string> = {},
  cols = 57,
): App {
  return new App({
    runner: {
      cli: async () => ({ ok: false, code: "Unused", message: "", exit: 1 }),
      taskstate: async () => ({ ok: false, code: "Unused", message: "", exit: 1 }),
    },
    env: { LANG: "en_US.UTF-8", ...env },
    homeDir,
    cols,
    rows: 24,
    ambiguous: 1,
    page,
    timers: { setTimeout: () => null, clearTimeout: () => {} },
    now: () => 0,
  });
}

test("the models page names the embedding endpoint beside the rerank and extraction ones, in both languages, and never a key", () => {
  const embed = {
    AGENT_WHISKER_EMBED_URL: "http://user:made-up-secret@127.0.0.1:18400/v1/embeddings?key=made-up-secret",
    AGENT_WHISKER_EMBED_MODEL: "granite-embedding-97m-multilingual-r2",
  };
  const lines = (app: App) => doctorRows(app.model, 100, 20).map((row) => row.map((cell) => cell.text).join(""));
  for (const [lang, label, notSet] of [
    ["en_US.UTF-8", "Embed (semantic)", "not configured"],
    ["zh_CN.UTF-8", "Embed（语义）", "未配置"],
  ] as const) {
    const on = lines(bareApp("/home/demo", "doctor", { ...embed, LANG: lang }, 100)).join("\n");
    assert.match(on, new RegExp(`${label.replace(/[()（）]/g, "\\$&")}: .*127\\.0\\.0\\.1:18400`), lang);
    assert.doesNotMatch(on, /made-up-secret|embeddings/, "the endpoint's host only");
    const off = lines(bareApp("/home/demo", "doctor", { LANG: lang }, 100)).join("\n");
    assert.match(off, new RegExp(`${label.replace(/[()（）]/g, "\\$&")}: .*${notSet}`), lang);
    const half = lines(
      bareApp("/home/demo", "doctor", { AGENT_WHISKER_EMBED_URL: embed.AGENT_WHISKER_EMBED_URL, LANG: lang }, 100),
    );
    assert.match(half.join("\n"), new RegExp(`${label.replace(/[()（）]/g, "\\$&")}: .*${notSet}`), lang);
    const refused = lines(
      bareApp(
        "/home/demo",
        "doctor",
        { ...embed, AGENT_WHISKER_EMBED_URL: "ftp://127.0.0.1:18400/v1/embeddings", LANG: lang },
        100,
      ),
    );
    assert.match(refused.join("\n"), new RegExp(`${label.replace(/[()（）]/g, "\\$&")}: .*${notSet}`), lang);
  }
});

test("tasks pages name a changed target by its file name and drill-down paths by ~, for / and \\ paths alike", () => {
  const app = bareApp("C:\\Users\\demo", "tasks");
  const run = (id: string, targets: string[]) => ({
    id,
    exit: 0,
    expectFail: false,
    ok: true,
    command: "node --test",
    commit: null,
    dirty: false,
    at: null,
    session: null,
    agent: null,
    log: null,
    targets,
  });
  const windows = ["C:\\Users\\demo\\work\\api\\auth.ts", "C:\\Users\\demo\\work\\api\\"];
  const posix = ["/home/demo/work/api/session.ts"];
  const expectation = (id: string, changed: string[]) => ({
    id,
    core: false,
    text: "x",
    runs: [run("R1", changed)],
    passing: ["R1"],
    usable: [],
    seenRed: [],
    changed: { R1: changed },
    failed: {},
    reasons: [],
    canBeMet: true,
    conclusion: null,
  });
  app.model.tasks.layer = "expectation";
  app.model.tasks.detail = {
    task: { id: "T1", goal: "g", state: "open", at: null, last: null, cwd: null, sessions: [] },
    expectations: [expectation("E1", windows), expectation("E2", posix)],
    claims: [],
    gaps: [],
  };
  const text = (rows: ReturnType<typeof taskDetailRows>) => rows.map((r) => r.map((s) => s.text).join("")).join("\n");
  const detail = text(taskDetailRows(app.model, 57, 24, true));
  assert.match(detail, /└ target changed since: auth\.ts, api\n/u);
  assert.match(detail, /└ target changed since: session\.ts$/mu);
  assert.doesNotMatch(detail, /C:\\|Users/u, "no full Windows path in the table");
  const drill = text(expectationRows(app.model, 57));
  assert.match(drill, /target changed since: ~\/work\/api\/auth\.ts,\s+~\/work\/api\/\n/u);
  assert.doesNotMatch(drill, /C:\\Users\\demo/u, "drill-down paths under home are shown with ~");
  app.model.tasks.detailSel = 1;
  assert.match(text(expectationRows(app.model, 57)), /target changed since: \/home\/demo\/work\/api\/session\.ts/u);

  for (const [home, path] of [
    [String.raw`\\files\profiles\demo`, String.raw`\\files\profiles\demo\work\api\auth.ts`],
    ["/Users/demo", "/Users/demo/work/api/auth.ts"],
    ["/home/demo", "/home/demo/work/api/auth.ts"],
  ] as const) {
    const other = bareApp(home, "tasks");
    other.model.tasks.detail = { ...app.model.tasks.detail, expectations: [expectation("E1", [path])] };
    assert.match(text(taskDetailRows(other.model, 57, 24, true)), /└ target changed since: auth\.ts$/mu);
    assert.match(text(expectationRows(other.model, 57)), /target changed since: ~\/work\/api\/auth\.ts/u);
  }
});

test("adding paths labels both tiers, offers OCR only where useful, and shows every change before writing", () => {
  const app = bareApp("/home/test", "library", { LANG: "zh_CN.UTF-8" }, 40);
  const screen = () =>
    app
      .view()
      .map((row) => row.map((s) => s.text).join(""))
      .join("\n");
  const open = (name: string) => {
    app.key({ name: "A" });
    assert.match(screen(), /文件或目录/);
    app.key({ name: "paste", paste: name });
    app.key({ name: "enter" });
    const confirm = app.model.confirm;
    assert.ok(confirm);
    return confirm;
  };
  const pdf = open("'~/收据 1.PDF'");
  assert.match(screen(), /p 仅本机.*o 允许云端/u);
  assert.match(screen(), /OCR.*空格/u);
  assert.doesNotMatch(screen(), /↵ 确认/);
  app.key({ name: "enter" });
  assert.equal(app.model.confirm, pdf);
  app.key({ name: "p" });
  app.key({ name: "space" });
  app.key({ name: "enter" });
  assert.equal(app.model.confirm, pdf, "a new frame must show the new flags");
  assert.deepEqual(confirmArgv(pdf), ["ingest", "/home/test/收据 1.PDF", "--ocr", "--tier", "personal"]);
  assert.match(screen(), /↵ 确认/);
  app.key({ name: "escape" });
  const file = open("-新表.xlsx");
  assert.equal(file.toggle, undefined);
  assert.deepEqual(confirmArgv(file), ["ingest", "./-新表.xlsx"]);
  app.key({ name: "escape" });
  open("report.PNG");
  assert.match(screen(), /OCR/);
  assert.equal(app.model.confirm?.toggle, undefined);
  app.key({ name: "escape" });
  app.key({ name: "A" });
  app.key({ name: "paste", paste: "cancel" });
  app.key({ name: "escape" });
  assert.equal(app.model.prompt, null);
  app.dispose();
});

test("Windows paths as they are pasted and spelled: Explorer's quotes are dropped, ~ ignores the case of home", () => {
  const app = bareApp("C:\\Users\\demo", "library");
  // Explorer's "Copy as path" and a path dropped on Windows Terminal arrive in double quotes.
  app.key({ name: "A" });
  app.key({ name: "paste", paste: '  "C:\\Users\\demo\\My Notes"  ' });
  app.key({ name: "enter" });
  assert.deepEqual(app.model.confirm?.argv, ["ingest", "C:\\Users\\demo\\My Notes"]);
  // A Windows path names the same folder whatever its case; a POSIX one does not.
  const home = (homeDir: string) => ({ homeDir }) as Parameters<typeof tilde>[0];
  assert.equal(tilde(home("C:\\Users\\demo"), "c:\\users\\DEMO\\work\\api"), "~/work/api");
  assert.equal(tilde(home("C:\\Users\\demo"), "c:\\users\\demo"), "~");
  assert.equal(tilde(home("C:\\Users\\demo"), "C:\\Users\\demo2\\x"), "C:\\Users\\demo2\\x");
  assert.equal(tilde(home("/home/demo"), "/home/Demo/x"), "/home/Demo/x");
});

// ---------------------------------------------------------------------------
// C1: taskstate --json
// ---------------------------------------------------------------------------

test("C1: taskstate list, show, facts and where answer one line of JSON with schema 1, from factsFor", async (t) => {
  const f = await fixture(t, { store: false });
  const json = (args: string[]) => {
    const answer = taskstate(f.taskHome, f.work, [...args, "--json"], null);
    assert.equal(answer.status, 0, answer.stderr);
    assert.match(answer.stdout, /^[^\n]+\n$/u);
    const value = JSON.parse(answer.stdout) as { schema: number };
    assert.equal(value.schema, 1);
    return value as Record<string, unknown> & { schema: number };
  };
  const where = json(["where"]);
  assert.equal(where.home, f.taskHome);
  assert.equal(where.state, join(f.taskHome, "state.jsonl"));
  const list = json(["list"]) as unknown as {
    tasks: { id: string; state: string; sessions: string[]; expectations: unknown[] }[];
  };
  assert.deepEqual(
    list.tasks.map((task) => [task.id, task.state]),
    [
      ["T1", "open"],
      ["T2", "open"],
      ["T3", "parked"],
    ],
  );
  assert.deepEqual(list.tasks[0]?.sessions, [NATIVE]);
  const show = json(["show", "T1"]) as unknown as {
    expectations: {
      id: string;
      usable: string[];
      seenRed: string[];
      reasons: string[];
      canBeMet: boolean;
      changed: Record<string, string[]>;
      conclusion: { verdict: string; stale: boolean; selfReview: boolean } | null;
    }[];
    claims: { text: string }[];
    gaps: { text: string; check: string }[];
  };
  const [e1, e2, e3] = show.expectations;
  assert.deepEqual(e1?.reasons, ["core expectation with no failing run of the same command"], "no red baseline");
  assert.equal(e1?.canBeMet, false);
  assert.deepEqual(e2?.usable, [], "the target changed since R2");
  assert.deepEqual(Object.keys(e2?.changed ?? {}), ["R2"]);
  assert.equal(e2?.conclusion?.selfReview, true, "the same session ran R2 and wrote the conclusion");
  assert.equal(e3?.conclusion?.verdict, "met");
  assert.equal(e3?.conclusion?.stale, true, "R4 ran after the conclusion");
  assert.equal(show.gaps[0]?.check, "npm test -- concurrent");
  // A review in another session that runs the recorded command again and names both runs is not a self-review.
  assert.equal(taskstate(f.taskHome, f.work, ["run", "--for", "E3", "--", "true"], "review-session").status, 0);
  assert.equal(
    taskstate(f.taskHome, f.work, ["conclude", "E3", "met", "--basis", "R4,R5"], "review-session").status,
    0,
  );
  const reviewed = json(["show", "T1"]) as unknown as typeof show;
  assert.equal(reviewed.expectations[2]?.conclusion?.selfReview, false);
  assert.equal(reviewed.expectations[2]?.conclusion?.stale, false);
  const facts = json(["facts", "T1"]) as unknown as { task: string; expectations: { id: string; canBeMet: boolean }[] };
  assert.deepEqual(
    facts.expectations.map((e) => [e.id, e.canBeMet]),
    [
      ["E1", false],
      ["E2", false],
      ["E3", true],
    ],
  );
  // Without --json the text is unchanged: show's view and facts' lines.
  const text = taskstate(f.taskHome, f.work, ["show", "T1"], null);
  assert.match(text.stdout, /^Task T1: "修复登录超时 fix login timeout"\n/u);
  assert.doesNotMatch(text.stdout, /"schema"/u);
  assert.match(taskstate(f.taskHome, f.work, ["facts", "T1"], null).stdout, /^facts for T1, computed from the state/u);
  assert.equal(taskstate(f.taskHome, f.work, ["where"], null).stdout, `${f.taskHome}\n`);
  assert.match(
    taskstate(f.taskHome, f.work, ["list"], null).stdout,
    /^T1 {2}open {2}"修复登录超时 fix login timeout"\nT2/u,
  );
  assert.equal(
    taskstate(f.taskHome, f.work, ["log", "T1", "--json"], null).status,
    1,
    "log keeps its JSONL and takes no --json",
  );
});

// ---------------------------------------------------------------------------
// C2–C5
// ---------------------------------------------------------------------------

test("C2–C4: exclude add hides what was ingested below, catalog --removed lists it, search counts it as avoided", async (t) => {
  const f = await fixture(t, { tasks: false });
  const h = f.host();
  const before = jsonOf(await cli(h, ["catalog", "--json"], { keyStore })) as { total: number };
  assert.equal(before.total, 3);
  const add = await cli(
    h,
    ["exclude", "add", join(f.homeDir, "notes", "research", "private"), "--hide-ingested", "--json"],
    { keyStore },
  );
  assertExit(add, 0, "exclude add");
  const added = jsonOf(add) as { created: boolean; hidden: number; marker: string };
  assert.equal(added.created, true);
  assert.equal(added.hidden, 1);
  assert.equal(readFileSync(added.marker, "utf8"), "", "the marker is an empty file");
  const again = jsonOf(
    await cli(h, ["exclude", "add", join(f.homeDir, "notes", "research", "private"), "--json"], { keyStore }),
  ) as { created: boolean };
  assert.equal(again.created, false, "an existing marker is kept");
  // Hide one more on its own, outside any marked directory.
  const visible = jsonOf(await cli(h, ["catalog", "--json"], { keyStore })) as {
    documents: { docId: string; title: string }[];
  };
  const api = visible.documents.find((doc) => doc.title === "API cheat");
  assertExit(
    await cli(h, ["document", "remove", api?.docId ?? "", "--scope", "user"], { keyStore }),
    0,
    "document remove",
  );
  const removed = jsonOf(await cli(h, ["catalog", "--removed", "--json"], { keyStore })) as {
    documents: { title: string; excluded: boolean }[];
  };
  assert.deepEqual(removed.documents.map((doc) => [doc.title, doc.excluded]).sort(), [
    ["API cheat", false],
    ["Old minutes", true],
  ]);
  assert.match((await cli(h, ["catalog", "--removed"], { keyStore })).stdout, /Old minutes/u);
  const search = jsonOf(await cli(h, ["search", "login", "timeout", "--no-rerank", "--json"], { keyStore })) as {
    avoided: { removed: number; excluded: number };
    hits: { title: string }[];
  };
  assert.deepEqual(search.avoided, { removed: 1, excluded: 1 });
  assert.ok(search.hits.every((hit) => hit.title === "Login draft v3"));
  const text = await cli(h, ["search", "login", "--no-rerank"], { keyStore });
  assert.doesNotMatch(text.stdout, /avoided/u, "text output is unchanged");
  // remove: deletes only the empty marker; refuses anything else.
  const marker = join(f.homeDir, "notes", ".agent-whisker-exclude");
  writeFileSync(marker, "kept on purpose");
  const notEmpty = await cli(h, ["exclude", "remove", join(f.homeDir, "notes")], { keyStore });
  assertExit(notEmpty, 1, "remove a marker with content");
  assert.match(notEmpty.stderr, /^error: NotEmpty: /u);
  assert.equal(readFileSync(marker, "utf8"), "kept on purpose");
  mkdirSync(join(f.homeDir, "papers", ".agent-whisker-exclude"));
  const directory = await cli(h, ["exclude", "remove", join(f.homeDir, "papers")], { keyStore });
  assert.match(directory.stderr, /^error: NotAMarker: /u);
  assert.ok(existsSync(join(f.homeDir, "papers", ".agent-whisker-exclude")));
  const gone = jsonOf(
    await cli(h, ["exclude", "remove", join(f.homeDir, "notes", "research", "private"), "--json"], { keyStore }),
  ) as { removed: boolean };
  assert.equal(gone.removed, true);
  assert.equal(existsSync(added.marker), false);
  const none = jsonOf(
    await cli(h, ["exclude", "remove", join(f.homeDir, "notes", "research", "private"), "--json"], { keyStore }),
  ) as { removed: boolean };
  assert.equal(none.removed, false);
  assertExit(
    await cli(h, ["exclude", "remove", f.homeDir, "--hide-ingested"], { keyStore }),
    2,
    "--hide-ingested goes with add",
  );
  assert.match((await cli(h, ["exclude", "add", join(f.root, "missing")], { keyStore })).stderr, /^error: NotFound: /u);
});

test("C5: storeStamp changes when the store is written and opens nothing; Host.tty is lazy and has no getters", async (t) => {
  const f = await fixture(t, { tasks: false });
  const home = join(f.homeDir, ".agent-whisker");
  const first = storeStamp(home);
  assert.equal(storeStamp(home), first);
  assert.match(first, /^(?:-|\d+:[\d.]+)(?:\|(?:-|\d+:[\d.]+)){4}$/u);
  writeFileSync(join(dirAt(f.homeDir, "more"), "new.md"), "# New\n\nnew text\n");
  assertExit(await cli(f.host(), ["ingest", join(f.homeDir, "more")], { keyStore }), 0, "ingest");
  assert.notEqual(storeStamp(home), first);
  assert.equal(storeStamp(join(f.root, "nothing-here")), "-|-|-|-|-");
  const tty = systemHost().tty;
  assert.ok(tty !== undefined);
  for (const [name, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(tty))) {
    assert.equal(descriptor.get, undefined, `${name} is a plain function, so copying a Host calls nothing`);
    assert.equal(typeof descriptor.value, "function");
  }
});

// ---------------------------------------------------------------------------
// The interface, end to end
// ---------------------------------------------------------------------------

tuiTest("tui refuses without an interactive terminal and writes nothing to stdout", async (t) => {
  const f = await fixture(t, { store: false, tasks: false });
  for (const [what, host] of [
    ["no tty", f.host()],
    ["TERM=dumb", { ...f.host({ TERM: "dumb" }), tty: new VirtualTerminal(80, 24) }],
    ["not a TTY", { ...f.host(), tty: Object.assign(new VirtualTerminal(80, 24), { isTTY: () => false }) }],
  ] as const) {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(
      ["tui"],
      { ...host, out: (s) => void out.push(s), err: (s) => void err.push(s) },
      { keyStore },
    );
    assert.equal(code, 1, what);
    assert.equal(out.join(""), "", what);
    assert.match(err.join(""), /^error: NotATerminal: tui needs an interactive terminal/u, what);
  }
  assertExit(await cli(f.host(), ["tui", "--page", "nope"], { keyStore }), 2, "an unknown page");
});

tuiTest(
  "tui at 57×24: the three columns, stale and self-review marks, a close only y confirms, the audit on exit",
  async (t) => {
    const f = await fixture(t);
    const vt = new VirtualTerminal(57, 24);
    const { host, done } = startTui(t, f, vt);
    await vt.settle();
    assert.match(vt.screen(), /\[1Tasks\]/u);
    assert.match(vt.screen(), /T1 {2}修复登录超时/u);
    assert.match(vt.screen(), /── parked ──\n T3/u);
    // T1 is the second open task (latest first): move to it and open it.
    await press(vt, "j", "\r");
    const detail = vt.screen();
    assert.match(detail, /baseline +evidence +conclusion/u);
    assert.match(detail, /E1 CORE +◇ no red base/u);
    assert.match(detail, /E2 +— +⊘ R2 void +◇ not verified/u);
    assert.match(detail, /└ target changed since: auth\.ts/u);
    assert.match(detail, /E3 +— +◆ R4 passed +◆ met → conclu/u);
    assert.match(
      detail,
      /│ G1 concurrent login \?\]52;c;ZXZpbA==\? not covered/u,
      "a gap's control characters are drawn as ?",
    );
    assert.match(detail, /proposed check \(text only, never run\)/u);
    // Drill into E2: the run, the dirty-free note, the claim as the agent's words.
    await press(vt, "j", "\r");
    assert.match(vt.screen(), /T1 › E2/u);
    assert.match(vt.screen(), /claims · the agent's own words, not evidence/u);
    await press(vt, "\x1b");
    // C: Enter does nothing, y closes.
    await press(vt, "C");
    assert.match(vt.screen(), /\$ taskstate close T1\n y confirm \(Enter does nothing\)/u);
    await press(vt, "\r");
    assert.match(vt.screen(), /\$ taskstate close T1/u, "Enter left the bar open");
    await press(vt, "y");
    assert.match(vt.screen(), /done: close T1/u);
    assert.match(taskstate(f.taskHome, f.work, ["list"], null).stdout, /T1 {2}closed/u);
    assertClean(vt);
    await assertRedrawSame(vt);
    await press(vt, "\x1b", "q");
    assert.equal(await done, 0);
    assertRestored(vt);
    assert.match(host.stderr.join(""), /ran these writes:\n {2}ok {5}\$ taskstate close T1\n$/u);
    assert.equal(host.stdout.join(""), "", "nothing reaches stdout but the terminal");
  },
);

tuiTest("tui library: the boundary flow, x shows the exact command, n runs nothing, y hides, u undoes", async (t) => {
  const f = await fixture(t, { tasks: false });
  const vt = new VirtualTerminal(57, 24);
  const { host, done } = startTui(t, f, vt, {}, ["--page", "library"]);
  await vt.settle();
  const screen = vt.screen();
  assert.match(screen, /3 visible · 0 hidden/u);
  assert.match(screen, /local 2 · cloud OK 1/u);
  assert.doesNotMatch(screen, /MCP gate|machine boundary/u);
  assert.doesNotMatch(screen, /notes\/research\s*$/mu, "no folder tree");
  await press(vt, "x");
  const bar = vt.screen().split("\n");
  const from = bar.findIndex((row) => row.startsWith(" $ "));
  const to = bar.findIndex((row) => /confirm/u.test(row));
  const command = bar
    .slice(from, to)
    .map((row) => row.trim())
    .join(" ");
  assert.match(command, /^\$ agent-whisker document remove d[op]_\S+ --scope user$/u);
  await press(vt, "n");
  assert.equal(
    (jsonOf(await cli(f.host(), ["catalog", "--removed", "--json"], { keyStore })) as { total: number }).total,
    0,
    "n ran nothing",
  );
  await press(vt, "x", "y");
  assert.match(vt.screen(), /1 hidden/u);
  await press(vt, "u");
  assert.match(vt.screen(), /0 hidden/u);
  assertClean(vt, 0.01);
  await press(vt, "q");
  assert.equal(await done, 0);
  const audit = host.stderr.join("");
  const ran = /ok {5}\$ (agent-whisker document remove \S+ --scope user)/u.exec(audit)?.[1];
  assert.equal(`$ ${ran}`, command, "what the bar showed is what ran");
  assert.match(audit, /ok {5}\$ agent-whisker document restore /u);
  assertRestored(vt);
});

tuiTest("a partial folder import shows successful files and records the failure", async (t) => {
  const f = await fixture(t, { tasks: false });
  const dir = dirAt(f.work, "mix");
  writeFileSync(join(dir, "good.md"), "# Inventory\n\nA test.\n");
  writeFileSync(join(dir, "scan.png"), "needs OCR");
  const vt = new VirtualTerminal(76, 22);
  const { host, done } = startTui(t, f, vt, { AGENT_WHISKER_TUI_AMBIGUOUS: "narrow" }, ["--page", "library"]);
  await vt.settle();
  await press(vt, "A", "mix", "\r", "p", " ");
  assert.match(vt.screen(), /ingest mix --ocr --tier personal/u);
  await press(vt, "\r");
  assert.match(vt.screen(), /1 failed · 1 saved/u);
  assert.match(vt.screen(), /4 visible/u);
  await press(vt, "q");
  assert.equal(await done, 0);
  assert.match(host.stderr.join(""), /failed \$ agent-whisker ingest mix --ocr --tier personal/u);
});

tuiTest("tui resize round trip 120×36 ↔ 57×24 keeps every frame clean and the selection visible", async (t) => {
  const f = await fixture(t);
  const vt = new VirtualTerminal(120, 36);
  const { done } = startTui(t, f, vt);
  await vt.settle();
  assert.match(vt.screen(), /┬/u, "wide: two panes");
  await press(vt, "j");
  assert.match(vt.screen(), /▸T1 /u);
  for (const [cols, rows] of [
    [57, 24],
    [80, 20],
    [57, 24],
    [120, 36],
    [44, 13],
    [120, 36],
  ] as const)
    vt.resize(cols, rows);
  await vt.settle();
  assert.match(vt.screen(), /▸T1 /u, "the selection survived");
  await assertRedrawSame(vt);
  vt.resize(57, 24);
  await vt.settle();
  assert.match(vt.screen(), /▸T1 /u);
  await assertRedrawSame(vt);
  vt.resize(30, 10);
  await vt.settle();
  assert.match(vt.screen(), /terminal too small/u);
  vt.resize(57, 24);
  await vt.settle();
  for (const key of ["2", "3", "\r", "\x1b", "4", "5", "1"]) await press(vt, key);
  assertClean(vt);
  await press(vt, "q");
  assert.equal(await done, 0);
  assertRestored(vt);
});

tuiTest("tui holds no store lock while idle: index repair succeeds with the interface open", async (t) => {
  const f = await fixture(t, { tasks: false });
  const vt = new VirtualTerminal(57, 24);
  const { done } = startTui(t, f, vt, {}, ["--page", "library"]);
  await vt.settle();
  const repair = await cli(f.host(), ["index", "repair"], { keyStore });
  assertExit(repair, 0, "index repair beside an idle interface");
  await press(vt, "r");
  assert.match(vt.screen(), /3 visible/u, "it reads again after the repair");
  await press(vt, "q");
  assert.equal(await done, 0);
});

tuiTest("tui sessions: untrusted text cannot inject escapes, and a session links to its task both ways", async (t) => {
  const f = await fixture(t);
  const vt = new VirtualTerminal(57, 24);
  const { done } = startTui(t, f, vt, {}, ["--page", "sessions"]);
  await vt.settle();
  const list = vt.screen();
  assert.match(list, /why no 401 \?\]52;c;ZXZpbA==\?/u, "OSC 52 drawn as text");
  assert.match(list, /↔T\d/u);
  await press(vt, "\r");
  assert.match(vt.screen(), /\[0\] user/u);
  assert.match(vt.screen(), /\?\[2J timeout/u);
  await press(vt, "t");
  assert.match(vt.screen(), /\[1Tasks\]/u);
  assert.match(vt.screen(), /T\d {2}/u);
  assertClean(vt);
  await press(vt, "\x1b", "q");
  assert.equal(await done, 0);
});

tuiTest(
  "tui in Chinese and English at 57 columns: every page fits, with a wide ambiguous width measured",
  async (t) => {
    const f = await fixture(t);
    for (const [lang, ambiguous] of [
      ["zh-CN", 2],
      ["en", 1],
    ] as const) {
      const vt = new VirtualTerminal(57, 24, ambiguous);
      const { done } = startTui(t, f, vt, { AGENT_WHISKER_LANG: lang });
      await vt.settle();
      assert.match(vt.screen(), lang === "zh-CN" ? /\[1任务\]/u : /\[1Tasks\]/u);
      for (const key of ["\r", "2", "\u001b[C", "3", "4", "5", "\x0b", "?"]) await press(vt, key);
      await press(vt, "\x1b", "\x1b");
      assertClean(vt);
      await press(vt, "1", "\x1b", "q");
      assert.equal(await done, 0, lang);
      assertRestored(vt);
    }
  },
);

tuiTest("tui accepts a search at launch, switches sources with Tab and clears with Ctrl+U", async (t) => {
  const f = await fixture(t, { tasks: false });
  const vt = new VirtualTerminal(57, 18);
  const { done } = startTui(t, f, vt, {}, ["login", "timeout"]);
  await vt.waitFor(/Login draft v3/u);
  assert.match(vt.screen(), /login timeout/u);
  await press(vt, "\t");
  await vt.waitFor(/Library · local/u);
  assert.match(vt.screen(), /login timeout/u);
  await press(vt, "\x15");
  assert.match(vt.screen(), /Type keywords/u);
  assert.doesNotMatch(vt.screen(), /Login draft v3/u);
  await press(vt, "\x1b", "q");
  assert.equal(await done, 0);
});
tuiTest("one input finds documents and sessions, opens the matching entry and keeps the search", async (t) => {
  const f = await fixture(t, { tasks: false });
  const vt = new VirtualTerminal(72, 18);
  const { done } = startTui(t, f, vt);
  await vt.settle();
  assert.match(vt.screen(), /\/ search/u);
  assert.doesNotMatch(vt.screen(), /H hand off|C close/u);
  await press(vt, "/");
  vt.type("401");
  await vt.waitFor(/Login draft v3/u);
  await vt.waitFor(/claude/u);
  await press(vt, "\x1b[B", "\r");
  await vt.waitFor(/\[0\] user/u);
  assert.match(vt.screen(), /the timeout branch goes to retry/u);
  assertClean(vt);
  await press(vt, "\x1b", "\x1b", "3", "/");
  assert.match(vt.screen(), /Sessions ·/u);
  assert.doesNotMatch(vt.screen(), /Library \+ Sessions/u);
  vt.type("retry\r");
  await vt.waitFor(/\[1\] assistant/u);
  await press(vt, "\x1b", "\x1b", "q");
  assert.equal(await done, 0);
});

tuiTest("tui search reads the selected chunk and returns to its results with Esc", async (t) => {
  const f = await fixture(t, { tasks: false });
  const h = f.host();
  assertExit(
    await cli(h, ["exclude", "add", join(f.homeDir, "notes", "research", "private"), "--hide-ingested"], { keyStore }),
    0,
    "exclude",
  );
  const vt = new VirtualTerminal(100, 30);
  const { done } = startTui(t, f, vt, { AGENT_WHISKER_TUI_AMBIGUOUS: "narrow" });
  await vt.settle();
  await press(vt, "\x0b");
  vt.type("login");
  await vt.waitFor(/Login draft v3/u);
  assert.match(vt.screen(), /Library \+ Sessions/u);
  assert.match(vt.screen(), /Login draft v3/u);
  assert.match(vt.screen(), /0 hidden · 1 excluded/u);
  await press(vt, "\r");
  await vt.waitFor(/chunk 0/u);
  assert.match(vt.screen(), /After 30s the server returns 401/u);
  await press(vt, "\x1b");
  assert.match(vt.screen(), /login/u);
  assert.doesNotMatch(vt.screen(), /chunk 0/u);
  await press(vt, "\x1b", "q");
  assert.equal(await done, 0);
  assertClean(vt);
});

tuiTest("tui restores the terminal on SIGTERM, an uncaught error, a hang-up and Ctrl+Z", async (t) => {
  const f = await fixture(t, { tasks: false, store: false });
  const vt1 = new VirtualTerminal(57, 24);
  const one = startTui(t, f, vt1);
  await vt1.settle();
  vt1.signal("SIGTERM");
  assert.equal(await one.done, 143);
  assertRestored(vt1);

  const vt2 = new VirtualTerminal(57, 24);
  const two = startTui(t, f, vt2);
  await vt2.settle();
  vt2.fatal(new Error("boom \u001b[2J"));
  assert.equal(await two.done, 1);
  assertRestored(vt2);
  assert.match(two.host.stderr.join(""), /^error: Internal: boom \?\[2J\n/u);

  const vt3 = new VirtualTerminal(57, 24);
  const three = startTui(t, f, vt3);
  await vt3.settle();
  vt3.hungUp = true;
  vt3.type("3");
  assert.equal(await three.done, 1);
  assert.equal(vt3.rawMode, false, "raw mode off even though the terminal is gone");

  const vt4 = new VirtualTerminal(57, 24, 1);
  const four = startTui(t, f, vt4, { LANG: "C" });
  await vt4.settle();
  assert.doesNotMatch(vt4.screen(), /[◆◇◎●◯─│]/u, "ASCII symbols without UTF-8");
  vt4.type("\x1a");
  await vt4.settle();
  assert.equal(vt4.suspended, 1);
  assert.equal(vt4.altScreen, false);
  vt4.signal("SIGCONT");
  await vt4.settle();
  assert.equal(vt4.altScreen, true);
  assert.match(vt4.screen(), /\[1Tasks\]/u, "redrawn whole after the resume");
  vt4.type("\x03");
  assert.equal(await four.done, 0);
  assertRestored(vt4);
  assertClean(vt4);
});

test("the TUI's search overlay itself puts -- before a dash-prefixed query and shows the document it finds", {
  timeout: 60_000,
}, async (t) => {
  const root = tempRoot(t);
  const homeDir = join(root, "home");
  mkdirSync(homeDir, { recursive: true });
  const keyStore = memoryKeyStore();
  const host = fakeHost({
    homeDir,
    env: {
      AGENT_WHISKER_RERANK: "off",
      AGENT_WHISKER_TUI_AMBIGUOUS: "narrow",
      TERM: "xterm-256color",
      LANG: "en_US.UTF-8",
    },
  });
  assert.equal(await runCli(["init"], host, { keyStore }), 0, host.stderr.join(""));
  const note = join(homeDir, "dash.md");
  writeFileSync(note, "# Flagged lexicon\n\nThe -dashquery flag is a word here.\n");
  assert.equal(await runCli(["ingest", note, "--scope", "user"], host, { keyStore }), 0, host.stderr.join(""));

  // The real runner, wrapped to record the argv the interface hands it (before the runner adds --json and --cwd).
  const real = hostRunner(host, (argv, inner) => runCli(argv, inner, { keyStore }), "/nowhere/taskstate", homeDir);
  const calls: string[][] = [];
  const runner: Runner = {
    cli: (argv) => {
      calls.push([...argv]);
      return real.cli(argv);
    },
    taskstate: (argv, json) => real.taskstate(argv, json),
  };
  const vt = new VirtualTerminal(100, 30);
  const done = runTui({
    tty: vt,
    runner,
    env: host.env,
    homeDir,
    home: join(homeDir, ".agent-whisker"),
    page: "tasks",
    timers: {
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
      setInterval: (fn, ms) => setInterval(fn, ms),
      clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
    },
    now: () => Date.now(),
    err: () => {},
  });
  t.after(async () => {
    vt.hungUp = false;
    vt.type("\x03");
    await done;
  });
  await vt.settle();

  // Ctrl+K opens the search overlay; the title is nowhere on screen before the query is typed.
  vt.type("\x0b");
  await vt.settle();
  assert.match(vt.screen(), /Library \+ Sessions/u);
  assert.doesNotMatch(vt.screen(), /Flagged lexicon/u);
  vt.type("-dashquery");
  await vt.waitFor(/Flagged lexicon/u);

  const searched = calls.filter((argv) => argv.includes("-dashquery"));
  assert.deepEqual(searched, [
    ["search", "--limit", "10", "--group", "document", "--no-rerank", "--no-semantic", "--", "-dashquery"],
    ["sessions", "search", "--limit", "10", "--no-subagents", "--", "-dashquery"],
  ]);
  assert.match(vt.screen(), /Flagged lexicon/u);
  await press(vt, "\x1b");
  vt.type("q");
  assert.equal(await done, 0);
});

test("live typing stays local, ignores late hits, and only explicit Ctrl+R runs configured search", {
  timeout: 10000,
}, async (t) => {
  const slow = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const calls: string[][] = [];
  const runner: Runner = {
    async cli(argv) {
      calls.push([...argv]);
      const term = argv.at(-1);
      if (term === "slow" && argv[0] === "search") {
        started.resolve();
        await slow.promise;
      }
      const documents = Array.from({ length: 10 }, (_, i) => ({
        title: `${term} result ${i}`,
        source: "guide",
        excerpt: `${i} text`,
        ordinal: i,
        docId: "demo",
        version: "v1",
        tier: "open",
      }));
      return {
        ok: true,
        json: argv[0] === "sessions" ? { hits: [] } : argv[0] === "read" ? { text: "A safe body" } : { documents },
        text: "",
      };
    },
    async taskstate() {
      throw Error("no writes");
    },
  };
  const app = new App({
    runner,
    env: { LANG: "zh_CN.UTF-8", AGENT_WHISKER_RERANK_URL: "https://example.invalid/chat/completions" },
    homeDir: tempRoot(t),
    cols: 40,
    rows: 12,
    ambiguous: 2,
    page: "tasks",
    timers: { setTimeout: (fn) => setTimeout(fn, 0), clearTimeout: (timer) => clearTimeout(timer as NodeJS.Timeout) },
    now: () => 0,
  });
  t.after(() => {
    slow.resolve();
    app.dispose();
  });
  const screen = () =>
    app
      .view()
      .map((row) => row.map((span) => span.text).join(""))
      .join("\n");
  const key = (name: string, ctrl = false) => app.key({ name, ctrl });
  const pasted = (paste: string) => app.key({ name: "paste", paste });
  const settle = async () => {
    for (let i = 0; i < 200 && !app.idle; i++) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.ok(app.idle);
    await Promise.resolve();
  };
  key("/");
  pasted("slow");
  await started.promise;
  key("u", true);
  pasted("fresh");
  for (let i = 0; i < 200 && !app.model.search?.hits; i++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.match(screen(), /fresh result 0/);
  slow.resolve();
  await settle();
  assert.doesNotMatch(screen(), /slow result/);
  assert.equal(calls.filter((argv) => argv.at(-1) === "slow").length, 1, "obsolete searches skip the second source");
  const searches = () => calls.filter((argv) => argv[0] === "search");
  assert.ok(searches().every((argv) => argv.includes("--no-rerank") && argv.includes("--no-semantic")));
  for (let n = 0; n < 9; n++) key("down");
  assert.match(screen(), /fresh result 9/);
  key("enter");
  await settle();
  assert.match(screen(), /A safe body/);
  assert.deepEqual(calls.at(-1), ["read", "demo", "--version", "v1", "--chunk", "9", "--after", "1"]);
  key("escape");
  assert.match(screen(), /fresh result 9/);
  key("r", true);
  await settle();
  assert.equal(searches().at(-1)?.includes("--no-rerank"), false);
  assert.equal(searches().at(-1)?.includes("--no-semantic"), false);
  pasted("er");
  await settle();
  assert.match(screen(), /fresher result 0/);
  assert.ok(searches().at(-1)?.includes("--no-semantic"));
  key("tab");
  key("tab");
  await settle();
  assert.match(screen(), /会话 · 本地/);
  assert.doesNotMatch(screen(), /fresher result/);
  key("escape");
  key("?");
  for (let n = 0; n < 18; n++) key("down");
  assert.match(screen(), /\^C 退出/);
  key("escape");
  assert.doesNotMatch(screen(), /\^C 退出/);
});
