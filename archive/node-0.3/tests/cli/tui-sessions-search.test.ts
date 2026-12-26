// The CLI and the terminal interface show a session's recent and an entry's origin as MCP does (E135): `sessions
// search` without queries prints a listed session's recent, `sessions grep` names an entry's origin beside its role,
// the interface's Sessions page shows recent under a session's title and the origin in the reader's entry head, and a
// Sessions search with a query reads the grouped answer it asks the CLI for, so the matching sessions are listed with
// the matching text instead of an empty list. Made-up Claude Code sessions in a temporary store; the interface runs
// on the real CLI in this process, its taskstate calls answered by nothing.
import assert from "node:assert/strict";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { runCli } from "../../packages/cli/src/index.ts";
import { App } from "../../packages/cli/src/tui/app.ts";
import { hostRunner } from "../../packages/cli/src/tui/data/call.ts";
import { readerRows, sessionListRows } from "../../packages/cli/src/tui/pages/sessions.ts";
import type { SessionRoots } from "../../packages/core/src/index.ts";
import { type FakeHost, fakeHost } from "../helpers/fake-host.ts";
import { type MadeUp, writeClaude } from "../helpers/session-writers.ts";
import { assertExit, cli, dirAt, memoryKeyStore, tempRoot } from "./cli-helpers.ts";

type Step = MadeUp["steps"][number];
const T0 = Date.UTC(2026, 10, 20, 9);
const at = (minute: number) => new Date(T0 + minute * 60_000).toISOString();
const user = (minute: number, text: string): Step => ({ time: at(minute), say: "user", text });
const assistant = (minute: number, text: string): Step => ({ time: at(minute), say: "assistant", text });

const FALCON = "7d000000-0000-4000-8000-000000000001";
const KESTREL = "7d000000-0000-4000-8000-000000000002";
const keyStore = memoryKeyStore();

const TASK = [
  "<task-notification>",
  "<task-id>a1b2c3d4e5f60718</task-id>",
  "<status>completed</status>",
  '<summary>Agent "Count falcon chicks" finished</summary>',
  "<result>Three falcon chicks on the ledge.</result>",
  "</task-notification>",
].join("\n");

type Fixture = { homeDir: string; work: string; host: FakeHost };

async function fixture(t: TestContext): Promise<Fixture> {
  const root = tempRoot(t);
  const homeDir = dirAt(root, "home");
  const work = dirAt(homeDir, "work", "cliffs");
  const host = fakeHost({ homeDir, cwd: work, env: { LANG: "en_US.UTF-8", TERM: "xterm-256color" } });
  assertExit(await cli(host, ["init"], { keyStore }), 0, "init");
  const roots: SessionRoots = {
    claude: join(homeDir, ".claude", "projects"),
    codex: "",
    pi: "",
    antigravity: "",
    dsh: "",
  };
  writeClaude(roots, {
    id: FALCON,
    cwd: work,
    steps: [
      user(0, "Plan the falcon survey."),
      assistant(1, "Planned."),
      user(
        2,
        "<system-reminder>\nThe date is 2026-11-20.\n</system-reminder>\nNow compare the falcon counts with last year.",
      ),
      assistant(3, "Compared."),
      user(4, TASK),
      assistant(5, "Three chicks."),
    ],
  });
  writeClaude(roots, {
    id: KESTREL,
    cwd: work,
    steps: [user(10, "Track the kestrel nest boxes."), assistant(11, "Tracking the kestrel boxes.")],
  });
  assertExit(await cli(host, ["sessions", "sync"], { keyStore }), 0, "sessions sync");
  return { homeDir, work, host };
}

function appOf(f: Fixture): App {
  return new App({
    runner: hostRunner(f.host, (argv, h) => runCli(argv, h, { keyStore }), "/no/taskstate", f.work),
    env: { LANG: "en_US.UTF-8" },
    homeDir: f.homeDir,
    cols: 100,
    rows: 30,
    ambiguous: 1,
    page: "sessions",
    timers: {
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    },
    now: () => T0 + 3_600_000,
  });
}

