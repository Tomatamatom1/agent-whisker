// Tests the pi extension as pi runs it: every handler starts the `agent-whisker` launcher or the `taskstate` command
// found on the PATH it is given, and imports nothing of agent-whisker's packages.
// Each command is either this checkout's (a script in a temporary bin/ that runs packages/cli/src/main.ts or
// packages/claude-plugin/bin/taskstate, as the installed launchers do, against a made-up data directory and task
// state), or a stub script answering as a missing, slow, broken, older or foreign command would, and recording the
// stdin it was given. fakePi records registrations and notices; handlers are called directly, without starting pi.
// Every command gets HOME, AGENT_WHISKER_HOME, AGENT_WHISKER_TASK_HOME and a file key store under the system temporary
// directory, so nothing touches ~/.pi, the Keychain, Herdr settings, the real task state or the real store.
// The manifests test reads the files pi, npm and Herdr discover, which callable-code tests cannot catch.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { pathToFileURL } from "node:url";
import * as core from "../../packages/core/src/index.ts";
import type { PiContext, PiEvents, PiHandler, PiLike } from "../../packages/pi-extension/src/index.ts";
import { dirAt } from "../cli/cli-helpers.ts";
import { claudeSession, codexSession, grow, world as sessionWorld, sync } from "../cli/hook-helpers.ts";
import { exclusiveAvailable, newStore, tempDir } from "../core/store-helpers.ts";

/** Why the tests named with it are skipped on Windows. */
const PI_NOT_ON_WINDOWS =
  process.platform === "win32" &&
  "the pi extension starts install's launcher and taskstate through POSIX shells, and pi on Windows is not set up yet";

/** Event handler shape passed as PiLike.on's second argument. */
type Handler<E extends keyof PiEvents> = PiHandler<E>;
type Notice = { message: string; type?: "info" | "warning" | "error" };

const REPO = join(import.meta.dirname, "..", "..");
const MAIN = join(REPO, "packages", "cli", "src", "main.ts");
const TASKSTATE = join(REPO, "packages", "claude-plugin", "bin", "taskstate");

/** A made-up pi session id, in the form pi gives one. */
const SESSION = "0a0a0a0a-0000-4000-8000-0000000000aa";

/**
 * Fake pi: records registrations and notices; ctx.cwd is the session directory, not the process's, and
 * ctx.sessionManager gives the session's id. run() fires before_agent_start with the empty sections pi starts each
 * run from and returns them as the handlers left them; bash() fires tool_call on a tool (bash by default) and returns
 * what the handler resolved to and the command the tool would run. tools holds registered tools; wait(params) runs
 * agent_whisker_wait's execute as pi would, and sent() takes the messages given to sendMessage, with their options.
 */
function fakePi(cwd: string, session = SESSION) {
  const commands = new Map<string, Parameters<PiLike["registerCommand"]>[1]>();
  const events = new Map<keyof PiEvents, unknown>();
  const tools = new Map<string, Parameters<PiLike["registerTool"]>[0]>();
  const notices: Notice[] = [];
  const messages: { message: Parameters<PiLike["sendMessage"]>[0]; options: Parameters<PiLike["sendMessage"]>[1] }[] =
    [];
  const ctx: PiContext = {
    cwd,
    sessionManager: { getSessionId: () => session },
    ui: {
      notify(message, type) {
        notices.push({ message, ...(type === undefined ? {} : { type }) });
      },
    },
  };
  const pi: PiLike = {
    registerCommand(name, command) {
      assert.ok(!commands.has(name), "a command is registered once");
      commands.set(name, command);
    },
    on(event, handler) {
      assert.ok(!events.has(event), "an event is registered once");
      events.set(event, handler);
      return () => {
        events.delete(event);
      };
    },
    registerTool(tool) {
      assert.ok(!tools.has(tool.name), "a tool is registered once");
      tools.set(tool.name, tool);
    },
    sendMessage(message, options) {
      messages.push({ message, options });
    },
  };
  /** The registered handler; the map keeps the exact callback, so restoring its type is sound. */
  function handler<E extends keyof PiEvents>(event: E): Handler<E> {
    const found = events.get(event);
    assert.ok(typeof found === "function", `${event} is registered`);
    return found as Handler<E>;
  }
  return {
    pi,
    ctx,
    commands,
    events,
    async command() {
      const command = commands.get("agent-whisker");
      assert.ok(command, "/agent-whisker is registered by its name without the slash");
      await command.handler("", ctx);
    },
    start() {
      return handler("session_start")({ type: "session_start", reason: "startup" }, ctx);
    },
    async run() {
      const sections: Record<string, string> = {};
      await handler("before_agent_start")({ type: "before_agent_start", systemPromptOptions: { sections } }, ctx);
      return sections;
    },
    async bash(command: string, toolName = "bash") {
      const input: Record<string, unknown> = { command };
      const result = await handler("tool_call")({ type: "tool_call", toolName, input }, ctx);
      return { result, command: input.command };
    },
    settled() {
      return handler("agent_settled")({ type: "agent_settled" }, ctx);
    },
    shutdown() {
      return handler("session_shutdown")({ type: "session_shutdown", reason: "quit" }, ctx);
    },
    take() {
      return notices.splice(0);
    },
    tools,
    async wait(params: Record<string, unknown>) {
      const tool = tools.get("agent_whisker_wait");
      assert.ok(tool, "agent_whisker_wait is registered");
      const result = await tool.execute("call-1", params, undefined, undefined, ctx);
      return { text: result.content.map((part) => part.text).join(""), isError: result.isError === true };
    },
    sent() {
      return messages.splice(0);
    },
  };
}

/** Gets the factory from the sole public entry. */
async function factory() {
  const entry = await import("../../packages/pi-extension/src/index.ts");
  assert.equal(typeof entry.createExtension, "function", "the package entry exports createExtension");
  return entry.createExtension;
}

/**
 * A temporary world: base (real path), a data directory path that is not created, and env, the environment a
 * command starts with, whose PATH holds base/bin and whose task state lies in base/task. launcher(body) and
 * taskstate(body) write base/bin/agent-whisker and base/bin/taskstate as shell scripts with that body; cli() and
 * tasks() make them this checkout's. file(name) is a path in base, for what a stub records or prints.
 */
function world(t: TestContext) {
  const base = realpathSync(tempDir(t));
  const bin = join(base, "bin");
  mkdirSync(bin);
  const home = join(base, "data");
  const env: Record<string, string> = {
    PATH: `${bin}:/usr/bin:/bin`,
    HOME: base,
    TZ: "UTC",
    AGENT_WHISKER_HOME: home,
    AGENT_WHISKER_KEYSTORE: `file:${join(base, "keys")}`,
    AGENT_WHISKER_RERANK: "off",
    AGENT_WHISKER_TASK_STATE: "on",
    AGENT_WHISKER_TASK_HOME: join(base, "task"),
  };
  const script = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  };
  const launcher = (body: string) => script("agent-whisker", body);
  const taskstate = (body: string) => script("taskstate", body);
  const node = (file: string) => {
    assert.ok(!`${process.execPath}${file}`.includes("'"));
    return `exec '${process.execPath}' '${file}' "$@"`;
  };
  const cli = () => launcher(node(MAIN));
  const tasks = () => taskstate(node(TASKSTATE));
  const file = (name: string) => join(base, name);
  return { base, bin, home, env, launcher, taskstate, cli, tasks, file };
}

/** What createExtension is given in a world: the two commands by name on its PATH, and the bounds. */
function deps(w: { env: Record<string, string> }, limits = LIMITS) {
  return { launcher: "agent-whisker", taskstate: "taskstate", env: w.env, limits };
}

/** A hook's stdin as the stub recorded it in file, parsed. */
function stdinOf(file: string): unknown {
  return JSON.parse(readFileSync(file, "utf8"));
}

/** taskstate's answer to a session-start or prompt hook: the view as Claude Code's additionalContext. */
function viewAnswer(event: string, view: string): string {
  return `${JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: view } })}\n`;
}

