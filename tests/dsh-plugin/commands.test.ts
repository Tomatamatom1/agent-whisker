// The dsh plugin with this checkout's own commands, as a dsh session would run them: `agent-whisker hook dsh` (the CLI)
// against a made-up data directory, and `taskstate` against a made-up task home, both started through launcher
// scripts in a temporary directory, on a made-up Cordis context (plugin.test.ts has the context's details). It shows
// the contract between the plugin and the commands: the input they read, the plain text the plugin keeps, and that a
// taskstate write from a subagent's shell records the root session and the child as its writer. Runs on the CLI's Node.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { pathToFileURL } from "node:url";
import { dirAt } from "../cli/cli-helpers.ts";
import { claudeSession, MAIN, sync, world } from "../cli/hook-helpers.ts";

/** Why the tests named with it are skipped on Windows. */
const HOOKS_NOT_ON_WINDOWS =
  process.platform === "win32" &&
  "taskstate and the programs' hooks run POSIX shell lines, and their Windows form is not built yet";

const ROOT = join(import.meta.dirname, "..", "..");
const PLUGIN = join(ROOT, "packages", "dsh-plugin", "index.js");
const TASKSTATE = join(ROOT, "packages", "claude-plugin", "bin", "taskstate");

type Listener = (...args: unknown[]) => unknown;
type Context = { name: string; text: (assembly: unknown) => string };
type Contributor = { resolve: (execution: unknown) => Record<string, string> };
type Deps = { launcher: string; taskstate: string; env: NodeJS.ProcessEnv; limits: { hook: number } };
type PluginModule = { createPlugin: (deps: Deps) => (ctx: unknown) => void };

function isPluginModule(value: unknown): value is PluginModule {
  return (
    typeof value === "object" && value !== null && "createPlugin" in value && typeof value.createPlugin === "function"
  );
}

