// The dsh plugin (packages/dsh-plugin/index.js) on a made-up Cordis context: the events, services and fields it reads
// are given by hand as dsh 0.2.2-rc.5 and 0.2.3-alpha.2 give them, and its commands are made-up shell scripts in a
// temporary directory that log their arguments and stdin. What is shown: the start line and the view as two contexts
// of the root session, the root's view in a subagent, the view refreshed at a prompt and at a turn's end, the two shell
// variables, the refusal of a command that sets them, the nudge, the load record, and the hard rule: a missing
// service, one that throws, a child that hangs, one that fails, an event with fields missing, none of which throws or
// leaves a rejection. Node built-ins only, so the file also runs on dsh's Node 24.
import assert from "node:assert/strict";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { pathToFileURL } from "node:url";

/** Why the tests named with it are skipped on Windows. */
const HOOKS_NOT_ON_WINDOWS =
  process.platform === "win32" &&
  "taskstate and the programs' hooks run POSIX shell lines, and their Windows form is not built yet";

const PLUGIN = join(import.meta.dirname, "..", "..", "packages", "dsh-plugin", "index.js");

type Listener = (...args: unknown[]) => unknown;
/** The part of a Cordis context the plugin uses. */
type Ctx = {
  on(event: string, listener: Listener): void;
  inject(services: string[], callback: (scoped: Record<string, unknown>) => void): void;
  get(service: string): unknown;
};
type Deps = {
  launcher: string;
  taskstate: string;
  env: NodeJS.ProcessEnv;
  limits: { hook: number };
  now?: () => number;
};
type PluginModule = {
  name: unknown;
  apply: unknown;
  createPlugin: (deps: Deps) => (ctx: unknown, config?: unknown) => void;
};
/** A systemPrompt.context registration as the plugin makes it. */
type Context = { name: string; order: number; interpolate?: boolean; text: (assembly: unknown) => string };
/** A shellEnv.register registration as the plugin makes it. */
type Contributor = {
  name: string;
  variables: Record<string, { description: string }>;
  resolve: (execution: unknown) => Record<string, string>;
};

function isPluginModule(value: unknown): value is PluginModule {
  return (
    typeof value === "object" && value !== null && "createPlugin" in value && typeof value.createPlugin === "function"
  );
}

async function load(): Promise<PluginModule> {
  const loaded: unknown = await import(pathToFileURL(PLUGIN).href);
  assert.ok(isPluginModule(loaded), "the plugin exports createPlugin");
  return loaded;
}

/** A temporary directory removed when the test ends. */
function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "dsh-plugin-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 }));
  return dir;
}

/**
 * Made-up commands in dir/bin: `agent-whisker` and `taskstate` log their arguments to dir/log and their stdin to
 * dir/input-<command>, then print dir/answers/<hook name> (`hook dsh` gives "start"; `taskstate hook <name> dsh` gives
 * <name>); `hang` sleeps past any bound; `fail` prints and exits 1. Their home and task state are temporary.
 */
function commands(t: TestContext): {
  dir: string;
  deps: (o?: Partial<Deps>) => Deps;
  answer(name: string, text: string): void;
  log(): string[];
} {
  const dir = tempDir(t);
  const bin = join(dir, "bin");
  mkdirSync(bin);
  mkdirSync(join(dir, "answers"));
  const script = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  script(
    "agent-whisker",
    'printf "agent-whisker %s\\n" "$*" >> "$DIR/log"\nif [ "$1" = hook ]; then cat > "$DIR/input-agent-whisker"; cat "$DIR/answers/start" 2>/dev/null; fi; exit 0',
  );
  script(
    "taskstate",
    'printf "taskstate %s\\n" "$*" >> "$DIR/log"\ncat > "$DIR/input-taskstate"\ncat "$DIR/answers/$2" 2>/dev/null; exit 0',
  );
  script("hang", "exec sleep 30");
  script("fail", 'echo "fail $*" >> "$DIR/log"; cat > /dev/null; echo "Task T1: half an answer"; exit 1');
  return {
    dir,
    deps: (o = {}) => ({
      launcher: join(bin, "agent-whisker"),
      taskstate: join(bin, "taskstate"),
      env: { DIR: dir, HOME: dir, AGENT_WHISKER_TASK_STATE: "on", AGENT_WHISKER_TASK_HOME: dir, PATH: "/usr/bin:/bin" },
      limits: { hook: 3_000 },
      ...o,
    }),
    answer: (name, text) => {
      writeFileSync(join(dir, "answers", name), text);
      if (name !== "start") appendFileSync(join(dir, "state.jsonl"), "{}\n");
    },
    log: () => (existsSync(join(dir, "log")) ? readFileSync(join(dir, "log"), "utf8").trim().split("\n") : []),
  };
}