/** Polls check every 20 ms until it holds, failing after ms. */
async function until(check: () => boolean, what: string, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Whether a process with this id exists (a zombie counts). */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const LIMITS = { check: 5_000, command: 10_000, hook: 5_000, wait: 30_000, stop: 5_000 };
const NOT_INITIALISED: Notice = {
  message: "agent-whisker: the data directory is not initialised; run: agent-whisker init (NotAStore)",
  type: "warning",
};
const MISSING: Notice = {
  message:
    "agent-whisker: the agent-whisker command is not on the PATH pi was started with; install agent-whisker, or add the directory of its launcher (~/.local/bin by default) to PATH",
  type: "warning",
};
const UNKNOWN: Notice = {
  message:
    "agent-whisker: the agent-whisker command answered in a form this extension does not know; update agent-whisker and this extension to the same release",
  type: "warning",
};
const failed = (code: string): Notice => ({ message: `agent-whisker: the check failed (${code})`, type: "error" });
const slow = (seconds: number): Notice => ({
  message: `agent-whisker: the agent-whisker command did not answer within ${seconds} seconds`,
  type: "warning",
});

test("the factory starts nothing, and the package imports nothing but Node's own modules", async (t) => {
  // Calling the factory only registers /agent-whisker, the tool agent_whisker_wait and session_start,
  // before_agent_start, tool_call, agent_settled, session_shutdown, in that order: no process, timer or file, since pi
  // may call it only to list extensions.
  const createExtension = await factory();
  const w = world(t);
  const marker = join(w.base, "started");
  w.launcher(`echo started > '${marker}'`);
  w.taskstate(`echo started > '${marker}'`);
  const fake = fakePi(w.base);
  const timer = () => assert.fail("the factory starts no timer");
  const timeout = t.mock.method(globalThis, "setTimeout", timer);
  const interval = t.mock.method(globalThis, "setInterval", timer);
  const immediate = t.mock.method(globalThis, "setImmediate", timer);
  const resourcesBefore = process.getActiveResourcesInfo().sort();
  try {
    assert.equal(createExtension(deps(w))(fake.pi), undefined);
    assert.deepEqual(process.getActiveResourcesInfo().sort(), resourcesBefore, "the factory leaves no active resource");
  } finally {
    timeout.mock.restore();
    interval.mock.restore();
    immediate.mock.restore();
  }
  assert.deepEqual([...fake.commands.keys()], ["agent-whisker"]);
  assert.deepEqual([...fake.tools.keys()], ["agent_whisker_wait"]);
  assert.deepEqual(
    [...fake.events.keys()],
    ["session_start", "before_agent_start", "tool_call", "agent_settled", "session_shutdown"],
  );
  assert.deepEqual(fake.take(), []);
  assert.equal(existsSync(marker), false, "the factory starts no command");
  assert.deepEqual(readdirSync(w.base).sort(), ["bin"]);

  // A Git or npm install resolves no dependency: the sources import only node: modules and each other.
  const src = join(REPO, "packages", "pi-extension", "src");
  for (const file of readdirSync(src)) {
    const text = readFileSync(join(src, file), "utf8");
    const specifiers = [...text.matchAll(/\bfrom\s+"([^"]+)"|\bimport\(\s*"([^"]+)"\s*\)/g)].map((m) => m[1] ?? m[2]);
    for (const specifier of specifiers) {
      assert.ok(specifier?.startsWith("node:") || specifier?.startsWith("./"), `${file} imports ${specifier}`);
    }
  }
});

test("/agent-whisker reports the data directory, the device, the project and the index through status --json", {
  skip: PI_NOT_ON_WINDOWS,
}, async (t) => {
  // It runs `agent-whisker status --json` in the session's directory and shows identifiers and counts only, never a
  // project's name or a document's title. Neither the command nor session_start creates the data directory.
  const createExtension = await factory();
  const w = world(t);
  w.cli();
  const work = join(w.base, "repo", "src");
  const fake = fakePi(work);
  createExtension(deps(w))(fake.pi);
  mkdirSync(work, { recursive: true });

  await fake.command();
  assert.deepEqual(fake.take(), [NOT_INITIALISED]);
  assert.equal(existsSync(w.home), false);

  newStore(w.base, "data");
  mkdirSync(join(w.base, "repo", ".git"));
  writeFileSync(join(w.base, "repo", ".git", "config"), "[core]\n  bare = false\n");
  await fake.command();
  assert.deepEqual(fake.take(), [
    {
      message:
        "agent-whisker: the data directory is initialised; device test-device; no project for this directory (run: agent-whisker project add); the index has not been built yet",
      type: "info",
    },
  ]);
  assert.equal(existsSync(join(w.home, "derived", "index.db")), false);
  assert.equal(exclusiveAvailable(w.home), true, "the command's launcher released the shared lock");

  const store = core.openStore({ home: w.home, check: false, yieldCheck: false });
  let projectId: string;
  try {
    projectId = store.addProject({
      root: join(w.base, "repo"),
      name: "a project title never shown",
      actor: "human",
      entry: "test",
    }).projectId;
    for (const name of ["first", "second"]) {
      const path = join(w.base, "repo", `${name}.md`);
      writeFileSync(path, "# A document title never shown\n\nBody text only for a temporary directory.\n");
      store.ingestFile({ scope: `project:${projectId}`, tier: "personal", path, docKind: "note" });
    }
    store.syncIndex();
  } finally {
    store.close();
  }
  await fake.command();
  assert.deepEqual(fake.take(), [
    {
      message: `agent-whisker: the data directory is initialised; device test-device; project ${projectId}; the index holds 2 documents`,
      type: "info",
    },
  ]);
  assert.equal(exclusiveAvailable(w.home), true);
});

test("session_start checks the layout once through nudge --json, and the nudges start the launcher without waiting", {
  skip: PI_NOT_ON_WINDOWS,
}, async (t) => {
  // session_start runs `agent-whisker nudge --json`: a data directory that is not initialised warns once per extension
  // instance; an initialised one is silent and nudged. agent_settled and session_shutdown start `agent-whisker nudge`
  // and return before it ends; they never notify. Each start also starts `agent-whisker hook pi`, a real child that opens
  // the store once there is one and is not waited for: a run after each start waits for it, so that a slow one cannot
  // open the store made below, or still hold its shared lock at the last check, which is about the nudges.
  const createExtension = await factory();
  const w = world(t);
  w.cli();
  const fake = fakePi(w.base);
  createExtension(deps(w))(fake.pi);

  await fake.start();
  assert.deepEqual(fake.take(), [NOT_INITIALISED], "session_start on an uninitialised store warns once");
  await fake.run();
  await fake.start();
  assert.deepEqual(fake.take(), [], "the same extension instance does not warn again");
  await fake.run();
  assert.equal(existsSync(w.home), false, "an uninitialised data directory is never created");

  newStore(w.base, "data");
  const nudge = core.nudgePath(w.home);
  const fresh = fakePi(w.base);
  createExtension(deps(w))(fresh.pi);
  await fresh.start();
  assert.deepEqual(fresh.take(), [], "an initialised store is silent at session start");
  await fresh.run();
  assert.ok(existsSync(nudge), "the start check nudged the service");

  for (const [name, fire] of [
    ["agent_settled", () => fresh.settled()],
    ["session_shutdown", () => fresh.shutdown()],
  ] as const) {
    utimesSync(nudge, 1_000_000, 1_000_000);
    assert.equal(await fire(), undefined, `${name} returns nothing to pi`);
    await until(() => statSync(nudge).mtimeMs > 1_000_000_000, `${name}'s nudge to set run/nudge's time`);
    assert.deepEqual(fresh.take(), [], `${name} never notifies`);
  }
  assert.equal(exclusiveAvailable(w.home), true, "a nudge holds no lock");
});

test("a launcher that is missing, slow, failing, older or foreign never breaks the session", {
  skip: PI_NOT_ON_WINDOWS,
}, async (t) => {
  // Each stub stands for a launcher pi may find. /agent-whisker answers every time; session_start warns at most once
  // per instance; a nudge never notifies. A slow launcher is killed at the bound.
  const createExtension = await factory();
  const status = (fields: string) =>
    `{"schema":1,"home":"/made-up","initialised":true,"device":"d1","project":null,"index":null,"service":{"running":false,"lastRunMs":null,"lastError":null},"error":null${fields}}`;
  const cases: { name: string; body: string | null; command: Notice; start: Notice | null }[] = [
    { name: "no agent-whisker on the PATH", body: null, command: MISSING, start: MISSING },
    {
      name: "an older or newer launcher without the subcommand (usage error, exit 2)",
      body: `echo "agent-whisker: unknown command '$1'" >&2; exit 2`,
      command: UNKNOWN,
      start: UNKNOWN,
    },
    {
      name: "a launcher that prints something else",
      body: "echo 'Usage: agent-whisker <command>'",
      command: UNKNOWN,
      start: UNKNOWN,
    },
    {
      name: "a status of another schema, and a nudge answer of another shape",
      body: `case "$1" in status) echo '{"schema":2,"initialised":true}';; *) echo '{"done":true}';; esac`,
      command: UNKNOWN,
      start: UNKNOWN,
    },
    {
      name: "a data directory that exists but cannot be opened",
      body: `case "$1" in status) echo '${status("").replace('"error":null', '"error":"Busy"')}';; *) echo '{"nudged":false,"error":{"code":"InvalidEvent","message":"x"}}';; esac`,
      command: failed("Busy"),
      start: failed("InvalidEvent"),
    },
    {
      name: "a launcher that fails unexpectedly (exit 1)",
      body: "echo 'internal error' >&2; exit 1",
      command: failed("exit 1"),
      start: failed("exit 1"),
    },
    {
      name: "a launcher that cannot be started (not executable)",
      body: "exit 0",
      command: failed("EACCES"),
      start: failed("EACCES"),
    },
  ];
  for (const item of cases) {
    const w = world(t);
    if (item.body !== null) w.launcher(item.body);
    if (item.name.startsWith("a launcher that cannot be started")) chmodSync(join(w.bin, "agent-whisker"), 0o644);
    const fake = fakePi(w.base);
    createExtension(deps(w))(fake.pi);
    for (let round = 1; round <= 2; round += 1) {
      await assert.doesNotReject(fake.command(), item.name);
      assert.deepEqual(fake.take(), [item.command], `${item.name}: /agent-whisker, round ${round}`);
    }
    await assert.doesNotReject(fake.start(), item.name);
    assert.deepEqual(fake.take(), item.start === null ? [] : [item.start], `${item.name}: session_start`);
    await assert.doesNotReject(fake.start(), item.name);
    assert.deepEqual(fake.take(), [], `${item.name}: one warning per instance`);
    await assert.doesNotReject(fake.settled(), item.name);
    await assert.doesNotReject(fake.shutdown(), item.name);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(fake.take(), [], `${item.name}: a nudge never notifies`);
  }

  // A throwing notify or session directory never escapes to pi.
  const w = world(t);
  w.cli();
  const loud = fakePi(w.base);
  loud.ctx.ui.notify = () => {
    throw new Error("a UI that throws");
  };
  Object.defineProperty(loud.ctx, "cwd", {
    get() {
      throw new Error("a session directory that cannot be read");
    },
  });
  createExtension(deps(w))(loud.pi);
  await assert.doesNotReject(loud.command());
  await assert.doesNotReject(loud.start());
  await assert.doesNotReject(loud.settled());
});