/** An executable script at path that runs node on script with the arguments it is given. */
function launcher(path: string, script: string): string {
  writeFileSync(path, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  chmodSync(path, 0o755);
  return path;
}

test("the start line from hook dsh and the view from taskstate reach the contexts; a child's write names it", {
  skip: HOOKS_NOT_ON_WINDOWS,
}, async (t: TestContext) => {
  const w = world(t);
  const garden = dirAt(w.work, "garden");
  claudeSession(w, {
    native: "1b1b1b1b-0000-4000-8000-00000000001b",
    cwd: garden,
    title: "Plan the pumpkin bed",
    entries: 4,
    start: "2026-11-20T09:00:00.000Z",
  });
  sync(w);
  const bin = dirAt(w.root, "bin");
  const taskHome = join(w.root, "task");
  mkdirSync(taskHome);
  const env = {
    HOME: w.homeDir,
    AGENT_WHISKER_HOME: w.store,
    AGENT_WHISKER_RERANK: "off",
    AGENT_WHISKER_TASK_STATE: "on",
    AGENT_WHISKER_TASK_HOME: taskHome,
    TZ: "UTC",
    PATH: "/usr/bin:/bin",
  };
  const deps: Deps = {
    launcher: launcher(join(bin, "agent-whisker"), MAIN),
    taskstate: launcher(join(bin, "taskstate"), TASKSTATE),
    env,
    limits: { hook: 20_000 },
  };
  const taskstate = (args: string[], more: NodeJS.ProcessEnv = {}) => {
    const r = spawnSync(deps.taskstate, args, { encoding: "utf8", cwd: garden, env: { ...env, ...more } });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };

  // A made-up dsh context, as plugin.test.ts makes one.
  const listeners = new Map<string, Listener[]>();
  const contexts: Context[] = [];
  const contributors: Contributor[] = [];
  const services: Record<string, unknown> = {
    systemPrompt: { context: (c: Context) => contexts.push(c) },
    shellEnv: { register: (c: Contributor) => contributors.push(c) },
  };
  const ctx = {
    on: (event: string, listener: Listener) => listeners.set(event, [...(listeners.get(event) ?? []), listener]),
    inject: (_names: string[], callback: (scoped: Record<string, unknown>) => void) => callback(services),
    get: (name: string) => services[name],
  };
  const emit = (event: string, ...args: unknown[]) => (listeners.get(event) ?? []).map((l) => l(...args));
  const loaded: unknown = await import(pathToFileURL(PLUGIN).href);
  assert.ok(isPluginModule(loaded));
  loaded.createPlugin(deps)(ctx);

  // The root session's shell attaches it to a task, as a dsh model would through taskstate.
  // dsh's ids: a root session's is `session-<uuid>`, a subagent's a bare `<uuid>`.
  const root = { session: { header: { id: "session-6a6a6a6a-0000-4000-8000-00000000006a", cwd: garden } } };
  const child = {
    session: {
      header: { id: "7b7b7b7b-0000-4000-8000-00000000007b", origin: "subagent", parentSession: root.session.header.id },
    },
  };
  emit("agent/created", { agent: root, source: "startup" });
  emit("agent/created", { agent: child, source: "startup" });
  emit("subagent/start", {
    runId: "run-1",
    provider: "spawn",
    parentSessionId: root.session.header.id,
    id: child.session.header.id,
  });
  const [shell] = contributors;
  assert.ok(shell);
  const inRoot = shell.resolve({ name: "bash", agent: root });
  const inChild = shell.resolve({ name: "bash", agent: child });
  const [preStep] = listeners.get("agent/pre-step") ?? [];
  assert.ok(preStep);
  await preStep({ agent: root, messages: [{}] }, async () => "next");

  const text = (name: string, of: unknown) => contexts.find((c) => c.name === name)?.text({ agent: of }) ?? "";
  assert.equal(text("agent-whisker:task", root), "");
  assert.equal(text("agent-whisker:task", child), "");
  assert.ok(!existsSync(join(taskHome, "state.jsonl")));
  assert.equal(taskstate(["open", "prune the roses"], inRoot).trim(), "T1");
  await preStep({ agent: root, messages: [{}] }, async () => "next");
  const start = text("agent-whisker:start", root);
  assert.equal(
    start,
    `agent-whisker has 1 earlier main session recorded in this directory, active on 2026-11-20; mcp__agent-whisker__session_search ${JSON.stringify({ cwd: garden })} lists it. Add query to search.`,
  );
  const view = text("agent-whisker:task", root);
  assert.match(view, /^Task T1: "prune the roses"\n/);
  assert.equal(text("agent-whisker:task", child), view);
  assert.equal(text("agent-whisker:start", child), "");
  t.diagnostic(`bytes in the contexts: start line ${Buffer.byteLength(start)}, view ${Buffer.byteLength(view)}`);

  // A write from the child's shell: the root session, the child and its provider as the writer.
  taskstate(["claim", "the roses are pruned", "--task", "T1"], inChild);
  const last = readFileSync(join(taskHome, "state.jsonl"), "utf8").trim().split("\n").at(-1) ?? "";
  const entry: unknown = JSON.parse(last);
  assert.ok(typeof entry === "object" && entry !== null && "session" in entry && "agent" in entry);
  assert.deepEqual(
    [entry.session, entry.agent],
    [root.session.header.id, { type: "spawn", id: child.session.header.id }],
  );
  // The next prompt brings the change into the view, which the child shares.
  await preStep({ agent: root, messages: [{}] }, async () => "next");
  assert.match(
    text("agent-whisker:task", child),
    /Latest claims \(a claim is not evidence\):\n- C\d+: "the roses are pruned"/,
  );
  assert.equal(taskstate(["open", "plant tulips"]).trim(), "T2");
  const step = () => preStep({ agent: root, messages: [{}] }, async () => "next");
  await step();
  const journal = readFileSync(join(taskHome, "state.jsonl"), "utf8");
  taskstate(["attach", "T2"], inRoot);
  assert.equal(readFileSync(join(taskHome, "state.jsonl"), "utf8"), journal);
  await step();
  assert.match(text("agent-whisker:task", child), /^Task T2: "plant tulips"/);
  taskstate(["park", "T1"]);
  taskstate(["close", "T2"]);
  await step();
  assert.equal(text("agent-whisker:task", child), "", "the parked or closed task must not linger until idle");
  taskstate(["unpark", "T1"]);
  await step();
  assert.match(text("agent-whisker:task", root), /^Task T1:/);
  taskstate(["park", "T1"]);
  await step();
  assert.equal(text("agent-whisker:task", root), "", "another session parked the automatically adopted task");
  taskstate(["unpark", "T1"]);
  assert.equal(taskstate(["open", "weed the garden"]).trim(), "T3");
  const fresh = { session: { header: { id: "undecided-root", cwd: garden } } };
  emit("agent/created", { agent: fresh, source: "startup" });
  const freshStep = () => preStep({ agent: fresh, messages: [{}] }, async () => "next");
  await freshStep();
  assert.match(text("agent-whisker:task", fresh), /^Open tasks here .*\nT3 "/);
  taskstate(["park", "T1"]);
  taskstate(["park", "T3"]);
  await freshStep();
  assert.equal(text("agent-whisker:task", fresh), "", "an unbound root must not keep offers for parked tasks");
});
