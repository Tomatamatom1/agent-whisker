// `agent-whisker hook claude` at session start, the cases in which it says nothing at all, and what it writes.
// Each test runs this checkout's CLI as a child process with the JSON Claude Code gives
// a hook on stdin, against made-up session files and a data directory in a temporary directory (hook-helpers.ts).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { openStore } from "../../packages/core/src/index.ts";
import { callTool } from "../../packages/mcp/src/tools.ts";
import { writeFormatV1Store } from "../core/store-helpers.ts";
import { dirAt } from "./cli-helpers.ts";
import {
  claudeInput,
  claudeSession,
  codexSession,
  contextLines,
  type HookRun,
  hook,
  sync,
  type World,
  world,
} from "./hook-helpers.ts";

const OWN = "0a0a0a0a-0000-4000-8000-00000000000a";

/** A garden directory with two earlier main sessions, a subagent, this session, and a session in another directory. */
function garden(t: TestContext): World & { garden: string } {
  const w = world(t);
  const garden = dirAt(w.work, "garden");
  claudeSession(w, {
    native: "1b1b1b1b-0000-4000-8000-00000000001b",
    cwd: garden,
    title: "Plan the pumpkin bed",
    entries: 4,
    start: "2026-11-20T09:00:00.000Z",
  });
  codexSession(w, {
    native: "2c2c2c2c-0000-4000-8000-00000000002c",
    cwd: dirAt(garden, "beds"),
    title: "Measure the raised beds",
    entries: 3,
    start: "2026-11-24T22:00:00.000Z",
  });
  claudeSession(w, {
    native: "1b1b1b1b-0000-4000-8000-00000000001b",
    agent: "a1",
    cwd: garden,
    title: "Find seed lists",
    entries: 2,
    start: "2026-11-25T08:00:00.000Z",
  });
  claudeSession(w, {
    native: OWN,
    cwd: garden,
    title: "This very session",
    entries: 2,
    start: "2026-11-26T08:00:00.000Z",
  });
  claudeSession(w, {
    native: "3d3d3d3d-0000-4000-8000-00000000003d",
    cwd: dirAt(w.work, "bikes"),
    title: "Oil the chain",
    entries: 2,
    start: "2026-11-26T09:00:00.000Z",
  });
  return { ...w, garden };
}

const silent = (run: HookRun, what: string): void =>
  assert.deepEqual([run.status, run.stdout, run.stderr], [0, "", ""], what);

test("start: one line with the earlier main sessions' count, the latest date and the call that lists them", (t) => {
  const w = garden(t);
  sync(w);
  const run = hook(w, claudeInput("SessionStart", OWN, w.garden));
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(contextLines(run), [
    'agent-whisker has 2 earlier main sessions recorded in this directory, the latest active on 2026-11-24; session_search {"project":true} lists them, and adding queries searches them.',
  ]);
  // A resumed or compacted session gets the line again; one session in scope is named in the singular.
  const beds = hook(w, claudeInput("SessionStart", OWN, join(w.garden, "beds")));
  assert.deepEqual(contextLines(beds), [
    'agent-whisker has 1 earlier main session recorded in this directory, active on 2026-11-24; session_search {"project":true} lists it, and adding queries searches it.',
  ]);
  // Nothing in scope, or only this session: nothing at all.
  silent(hook(w, claudeInput("SessionStart", OWN, dirAt(w.work, "empty"))), "an empty directory");
  silent(
    hook(w, claudeInput("SessionStart", "3d3d3d3d-0000-4000-8000-00000000003d", join(w.work, "bikes"))),
    "only itself",
  );
});

test("start: the scope is the one session_search with project: true lists, here a registered project's old path", (t) => {
  const w = garden(t);
  // The garden moved: the project was registered at its old directory, which still holds a session.
  const old = dirAt(w.work, "old-garden");
  codexSession(w, {
    native: "4e4e4e4e-0000-4000-8000-00000000004e",
    cwd: old,
    title: "Sow the beans",
    entries: 3,
    start: "2026-10-01T10:00:00.000Z",
  });
  const store = openStore({ home: w.store, check: false, yieldCheck: false });
  try {
    const { projectId } = store.addProject({ root: old, actor: "human", entry: "test" });
    store.addProjectPath({ projectId, path: w.garden, maxTier: "personal", actor: "human", entry: "test" });
  } finally {
    store.close();
  }
  sync(w);
  const run = hook(w, claudeInput("SessionStart", OWN, w.garden));
  assert.deepEqual(contextLines(run), [
    'agent-whisker has 3 earlier main sessions recorded in this project, the latest active on 2026-11-24; session_search {"project":true} lists them, and adding queries searches them.',
  ]);
  // The MCP listing the line names, from the same directory, lists those three and this session.
  const listed = callTool(
    { name: "session_search", arguments: { project: true, limit: 100 } },
    {
      home: w.store,
      cwd: w.garden,
      host: {
        env: {},
        fetch: () => Promise.reject(new Error("no fetch")),
        run: () => ({ code: 127, stdout: "", stderr: "" }),
        now: Date.now,
        homeDir: w.homeDir,
      },
    },
  );
  assert.ok(!(listed instanceof Promise));
  const sessions = (JSON.parse(listed.content[0].text) as { sessions: { title: string }[] }).sessions;
  assert.deepEqual(sessions.map((s) => s.title).sort(), [
    "Measure the raised beds",
    "Plan the pumpkin bed",
    "Sow the beans",
    "This very session",
  ]);
});