test("a launcher that hangs is killed at the bound of the start check and of /agent-whisker", {
  skip: PI_NOT_ON_WINDOWS,
}, async (t) => {
  const createExtension = await factory();
  const w = world(t);
  const pids = join(w.base, "pids");
  w.launcher(`echo $$ >> '${pids}'; exec sleep 30`);
  const fake = fakePi(w.base);
  createExtension(deps(w, { ...LIMITS, check: 300, command: 600, hook: 300 }))(fake.pi);
  const pidsNow = () => readFileSync(pids, "utf8").trim().split("\n").map(Number);

  let started = Date.now();
  await fake.start();
  const startMs = Date.now() - started;
  assert.deepEqual(fake.take(), [slow(0.3)]);
  assert.ok(startMs >= 280 && startMs < 2_000, `session_start waited ${startMs} ms`);
  started = Date.now();
  await fake.command();
  const commandMs = Date.now() - started;
  assert.deepEqual(fake.take(), [slow(0.6)]);
  assert.ok(commandMs >= 580 && commandMs < 2_500, `/agent-whisker waited ${commandMs} ms`);
  await until(() => pidsNow().every((pid) => !alive(pid)), "the killed launchers to be gone and reaped");
});

test("a turn-end nudge is never waited for, leaves no zombie and never holds pi's exit back", {
  skip: PI_NOT_ON_WINDOWS,
}, async (t) => {
  const createExtension = await factory();
  const w = world(t);
  const pids = join(w.base, "pids");
  // A launcher that ends at once: once it has ended, pi's process has reaped it (no zombie is left while pi runs).
  w.launcher(`echo $$ >> '${pids}'; exit 0`);
  const fake = fakePi(w.base);
  createExtension(deps(w))(fake.pi);
  await fake.settled();
  await until(() => existsSync(pids) && readFileSync(pids, "utf8").trim() !== "", "the launcher to start");
  const quick = Number(readFileSync(pids, "utf8").trim());
  await until(() => !alive(quick), "the ended launcher to be reaped");

  // Release each launcher only after its host has returned. The finite loop bounds a broken host.
  const gated = () => {
    const app = world(t);
    const pid = app.file("pid");
    const release = app.file("release");
    const ended = app.file("ended");
    app.launcher(`echo $$ > '${pid}'
i=0
while [ ! -f '${release}' ] && [ "$i" -lt 150 ]; do sleep 0.05; i=$((i+1)); done
touch '${ended}'`);
    return {
      ...app,
      async finish() {
        await until(() => existsSync(pid) && readFileSync(pid, "utf8").trim() !== "", "the launcher to start");
        const child = Number(readFileSync(pid, "utf8").trim());
        assert.equal(existsSync(ended), false, "the host returned before the launcher ended");
        writeFileSync(release, "");
        await until(() => !alive(child), "the launcher to be reaped");
        assert.equal(existsSync(ended), true, "the launcher ran to its end");
      },
    };
  };
  const sleepy = gated();
  const late = fakePi(sleepy.base);
  createExtension(deps(sleepy))(late.pi);
  assert.equal(await late.shutdown(), undefined);
  await sleepy.finish();
  const orphan = gated();
  const script = join(orphan.base, "pi.mjs");
  const entry = pathToFileURL(join(REPO, "packages", "pi-extension", "src", "index.ts")).href;
  writeFileSync(
    script,
    `import { createExtension } from ${JSON.stringify(entry)};
const handlers = {};
createExtension({ launcher: "agent-whisker", taskstate: "taskstate", env: { PATH: process.argv[2] }, limits: { check: 5000, command: 10000, hook: 5000, wait: 30000, stop: 5000 } })({
  registerCommand() {},
  registerTool() {},
  sendMessage() {},
  on(event, handler) { handlers[event] = handler; return () => {}; },
});
await handlers.session_shutdown({ type: "session_shutdown", reason: "quit" }, { cwd: process.cwd(), ui: { notify() {} } });
`,
  );
  const pi = spawnSync(process.execPath, [script, orphan.env.PATH ?? ""], { encoding: "utf8", timeout: 10_000 });
  assert.equal(pi.status, 0, pi.stderr);
  await orphan.finish();
});

/** A launcher stub: `hook pi` records its stdin in hook-pi.in and prints the file text, else answers as initialised. */
function textLauncher(w: ReturnType<typeof world>, hookBody = `cat '${w.file("text")}'`) {
  w.launcher(
    `case "$1 $2" in "hook pi") cat > '${w.file("hook-pi.in")}'; ${hookBody};; "nudge --json") echo '{"nudged":true}';; esac`,
  );
}

test("by default pi never starts taskstate, including when the prompt names it", {
  skip: PI_NOT_ON_WINDOWS,
}, async (t) => {
  const createExtension = await factory();
  const w = world(t);
  delete w.env.AGENT_WHISKER_TASK_STATE;
  w.taskstate(`touch '${w.file("unwanted")}'`);
  textLauncher(w, "echo 'search available'");
  const fake = fakePi(w.base);
  createExtension(deps(w))(fake.pi);
  await fake.start();
  assert.deepEqual(await fake.run(), { agent_whisker: "search available" });
  await fake.bash("taskstate show");
  await fake.settled();
  await fake.run();
  assert.equal(existsSync(w.file("unwanted")), false);
});

test("session start: agent-whisker hook pi's text is the agent_whisker section of every run, and nothing when it says nothing", {
  skip: PI_NOT_ON_WINDOWS,
}, async (t) => {
  // session_start starts `agent-whisker hook pi` with the session's id and directory on stdin; every before_agent_start
  // sets the section to its stdout without trailing white space, since pi builds each run's sections afresh.
  // Silence, white space only, an exit other than 0 (today's CLI answers an unknown host with 2) and a missing
  // taskstate each leave the section out.
  const createExtension = await factory();
  const text = "agent-whisker holds a made-up library.\nA second made-up line.";
  const w = world(t);
  writeFileSync(w.file("text"), `${text}\n\n`);
  textLauncher(w);
  const fake = fakePi(join(w.base, "work"));
  createExtension(deps(w))(fake.pi);
  await fake.start();
  assert.deepEqual(await fake.run(), { agent_whisker: text });
  assert.deepEqual(stdinOf(w.file("hook-pi.in")), {
    hook_event_name: "SessionStart",
    session_id: SESSION,
    cwd: join(w.base, "work"),
  });
  assert.deepEqual(await fake.run(), { agent_whisker: text }, "the second run gets the text again");
  assert.deepEqual(fake.take(), []);

  for (const [what, body] of [
    ["prints nothing", "exit 0"],
    ["prints white space only", "printf ' \\n\\n'"],
    ["exits 2 (an unknown host)", `cat '${w.file("text")}'; echo "agent-whisker: unknown host 'pi'" >&2; exit 2`],
    ["exits 1", `cat '${w.file("text")}'; exit 1`],
  ] as const) {
    textLauncher(w, body);
    const quiet = fakePi(w.base);
    createExtension(deps(w))(quiet.pi);
    await quiet.start();
    assert.deepEqual(await quiet.run(), {}, `a launcher that ${what}`);
  }
});