const textOf = (rows: { text: string }[][]) => rows.map((row) => row.map((cell) => cell.text).join("")).join("\n");

test("sessions search without queries prints recent; sessions grep names the origin", async (t) => {
  const f = await fixture(t);
  const listed = await cli(f.host, ["sessions", "search"]);
  assertExit(listed, 0, "sessions search");
  assert.match(listed.stdout, /^ {4}recent: Now compare the falcon counts with last year\.$/mu);
  const grep = await cli(f.host, ["sessions", "grep", "falcon", "--session", FALCON]);
  assertExit(grep, 0, "sessions grep");
  assert.match(grep.stdout, /^4: user \(task-notification\): /mu);
  assert.match(grep.stdout, /^0: user: Plan the falcon survey\.$/mu);
});

test("the Sessions page shows recent, the reader names an entry's origin", async (t) => {
  const f = await fixture(t);
  const app = appOf(f);
  await app.load("sessions");
  const list = textOf(sessionListRows(app.model, 100, 30, T0 + 3_600_000));
  assert.match(list, /Plan the falcon survey\./u);
  assert.match(list, /Now compare the falcon counts with last year\./u, list);
  const falcon = app.model.sessions.list?.find((s) => s.title === "Plan the falcon survey.");
  assert.ok(falcon !== undefined);
  assert.equal(falcon.recent, "Now compare the falcon counts with last year.");
  // The reader's entry head names the origin of a task notification.
  app.model.sessions.sel = app.model.sessions.list?.indexOf(falcon) ?? 0;
  await (app as unknown as { sessionsKey(key: { name: string }): void }).sessionsKey({ name: "enter" });
  for (let i = 0; i < 50 && app.model.sessions.reader === null; i++) await new Promise((r) => setTimeout(r, 10));
  const reader = textOf(readerRows(app.model, 100, true));
  assert.match(reader, /\[4\] user \(task-notification\) /u, reader);
  assert.match(reader, /\[0\] user \d\d:\d\d/u, reader);
});

test("a Sessions search with a query lists the matching sessions with the matching text", async (t) => {
  const f = await fixture(t);
  const app = appOf(f);
  app.model.sessions.query = "kestrel";
  await app.load("sessions");
  assert.equal(app.model.sessions.error, null);
  const sessions = app.model.sessions.list ?? [];
  assert.deepEqual(
    sessions.map((s) => s.title),
    ["Track the kestrel nest boxes."],
  );
  const list = textOf(sessionListRows(app.model, 100, 30, T0 + 3_600_000));
  assert.match(list, /Track the kestrel nest boxes\./u);
  assert.match(list, /Tracking the kestrel boxes\.|Track the kestrel nest boxes\./u);
  assert.ok(sessions[0]?.excerpt !== undefined, "the matching text is the second row");
  app.model.sessions.query = "falcon";
  await app.load("sessions");
  assert.deepEqual(
    (app.model.sessions.list ?? []).map((s) => s.title),
    ["Plan the falcon survey."],
  );
});

// G145: a grouped hit's origin reaches the Sessions page as the CLI prints it beside the role.
test("a Sessions search shows the origin of a matching notice as the CLI does", async (t) => {
  const f = await fixture(t);
  const grouped = await cli(f.host, ["sessions", "search", "ledge", "--group", "session", "--json"]);
  assertExit(grouped, 0, "sessions search --group session");
  const answer = JSON.parse(grouped.stdout) as { groups: { session: string; hits: { origin?: string }[] }[] };
  assert.equal(answer.groups[0]?.hits[0]?.origin, "task-notification", grouped.stdout);
  const app = appOf(f);
  app.model.sessions.query = "ledge";
  await app.load("sessions");
  assert.equal(app.model.sessions.error, null);
  const falcon = app.model.sessions.list?.[0];
  assert.equal(falcon?.title, "Plan the falcon survey.");
  assert.equal(falcon?.origin, "task-notification");
  const list = textOf(sessionListRows(app.model, 100, 30, T0 + 3_600_000));
  assert.match(list, /user \(task-notification\): Agent "Count falcon chicks" finished/u, list);
});