/** Each file under dir, except those skip names, with its size, modification time and SHA-256, sorted by name. */
function files(dir: string, skip: (name: string) => boolean): string[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((name) => !skip(name) && statSync(join(dir, name)).isFile())
    .map((name) => {
      const stats = statSync(join(dir, name));
      const sha = createHash("sha256")
        .update(readFileSync(join(dir, name)))
        .digest("hex");
      return `${name} ${stats.size} ${stats.mtimeMs} ${sha}`;
    })
    .sort();
}

test("start: it writes only what a store open and a project resolution write, never the retained or indexed data", (t) => {
  const w = garden(t);
  sync(w);
  const state = join(w.store, "derived", "state.db");
  // derived/state.db behind the journal: a copy from before a project was registered, put back after it.
  const behind = readFileSync(state);
  const store = openStore({ home: w.store, check: false, yieldCheck: false });
  try {
    store.addProject({ root: w.garden, actor: "human", entry: "test" });
  } finally {
    store.close();
  }
  for (const suffix of ["-wal", "-shm"]) rmSync(`${state}${suffix}`, { force: true });
  writeFileSync(state, behind);
  // A blob temporary file a killed process left two days ago.
  const leftover = join(w.store, "truth", "blobs", "tmp", "killed-write");
  writeFileSync(leftover, "partial");
  const old = new Date(Date.now() - 2 * 24 * 3600 * 1000);
  utimesSync(leftover, old, old);
  // SQLite's own -wal and -shm beside a database opened in WAL mode hold no data of their own once the -wal is empty.
  const companion = (name: string) => name.endsWith("-wal") || name.endsWith("-shm");
  const truth = () => files(join(w.store, "truth"), (name) => name.startsWith(join("blobs", "tmp")) || companion(name));
  const indexes = () => files(join(w.store, "derived"), (name) => name.startsWith("state.db") || companion(name));
  const before = { truth: truth(), indexes: indexes() };
  assert.ok(before.indexes.some((line) => line.startsWith("sessions.db ")));
  const run = hook(w, claudeInput("SessionStart", OWN, w.garden));
  // The project resolved, so derived/state.db was brought up to the journal.
  assert.match(contextLines(run)[0] ?? "", /recorded in this project/);
  assert.notDeepEqual(readFileSync(state), behind);
  assert.equal(existsSync(leftover), false);
  assert.deepEqual({ truth: truth(), indexes: indexes() }, before);
  for (const dir of ["truth", "derived"]) {
    for (const name of readdirSync(join(w.store, dir))) {
      if (name.endsWith("-wal") && !name.startsWith("state.db")) {
        assert.equal(statSync(join(w.store, dir, name)).size, 0, `${dir}/${name} holds data`);
      }
    }
  }
});

test("start: without a data directory, a notice to the person (systemMessage), nothing for the model, nothing created", (t) => {
  const w = garden(t);
  const notice = `${JSON.stringify({ systemMessage: "agent-whisker: the data directory is not initialised; run: agent-whisker init" })}\n`;
  for (const home of [join(w.root, "no-store"), dirAt(w.root, "empty-store")]) {
    const run = hook(w, claudeInput("SessionStart", OWN, w.garden), { home });
    assert.deepEqual([run.status, run.stdout, run.stderr], [0, notice, ""], home);
  }
  assert.equal(existsSync(join(w.root, "no-store")), false);
  assert.deepEqual(readdirSync(join(w.root, "empty-store")), []);
  // A subagent's start, pi (whose extension gives its own notice; Codex's and Antigravity's are in
  // hook-programs.test.ts), and a Claude Code that is off say nothing.
  const missing = join(w.root, "no-store");
  silent(
    hook(w, JSON.stringify({ session_id: OWN, cwd: w.garden, hook_event_name: "SubagentStart" }), { home: missing }),
    "subagent",
  );
  silent(hook(w, claudeInput("SessionStart", OWN, w.garden), { host: "pi", home: missing }), "pi");
  silent(
    hook(w, claudeInput("SessionStart", OWN, w.garden), { home: missing, extra: { AGENT_WHISKER_AGENTS: "codex" } }),
    "off",
  );
});