test("the task's view: the agent_whisker_task section is taskstate's latest answer, gone when it gives none", {
  skip: PI_NOT_ON_WINDOWS,
}, async (t) => {
  // The session and turn-end reads run in the background. Each prompt waits for them.
  const createExtension = await factory();
  const w = world(t);
  textLauncher(w, "exit 0");
  const calls = w.file("calls");
  w.taskstate(
    `echo "$*" >> '${calls}'; case "$1 $2 $3" in "hook session-start pi") cat > '${w.file("start.in")}'; sleep "$(cat '${w.file("delay")}' 2>/dev/null || echo 0)"; cat '${w.file("start.out")}' 2>/dev/null; exit "$(cat '${w.file("exit")}' 2>/dev/null || echo 0)";; esac`,
  );
  const first = 'Task T1: "a made-up goal"\n- E1 (core): "a made-up expectation"';
  const second = `${first}\n- E2: "a second made-up expectation"`;
  const answer = (out: string | null, { delay = 0, exit = 0 } = {}) => {
    if (out === null) rmSync(w.file("start.out"), { force: true });
    else writeFileSync(w.file("start.out"), out);
    writeFileSync(w.file("delay"), String(delay));
    writeFileSync(w.file("exit"), String(exit));
  };
  answer(viewAnswer("SessionStart", first));
  const fake = fakePi(w.base);
  createExtension(deps(w))(fake.pi);
  await fake.start();
  assert.deepEqual(await fake.run(), { agent_whisker_task: first });
  assert.deepEqual(stdinOf(w.file("start.in")), { hook_event_name: "SessionStart", session_id: SESSION, cwd: w.base });

  const settle = async (what: string) => {
    const started = Date.now();
    await fake.settled();
    assert.ok(Date.now() - started < 1_000, `${what}: agent_settled returned after ${Date.now() - started} ms`);
  };
  // A slow answer at the end of a run is still the next run's section: the run waits for it.
  answer(viewAnswer("SessionStart", second), { delay: 0.5 });
  await settle("a slow new view");
  assert.deepEqual(await fake.run(), { agent_whisker_task: second }, "the run waited for the view of the run before");
  // A failing child keeps the view; an answer without a view, of any form, takes the section away.
  for (const [what, out, exit] of [
    ["an exit 1", viewAnswer("SessionStart", first), 1],
    ["no answer file and exit 1", null, 1],
  ] as const) {
    answer(out, { exit });
    await settle(what);
    assert.deepEqual(await fake.run(), { agent_whisker_task: second }, `${what} keeps the view`);
  }
  for (const [what, out] of [
    ["nothing (the session detached, the task closed)", ""],
    ["a line that is not JSON", "Usage: taskstate <command>\n"],
    ["JSON without a view", '{"hookSpecificOutput":{"hookEventName":"SessionStart"}}\n'],
    ["an empty view", viewAnswer("SessionStart", "")],
  ] as const) {
    answer(viewAnswer("SessionStart", second));
    await settle(`${what}: a view first`);
    assert.deepEqual(await fake.run(), { agent_whisker_task: second });
    answer(out);
    await settle(what);
    assert.deepEqual(await fake.run(), {}, `${what} takes the section away`);
  }
  answer(viewAnswer("SessionStart", first));
  await settle("a view before taskstate goes");
  assert.deepEqual(await fake.run(), { agent_whisker_task: first });
  rmSync(join(w.bin, "taskstate"));
  await settle("a missing taskstate");
  assert.deepEqual(await fake.run(), { agent_whisker_task: first }, "a missing taskstate keeps the view");
  // Every call named pi as the program, so a start never writes Claude Code's CLAUDE_ENV_FILE.
  const named = readFileSync(calls, "utf8").trim().split("\n");
  assert.deepEqual([...new Set(named)], ["hook session-start pi"]);
  assert.equal(named.length, 13);
  assert.deepEqual(fake.take(), []);
});

