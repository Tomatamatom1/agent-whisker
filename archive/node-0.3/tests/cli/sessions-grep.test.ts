// Contract tests for `agent-whisker sessions grep`, through runCli with a fake Host
// over store.grepSessions. Written from the contract, before the code.
//
// The sessions are made up: three Claude Code sessions (one a subagent), a Codex one and a pi one are written under the
// fake home's default session directories and synced with `sessions sync`. Text output is compared whole, built from
// what --json (core's answer) says of the same call; --json is compared with what store.grepSessions returns.
// Nothing leaves the temporary directory.
import assert from "node:assert/strict";
import { join, sep } from "node:path";
import { type TestContext, test } from "node:test";
import { initStore, openStore, type Store, sessionRoots } from "../../packages/core/src/index.ts";
import { observersFor } from "../core/observer-helpers.ts";
import { type MadeUp, writeClaude, writeCodex, writePi } from "../helpers/session-writers.ts";
import {
  assertExit,
  type CliResult,
  cli,
  dirAt,
  hostTracker,
  jsonOf,
  memoryKeyStore,
  tempRoot,
} from "./cli-helpers.ts";

const OLD = "1a000000-0000-4000-8000-000000000001";
const NEW = "1a000000-0000-4000-8000-000000000002";
const SUB = "1a000000-0000-4000-8000-000000000005";
const GARDEN_ID = "2c0e2d3c-0000-4000-8000-000000000003";
const PI_ID = "3c0e2d3c-0000-4000-8000-000000000004";

type Step = MadeUp["steps"][number];
const user = (time: string, text: string): Step => ({ time, say: "user", text });
const assistant = (time: string, text: string): Step => ({ time, say: "assistant", text });

/** What `--json` gives for a session, as far as the text needs it. */
type Session = {
  session: string;
  harness: string;
  cwd: string;
  title: string;
  subagent: boolean;
  lastMs: number;
  entries: number;
  matches: { at: number; role: string; timeMs: number; text: string }[];
};
type Answer = {
  sessions: Session[];
  searched: number;
  searchedSessions: number;
  matched: number;
  entries: number;
  returned: number;
};

const PROGRAM: Record<string, string> = { claude: "Claude Code", codex: "Codex", pi: "pi" };