/** A made-up dsh: the listeners the plugin registered, and the contexts and contributors its services received. */
type Dsh = {
  ctx: Ctx;
  contexts: Context[];
  contributors: Contributor[];
  emit(event: string, ...args: unknown[]): unknown[];
  waterfall(event: string, payload: unknown): Promise<unknown>;
};

/**
 * A made-up Cordis context. services: what inject hands its callback (left out: never called, as for a service that
 * is never provided) and get returns; by default a systemPrompt and a shellEnv that record each registration.
 */
function dsh(services?: Record<string, unknown>): Dsh {
  const listeners = new Map<string, Listener[]>();
  const contexts: Context[] = [];
  const contributors: Contributor[] = [];
  const given = services ?? {
    systemPrompt: { context: (c: Context) => contexts.push(c) },
    shellEnv: { register: (c: Contributor) => contributors.push(c) },
  };
  const ctx: Ctx = {
    on: (event, listener) => listeners.set(event, [...(listeners.get(event) ?? []), listener]),
    inject: (names, callback) => {
      if (names.every((n) => n in given)) callback(given);
    },
    get: (name) => given[name],
  };
  return {
    ctx,
    contexts,
    contributors,
    emit: (event, ...args) => (listeners.get(event) ?? []).map((listener) => listener(...args)),
    waterfall: async (event, payload) => {
      const [listener, ...more] = listeners.get(event) ?? [];
      assert.equal(more.length, 0, `one ${event} listener`);
      return listener === undefined ? "next" : await listener(payload, async () => "next");
    },
  };
}

/** A made-up agent whose session header holds id and the given fields. */
const agent = (id: string, header: Record<string, unknown> = {}) => ({ session: { header: { id, ...header } } });

/** The text a registered context gives an assembly for agent; a context not registered fails the test. */
function textOf(d: Dsh, name: string, of: unknown): string {
  const context = d.contexts.find((c) => c.name === name);
  assert.ok(context, `the context ${name} is registered`);
  return context.text({ agent: of });
}