// The notice names init only where init creates the store. A directory init refuses as not empty (other files, no
// maintenance/) gets core's message in the same place instead; a store of an earlier format, which has a store's
// layout, is a store that does not open, about which the hook says nothing.
test("start: a data directory init refuses gets core's message, not the init notice", (t) => {
  const w = garden(t);
  const refused = dirAt(w.root, "not-empty");
  writeFileSync(join(refused, "notes.txt"), "someone else's file");
  const run = hook(w, claudeInput("SessionStart", OWN, w.garden), { home: refused });
  assert.deepEqual([run.status, run.stderr], [0, ""]);
  const notice = JSON.parse(run.stdout) as { systemMessage?: string };
  assert.match(notice.systemMessage ?? "", /^agent-whisker: NotAStore: \S+ is not a store: maintenance is missing$/);
  assert.doesNotMatch(run.stdout, /agent-whisker init/);
  assert.deepEqual(readdirSync(refused), ["notes.txt"]);
  const v1 = writeFormatV1Store(join(w.root, "v1"));
  silent(hook(w, claudeInput("SessionStart", OWN, w.garden), { home: v1 }), "format v1");
});

test("start: nothing at all without an index, a store this code can read, or usable input", (t) => {
  const w = garden(t);
  const start = claudeInput("SessionStart", OWN, w.garden);
  // An initialised data directory whose session index was never built.
  silent(hook(w, start), "no session index");
  sync(w);
  // Input a hook cannot use, and events the adapter does not answer: a prompt, since the watch at a prompt was
  // removed, and Stop.
  const bad = [
    "",
    "not json",
    "[]",
    "{}",
    claudeInput("UserPromptSubmit", OWN, w.garden),
    JSON.stringify({ session_id: OWN, cwd: w.garden, hook_event_name: "Stop" }),
    JSON.stringify({ session_id: OWN, cwd: "garden", hook_event_name: "SessionStart" }),
    JSON.stringify({ cwd: w.garden, hook_event_name: "SessionStart" }),
  ];
  for (const input of bad) silent(hook(w, input), `input ${input}`);
  // A store written by a newer agent-whisker: the journal, then the retained sessions.
  const db = (file: string, version: number): void => {
    const handle = new DatabaseSync(join(w.store, file));
    handle.exec(`PRAGMA user_version = ${version}`);
    handle.close();
  };
  const journal = new DatabaseSync(join(w.store, "truth", "journal.db"));
  const was = Number(journal.prepare("PRAGMA user_version").get()?.user_version);
  journal.close();
  db("truth/journal.db", was + 1);
  silent(hook(w, start), "a newer journal");
  db("truth/journal.db", was);
  assert.equal(contextLines(hook(w, start)).length, 1);
  db("truth/sessions.db", 99);
  silent(hook(w, start), "a newer truth/sessions.db");
});

test("start: the Claude Code answer is one JSON object of the documented form, each line under 300 bytes", (t) => {
  const w = garden(t);
  // A title longer than the cut, with characters of several bytes, in this directory.
  codexSession(w, {
    native: "5f5f5f5f-0000-4000-8000-00000000005f",
    cwd: w.garden,
    title: `Gießkannen ${"und Schläuche ".repeat(20)}`,
    entries: 2,
    start: "2026-11-27T07:00:00.000Z",
  });
  sync(w);
  const run = hook(w, claudeInput("SessionStart", OWN, w.garden));
  assert.match(run.stdout, /^\{[^\n]*\}\n$/);
  const out = JSON.parse(run.stdout) as Record<string, unknown>;
  assert.deepEqual(Object.keys(out), ["hookSpecificOutput"]);
  const inner = out.hookSpecificOutput as Record<string, unknown>;
  assert.deepEqual(Object.keys(inner), ["hookEventName", "additionalContext"]);
  assert.equal(inner.hookEventName, "SessionStart");
  assert.equal(typeof inner.additionalContext, "string");
  for (const line of contextLines(run)) assert.ok(Buffer.byteLength(line) < 300, line);
  // Nothing is kept between events: no run/hook/ directory, no file under run/.
  assert.equal(existsSync(join(w.store, "run")), false);
});