/** The local calendar date of a time, as `YYYY-MM-DD`. */
function localDate(ms: number): string {
  const d = new Date(ms);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** A session's line: id, program (and the subagent mark), local date of its last entry, directory in home form, title. */
function sessionLine(home: string, s: Session): string {
  const cwd = s.cwd.startsWith(`${home}${sep}`) ? `~${s.cwd.slice(home.length)}` : s.cwd;
  const mark = s.subagent ? " (subagent)" : "";
  return `${s.session}  ${PROGRAM[s.harness]}${mark}  ${localDate(s.lastMs)}  ${cwd}  "${s.title}"`;
}

/** The counts line without any note about a cut listing. */
function counts(a: Answer): string {
  return `${plural(a.entries, "entry", "entries")} in ${plural(a.matched, "session", "sessions")} (${plural(a.searched, "entry", "entries")} of ${plural(a.searchedSessions, "session", "sessions")} searched)`;
}

/** An initialised home with the made-up sessions synced, and runners for the command. */
async function machine(t: TestContext) {
  const root = tempRoot(t);
  const hosts = hostTracker(root);
  const homeDir = dirAt(root, "home");
  const elsewhere = dirAt(root, "elsewhere");
  const home = join(homeDir, ".agent-whisker");
  initStore({ home, deviceId: "cli-test" });
  const roots = sessionRoots({}, homeDir);
  const orchard = join(homeDir, "work", "orchard");
  const garden = join(homeDir, "work", "garden");
  writeClaude(roots, {
    id: OLD,
    cwd: orchard,
    steps: [
      user("2026-04-01T10:00:00.000Z", "Plan the valve schedule"),
      assistant(
        "2026-04-01T10:01:00.000Z",
        "We agreed the valve schedule is every third day.\nSecond line: nothing here.\nThe VALVE_SCHEDULE() helper reads the interval.",
      ),
      user("2026-04-01T10:03:00.000Z", "run it with --verbose today"),
    ],
  });
  writeClaude(roots, {
    id: NEW,
    cwd: orchard,
    steps: [
      user("2026-04-10T10:00:00.000Z", "valve timer question"),
      assistant("2026-04-10T10:01:00.000Z", "Notes:\n  The   valve   timer  uses the interval\nzq9needle appears here"),
      user("2026-04-10T10:05:00.000Z", "no more"),
    ],
  });
  writeClaude(
    roots,
    { id: SUB, cwd: orchard, steps: [assistant("2026-04-10T11:00:00.000Z", "subagent saw valve pressure")] },
    { id: NEW, agent: "a1" },
  );
  writeCodex(roots, {
    id: GARDEN_ID,
    cwd: garden,
    steps: [
      user("2026-04-05T12:00:00.000Z", "water the Valve garden"),
      assistant("2026-04-05T12:01:00.000Z", "no valves here"),
    ],
  });
  writePi(roots, {
    id: PI_ID,
    cwd: join(orchard, "shed"),
    steps: [
      user("2026-03-20T09:00:00.000Z", "valve check at the shed"),
      assistant("2026-03-20T09:01:00.000Z", "all quiet"),
    ],
  });
  const host = hosts.host({ homeDir, cwd: elsewhere });
  const keyStore = memoryKeyStore();
  const run = (args: readonly string[], cwd?: string): Promise<CliResult> =>
    cli(host, [...(cwd === undefined ? [] : ["--cwd", cwd]), "sessions", ...args], {
      keyStore,
      observers: observersFor(t),
    });
  assertExit(await run(["sync"]), 0, "sessions sync");
  const grep = (args: readonly string[], cwd?: string): Promise<CliResult> => run(["grep", ...args], cwd);
  const json = async (args: readonly string[], cwd?: string): Promise<Answer> => {
    const result = await grep([...args, "--json"], cwd);
    assertExit(result, 0, `sessions grep ${args.join(" ")} --json`);
    return jsonOf(result) as Answer;
  };
  const core = (query: Parameters<Store["grepSessions"]>[0]): unknown => {
    const store = openStore({ home, yieldCheck: false });
    try {
      return JSON.parse(JSON.stringify(store.grepSessions(query)));
    } finally {
      store.close();
    }
  };
  return { homeDir, orchard, garden, elsewhere, hosts, grep, json, core };
}

test("sessions grep prints a block per session, an entry line per matching entry, and the counts", async (t) => {
  const { homeDir, grep, json, hosts } = await machine(t);
  const answer = await json(["valve"]);
  assert.equal(answer.matched, 5);
  assert.equal(answer.entries, 8);
  const result = await grep(["valve"]);
  assertExit(result, 0, "sessions grep valve");
  assert.equal(result.stderr, "");
  const blocks = answer.sessions.map((s) =>
    [sessionLine(homeDir, s), ...s.matches.map((m) => `${m.at}: ${m.role}: ${m.text}`)].join("\n"),
  );
  assert.equal(result.stdout, `${blocks.join("\n\n")}\n\n${counts(answer)}\n`);
  // Literal checks that do not lean on --json: the order, the entry numbers, roles and cut line.
  const lines = result.stdout.split("\n");
  assert.ok(lines.includes("0: user: Plan the valve schedule"), result.stdout);
  assert.ok(lines.some((line) => /^\d+: assistant: We agreed the valve schedule is every third day\.$/.test(line)));
  assert.ok(lines.some((line) => /^\d+: assistant: The valve timer uses the interval$/.test(line)));
  assert.ok(lines.some((line) => /^\d+: user: water the Valve garden$/.test(line)));
  assert.match(result.stdout, /\(subagent\)/);
  assert.match(result.stdout, /Codex {2}\d{4}-\d\d-\d\d {2}~[\\/]work[\\/]garden {2}"/);
  assert.match(result.stdout, / {2}pi {2}\d{4}-\d\d-\d\d {2}~[\\/]work[\\/]orchard[\\/]shed {2}"/);
  assert.match(result.stdout, /Claude Code {2}\d{4}-\d\d-\d\d {2}~[\\/]work[\\/]orchard {2}"/);
  assert.deepEqual(
    answer.sessions.map((s) => s.harness),
    ["claude", "claude", "codex", "claude", "pi"],
    "newest last entry first",
  );
  assert.deepEqual(
    answer.sessions.map((s) => s.subagent),
    [true, false, false, false, false],
  );
  hosts.assertAll();
});

test("sessions grep -l lists the sessions, -c each with its count of matching entries", async (t) => {
  const { homeDir, grep, json, hosts } = await machine(t);
  const answer = await json(["valve", "-c"]);
  assert.equal(
    answer.sessions.every((s) => s.matches.length === 0),
    true,
    "-c lists sessions without entries",
  );
  assert.equal(answer.returned, 0);
  const lines = answer.sessions.map((s) => sessionLine(homeDir, s));
  const listing = await grep(["-l", "valve"]);
  assertExit(listing, 0, "-l");
  assert.equal(listing.stdout, `${lines.join("\n")}\n\n${counts(answer)}\n`);
  const counted = await grep(["-c", "valve"]);
  assertExit(counted, 0, "-c");
  assert.equal(
    counted.stdout,
    `${lines.map((line, n) => `${line}  ${answer.sessions[n]?.entries}`).join("\n")}\n\n${counts(answer)}\n`,
  );
  assert.deepEqual(
    answer.sessions.map((s) => s.entries),
    [1, 2, 2, 2, 1],
  );
  // The listing is bounded by --limit: the first sessions, and the counts stay whole.
  const cut = await grep(["-l", "--limit", "2", "valve"]);
  assert.equal(cut.stdout.split("\n\n")[0], lines.slice(0, 2).join("\n"));
  assert.match(cut.stdout, /; 2 sessions shown: raise --limit/);
  hosts.assertAll();
});

test("sessions grep: no match is not a failure, and says how much was searched", async (t) => {
  const { grep, json, hosts } = await machine(t);
  const none = await grep(["nosuchwordanywhere"]);
  assertExit(none, 0, "no match");
  assert.match(none.stdout, /^no matches/);
  assert.equal(none.stdout.split("\n").length, 2, "one line");
  const answer = await json(["nosuchwordanywhere"]);
  assert.equal(answer.entries, 0);
  assert.equal(answer.matched, 0);
  assert.deepEqual(answer.sessions, []);
  assert.equal(answer.searchedSessions, 5);
  assert.ok(none.stdout.includes(String(answer.searchedSessions)), none.stdout);
  assertExit(await grep(["-l", "nosuchwordanywhere"]), 0, "-l no match");
  assertExit(await grep(["-c", "nosuchwordanywhere"]), 0, "-c no match");
  hosts.assertAll();
});

test("sessions grep --json prints core's answer", async (t) => {
  const { json, core, hosts } = await machine(t);
  assert.deepEqual(await json(["valve"]), core({ pattern: "valve" }));
  assert.deepEqual(await json(["-l", "valve"]), core({ pattern: "valve", list: "sessions" }));
  assert.deepEqual(await json(["-c", "valve"]), core({ pattern: "valve", list: "sessions" }));
  assert.deepEqual(await json(["--limit", "3", "valve"]), core({ pattern: "valve", limit: 3 }));
  assert.deepEqual(await json(["-m", "1", "valve"]), core({ pattern: "valve", perSession: 1 }));
  assert.deepEqual(await json(["--harness", "codex", "valve"]), core({ pattern: "valve", harness: "codex" }));
  assert.deepEqual(await json(["--role", "user", "valve"]), core({ pattern: "valve", role: "user" }));
  assert.deepEqual(await json(["--no-subagents", "valve"]), core({ pattern: "valve", subagents: false }));
  assert.deepEqual(await json(["-F", "VALVE_SCHEDULE()"]), core({ pattern: "VALVE_SCHEDULE()", fixed: true }));
  assert.deepEqual(await json(["-w", "valve"]), core({ pattern: "valve", word: true }));
  hosts.assertAll();
});

test("sessions grep decides the case itself unless told: smart case, -i and -s", async (t) => {
  const { json, hosts } = await machine(t);
  const entries = async (args: string[]): Promise<number> => (await json(args)).entries;
  assert.equal(await entries(["valve"]), 8, "a lowercase pattern ignores case");
  assert.equal(await entries(["Valve"]), 1, "an uppercase letter makes case matter");
  assert.equal(await entries(["-i", "Valve"]), 8, "-i overrides it");
  assert.equal(await entries(["-s", "valve"]), 7, "-s makes a lowercase pattern exact");
  assert.equal(await entries(["valve\\S"]), 2, "the S of an escape is no uppercase letter");
  assert.equal(await entries(["VALVE\\S"]), 1);
  assert.equal(await entries(["-F", "VALVE_SCHEDULE()"]), 1, "-F: parentheses are literal");
  assert.equal(await entries(["-w", "valve"]), 7, "-w: not valves");
  assert.equal(await entries(["-w", "-s", "valve"]), 6);
  hosts.assertAll();
});

test("sessions grep -e takes a pattern that starts with a dash", async (t) => {
  const { json, hosts, grep } = await machine(t);
  assert.equal((await json(["-e", "--verbose"])).entries, 1);
  assert.equal((await json(["--regexp=--verbose"])).entries, 1);
  assert.equal((await json(["-F", "-e", "--verbose"])).entries, 1);
  const text = await grep(["-e", "--verbose"]);
  assertExit(text, 0, "-e");
  assert.match(text.stdout, /\n\d+: user: run it with --verbose today\n/);
  hosts.assertAll();
});

test("sessions grep -m and --limit shorten the listing, and the last line says so", async (t) => {
  const { homeDir, grep, json, hosts } = await machine(t);
  const whole = await json(["valve"]);
  const limited = await grep(["--limit", "3", "valve"]);
  assertExit(limited, 0, "--limit 3");
  const answer = await json(["--limit", "3", "valve"]);
  assert.equal(answer.returned, 3);
  assert.equal(answer.entries, whole.entries, "the counts are of everything searched");
  assert.equal(answer.searched, whole.searched);
  const body = answer.sessions.map((s) =>
    [sessionLine(homeDir, s), ...s.matches.map((m) => `${m.at}: ${m.role}: ${m.text}`)].join("\n"),
  );
  const last = limited.stdout.split("\n\n").at(-1) ?? "";
  assert.ok(limited.stdout.startsWith(`${body.join("\n\n")}\n\n`), limited.stdout);
  assert.ok(last.startsWith(counts(answer)), last);
  assert.match(last, /; 3 shown: raise --limit/, "a limit that was reached says to raise it");
  // -m cuts each session; the limit was not reached, so no advice about it.
  const perSession = await grep(["-m", "1", "valve"]);
  assertExit(perSession, 0, "-m 1");
  const perAnswer = await json(["-m", "1", "valve"]);
  assert.equal(perAnswer.returned, 5);
  assert.ok(perAnswer.sessions.every((s) => s.matches.length === 1));
  const perLast = perSession.stdout.split("\n\n").at(-1) ?? "";
  assert.match(perLast, /; 5 shown\n$/);
  assert.doesNotMatch(perLast, /raise --limit/);
  // Nothing was cut: nothing is said.
  assert.equal((await grep(["valve"])).stdout.split("\n\n").at(-1), `${counts(whole)}\n`);
  hosts.assertAll();
});

test("sessions grep filters: harness, session, parent, role, no-subagents, since, until, project", async (t) => {
  const { json, hosts, orchard, garden, elsewhere } = await machine(t);
  const sessionsOf = async (args: string[], cwd?: string): Promise<Session[]> =>
    (await json(["valve", ...args], cwd)).sessions;
  const all = await sessionsOf([]);
  const [sub, fresh, gardenSession, old, pi] = all as [Session, Session, Session, Session, Session];
  assert.deepEqual(
    (await sessionsOf(["--harness", "codex"])).map((s) => s.session),
    [gardenSession.session],
  );
  assert.deepEqual(
    (await sessionsOf(["--harness", "pi"])).map((s) => s.session),
    [pi.session],
  );
  assert.deepEqual(
    (await sessionsOf(["--session", old.session])).map((s) => s.session),
    [old.session],
  );
  assert.deepEqual(
    (await sessionsOf(["--parent", fresh.session])).map((s) => s.session),
    [sub.session],
  );
  assert.deepEqual(
    (await sessionsOf(["--no-subagents"])).map((s) => s.session),
    [fresh, gardenSession, old, pi].map((s) => s.session),
  );
  const users = await json(["valve", "--role", "user"]);
  assert.equal(users.entries, 4);
  assert.ok(users.sessions.every((s) => s.matches.every((m) => m.role === "user")));
  assert.equal((await json(["valve", "--role", "assistant"])).entries, 4);
  assert.deepEqual(
    (await sessionsOf(["--since", "2026-04-05T00:00:00Z"])).map((s) => s.session),
    [sub, fresh, gardenSession].map((s) => s.session),
  );
  assert.deepEqual(
    (await sessionsOf(["--since", "2026-04-05T00:00:00Z", "--until", "2026-04-05T23:59:59Z"])).map((s) => s.session),
    [gardenSession.session],
  );
  assert.deepEqual(
    (await sessionsOf(["--until", "2026-04-01T23:59:59Z"])).map((s) => s.session),
    [old.session, pi.session],
  );
  // --project keeps the sessions of the project at --cwd; with none registered, the directory and below it.
  assert.deepEqual(
    (await sessionsOf(["--project"], garden)).map((s) => s.session),
    [gardenSession.session],
  );
  assert.deepEqual(
    (await sessionsOf(["--project"], orchard)).map((s) => s.session),
    [sub, fresh, old, pi].map((s) => s.session),
  );
  assert.equal((await json(["valve", "--project"], elsewhere)).entries, 0);
  // Without --project the working directory narrows nothing.
  assert.equal((await json(["valve"], garden)).entries, 8);
  // Counts follow the filters.
  const codex = await json(["valve", "--harness", "codex"]);
  assert.equal(codex.searchedSessions, 1);
  assert.equal(codex.matched, 1);
  assert.equal(codex.entries, 2);
  hosts.assertAll();
});

test("sessions grep: usage errors exit 2, a value core refuses exits 1 with its message", async (t) => {
  const { grep, hosts } = await machine(t);
  for (const argv of [
    [],
    ["valve", "extra"],
    ["--no-such-option", "valve"],
    ["--limit", "x", "valve"],
    ["-m", "x", "valve"],
    ["--limit=-1", "valve"],
    ["-i", "-s", "valve"],
    ["-l", "-c", "valve"],
  ]) {
    const bad = await grep(argv);
    assertExit(bad, 2, argv.join(" "));
    assert.match(bad.stderr, /^error: Usage: /, argv.join(" "));
    assert.equal(bad.stdout, "");
  }
  const tooFew = await grep(["-m", "0", "valve"]);
  assertExit(tooFew, 1, "-m 0 is below the least");
  assert.match(tooFew.stderr, /^error: InvalidArgument: /);
  const bad = await grep(["("]);
  assertExit(bad, 1, "an expression that does not compile");
  assert.equal(bad.stdout, "");
  assert.match(bad.stderr, /^error: InvalidArgument: [^\n]*(-F|fixed)[^\n]*\n$/);
  assertExit(await grep(["-F", "("]), 0, "-F takes it as it is");
  assertExit(await grep(["--limit", "0", "valve"]), 0, "--limit 0 is allowed: the counts alone");
  hosts.assertAll();
});