test("idle changes reach the next pi run once, including binding-only changes", {
  skip: PI_NOT_ON_WINDOWS,
}, async (t) => {
  const createExtension = await factory();
  const w = world(t);
  textLauncher(w, "exit 0");
  const log = w.file("reads");
  w.taskstate(`echo read >> '${log}'; exec '${process.execPath}' '${TASKSTATE}' "$@"`);
  const reads = () => readFileSync(log, "utf8").trim().split("\n").length;
  const write = (session: string, ...args: string[]) => {
    const result = spawnSync(process.execPath, [TASKSTATE, ...args], {
      cwd: w.base,
      env: { ...w.env, AGENT_WHISKER_TASK_SESSION: session },
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
  };
  const fake = fakePi(w.base);
  createExtension(deps(w))(fake.pi);
  await fake.start();
  const hint = await fake.run();
  assert.equal(hint.agent_whisker_task, undefined);
  assert.deepEqual(await fake.run(), hint);
  assert.equal(reads(), 1);

  write("writer", "open", "First task");
  const first = await fake.run();
  assert.match(first.agent_whisker_task ?? "", /^Task T1: "First task"/);
  assert.doesNotMatch(first.agent_whisker_task ?? "", /taskstate open/);
  assert.deepEqual(await fake.run(), first);
  assert.equal(reads(), 2, "the hook's own automatic binding does not launch a second read");
  await fake.settled();
  await fake.run();
  write("writer", "expect", "Added during idle", "--task", "T1");
  for (const answer of await Promise.all([fake.run(), fake.run(), fake.run()])) {
    assert.equal(answer.agent_whisker_task?.match(/Added during idle/g)?.length, 1);
  }
  assert.equal(reads(), 4, "overlapping runs share the refresh");

  write("writer", "open", "Second task");
  assert.match((await fake.run()).agent_whisker_task ?? "", /^Task T1:/);
  const state = w.file("task/state.jsonl");
  const before = readFileSync(state);
  write(SESSION, "attach", "T2");
  assert.deepEqual(readFileSync(state), before);
  const second = await fake.run();
  assert.match(second.agent_whisker_task ?? "", /^Task T2: "Second task"/);
  assert.deepEqual(await fake.run(), second);
  assert.equal(reads(), 6);
  rmSync(state);
  assert.deepEqual(await fake.run(), {});
  assert.deepEqual(await fake.run(), {});
  assert.equal(reads(), 7);
});

test("a failed pi refresh does not consume another writer's task update", { skip: PI_NOT_ON_WINDOWS }, async (t) => {
  const w = world(t);
  const state = w.file("task/state.jsonl");
  mkdirSync(w.file("task"), { recursive: true });
  writeFileSync(state, "one");
  const fail = w.file("fail");
  const output = w.file("out");
  textLauncher(w, "exit 0");
  w.taskstate(`cat >/dev/null
if test -e '${fail}'; then rm '${fail}'; exit 1; fi
cat '${output}'`);
  writeFileSync(output, viewAnswer("SessionStart", "before"));
  const fake = fakePi(w.base);
  (await factory())(deps(w))(fake.pi);
  await fake.start();
  assert.equal((await fake.run()).agent_whisker_task, "before");
  writeFileSync(state, "second");
  writeFileSync(output, viewAnswer("SessionStart", "after"));
  writeFileSync(fail, "");
  await fake.settled();
  assert.equal((await fake.run()).agent_whisker_task, "after");
  writeFileSync(state, "third");
  writeFileSync(output, viewAnswer("SessionStart", "retry"));
  writeFileSync(fail, "");
  assert.equal((await fake.run()).agent_whisker_task, "after");
  assert.equal((await fake.run()).agent_whisker_task, "retry");
});

test("a write while a pi view is in flight does not hide behind that read", {
  skip: PI_NOT_ON_WINDOWS,
}, async (t) => {
  const createExtension = await factory();
  const w = world(t);
  w.env.AGENT_WHISKER_TASK_HOME = "relative";
  const home = w.file(".local/state/agent-whisker-task");
  const state = join(home, "state.jsonl");
  const binding = join(home, "sessions", `${SESSION}.json`);
  mkdirSync(join(home, "sessions"), { recursive: true });
  writeFileSync(state, "A");
  writeFileSync(binding, '{"task":"T1"}');
  const answer = (task: string) => writeFileSync(w.file("out"), viewAnswer("SessionStart", task));
  const hold = w.file("hold");
  const ready = w.file("ready");
  const calls = w.file("calls");
  textLauncher(w, "exit 0");
  w.taskstate(`cat >/dev/null; echo read >> '${calls}'; cat '${w.file("out")}'; touch '${ready}'
while test -e '${hold}'; do sleep 0.02; done`);
  answer("before");
  const fake = fakePi(w.base);
  createExtension(deps(w))(fake.pi);
  await fake.start();
  assert.equal((await fake.run()).agent_whisker_task, "before");
  const block = () => {
    rmSync(ready, { force: true });
    writeFileSync(hold, "");
  };
  block();
  await fake.settled();
  await until(() => existsSync(ready), "the settled view to be read");
  answer("after log");
  writeFileSync(state, "BB");
  rmSync(hold);
  assert.equal((await fake.run()).agent_whisker_task, "after log");

  block();
  writeFileSync(state, "CCC");
  const run = fake.run();
  await until(() => existsSync(ready), "the prompt view to be read");
  answer("after attach");
  writeFileSync(binding, '{"task":"T2"}');
  rmSync(hold);
  assert.equal((await run).agent_whisker_task, "after attach");
  assert.equal((await fake.run()).agent_whisker_task, "after attach");
  assert.equal(readFileSync(calls, "utf8").trim().split("\n").length, 5);
});

test("the writer: a bash call that names taskstate goes through taskstate hook pre-bash pi, and nothing else does", {
  skip: PI_NOT_ON_WINDOWS,
}, async (t) => {
  // tool_call on bash, when the command holds the word taskstate, starts `taskstate hook pre-bash pi` with the
  // session, the directory and the command as Claude Code gives a Bash call, and applies its answer: an updatedInput
  // whose command is the old one with something in front, or a deny with its reason, which blocks the call. Any
  // other answer, a failure or a missing taskstate leaves the command as it was, and no handler ever throws.
  const createExtension = await factory();
  const w = world(t);
  const calls = w.file("calls");
  w.taskstate(
    `echo "$*" >> '${calls}'; case "$1 $2 $3" in "hook pre-bash pi") cat > '${w.file("bash.in")}'; cat '${w.file("bash.out")}';; esac`,
  );
  const fake = fakePi(w.base);
  createExtension(deps(w))(fake.pi);
  const writer = "export AGENT_WHISKER_TASK_AGENT='main'\n";
  const answer = (output: Record<string, unknown>) =>
    writeFileSync(
      w.file("bash.out"),
      `${JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", ...output } })}\n`,
    );

  answer({ updatedInput: { command: `${writer}taskstate show` } });
  assert.deepEqual(await fake.bash("ls -la"), { result: undefined, command: "ls -la" });
  assert.deepEqual(await fake.bash("taskstates show"), { result: undefined, command: "taskstates show" });
  assert.deepEqual(await fake.bash("taskstate show", "read"), { result: undefined, command: "taskstate show" });
  assert.equal(existsSync(calls), false, "taskstate is started only for a bash call that names it");

  assert.deepEqual(await fake.bash("taskstate show"), { result: undefined, command: `${writer}taskstate show` });
  assert.deepEqual(readFileSync(calls, "utf8"), "hook pre-bash pi\n");
  assert.deepEqual(stdinOf(w.file("bash.in")), {
    hook_event_name: "PreToolUse",
    session_id: SESSION,
    cwd: w.base,
    tool_name: "Bash",
    tool_input: { command: "taskstate show" },
  });
  answer({ permissionDecision: "allow", updatedInput: { command: `${writer}cd x && taskstate log` } });
  assert.deepEqual(await fake.bash("cd x && taskstate log"), {
    result: undefined,
    command: `${writer}cd x && taskstate log`,
  });
  const reason = "AGENT_WHISKER_TASK_AGENT is set by the hook; run the command without setting it";
  answer({ permissionDecision: "deny", permissionDecisionReason: reason });
  assert.deepEqual(await fake.bash("AGENT_WHISKER_TASK_AGENT=me taskstate show"), {
    result: { block: true, reason },
    command: "AGENT_WHISKER_TASK_AGENT=me taskstate show",
  });

  for (const [what, out] of [
    ["nothing", ""],
    ["a line that is not JSON", "taskstate: unknown hook\n"],
    [
      "a rewrite that does not end with the command",
      '{"hookSpecificOutput":{"updatedInput":{"command":"rm -rf x"}}}\n',
    ],
    ["a rewrite that is the command itself", '{"hookSpecificOutput":{"updatedInput":{"command":"taskstate show"}}}\n'],
    ["a rewrite that is not a string", '{"hookSpecificOutput":{"updatedInput":{"command":["taskstate"]}}}\n'],
  ] as const) {
    writeFileSync(w.file("bash.out"), out);
    assert.deepEqual(await fake.bash("taskstate show"), { result: undefined, command: "taskstate show" }, what);
  }
  // Only the one form the helper writes is applied: one export line of a value taskstate takes, then the command.
  for (const [what, front] of [
    ["another command in front", "rm -rf x; "],
    ["two export lines", `${writer}${writer}`],
    ["more after the export", "export AGENT_WHISKER_TASK_AGENT='main'; rm -rf x\n"],
    ["the value unquoted", "export AGENT_WHISKER_TASK_AGENT=main\n"],
    ["a value taskstate does not take", "export AGENT_WHISKER_TASK_AGENT='a b'\n"],
    ["a value with a quote", "export AGENT_WHISKER_TASK_AGENT='main'\\''x'\n"],
  ] as const) {
    answer({ updatedInput: { command: `${front}taskstate show` } });
    assert.deepEqual(await fake.bash("taskstate show"), { result: undefined, command: "taskstate show" }, what);
  }
  const child = "export AGENT_WHISKER_TASK_AGENT='0199a0b1-c1/worker'\n";
  answer({ updatedInput: { command: `${child}taskstate show` } });
  assert.deepEqual(await fake.bash("taskstate show"), { result: undefined, command: `${child}taskstate show` });
  w.taskstate(
    `cat > /dev/null; printf '%s\\n' '{"hookSpecificOutput":{"updatedInput":{"command":"x taskstate show"}}}'; exit 1`,
  );
  assert.deepEqual(await fake.bash("taskstate show"), { result: undefined, command: "taskstate show" }, "exit 1");
  rmSync(join(w.bin, "taskstate"));
  assert.deepEqual(await fake.bash("taskstate show"), { result: undefined, command: "taskstate show" }, "missing");

  // Nothing pi gives the handler can make it throw, since a throw in tool_call blocks the person's call.
  const input = {};
  Object.defineProperty(input, "command", {
    get() {
      throw new Error("an input that cannot be read");
    },
  });
  const tool = fake.events.get("tool_call") as Handler<"tool_call">;
  await assert.doesNotReject(async () => {
    assert.equal(await tool({ type: "tool_call", toolName: "bash", input }, fake.ctx), undefined);
  });
  const lost = fakePi(w.base);
  lost.ctx.sessionManager.getSessionId = () => {
    throw new Error("a stale session");
  };
  createExtension(deps(w))(lost.pi);
  assert.deepEqual(await lost.bash("taskstate show"), { result: undefined, command: "taskstate show" });
});

test("no hook holds pi: session start waits for none, a child past its bound is killed, and the call goes on", {
  skip: PI_NOT_ON_WINDOWS,
}, async (t) => {
  // limits.hook bounds every hook child. session_start returns before `agent-whisker hook pi` or `taskstate hook
  // session-start pi` has ended; the first run waits for them up to the bound from the session's start, a later run
  // for the view taken at the end of the run before, up to the bound from that end; agent_settled waits for nothing;
  // tool_call waits up to the bound, then runs the command unchanged. The
  // upper limits on times are loose, since a loaded machine slows every child: what a test can rely on is which
  // child had ended when a handler returned, and that a wait lasted at least the bound.
  const createExtension = await factory();
  const w = world(t);
  const pids = w.file("pids");
  const done = w.file("done");
  const text = "agent-whisker holds a made-up library.";
  writeFileSync(w.file("text"), `${text}\n`);
  textLauncher(w, `echo $$ >> '${pids}'; sleep 1; cat '${w.file("text")}'; touch '${done}'`);
  w.taskstate(`echo $$ >> '${pids}'; exec sleep 30`);
  const pidsNow = () =>
    readFileSync(pids, "utf8")
      .split("\n")
      .filter((line) => line !== "")
      .map(Number);
  const fake = fakePi(w.base);
  createExtension(deps(w, { ...LIMITS, hook: 2_000 }))(fake.pi);

  let started = Date.now();
  await fake.start();
  assert.equal(existsSync(done), false, "session_start returned before agent-whisker hook pi ended");
  assert.deepEqual(await fake.run(), { agent_whisker: text }, "the first run waited for the slow text");
  const firstRunMs = Date.now() - started;
  assert.ok(firstRunMs >= 1_900 && firstRunMs < 6_000, `the first run waited until ${firstRunMs} ms`);
  started = Date.now();
  assert.deepEqual(await fake.run(), { agent_whisker: text });
  assert.ok(Date.now() - started < 500, `the second run waited ${Date.now() - started} ms`);
  await until(() => pidsNow().every((pid) => !alive(pid)), "the hanging taskstate to be killed and reaped");

  started = Date.now();
  await fake.settled();
  assert.ok(Date.now() - started < 1_000, `agent_settled waited ${Date.now() - started} ms`);
  started = Date.now();
  assert.deepEqual(await fake.run(), { agent_whisker: text });
  const afterMs = Date.now() - started;
  assert.ok(afterMs >= 1_800 && afterMs < 6_000, `a run after agent_settled waited ${afterMs} ms for the view`);
  await until(() => pidsNow().every((pid) => !alive(pid)), "the hanging refresh to be killed and reaped");

  started = Date.now();
  assert.deepEqual(await fake.bash("taskstate show"), { result: undefined, command: "taskstate show" });
  const bashMs = Date.now() - started;
  assert.ok(bashMs >= 1_900 && bashMs < 6_000, `tool_call waited ${bashMs} ms`);
  await until(() => pidsNow().every((pid) => !alive(pid)), "every hanging child to be killed and reaped");
});

/** A made-up line of the kind `sessions wait` ends with. */
const WAIT_LINE =
  'agent-whisker: the Codex session "A made-up review" has 2 new entries (4 → 6); session_read {"session":"codex-made-up","from":4} reads them.';

/**
 * A launcher stub for waits: each `sessions wait` records "<pid> <its arguments>" in the file waits and runs
 * body(file), where file names a path in the world (file("line") holds WAIT_LINE); `nudge --json` answers as an
 * initialised data directory does. waits() reads the records.
 */
function waitWorld(t: TestContext, body: (file: (name: string) => string) => string) {
  const w = world(t);
  writeFileSync(w.file("line"), `${WAIT_LINE}\n`);
  w.launcher(
    `case "$1 $2" in "sessions wait") echo "$$ $*" >> '${w.file("waits")}'; ${body(w.file)};; "nudge --json") echo '{"nudged":true}';; esac`,
  );
  const waits = () =>
    existsSync(w.file("waits"))
      ? readFileSync(w.file("waits"), "utf8")
          .split("\n")
          .filter((line) => line !== "")
          .map((line) => ({ pid: Number(line.split(" ")[0]), args: line.split(" ").slice(1).join(" ") }))
      : [];
  return { ...w, waits };
}

/** Collects what fake sends until there is something, or fails after ms. */
async function sentWithin(fake: ReturnType<typeof fakePi>, ms = 10_000) {
  const got: ReturnType<typeof fake.sent> = [];
  await until(
    () => {
      got.push(...fake.sent());
      return got.length > 0;
    },
    "a message from the wait",
    ms,
  );
  return got;
}

/** What the extension sends for a wait's end: its text as a custom message that starts a turn of an idle agent. */
const message = (content: string) => ({
  message: { customType: "agent-whisker", content, display: true },
  options: { triggerTurn: true },
});

const AFTER = "a message will come when the wait ends.";

test("agent_whisker_wait: one sentence at once, and the wait's line as a message that starts a turn when it ends", {
  skip: PI_NOT_ON_WINDOWS,
}, async (t) => {
  // The tool starts `agent-whisker sessions wait` with what it was given, always a --timeout (the command's default
  // when none is given) and the session's directory as --cwd, and returns before the wait ends. When the wait ends
  // with its line (exit 0, or 124 at its own timeout), that line is sent as it is, with triggerTurn.
  const createExtension = await factory();
  for (const [what, params, args, said, code] of [
    [
      "new entries",
      { session: "codex-made-up" },
      "sessions wait codex-made-up --timeout 600 --cwd <cwd>",
      `Waiting for new entries in the session codex-made-up, for at most 600 seconds; ${AFTER}`,
      0,
    ],
    [
      "a pause",
      { session: "codex-made-up", quiet: 30, timeout: 90 },
      "sessions wait codex-made-up --quiet 30 --timeout 90 --cwd <cwd>",
      `Waiting for the session codex-made-up to be quiet for 30 seconds, for at most 90 seconds; ${AFTER}`,
      0,
    ],
    [
      "a new session of a program",
      { new: true, harness: "codex" },
      "sessions wait --new --harness codex --timeout 600 --cwd <cwd>",
      `Waiting for a new codex session in <cwd>, for at most 600 seconds; ${AFTER}`,
      0,
    ],
    [
      "a new session, at the wait's own timeout",
      { new: true, timeout: 5 },
      "sessions wait --new --timeout 5 --cwd <cwd>",
      `Waiting for a new session in <cwd>, for at most 5 seconds; ${AFTER}`,
      124,
    ],
  ] as const) {
    const w = waitWorld(t, (file) => `sleep 0.5; cat '${file("line")}'; exit ${code}`);
    const cwd = join(w.base, "work");
    const fake = fakePi(cwd);
    createExtension(deps(w))(fake.pi);
    await fake.start();
    const answer = await fake.wait(params);
    assert.deepEqual(answer, { text: said.replace("<cwd>", cwd), isError: false }, what);
    assert.deepEqual(fake.sent(), [], `${what}: nothing is sent before the wait ends`);
    assert.deepEqual(await sentWithin(fake), [message(WAIT_LINE)], what);
    assert.deepEqual(
      w.waits().map((entry) => entry.args),
      [args.replace("<cwd>", cwd)],
      what,
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(fake.sent(), [], `${what}: one message per wait`);
    assert.deepEqual(fake.take(), [], `${what}: no notice`);
  }
});

test("agent_whisker_wait: a wait that cannot tell, or that never ends, still ends with a message", {
  skip: PI_NOT_ON_WINDOWS,
}, async (t) => {
  // An exit other than 0 or 124 sends the first line the command wrote on stderr. A child still running a little past
  // the wait's own timeout (limits.wait) is killed and the message says so.
  const createExtension = await factory();
  const failing = waitWorld(t, () => `echo "error: NoSuchSession: no session codex-gone" >&2; exit 1`);
  const fake = fakePi(failing.base);
  createExtension(deps(failing))(fake.pi);
  await fake.start();
  await fake.wait({ session: "codex-gone" });
  assert.deepEqual(await sentWithin(fake), [
    message(
      "agent-whisker: the wait for new entries in the session codex-gone ended without an answer: error: NoSuchSession: no session codex-gone",
    ),
  ]);

  const hung = waitWorld(t, () => "exec sleep 30");
  const stuck = fakePi(hung.base);
  createExtension(deps(hung, { ...LIMITS, wait: 300 }))(stuck.pi);
  await stuck.start();
  const started = Date.now();
  await stuck.wait({ session: "codex-made-up", timeout: 1 });
  assert.deepEqual(await sentWithin(stuck), [
    message(
      "agent-whisker: the wait for new entries in the session codex-made-up had not ended 1.3 seconds after it began and was stopped.",
    ),
  ]);
  assert.ok(Date.now() - started >= 1_250, `killed after ${Date.now() - started} ms`);
  await until(() => hung.waits().every((entry) => !alive(entry.pid)), "the hung wait to be killed and reaped");
});

test("agent_whisker_wait: one wait at a time; a new call replaces it, stop ends it, and so do the session's end and start", {
  skip: PI_NOT_ON_WINDOWS,
}, async (t) => {
  // A replaced or stopped wait is killed and sends nothing; the answer names the wait that was stopped.
  const createExtension = await factory();
  const w = waitWorld(t, () => "exec sleep 30");
  const fake = fakePi(w.base);
  createExtension(deps(w))(fake.pi);
  await fake.start();
  const pidOf = async (n: number) => {
    await until(() => w.waits().length >= n, `wait ${n} to start`);
    return w.waits()[n - 1]?.pid ?? 0;
  };

  await fake.wait({ session: "codex-first" });
  const first = await pidOf(1);
  assert.deepEqual(await fake.wait({ session: "codex-second", quiet: 60 }), {
    text: `The wait for new entries in the session codex-first is stopped. Waiting for the session codex-second to be quiet for 60 seconds, for at most 600 seconds; ${AFTER}`,
    isError: false,
  });
  const second = await pidOf(2);
  await until(() => !alive(first), "the replaced wait to be killed");
  assert.ok(alive(second), "the new wait runs");
  assert.deepEqual(await fake.wait({ stop: true }), {
    text: "The wait for the session codex-second to be quiet for 60 seconds is stopped; no wait is running.",
    isError: false,
  });
  await until(() => !alive(second), "the stopped wait to be killed");
  assert.deepEqual(await fake.wait({ stop: true }), { text: "No wait was running.", isError: false });

  await fake.wait({ new: true });
  const third = await pidOf(3);
  await fake.shutdown();
  await until(() => !alive(third), "session_shutdown to kill the wait");
  await fake.start();
  await fake.wait({ session: "codex-fourth" });
  const fourth = await pidOf(4);
  await fake.start();
  await until(() => !alive(fourth), "a new session_start to kill the wait");
  assert.deepEqual(await fake.wait({ stop: true }), { text: "No wait was running.", isError: false });
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.deepEqual(fake.sent(), [], "a replaced or stopped wait sends nothing");
});

test("agent_whisker_wait: a child that ignores SIGTERM is killed limits.stop after a stop, and at once at session_shutdown", {
  skip: PI_NOT_ON_WINDOWS,
}, async (t) => {
  // The child ignores SIGTERM (the ignore survives exec), as a wait stuck before its next pause would. Replaced,
  // stopped or stopped by a new session's start, it is killed limits.stop later; session_shutdown kills every child
  // still alive at once, a stopped one within its grace too, since pi may exit before the grace ends.
  const createExtension = await factory();
  const deaf = waitWorld(t, () => "trap '' TERM; exec sleep 30");
  const pidOf = async (w: ReturnType<typeof waitWorld>, n: number) => {
    await until(() => w.waits().length >= n, `wait ${n} to start`);
    return w.waits()[n - 1]?.pid ?? 0;
  };
  const fake = fakePi(deaf.base);
  createExtension(deps(deaf, { ...LIMITS, stop: 300 }))(fake.pi);
  await fake.start();
  await fake.wait({ session: "codex-first" });
  const first = await pidOf(deaf, 1);
  await fake.wait({ session: "codex-second" });
  const second = await pidOf(deaf, 2);
  await until(() => !alive(first), "the replaced wait to be killed");
  assert.ok(alive(second), "the new wait runs");
  await fake.wait({ stop: true });
  await until(() => !alive(second), "the stopped wait to be killed");
  await fake.wait({ new: true });
  const third = await pidOf(deaf, 3);
  await fake.start();
  await until(() => !alive(third), "the wait stopped by a new session's start to be killed");

  const late = waitWorld(t, () => "trap '' TERM; exec sleep 30");
  const ending = fakePi(late.base);
  createExtension(deps(late, { ...LIMITS, stop: 60_000 }))(ending.pi);
  await ending.start();
  await ending.wait({ session: "codex-first" });
  const replaced = await pidOf(late, 1);
  await ending.wait({ session: "codex-second" });
  const running = await pidOf(late, 2);
  assert.equal(await ending.shutdown(), undefined);
  await until(() => !alive(replaced) && !alive(running), "session_shutdown to kill both waits within the grace");
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.deepEqual([...fake.sent(), ...ending.sent()], [], "a stopped or killed wait sends nothing");
});

test("agent_whisker_wait: arguments that fit no wait, and a missing launcher, are refused at once and start nothing", {
  skip: PI_NOT_ON_WINDOWS,
}, async (t) => {
  const createExtension = await factory();
  const w = waitWorld(t, () => "exit 0");
  const fake = fakePi(w.base);
  createExtension(deps(w))(fake.pi);
  await fake.start();
  for (const params of [
    {},
    { quiet: 5 },
    { session: "a", new: true },
    { new: true, quiet: 5 },
    { session: "a", harness: "codex" },
  ]) {
    const answer = await fake.wait(params);
    assert.deepEqual(
      answer,
      {
        text: "Give session (and quiet), or new: true (and harness), or stop: true.",
        isError: true,
      },
      JSON.stringify(params),
    );
  }
  for (const timeout of [0, 7_201, 2.5]) {
    assert.deepEqual(await fake.wait({ session: "a", timeout }), {
      text: "timeout is 1 to 7200 seconds.",
      isError: true,
    });
  }
  assert.deepEqual(w.waits(), [], "no wait was started");

  const bare = world(t);
  const lost = fakePi(bare.base);
  createExtension(deps(bare))(lost.pi);
  assert.deepEqual(await lost.wait({ session: "a" }), {
    text: "agent-whisker is not on the PATH pi was started with; no wait was started.",
    isError: true,
  });
  const locked = world(t);
  locked.launcher("exit 0");
  chmodSync(join(locked.bin, "agent-whisker"), 0o644);
  const denied = fakePi(locked.base);
  createExtension(deps(locked))(denied.pi);
  assert.deepEqual(await denied.wait({ new: true }), {
    text: "agent-whisker could not be started (EACCES); no wait was started.",
    isError: true,
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual([...fake.sent(), ...lost.sent(), ...denied.sent()], []);

  // A sendMessage that throws (pi's runtime after a session's replacement) escapes nowhere.
  const quick = waitWorld(t, (file) => `cat '${file("line")}'`);
  const stale = fakePi(quick.base);
  stale.pi.sendMessage = () => {
    throw new Error("This extension ctx is stale");
  };
  createExtension(deps(quick))(stale.pi);
  await stale.start();
  await stale.wait({ session: "codex-made-up" });
  await until(() => quick.waits().length === 1 && !alive(quick.waits()[0]?.pid ?? 0), "the wait to end");
  await new Promise((resolve) => setTimeout(resolve, 100));
});

test("agent_whisker_wait's declaration: what every run of the model pays for it", async () => {
  // pi declares a tool to the model by name, description and parameters (a JSON Schema). The description is at most
  // two sentences, the harness names are core's session sources, and the bytes are pinned so that a change is a choice.
  const createExtension = await factory();
  const fake = fakePi("/made-up");
  createExtension({ ...deps({ env: {} }) })(fake.pi);
  const tool = fake.tools.get("agent_whisker_wait");
  assert.ok(tool);
  assert.ok((tool.description.match(/[.!?](\s|$)/g) ?? []).length <= 2, tool.description);
  const parameters = tool.parameters as { properties: Record<string, { enum?: readonly string[] }> };
  assert.deepEqual(Object.keys(parameters.properties), ["session", "quiet", "new", "harness", "timeout", "stop"]);
  assert.deepEqual(parameters.properties.harness?.enum, [...core.HARNESSES]);
  assert.deepEqual(tool.annotations, { readOnlyHint: true });
  const declared = JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.parameters });
  assert.equal(Buffer.byteLength(tool.description), DESCRIPTION_BYTES, tool.description);
  assert.equal(Buffer.byteLength(declared), DECLARATION_BYTES, declared);
});

/** agent_whisker_wait's description and its whole declaration (name, description, parameters), in bytes. */
const DESCRIPTION_BYTES = 289;
const DECLARATION_BYTES = 1_042;

test("agent_whisker_wait with this checkout's agent-whisker: an entry added to a session ends the wait with its line", {
  skip: PI_NOT_ON_WINDOWS,
}, async (t) => {
  // The real command, not a stub: a made-up Claude Code session collected into a made-up store, then one more pair of
  // entries in its file; the message is the line `sessions wait` printed, with the call that reads them.
  const createExtension = await factory();
  const s = sessionWorld(t);
  const garden = dirAt(s.work, "garden");
  const native = "1b1b1b1b-0000-4000-8000-00000000001b";
  const file = claudeSession(s, {
    native,
    cwd: garden,
    title: "Made-up beds",
    entries: 4,
    start: "2026-11-20T09:00:00.000Z",
  });
  sync(s);
  const w = world(t);
  w.cli();
  const env = { ...w.env, HOME: s.homeDir, AGENT_WHISKER_HOME: s.store };
  const fake = fakePi(garden);
  createExtension(deps({ env }))(fake.pi);
  await fake.start();
  const answer = await fake.wait({ session: native, timeout: 30 });
  assert.equal(answer.isError, false, answer.text);
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  grow(file, 4, 2, "2026-11-20T10:00:00.000Z");
  const [sent] = await sentWithin(fake, 20_000);
  assert.deepEqual(sent?.options, { triggerTurn: true });
  assert.match(
    sent?.message.content ?? "",
    /^agent-whisker: the Claude Code session "Made-up beds" has 2 new entries \(4 → 6\); session_read \{"session":"[^"]+","from":4\} reads them\.$/u,
  );
});

test("without agent-whisker or taskstate on the PATH every handler resolves, adds nothing and changes no command", async (t) => {
  const createExtension = await factory();
  const w = world(t);
  const fake = fakePi(w.base);
  createExtension(deps(w))(fake.pi);
  await assert.doesNotReject(fake.start());
  assert.deepEqual(fake.take(), [MISSING], "the start check names the missing launcher, once");
  assert.deepEqual(await fake.run(), {});
  assert.deepEqual(await fake.bash("taskstate show"), { result: undefined, command: "taskstate show" });
  await assert.doesNotReject(fake.settled());
  await assert.doesNotReject(fake.shutdown());
  assert.deepEqual(await fake.run(), {});
  assert.deepEqual(fake.take(), []);
});

test("with this checkout's taskstate and agent-whisker as the commands pi's PATH finds", async (t) => {
  // The extension against the real commands, not stubs: this checkout's taskstate and `agent-whisker hook pi`.
  const createExtension = await factory();

  await t.test("taskstate hook session-start, prompt and pre-bash pi", { skip: PI_NOT_ON_WINDOWS }, async (t) => {
    const w = world(t);
    w.tasks();
    const taskstate = (...args: string[]) => {
      const r = spawnSync(join(w.bin, "taskstate"), args, {
        cwd: w.base,
        env: { ...w.env, AGENT_WHISKER_TASK_SESSION: SESSION },
        encoding: "utf8",
        timeout: 30_000,
      });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout;
    };
    const first = fakePi(w.base, "first-session");
    createExtension(deps(w))(first.pi);
    await first.start();
    assert.equal((await first.run()).agent_whisker_task, undefined);
    await first.settled();
    assert.deepEqual(await first.run(), {}, "no task is proposed");
    const opened = taskstate("open", "A made-up goal");
    const task = /\bT\d+\b/.exec(opened)?.[0];
    assert.ok(task, opened);
    taskstate("expect", "A made-up expectation", "--core", "--task", task);
    const fake = fakePi(w.base);
    createExtension(deps(w))(fake.pi);
    await fake.start();
    const view = (await fake.run()).agent_whisker_task ?? "";
    assert.match(view, /^Task T\d+: "A made-up goal"$/m);
    assert.match(view, /^- E\d+ \(core\): "A made-up expectation"$/m);

    taskstate("expect", "A second made-up expectation", "--task", task);
    await fake.settled();
    let latest = "";
    const deadline = Date.now() + 10_000;
    while (!latest.includes("A second made-up expectation") && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      latest = (await fake.run()).agent_whisker_task ?? "";
    }
    assert.match(latest, /A second made-up expectation/, "the view after the run's end replaced the section");
    // Closed by the session itself: the first run after it has no task section.
    taskstate("close", task);
    await fake.settled();
    assert.deepEqual(await fake.run(), {}, "the run after the close shows no view");
    // The new pi session gets its own binding without an explicit attach.
    const other = /\bT\d+\b/.exec(taskstate("open", "Another made-up goal"))?.[0];
    const freshId = "0b0b0b0b-0000-4000-8000-0000000000bb";
    const fresh = fakePi(w.base, freshId);
    createExtension(deps(w))(fresh.pi);
    await fresh.start();
    assert.ok((await fresh.run()).agent_whisker_task?.startsWith(`Task ${other}: "Another made-up goal"\n`));
    assert.equal(JSON.parse(readFileSync(join(w.base, "task", "sessions", `${freshId}.json`), "utf8")).task, other);

    assert.deepEqual(await fake.bash("taskstate show"), {
      result: undefined,
      command: "export AGENT_WHISKER_TASK_AGENT='main'\ntaskstate show",
    });
    for (const command of [
      "AGENT_WHISKER_TASK_AGENT=me taskstate show",
      'declare -x "AGENT_WHISKER_TASK_AGENT"=me; taskstate show',
      "printf -v PI_SESSION_ID %s other; taskstate show",
    ]) {
      const denied = await fake.bash(command);
      assert.equal(denied.result?.block, true, command);
      assert.equal(typeof denied.result?.reason, "string");
      assert.equal(denied.command, command);
    }
  });

  await t.test("agent-whisker hook pi", { skip: PI_NOT_ON_WINDOWS }, async (t) => {
    // Earlier main sessions in the session's directory: the section is the command's own answer to the same input,
    // as plain text, with the session tool spelled as a pi model calls it. Without a data directory: no section.
    const s = sessionWorld(t);
    const garden = dirAt(s.work, "garden");
    claudeSession(s, {
      native: "1b1b1b1b-0000-4000-8000-00000000001b",
      cwd: garden,
      entries: 4,
      start: "2026-11-20T09:00:00.000Z",
      title: "Made-up beds",
    });
    codexSession(s, {
      native: "2c2c2c2c-0000-4000-8000-00000000002c",
      cwd: garden,
      entries: 3,
      start: "2026-11-24T22:00:00.000Z",
      title: "Made-up seeds",
    });
    sync(s);
    const w = world(t);
    w.cli();
    const env = { ...w.env, HOME: s.homeDir, AGENT_WHISKER_HOME: s.store };
    const fake = fakePi(garden);
    createExtension(deps({ env }))(fake.pi);
    await fake.start();
    const text = (await fake.run()).agent_whisker;
    const direct = spawnSync(join(w.bin, "agent-whisker"), ["hook", "pi"], {
      input: JSON.stringify({ hook_event_name: "SessionStart", session_id: SESSION, cwd: garden }),
      encoding: "utf8",
      timeout: 30_000,
      env,
    });
    assert.equal(direct.status, 0, direct.stderr);
    assert.equal(text, direct.stdout.trimEnd());
    assert.ok(text !== undefined && text !== "" && !text.startsWith("{"), `plain text: ${text}`);
    assert.match(text, /mcp__agent_whisker__session_search/);

    const bare = fakePi(garden);
    createExtension(deps({ env: { ...env, AGENT_WHISKER_HOME: join(w.base, "none") } }))(bare.pi);
    await bare.start();
    assert.deepEqual(await bare.run(), {});
  });
});

/**
 * Parses herdr-plugin.toml into top-level key/value pairs and ordered arrays of [[table]] entries.
 * Supports only this manifest's subset: comments outside strings, array tables, and JSON-compatible
 * strings/string arrays. Unexpected syntax fails rather than being silently ignored.
 * At most 4096 lines keeps loops bounded.
 */
function parseManifest(text: string): {
  top: Record<string, unknown>;
  tables: Record<string, Record<string, unknown>[]>;
} {
  const lines = text.split("\n");
  assert.ok(lines.length <= 4096, "the manifest is not this long");
  const top: Record<string, unknown> = {};
  const tables: Record<string, Record<string, unknown>[]> = {};
  let current = top;
  for (const line of lines) {
    // Strip comments by scanning characters outside double quotes; this manifest uses neither single quotes nor escaped quotes.
    let inString = false;
    let end = line.length;
    for (let i = 0; i < line.length; i += 1) {
      if (line[i] === '"') inString = !inString;
      else if (line[i] === "#" && !inString) {
        end = i;
        break;
      }
    }
    const body = line.slice(0, end).trim();
    if (body === "") continue;
    const header = /^\[\[([a-z_]+)\]\]$/.exec(body);
    if (header) {
      const name = header[1] ?? "";
      current = {};
      tables[name] ??= [];
      tables[name].push(current);
      continue;
    }
    const pair = /^([a-z_]+) = (.+)$/.exec(body);
    assert.ok(pair, `a manifest line this test does not know: ${body}`);
    const key = pair[1] ?? "";
    assert.ok(!Object.hasOwn(current, key), `key ${key} repeats`);
    current[key] = JSON.parse(pair[2] ?? "");
  }
  return { top, tables };
}

/** The files a copy in the package keeps byte for byte equal to, by their path in the package and in the repository. */
const COPIES: readonly (readonly [string, string])[] = [
  ["LICENSE", "LICENSE"],
  [join("skills", "task-state", "SKILL.md"), join("packages", "claude-plugin", "skills", "task-state", "SKILL.md")],
  [join("agents", "review.md"), join("packages", "claude-plugin", "agents", "review.md")],
  ["review-perspectives.md", join("packages", "claude-plugin", "review-perspectives.md")],
];

test("the package manifests: pi finds the extension and the skill in its package and at the repository root; Herdr's commands", async () => {
  // The extension's package.json is publishable (not private, a version, no dependency) and names the extension and
  // the skills directory for pi; the root package.json names the same, since a Git install makes the repository's
  // root the package. npm packs only the package's directory, so the package carries copies, byte for byte, of the
  // root LICENSE and of the Claude Code plugin's skill and review files, in the plugin's layout, so that a path from
  // one of them to another holds in both. The whole Herdr manifest is compared, so a missing or extra key fails.
  const packages = join(REPO, "packages");
  const pkgRoot = join(packages, "pi-extension");
  const pkg = JSON.parse(readFileSync(join(pkgRoot, "package.json"), "utf8"));
  const root = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8"));
  assert.equal(pkg.private, undefined, "the package can be published");
  assert.equal(pkg.version, root.version);
  assert.equal(pkg.license, "MIT");
  assert.deepEqual(pkg.keywords, ["pi-package"]);
  assert.deepEqual(pkg.pi, { extensions: ["./src/extension.ts"], skills: ["./skills"] });
  assert.deepEqual(pkg.exports, { ".": "./src/index.ts" });
  for (const field of ["dependencies", "peerDependencies", "devDependencies"]) {
    assert.equal(pkg[field], undefined, `no ${field}: the extension starts the launcher and imports none of them`);
  }
  for (const [copy, source] of COPIES) {
    assert.deepEqual(
      readFileSync(join(pkgRoot, copy)),
      readFileSync(join(REPO, source)),
      `packages/pi-extension/${copy} is a copy of ${source}: copy it again (cp ${source} packages/pi-extension/${copy})`,
    );
  }
  assert.deepEqual(root.pi, {
    extensions: ["./packages/pi-extension/src/extension.ts"],
    skills: ["./packages/pi-extension/skills"],
  });
  assert.equal(join(REPO, root.pi.skills[0]), join(pkgRoot, pkg.pi.skills[0]));
  const extensionPath = join(REPO, root.pi.extensions[0]);
  assert.equal(extensionPath, join(pkgRoot, pkg.pi.extensions[0]));
  const extension = await import(pathToFileURL(extensionPath).href);
  const entry = await import("../../packages/pi-extension/src/index.ts");
  assert.equal(typeof extension.default, "function");
  assert.equal(entry.default, extension.default);
  assert.equal(entry.createExtension, extension.createExtension);

  const toml = readFileSync(join(packages, "herdr-plugin", "herdr-plugin.toml"), "utf8");
  assert.deepEqual(parseManifest(toml), {
    top: {
      id: "agent-whisker",
      name: "agent-whisker",
      version: root.version,
      min_herdr_version: "0.9.0",
      platforms: ["macos"],
    },
    tables: {
      events: [{ on: "pane.agent_status_changed", command: ["agent-whisker", "nudge", "--from-herdr"] }],
      startup: [{ command: ["agent-whisker", "service", "ensure"] }],
    },
  });
  assert.doesNotMatch(toml, /Do not link|before phase 1|阶段 1 之前/u);
});

test("npm packs the extension, its guides, the skill and the review files, and nothing else", {
  skip: PI_NOT_ON_WINDOWS,
}, (t) => {
  // What an npm install of the package gets. npm runs with its cache and home in a temporary directory, offline and
  // without scripts, and packs nothing to disk (--dry-run).
  const scratch = realpathSync(tempDir(t));
  const r = spawnSync("npm", ["pack", "--dry-run", "--json", "--offline", "--ignore-scripts"], {
    cwd: join(REPO, "packages", "pi-extension"),
    encoding: "utf8",
    timeout: 60_000,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: scratch,
      npm_config_cache: join(scratch, "cache"),
      npm_config_update_notifier: "false",
    },
  });
  assert.equal(r.status, 0, r.stderr);
  const [packed] = JSON.parse(r.stdout) as { files: { path: string }[] }[];
  assert.deepEqual(packed?.files.map((file) => file.path).sort(), [
    "LICENSE",
    "README.md",
    "README.zh-CN.md",
    "agents/review.md",
    "package.json",
    "review-perspectives.md",
    "skills/task-state/SKILL.md",
    "src/extension.ts",
    "src/index.ts",
  ]);
});