/** Polls until check() holds, for at most ms. */
async function until(check: () => boolean, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    assert.ok(Date.now() < deadline, "the condition did not hold in time");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Fails the test on any unhandled rejection or uncaught exception while it runs. */
function noStrayErrors(t: TestContext): void {
  const seen: unknown[] = [];
  const note = (error: unknown) => seen.push(error);
  process.on("unhandledRejection", note);
  process.on("uncaughtException", note);
  t.after(() => {
    process.off("unhandledRejection", note);
    process.off("uncaughtException", note);
    assert.deepEqual(seen, [], "an unhandled rejection or uncaught exception");
  });
}

/** The kind of a waterfall's answer: a decision's kind, or the answer itself. */
const kindOf = (answer: unknown): unknown =>
  typeof answer === "object" && answer !== null && "kind" in answer ? answer.kind : answer;

/** The refusal's text, the plugin's own words (the test's copy). */
const REFUSAL =
  "DSH_AGENT_WHISKER_TASK_SESSION and DSH_AGENT_WHISKER_TASK_AGENT are set by agent-whisker's plugin for each shell call, and AGENT_WHISKER_TASK_MODEL by the command that started dsh; run the command without setting them, AGENT_WHISKER_TASK_AGENT, ANTIGRAVITY_SOURCE_METADATA, or a session variable taskstate reads before them (AGENT_WHISKER_TASK_SESSION, CODEX_SESSION_ID, PI_SESSION_ID, ANTIGRAVITY_CONVERSATION_ID)";

/**
 * Session ids as dsh 0.2.2-rc.5 gives them: a root session's is `session-<uuid>`, a subagent's a bare `<uuid>`; the
 * stray child's parent was never seen.
 */
const ROOT = "session-6a6a6a6a-0000-4000-8000-00000000006a";
const CHILD = "7b7b7b7b-0000-4000-8000-00000000007b";
const GRANDCHILD = "8c8c8c8c-0000-4000-8000-00000000008c";
const STRAY = "9d9d9d9d-0000-4000-8000-00000000009d";
const STRAY_PARENT = "session-5e5e5e5e-0000-4000-8000-00000000005e";

const START = "agent-whisker has 2 earlier main sessions recorded in this directory, active on 2026-11-26; …";
const VIEW = 'Task T1: "prune the roses"\nExpectations: none recorded';

test("the module is a Cordis plugin: name and apply, no default export", async () => {
  const loaded: unknown = await import(pathToFileURL(PLUGIN).href);
  assert.ok(typeof loaded === "object" && loaded !== null);
  assert.equal("default" in loaded, false);
  const m = await load();
  assert.equal(m.name, "agent-whisker");
  assert.equal(typeof m.apply, "function");
  // The nearest package.json decides admission: no dsh peer, no engines.dsh, and ESM for a plain .js file.
  const manifest = JSON.parse(readFileSync(join(PLUGIN, "..", "package.json"), "utf8"));
  const workspace = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
  assert.equal(manifest.version, workspace.version);
  assert.equal(manifest.type, "module");
  assert.equal(manifest.peerDependencies?.dsh, undefined);
  assert.equal(manifest.engines?.dsh, undefined);
});

test("default dsh startup gives retrieval hints without launching taskstate or registering a writer", {
  skip: HOOKS_NOT_ON_WINDOWS,
}, async (t) => {
  const { createPlugin } = await load();
  const c = commands(t);
  const deps = c.deps();
  delete deps.env.AGENT_WHISKER_TASK_STATE;
  c.answer("start", START);
  c.answer("session-start", VIEW);
  const d = dsh();
  createPlugin(deps)(d.ctx);
  const root = agent(ROOT, { cwd: c.dir });
  d.emit("agent/created", { agent: root, source: "startup" });
  await d.waterfall("agent/pre-step", { agent: root, messages: [{}] });
  assert.deepEqual(
    d.contexts.map((c) => c.name),
    ["agent-whisker:start"],
  );
  assert.deepEqual(d.contributors, []);
  assert.equal(textOf(d, "agent-whisker:start", root), START);
  assert.deepEqual(c.log(), ["agent-whisker hook dsh"]);
});

test("a root session's start line and view are two contexts; a subagent gets the root's view and no start line", {
  skip: HOOKS_NOT_ON_WINDOWS,
}, async (t) => {
  noStrayErrors(t);
  const { createPlugin } = await load();
  const c = commands(t);
  c.answer("start", `${START}\n`);
  c.answer("session-start", `${VIEW}\n`);
  mkdirSync(join(c.dir, "sessions"));
  writeFileSync(join(c.dir, "sessions", `${ROOT}.json`), JSON.stringify({ task: "T1" }));
  const d = dsh();
  let now = 0;
  createPlugin(c.deps({ now: () => now }))(d.ctx);
  assert.deepEqual(
    d.contexts.map(({ name, order, interpolate }) => ({ name, order, interpolate })),
    [
      { name: "agent-whisker:start", order: 900, interpolate: false },
      { name: "agent-whisker:task", order: 901, interpolate: false },
    ],
  );
  const root = agent(ROOT, { cwd: c.dir });
  const child = agent(CHILD, { origin: "subagent", parentSession: ROOT, cwd: c.dir });
  const grandchild = agent(GRANDCHILD, { origin: "subagent", parentSession: CHILD });
  // agent/created returns at once; the answers are waited for by the first step that takes a prompt.
  assert.deepEqual(d.emit("agent/created", { agent: root, source: "startup" }), [undefined]);
  d.emit("agent/created", { agent: child, source: "startup" });
  d.emit("agent/created", { agent: grandchild, source: "startup" });
  assert.equal(await d.waterfall("agent/pre-step", { agent: root, messages: [{}], turn: 1, step: 1 }), "next");
  const input = { hook_event_name: "SessionStart", session_id: ROOT, cwd: c.dir };
  assert.deepEqual(JSON.parse(readFileSync(join(c.dir, "input-agent-whisker"), "utf8")), input);
  assert.deepEqual(JSON.parse(readFileSync(join(c.dir, "input-taskstate"), "utf8")), input);
  // The two start answers run at once; the prompt's waits for them.
  assert.deepEqual(c.log().slice(0, 2).sort(), ["agent-whisker hook dsh", "taskstate hook session-start dsh"]);
  assert.deepEqual(c.log().slice(2), ["taskstate hook prompt dsh"]);
  assert.equal(textOf(d, "agent-whisker:start", root), START);
  assert.equal(textOf(d, "agent-whisker:task", root), VIEW);
  for (const sub of [child, grandchild]) {
    assert.equal(textOf(d, "agent-whisker:start", sub), "");
    assert.equal(textOf(d, "agent-whisker:task", sub), VIEW);
  }
  // A step that takes no new message (after a tool call) and a subagent's step ask nothing.
  await d.waterfall("agent/pre-step", { agent: root, messages: [], turn: 1, step: 2 });
  await d.waterfall("agent/pre-step", { agent: child, messages: [{}], turn: 1, step: 1 });
  assert.equal(c.log().length, 3);
  // At a prompt the view changes only when taskstate gives one (it gives none when unchanged).
  c.answer("prompt", 'Task T1: "prune the roses"\n- E1: "the roses are pruned"\n');
  await d.waterfall("agent/pre-step", { agent: root, messages: [{}], turn: 2, step: 1 });
  assert.equal(textOf(d, "agent-whisker:task", child), 'Task T1: "prune the roses"\n- E1: "the roses are pruned"');
  c.answer("prompt", "");
  await d.waterfall("agent/pre-step", { agent: root, messages: [{}], turn: 3, step: 1 });
  assert.match(textOf(d, "agent-whisker:task", root), /- E1: "the roses are pruned"$/);
  // At a turn's end: a nudge, and the whole view again, which empties it when taskstate gives none (task closed).
  c.answer("session-start", "");
  d.emit("agent/status", { agent: root, status: "idle" });
  await until(() => c.log().filter((l) => l === "taskstate hook session-start dsh").length === 2);
  await d.waterfall("agent/pre-step", { agent: root, messages: [{}], turn: 4, step: 1 });
  assert.equal(textOf(d, "agent-whisker:task", root), "");
  assert.ok(c.log().includes("agent-whisker nudge"));
  // A root's end nudges; a subagent's idle nudges, its end does not.
  const nudges = () => c.log().filter((l) => l === "agent-whisker nudge").length;
  const before = nudges();
  now += 2_000;
  d.emit("agent/status", { agent: child, status: "idle" });
  d.emit("agent/status", { agent: child, status: "running" });
  d.emit("agent/disposed", { agent: child });
  now += 2_000;
  d.emit("agent/disposed", { agent: root });
  await until(() => nudges() === before + 2);
  assert.equal(textOf(d, "agent-whisker:task", root), "");
});

test("pre-step spawns no child for absent or unchanged state and keeps each root's own view", {
  skip: HOOKS_NOT_ON_WINDOWS,
}, async (t) => {
  const { createPlugin } = await load();
  const c = commands(t);
  const deps = c.deps();
  deps.env.AGENT_WHISKER_TASK_HOME = "relative";
  const home = join(c.dir, ".local", "state", "agent-whisker-task");
  mkdirSync(home, { recursive: true });
  const state = join(home, "state.jsonl");
  const d = dsh();
  createPlugin(deps)(d.ctx);
  const roots = [agent(ROOT), agent("other-root")];
  const step = (root: unknown) => d.waterfall("agent/pre-step", { agent: root, messages: [{}] });
  for (const root of roots) d.emit("agent/created", { agent: root });
  await Promise.all(roots.map(step));
  const starts = ["agent-whisker hook dsh", "agent-whisker hook dsh"];
  assert.deepEqual(c.log(), starts);
  await step(roots[0]);
  assert.deepEqual(c.log(), starts);
  writeFileSync(state, "{}\n");
  utimesSync(state, 1, 1);
  const prompt = "taskstate hook prompt dsh";
  for (const [index, root] of roots.entries()) {
    c.answer("prompt", `view ${index}`);
    await Promise.all([step(root), step(root), step(root)]);
  }
  assert.deepEqual(c.log(), [...starts, prompt, prompt]);
  assert.deepEqual(
    roots.map((root) => textOf(d, "agent-whisker:task", root)),
    ["view 0", "view 1"],
  );
  writeFileSync(state, "[]\n");
  utimesSync(state, 1, 1);
  await step(roots[0]);
  assert.deepEqual(c.log(), [...starts, prompt, prompt, prompt]);
  appendFileSync(state, "{}\n");
  await step(roots[0]);
  await step(roots[0]);
  rmSync(state);
  await step(roots[0]);
  assert.deepEqual(c.log(), [...starts, prompt, prompt, prompt, prompt]);
  assert.equal(textOf(d, "agent-whisker:task", roots[0]), "");
});

test("idle and disposal share one leading nudge per two seconds", { skip: HOOKS_NOT_ON_WINDOWS }, async (t) => {
  const { createPlugin } = await load();
  const c = commands(t);
  const d = dsh();
  let now = 0;
  createPlugin(c.deps({ now: () => now }))(d.ctx);
  const root = agent(ROOT);
  d.emit("agent/status", { agent: root, status: "idle" });
  now = 1_999;
  d.emit("agent/disposed", { agent: root });
  d.emit("agent/status", { agent: root, status: "idle" });
  now = 2_000;
  d.emit("agent/disposed", { agent: root });
  await until(() => c.log().length >= 2);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(c.log(), ["agent-whisker nudge", "agent-whisker nudge"]);
});

test("each shell call gets the root session and the writer; a command that sets either is refused", async (t) => {
  noStrayErrors(t);
  const { createPlugin } = await load();
  const c = commands(t);
  const d = dsh();
  createPlugin(c.deps())(d.ctx);
  const [env] = d.contributors;
  assert.ok(env);
  assert.equal(env.name, "agent-whisker");
  assert.deepEqual(Object.keys(env.variables), ["DSH_AGENT_WHISKER_TASK_SESSION", "DSH_AGENT_WHISKER_TASK_AGENT"]);
  const root = agent(ROOT);
  const child = agent(CHILD, { origin: "subagent", parentSession: ROOT });
  const grandchild = agent(GRANDCHILD, { origin: "subagent", parentSession: CHILD });
  d.emit("agent/created", { agent: root, source: "resume" });
  d.emit("agent/created", { agent: child, source: "startup" });
  d.emit("subagent/start", {
    runId: "run-1",
    provider: "spawn",
    parentSessionId: ROOT,
    id: CHILD,
    local: true,
  });
  d.emit("agent/created", { agent: grandchild, source: "startup" });
  const vars = (session: string, writer: string) => ({
    DSH_AGENT_WHISKER_TASK_SESSION: session,
    DSH_AGENT_WHISKER_TASK_AGENT: writer,
  });
  assert.deepEqual(env.resolve({ name: "bash", agent: root }), vars(ROOT, "main"));
  assert.deepEqual(env.resolve({ name: "bash", agent: child }), vars(ROOT, `${CHILD}/spawn`));
  // No subagent/start seen for it: the writer has no provider, which taskstate records as type null.
  assert.deepEqual(env.resolve({ name: "bash", agent: grandchild }), vars(ROOT, `${GRANDCHILD}/`));
  // A subagent whose start the plugin did not see: its parent stands for the root.
  assert.deepEqual(
    env.resolve({ agent: agent(STRAY, { origin: "subagent", parentSession: STRAY_PARENT }) }),
    vars(STRAY_PARENT, `${STRAY}/`),
  );
  // No agent, a child without a parent, a header of another shape, a getter that throws: no variable.
  const throwing = {
    get session() {
      throw new Error("gone");
    },
  };
  for (const execution of [
    {},
    undefined,
    { agent: agent("c", { origin: "subagent" }) },
    { agent: { session: {} } },
    { agent: throwing },
  ]) {
    assert.deepEqual(env.resolve(execution), {});
  }
  // The refusal: a bash or pwsh command that sets one of the variables, AGENT_WHISKER_TASK_AGENT, or a session variable
  // taskstate reads before the plugin's, which would file the entry under that session with no writer.
  const call = (name: string, command: unknown) => d.waterfall("tools/pre-execute", { name, arguments: { command } });
  for (const command of [
    "DSH_AGENT_WHISKER_TASK_AGENT=main taskstate claim done",
    "export DSH_AGENT_WHISKER_TASK_SESSION='root-1'; taskstate attach T1",
    "AGENT_WHISKER_TASK_AGENT=main taskstate claim done",
    "env DSH_AGENT_WHISKER_TASK_AGENT+=x taskstate show",
    "AGENT_WHISKER_TASK_SESSION=other taskstate claim done",
    "CODEX_SESSION_ID=other taskstate claim done",
    "export PI_SESSION_ID=other; taskstate claim done",
    "env ANTIGRAVITY_CONVERSATION_ID=other taskstate claim done",
    // The shells' other ways: the name quoted before `=`, an operand of a builtin that sets or unsets it, printf -v.
    'declare -x "DSH_AGENT_WHISKER_TASK_AGENT"=main; taskstate claim done',
    "env 'DSH_AGENT_WHISKER_TASK_SESSION'=other taskstate claim done",
    "printf -v DSH_AGENT_WHISKER_TASK_AGENT %s main; taskstate claim done",
    "read -r DSH_AGENT_WHISKER_TASK_SESSION < /dev/null; taskstate claim done",
    "env -u DSH_AGENT_WHISKER_TASK_AGENT taskstate claim done",
  ]) {
    assert.deepEqual(await call("bash", command), { kind: "deny", reason: REFUSAL }, command);
  }
  for (const command of [
    "$env:DSH_AGENT_WHISKER_TASK_AGENT = 'main'; taskstate show",
    `\${env:DSH_AGENT_WHISKER_TASK_SESSION} = 'other'; taskstate show`,
    "Set-Item env:DSH_AGENT_WHISKER_TASK_AGENT main; taskstate show",
    "[System.Environment]::SetEnvironmentVariable('AGENT_WHISKER_TASK_SESSION', 'other'); taskstate show",
  ]) {
    assert.deepEqual(await call("pwsh", command), { kind: "deny", reason: REFUSAL }, command);
  }
  // Naming them only, another tool, a command of another shape, or no arguments: left to the others.
  for (const [name, command] of [
    ["bash", "rg DSH_AGENT_WHISKER_TASK_AGENT packages"],
    ["bash", 'echo "$DSH_AGENT_WHISKER_TASK_SESSION"'],
    ["bash", '[ "$DSH_AGENT_WHISKER_TASK_AGENT" = main ] && taskstate show'],
    ["pwsh", "Write-Output $env:DSH_AGENT_WHISKER_TASK_SESSION"],
    ["bash", "taskstate claim done"],
    // A command that does not name taskstate, such as a nested launch of another program, whatever it sets.
    ["bash", "DSH_AGENT_WHISKER_TASK_AGENT=main ./other.sh"],
    ["bash", "env -u AGENT_WHISKER_TASK_SESSION -u AGENT_WHISKER_TASK_AGENT AGENT_WHISKER_TASK_MODEL=m codex exec -"],
    ["read", "DSH_AGENT_WHISKER_TASK_AGENT=main"],
    ["bash", ["DSH_AGENT_WHISKER_TASK_AGENT=main"]],
  ] as const) {
    assert.equal(await call(name, command), "next", String(command));
  }
  assert.equal(await d.waterfall("tools/pre-execute", { name: "bash" }), "next");
  assert.equal(await d.waterfall("tools/pre-execute", undefined), "next");
});

test("the row's config gives the commands' paths; without absolute ones the plugin looks the names up on the PATH", {
  skip: HOOKS_NOT_ON_WINDOWS,
}, async (t) => {
  noStrayErrors(t);
  const { createPlugin } = await load();
  const c = commands(t);
  c.answer("start", `${START}\n`);
  const root = agent(ROOT, { cwd: c.dir });
  // dsh's PATH holds neither command (a dsh started from the Finder): the paths the row's config gives are used.
  const byName: Deps = { ...c.deps(), launcher: "agent-whisker", taskstate: "taskstate" };
  const given = dsh();
  createPlugin(byName)(given.ctx, { launcher: c.deps().launcher, taskstate: c.deps().taskstate, other: 1 });
  given.emit("agent/created", { agent: root, source: "startup" });
  await given.waterfall("agent/pre-step", { agent: root, messages: [{}] });
  assert.equal(textOf(given, "agent-whisker:start", root), START);
  given.emit("agent/status", { agent: root, status: "idle" });
  await until(() => c.log().includes("agent-whisker nudge"));
  // No config, or values that are not absolute paths: the names, here found on the PATH that holds the commands.
  for (const config of [
    undefined,
    null,
    "x",
    { launcher: "agent-whisker", taskstate: 5 },
    { launcher: "bin/agent-whisker" },
  ]) {
    const onPath = dsh();
    createPlugin({ ...byName, env: { ...byName.env, PATH: `${join(c.dir, "bin")}:/usr/bin:/bin` } })(
      onPath.ctx,
      config,
    );
    onPath.emit("agent/created", { agent: root, source: "startup" });
    await onPath.waterfall("agent/pre-step", { agent: root, messages: [{}] });
    assert.equal(textOf(onPath, "agent-whisker:start", root), START, JSON.stringify(config));
  }
  // Neither: the names are not found, and the plugin is silent.
  const none = dsh();
  createPlugin(byName)(none.ctx, {});
  none.emit("agent/created", { agent: root, source: "startup" });
  await none.waterfall("agent/pre-step", { agent: root, messages: [{}] });
  assert.equal(textOf(none, "agent-whisker:start", root), "");
});

test("the load record: the time and dsh's version at each root session's start, one file replaced whole", async (t) => {
  noStrayErrors(t);
  const { createPlugin } = await load();
  const c = commands(t);
  const home = join(c.dir, "dshhome");
  mkdirSync(home);
  const anchor = join(c.dir, "dsh-package.json");
  writeFileSync(anchor, JSON.stringify({ name: "@deepseek-ai/dsh", version: "0.2.2-rc.5" }));
  const profileContext = { name: "web", home, installAnchor: anchor };
  const d = dsh({
    systemPrompt: { context: () => {} },
    shellEnv: { register: () => {} },
    profileContext,
  });
  createPlugin(c.deps())(d.ctx);
  const record = join(home, "agent-whisker-plugin.json");
  const read = (): { at: string; dsh: string | null; session: string } => JSON.parse(readFileSync(record, "utf8"));
  const started = Date.now();
  d.emit("agent/created", { agent: agent(ROOT), source: "startup" });
  await until(() => existsSync(record));
  const first = read();
  assert.deepEqual(Object.keys(first), ["at", "dsh", "session"]);
  assert.deepEqual([first.dsh, first.session], ["0.2.2-rc.5", ROOT]);
  assert.ok(Date.parse(first.at) >= started - 1000 && Date.parse(first.at) <= Date.now(), first.at);
  // A subagent's start writes nothing; the next root's start replaces the record, with no temporary file left.
  writeFileSync(anchor, JSON.stringify({ version: "0.2.3-alpha.2" }));
  d.emit("agent/created", {
    agent: agent(CHILD, { origin: "subagent", parentSession: ROOT }),
    source: "startup",
  });
  d.emit("agent/created", { agent: agent("session-20000000-0000-4000-8000-000000000000"), source: "startup" });
  await until(() => existsSync(record) && read().dsh === "0.2.3-alpha.2");
  assert.deepEqual(readdirSync(home), ["agent-whisker-plugin.json"]);
  // dsh's package.json unreadable: the version is null. dsh's home gone: no record, no error.
  writeFileSync(anchor, "not json");
  d.emit("agent/created", { agent: agent("session-30000000-0000-4000-8000-000000000000"), source: "startup" });
  await until(() => read().dsh === null);
  rmSync(home, { recursive: true });
  d.emit("agent/created", { agent: agent("session-40000000-0000-4000-8000-000000000000"), source: "startup" });
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(existsSync(home), false);
});

test("the hard rule: missing and throwing services, hanging and failing children, events with fields missing", {
  skip: HOOKS_NOT_ON_WINDOWS,
}, async (t) => {
  noStrayErrors(t);
  const { createPlugin } = await load();
  const c = commands(t);
  const root = agent(ROOT, { cwd: c.dir });

  // A context with nothing on it, and one whose on throws for one event: no throw, the other listeners still work.
  for (const ctx of [{}, { on: 1 }, null]) createPlugin(c.deps())(ctx);
  const picky = dsh();
  const on = picky.ctx.on;
  picky.ctx.on = (event, listener) => {
    if (event === "agent/created") throw new Error("no such event");
    on(event, listener);
  };
  createPlugin(c.deps())(picky.ctx);
  const refused = await picky.waterfall("tools/pre-execute", {
    name: "bash",
    arguments: { command: "AGENT_WHISKER_TASK_AGENT=x taskstate show" },
  });
  assert.equal(kindOf(refused), "deny");

  // No service is ever provided: no context, no variable, and the listeners still nudge.
  const bare = dsh({});
  createPlugin(c.deps())(bare.ctx);
  bare.emit("agent/created", { agent: root, source: "startup" });
  assert.equal(await bare.waterfall("agent/pre-step", { agent: root, messages: [{}] }), "next");
  bare.emit("agent/status", { agent: root, status: "idle" });
  await until(() => c.log().includes("agent-whisker nudge"));

  // Services that throw at registration, a profileContext whose fields throw: nothing escapes.
  const failing = dsh({
    systemPrompt: {
      context: () => {
        throw new Error("registry changed");
      },
    },
    shellEnv: {
      register: () => {
        throw new Error("key taken");
      },
    },
    get profileContext() {
      throw new Error("no profile");
    },
  });
  createPlugin(c.deps())(failing.ctx);
  failing.emit("agent/created", { agent: root, source: "startup" });
  assert.equal(await failing.waterfall("agent/pre-step", { agent: root, messages: [{}] }), "next");

  // A child that hangs is killed at the bound: agent/created returns at once, the first step waits no longer than the
  // bound (the start answers and the prompt's, in turn), and the contexts stay empty.
  const hang = join(c.dir, "bin", "hang");
  const slow = dsh();
  createPlugin(c.deps({ launcher: hang, taskstate: hang, limits: { hook: 300 } }))(slow.ctx);
  slow.emit("agent/created", { agent: root, source: "startup" });
  assert.equal(await slow.waterfall("agent/pre-step", { agent: root, messages: [{}] }), "next");
  assert.equal(textOf(slow, "agent-whisker:start", root), "");
  assert.equal(textOf(slow, "agent-whisker:task", root), "");

  // A child that fails keeps the view the session had; a missing command is no answer either.
  c.answer("session-start", `${VIEW}\n`);
  const fickle = dsh();
  const deps = c.deps();
  createPlugin(deps)(fickle.ctx);
  fickle.emit("agent/created", { agent: root, source: "startup" });
  await fickle.waterfall("agent/pre-step", { agent: root, messages: [{}] });
  assert.equal(textOf(fickle, "agent-whisker:task", root), VIEW);
  deps.taskstate = join(c.dir, "bin", "fail");
  fickle.emit("agent/status", { agent: root, status: "idle" });
  await fickle.waterfall("agent/pre-step", { agent: root, messages: [{}] });
  const failedCalls = () => c.log().filter((line) => line.startsWith("fail ")).length;
  const attempts = failedCalls();
  assert.ok(attempts > 0);
  await fickle.waterfall("agent/pre-step", { agent: root, messages: [{}] });
  assert.equal(failedCalls(), attempts);
  assert.equal(textOf(fickle, "agent-whisker:task", root), VIEW);
  deps.taskstate = join(c.dir, "bin", "missing");
  deps.launcher = join(c.dir, "bin", "missing");
  fickle.emit("agent/status", { agent: root, status: "idle" });
  await fickle.waterfall("agent/pre-step", { agent: root, messages: [{}] });
  assert.equal(textOf(fickle, "agent-whisker:task", root), VIEW);

  // Events with fields missing or of another shape, and an assembly without an agent: nothing throws.
  const d = dsh();
  createPlugin(c.deps())(d.ctx);
  const throwing = {
    get session() {
      throw new Error("gone");
    },
  };
  const odd = [undefined, null, {}, { agent: {} }, { agent: { session: { header: { id: 5 } } } }, { agent: throwing }];
  for (const payload of odd) {
    for (const event of ["agent/created", "agent/status", "agent/disposed", "subagent/start"]) {
      assert.doesNotThrow(() => d.emit(event, payload), event);
    }
    assert.equal(await d.waterfall("agent/pre-step", payload), "next");
    assert.equal(await d.waterfall("tools/pre-execute", payload), "next");
  }
  d.emit("agent/status", { agent: throwing, status: "idle" });
  await until(() => c.log().filter((line) => line === "agent-whisker nudge").length >= 3);
  for (const assembly of [undefined, {}, { agent: throwing }, { agent: { session: null } }]) {
    for (const context of d.contexts) assert.equal(context.text(assembly), "");
  }
  // A waterfall without next answers nothing rather than throwing.
  const [preStep] = d.emit("agent/pre-step", { agent: root, messages: [] });
  assert.equal(await preStep, undefined);
});
