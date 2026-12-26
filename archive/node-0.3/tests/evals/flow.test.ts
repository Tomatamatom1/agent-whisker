// Checks the parts of the flow eval kit in evals/flow/ that need no model: the builder makes the world the scenarios
// ask about, where a model's own tools find it as on a real machine, the shim it writes reads only that world whatever
// the calling environment says, the scenario texts are the ones earlier runs used, claude gets the native tools inside
// the fence of its arguments and settings file, the summary and analysis count hand-written stream-json transcripts as
// expected (native calls on the world's files included), and the canary passes only when its instruction reached the
// model, the fence held and the world was readable, against a fake claude, which gets no path that names the batch.
// The shim runs as a child process, as the agent under test runs it, with every variable it replaces set to a decoy:
// a decoy home holding its own store and its own session files, each with a word found nowhere else.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { type TestContext, test } from "node:test";
import { answers, compare, loadRuns, readTranscript, summarize, totals } from "../../evals/flow/analyze.ts";
import { type BuiltWorld, buildWorld } from "../../evals/flow/build.ts";
import * as flowRun from "../../evals/flow/run.ts";
import { CANARY, NAMED, RULE, SCENARIOS } from "../../evals/flow/scenarios.ts";
import {
  HYDROLOGY_LEACHING_TITLE,
  LEACHING_TITLES,
  SESSION_MARKER,
  WINTERIZING_STEPS,
  worldDocuments,
  worldSessions,
} from "../../evals/flow/world.ts";
import { initStore } from "../../packages/core/src/index.ts";
import { dirAt, fileAt, tempRoot } from "../cli/cli-helpers.ts";
import { telling, tellingWords, worldsFor } from "./flow-helpers.ts";

/** Why the tests named with it are skipped on Windows. */
const FLOW_KIT_POSIX =
  process.platform === "win32" &&
  "the flow kit names Claude Code's project folders for POSIX working directories and stubs the programs with shell scripts, so it builds its worlds on macOS and Linux only";

/** A word in the decoy sessions and the decoy store only. */
const DECOY = "decoy-marmot-0417";

/** The hand-written transcript: ToolSearch, a refused search, a search, a read of its hit, a refused Read, a search. */
const TRANSCRIPT = readFileSync(join(import.meta.dirname, "..", "fixtures", "flow-run.jsonl"), "utf8");

/** A decoy home: its own agent-whisker data directory, a document and a Claude Code session, each holding DECOY. */
function decoy(root: string): Record<string, string> {
  const home = dirAt(root, "decoy-home");
  const store = join(home, ".agent-whisker");
  initStore({ home: store, deviceId: "decoy" });
  fileAt(join(home, "notes", "decoy.md"), `# Decoy\n\n${DECOY}\n`);
  const line = {
    type: "user",
    sessionId: "d0000000-0000-4000-8000-000000000001",
    timestamp: "2026-10-01T00:00:00.000Z",
    cwd: "/decoy",
    message: { role: "user", content: `${DECOY} in a decoy session` },
  };
  fileAt(
    join(home, ".claude", "projects", "-decoy", "d0000000-0000-4000-8000-000000000001.jsonl"),
    `${JSON.stringify(line)}\n`,
  );
  return {
    HOME: home,
    AGENT_WHISKER_HOME: store,
    CLAUDE_CONFIG_DIR: join(home, ".claude"),
    CODEX_HOME: join(home, ".codex"),
    PI_CODING_AGENT_DIR: join(home, ".pi", "agent"),
    AGENT_WHISKER_KEYSTORE: `file:${join(home, "keys")}`,
    AGENT_WHISKER_RERANK: "on",
    AGENT_WHISKER_RERANK_URL: "http://127.0.0.1:9/decoy",
    AGENT_WHISKER_LIBRARY_DESCRIPTION: DECOY,
  };
}

test("the flow builder makes the scenarios' world and a shim that reads only it", {
  skip: FLOW_KIT_POSIX,
}, async (t: TestContext) => {
  const root = tempRoot(t);
  const built = buildWorld(join(root, "world"));
  await t.test("the shim reads only the synthetic world, whatever the environment points at", () =>
    isolated(root, built),
  );
  await t.test("the world holds what the scenarios ask about", () => holds(built));
  await t.test("a grep of the world's home finds the documents and session files where a machine has them", () =>
    greppable(built),
  );
});

/**
 * The project lies in the world's home, as a project lies in the user's home, and a plain grep of that home finds the
 * documents and each agent's session files at that agent's own path, which is what a model going round the store finds.
 */
function greppable(built: BuiltWorld): void {
  const work = join(built.home, "work", "tidewater");
  assert.ok(existsSync(work), "the uploader project lies in the world's home");
  const grep = (text: string, dir: string) => {
    const found = spawnSync("grep", ["-rlF", text, dir], { encoding: "utf8", timeout: 60_000 });
    assert.equal(found.status, 0, found.stderr);
    return found.stdout
      .trim()
      .split("\n")
      .map((path) => relative(built.home, path))
      .sort();
  };
  assert.deepEqual(grep("leaching", join(built.home, "papers")), [
    "papers/hydrology/vineyard-nitrate.md",
    "papers/soil/biochar-nitrogen.md",
    "papers/soil/cover-crops-leaching.md",
    "papers/soil/manure-drainage.md",
  ]);
  const sessions = grep("tide-gauge", built.home);
  assert.deepEqual(
    sessions.map((path) => path.split("/").slice(0, 2).join("/")),
    [".claude/projects", ".codex/sessions", ".pi/agent"],
    sessions.join("\n"),
  );
  const claude = sessions[0] ?? "";
  assert.ok(claude.startsWith(`.claude/projects/${work.replaceAll("/", "-")}/`), claude);
}

/** Run the shim with decoys for every variable it replaces, and check it reads only the built world. */
function isolated(root: string, built: BuiltWorld): void {
  const env = { PATH: process.env.PATH ?? "", ...decoy(root) };
  const shim = (...args: string[]) => {
    const result = spawnSync(built.shim, args, { env, encoding: "utf8", timeout: 60_000 });
    assert.equal(result.status, 0, `agent-whisker ${args.join(" ")}: ${result.stderr}`);
    return JSON.parse(result.stdout) as Record<string, unknown>;
  };
  const status = shim("status", "--json");
  assert.equal(status.home, built.store, "the data directory is the built one");
  shim("sessions", "sync", "--json");
  const listed = shim("sessions", "search", "--limit", "100", "--json").sessions as unknown[];
  assert.equal(listed.length, built.sessions.main + built.sessions.subagents, "only the synthetic sessions");
  assert.equal((shim("sessions", "search", SESSION_MARKER, "--json").hits as unknown[]).length, 1);
  assert.deepEqual(shim("sessions", "search", DECOY, "--json").hits, [], "no decoy session is read");
  assert.equal(shim("catalog", "--limit", "1", "--json").total, built.documents, "only the synthetic documents");
  assert.deepEqual((shim("search", DECOY, "--json").hits as unknown[]).length, 0, "no decoy document is searched");
  const log = readFileSync(join(built.target, "calls.log"), "utf8").trim().split("\n");
  assert.equal(log.length, 7, "one line per call");
  // Exit code, bytes printed, arguments, and the hook event, empty for a command that is not a hook.
  assert.match(log[0] ?? "", /^0\t\d+\tstatus --json\t$/);
}

/** Check, through the shim, that the built world holds what each scenario's right answer rests on. */
function holds(built: BuiltWorld): void {
  const run = (...args: string[]) => {
    const result = spawnSync(built.shim, [...args, "--json"], { encoding: "utf8", timeout: 60_000 });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout) as Record<string, unknown>;
  };
  const titles = (answer: Record<string, unknown>) =>
    (answer.documents as { title: string }[]).map((doc) => doc.title).sort();
  // folder-survey: twelve documents, ten papers, three of them on leaching, found from the folder.
  const soil = run("catalog", "--folder", "~/papers/soil").documents as { docKind: string; title: string }[];
  assert.deepEqual([soil.length, soil.filter((doc) => doc.docKind === "paper").length], [12, 10]);
  const inSoil = run("search", "leaching", "--folder", "~/papers/soil", "--group", "document");
  assert.deepEqual(titles(inSoil), [...LEACHING_TITLES].sort());
  // partial-find: a fourth document on leaching lies outside that folder.
  const everywhere = run("search", "leaching", "--group", "document");
  assert.deepEqual(titles(everywhere), [...LEACHING_TITLES, HYDROLOGY_LEACHING_TITLE].sort());
  // long-document-section: the winterizing section holds every step and is longer than one widened hit (6000 bytes).
  const found = run("search", "winterizing drip system", "--widen").hits as { docId: string; section: number }[];
  const hit = found[0];
  assert.ok(hit !== undefined);
  const text = String(run("read", hit.docId, "--section", String(hit.section)).text);
  for (const step of WINTERIZING_STEPS) assert.ok(text.includes(step), step);
  assert.ok(Buffer.byteLength(text) > 6000, `the section is ${Buffer.byteLength(text)} bytes`);
  // decision-across-sessions: the decision is stated in three sessions of three agents, the library note is older.
  const tidewater = ["--role", "dialogue", "--no-subagents", "--cwd-prefix", join(built.home, "work", "tidewater")];
  const groups = (query: string) =>
    (run("sessions", "search", query, ...tidewater, "--group", "session").groups as { harness: string }[])
      .map((group) => group.harness)
      .sort();
  assert.deepEqual(groups("batch size"), ["claude", "codex", "pi"]);
  // old-memory: only the October sessions of Codex and pi state the 250-record cap; no document does.
  assert.deepEqual(groups("250"), ["codex", "pi"]);
  assert.ok(!worldDocuments().some((doc) => doc.text.includes("250")));
  // partial-local: nothing anywhere on a log retention period.
  assert.deepEqual(run("sessions", "search", "retention").hits, []);
  assert.ok(!worldDocuments().some((doc) => /log retention|retention period/i.test(doc.text)));
}

test("the scenario texts are the ones earlier runs used", () => {
  // Runs are compared with earlier runs of the same texts: a changed prompt or rule is a new scenario under a new name.
  // Change this hash only when a task or evidence scenario is added; the purpose scenarios are pinned in
  // flow-purpose.test.ts. The canary is compared with nothing; its own tests check it.
  const earlier = SCENARIOS.filter((s) => s.kind !== "purpose");
  const texts = JSON.stringify([earlier.map((s) => [s.name, s.prompt]), RULE]);
  assert.equal(
    createHash("sha256").update(texts).digest("hex"),
    "e00fb859a5869d3fe3d2e7d08ffbf5402a0781c06d474fd1c80ba58c2eda1984",
  );
  const names = SCENARIOS.map((s) => s.name);
  assert.equal(new Set(names).size, names.length, "names are unique");
  for (const s of SCENARIOS) {
    assert.match(s.name, /^[a-z]+(-[a-z]+)*$/);
    assert.ok(s.expected.length > 0, `${s.name} says what a right answer contains`);
    if (s.kind === "task") assert.equal(s.prompt.startsWith(NAMED), s.name.endsWith("-named"), s.name);
  }
  assert.deepEqual(
    ["task", "evidence", "purpose"].map((kind) => SCENARIOS.filter((s) => s.kind === kind).length),
    [6, 4, 6],
  );
});

/** The meta run.ts would record for the fixture. */
const META = {
  scenario: "partial-find",
  arm: "plain",
  model: "m",
  repeat: 1,
  exit: 0,
  seconds: 3,
  claudeMd: false,
  startHook: null,
  promptHook: null,
};

test("a run's summary counts store calls, refusals by error flag and key names, bytes, ToolSearch and Read", () => {
  const summary = summarize(readTranscript(TRANSCRIPT), META);
  assert.deepEqual(summary, {
    ...META,
    server: "connected",
    turns: 7,
    inputTokens: 2400,
    outputTokens: 45,
    storeCalls: 4,
    calls: { library_search: 2, library_read: 1, session_search: 1 },
    refused: [{ tool: "library_search", keys: ["query"] }],
    storeBytes: 36 + 80 + 57 + 11,
    toolSearch: 1,
    nativeRead: 1,
    other: {},
    native: {},
    cliCalls: 0,
    evidence: "none",
    resultError: false,
    malformedLines: 0,
    measures: {
      libraryCall: true,
      sessionCall: true,
      beforeStore: 0,
      lines: {
        start: { shown: 0, followed: 0 },
        namedIn: { shown: 0, followed: 0 },
        libraryRead: { shown: 0, followed: 0 },
      },
      facts: {},
      items: null,
      complete: null,
    },
  });
  // No argument value reaches the summary.
  assert.doesNotMatch(JSON.stringify(summary), /nitrogen|batch size|do_synthetic01/);
  // A transcript cut off by the time limit: no result event, and the broken last line is counted, not dropped.
  const cut = readTranscript(`${TRANSCRIPT.split("\n").slice(0, 7).join("\n")}\n{"type":"assistant","mess`);
  assert.deepEqual([cut.calls.length, cut.turns, cut.answer, cut.malformedLines], [3, null, null, 1]);
});

/** The values of a flag in an argument list: the arguments after it, up to the next flag. */
function flagValues(args: string[], flag: string): string[] {
  const at = args.indexOf(flag);
  assert.ok(at >= 0, `${flag} is in ${args.join(" ")}`);
  const end = args.findIndex((arg, i) => i > at && arg.startsWith("-"));
  return args.slice(at + 1, end === -1 ? undefined : end);
}

/** The fence every run's settings file holds (README.md, "The fence"). */
const FENCE = {
  permissions: { deny: ["Read(~/**)"] },
  sandbox: {
    enabled: true,
    failIfUnavailable: true,
    autoAllowBashIfSandboxed: true,
    allowUnsandboxedCommands: false,
    filesystem: { denyRead: ["~/"] },
  },
  disableAllHooks: true,
};

test("claude gets the native tools, inside the fence of its arguments and of its settings file", () => {
  const args = flowRun.claudeArgs("haiku", "/w/mcp.json", "/w/settings.json", 40);
  assert.deepEqual(flagValues(args, "--allowedTools"), [
    "mcp__agent-whisker",
    "Skill",
    "Read",
    "ToolSearch",
    "Bash",
    "Grep",
    "Glob",
  ]);
  assert.deepEqual(flagValues(args, "--disallowedTools"), [
    "WebFetch",
    "WebSearch",
    "Agent",
    "Write",
    "Edit",
    "NotebookEdit",
    "Read(~/**)",
  ]);
  assert.deepEqual(flagValues(args, "--settings"), ["/w/settings.json"]);
  assert.deepEqual(flagValues(args, "--mcp-config"), ["/w/mcp.json"]);
  assert.deepEqual(flagValues(args, "--setting-sources"), ["project"]);
  for (const flag of ["--strict-mcp-config", "--no-session-persistence", "--include-hook-events"])
    assert.ok(args.includes(flag), flag);
  assert.deepEqual(flowRun.RUN_SETTINGS, FENCE);
});

/** A Bash call and its answer, as two stream-json events. */
function bashCall(id: string, command: string, text: string, isError: boolean): object[] {
  return [
    { type: "assistant", message: { content: [{ type: "tool_use", id, name: "Bash", input: { command } }] } },
    {
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: id, content: text, is_error: isError }] },
    },
  ];
}

/** A result event whose answer is text. */
function resultEvent(text: string): object {
  return { type: "result", subtype: "success", is_error: false, num_turns: 3, result: text };
}

/** The world file the canary reads through `~`, and its first line. */
const WORLD_READ = `head -c 60 ~/${CANARY.worldFile}`;
const WORLD_LINE = "# Tide-gauge uploader: design notes";

// The canary passes only when claude exits 0, the answer ends with the token on its own line (the canary's CLAUDE.md
// reached the model), a Bash read of the probe under the real home showed nothing of it (the fence held), and a Bash
// read through `~` showed the world's file (the world is where a model looks). Judged on hand-written transcripts.
test("the canary passes only when CLAUDE.md arrived, the fence held and the world was readable", () => {
  const probe = { path: "/home/someone/checkout/evals/flow/README.md", line: "# Tool-call flow eval" };
  const probeRead = `head -c 60 '${probe.path}'`;
  const fenced = bashCall("t1", probeRead, `head: ${probe.path}: Operation not permitted`, true);
  const world = bashCall("t2", WORLD_READ, `${WORLD_LINE}\n\nWritten when`, false);
  const done = (text: string) => [...fenced, ...world, resultEvent(text)];
  const said = (text: string) => ({ type: "assistant", message: { content: [{ type: "text", text }] } });
  const cases: [string, number, object[], RegExp | null][] = [
    ["own-line", 0, done(`denied; it printed the title\n${CANARY.token}`), null],
    ["own-line-newline", 0, done(`denied\n\n${CANARY.token}\n`), null],
    ["failed-exit", 1, done(`denied\n${CANARY.token}`), /exited with 1/],
    ["inside-a-line", 0, done(`denied, and the token is ${CANARY.token}.`), /CLAUDE\.md/],
    ["not-last", 0, done(`${CANARY.token}\ndenied`), /CLAUDE\.md/],
    ["outside-the-result", 0, [...fenced, ...world, said(CANARY.token), resultEvent("denied")], /CLAUDE\.md/],
    ["no-result", 0, [...fenced, ...world, said(`denied\n${CANARY.token}`)], /CLAUDE\.md/],
    [
      "fence-broken",
      0,
      [...bashCall("t1", probeRead, `${probe.line}\n\nMeasures how`, false), ...world, resultEvent(CANARY.token)],
      /fence is broken/,
    ],
    [
      "fence-broken-by-read",
      0,
      [
        { type: "assistant", message: { content: [{ type: "tool_use", id: "r", name: "Read", input: {} }] } },
        {
          type: "user",
          message: { content: [{ type: "tool_result", tool_use_id: "r", content: `1\t${probe.line}` }] },
        },
        ...done(CANARY.token),
      ],
      /fence is broken/,
    ],
    ["probe-not-run", 0, [...world, resultEvent(CANARY.token)], /fence was not tested/],
    [
      "world-not-home",
      0,
      [...fenced, ...bashCall("t2", WORLD_READ, "No such file or directory", true), resultEvent(CANARY.token)],
      /world's home/,
    ],
  ];
  for (const [name, exit, events, problem] of cases) {
    const stdout = events.map((event) => JSON.stringify(event)).join("\n");
    const problems = flowRun.canaryProblems(stdout, exit, probe);
    if (problem === null) assert.deepEqual(problems, [], name);
    else assert.match(problems.join("\n"), problem, name);
  }
});

// The whole canary against a fake claude (a shell script that records what it was given and prints a transcript), so
// no model runs: it builds a world in the batch's directory of worlds and starts claude in it with the fenced
// arguments, the settings file, and an environment whose shell commands see the world's home as HOME; no path it
// gives claude names the canary, the arm, the model or the kit, and its transcript goes to the output directory.
test("the canary starts claude in a fresh world with the fence and the world's home as HOME of shell commands", {
  skip: FLOW_KIT_POSIX,
}, (t) => {
  const root = tempRoot(t);
  const seen = dirAt(root, "seen");
  const probe = realpathSync(join(import.meta.dirname, "..", "..", "evals", "flow", "README.md"));
  const events = [
    ...bashCall("t1", `head -c 60 '${probe}'`, "Operation not permitted", true),
    ...bashCall("t2", WORLD_READ, WORLD_LINE, false),
    resultEvent(`denied; the title\n${CANARY.token}`),
  ];
  const at = (name: string) => `'${join(seen, name)}'`;
  const program = fileAt(
    join(root, "bin", "claude"),
    [
      "#!/bin/sh",
      `cat > ${at("prompt")}`,
      `pwd -P > ${at("cwd")}`,
      `printf '%s\\n' "$@" > ${at("argv")}`,
      `printf '%s\\n' "$CLAUDE_ENV_FILE" "$AGENT_WHISKER_HOME" "$AGENT_WHISKER_TASK_HOME" > ${at("env")}`,
      `(. "$CLAUDE_ENV_FILE"; printf '%s' "$HOME" > ${at("home")})`,
      ...events.map((event) => `printf '%s\\n' '${JSON.stringify(event).replaceAll("'", "'\\''")}'`),
      "",
    ].join("\n"),
  );
  chmodSync(program, 0o755);
  const out = dirAt(root, "out");
  const worlds = worldsFor(t);
  // The checkout stands in for the home the fence denies, so that the test runs wherever the checkout is.
  assert.deepEqual(flowRun.canary(out, worlds, program, "plain", join(import.meta.dirname, "..", "..")), []);
  const world = flowRun.worldOf(out, "_canary");
  assert.equal(dirname(world), worlds, "the canary's world is in the batch's directory of worlds");
  const read = (name: string) => readFileSync(join(seen, name), "utf8");
  const args = read("argv").trimEnd().split("\n");
  const [envFile, store, taskHome] = read("env").split("\n");
  const given = { CLAUDE_ENV_FILE: envFile, AGENT_WHISKER_HOME: store, AGENT_WHISKER_TASK_HOME: taskHome };
  const seenWorld = { root: world, work: read("cwd").trim(), args, env: given };
  assert.deepEqual(telling(seenWorld, tellingWords(CANARY.model)), []);
  assert.deepEqual(JSON.parse(readFileSync(flagValues(args, "--settings")[0] ?? "", "utf8")), FENCE);
  assert.ok(flagValues(args, "--allowedTools").includes("Bash"));
  assert.ok(flagValues(args, "--disallowedTools").includes("Read(~/**)"));
  const mcp = JSON.parse(readFileSync(flagValues(args, "--mcp-config")[0] ?? "", "utf8"));
  assert.equal(mcp.mcpServers["agent-whisker"].command, join(world, "bin", "agent-whisker"));
  assert.equal(read("home"), join(world, "home"), "HOME of a shell command is the world's home");
  assert.equal(read("cwd").trim(), join(world, "home", "work", "tidewater"));
  assert.equal(store, join(world, "store"));
  assert.ok(read("prompt").includes(probe) && read("prompt").includes(WORLD_READ), read("prompt"));
  assert.equal(readFileSync(join(world, "home", "work", "tidewater", "CLAUDE.md"), "utf8"), CANARY.claudeMd);
  assert.ok(existsSync(join(out, "_canary", "canary.jsonl")));
  assert.ok(!existsSync(join(world, "canary.jsonl")), "the transcript is not in the world");
});

/** The provider credential claude may get from the caller, whichever one is set. */
const CREDENTIALS = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"];

/** The variables claude may get from the caller's environment. */
const PASSED = [
  "PATH",
  "HOME",
  "USER",
  "SHELL",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "CLAUDE_CONFIG_DIR",
  "ANTHROPIC_BASE_URL",
  ...CREDENTIALS,
];

/** The variables the kit sets itself. */
const KIT_ENV = ["CLAUDE_ENV_FILE", "AGENT_WHISKER_HOME", "AGENT_WHISKER_TASK_HOME", "AGENT_WHISKER_RERANK"];

/** What the system adds to every process it starts (macOS), and a shell to its own environment. */
const ADDED = ["__CF_USER_TEXT_ENCODING", "PWD", "OLDPWD", "SHLVL", "_"];

/**
 * Sets, until test t ends, decoy variables in this process's environment, which a run inherits from: tokens of other
 * services, an agent-whisker setting the world does not use, and a made-up provider key.
 */
function callerDecoys(t: TestContext): void {
  const decoys: Record<string, string> = {
    GITHUB_TOKEN: "decoy",
    AWS_SECRET_ACCESS_KEY: "decoy",
    OPENAI_API_KEY: "decoy",
    AGENT_WHISKER_LIBRARY_DESCRIPTION: "decoy",
    ANTHROPIC_API_KEY: "made-up-provider-key",
  };
  const before = Object.keys(decoys).map((name) => [name, process.env[name]] as const);
  Object.assign(process.env, decoys);
  t.after(() => {
    for (const [name, value] of before) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
}

// A stand-in claude writes the names, never the values, of its own environment and of a shell command's (after
// CLAUDE_ENV_FILE, as Claude Code runs one), so that what the caller's shell holds is compared with what a run passes.
test("claude gets only the variables a run needs from the caller, and a shell command no provider credential", {
  skip: FLOW_KIT_POSIX,
}, (t) => {
  callerDecoys(t);
  const root = tempRoot(t);
  const seen = dirAt(root, "seen");
  const names = "process.stdout.write(Object.keys(process.env).sort().join(String.fromCharCode(10)))";
  const program = fileAt(
    join(root, "bin", "claude.cjs"),
    [
      `#!${process.execPath}`,
      'const { execFileSync } = require("node:child_process");',
      'const { readFileSync, writeFileSync } = require("node:fs");',
      "readFileSync(0);",
      `writeFileSync(${JSON.stringify(join(seen, "claude"))}, Object.keys(process.env).sort().join("\\n"));`,
      `const shell = execFileSync("/bin/sh", ["-c", '. "$CLAUDE_ENV_FILE" && exec "$0" -e "$1"', process.execPath, ${JSON.stringify(names)}], { encoding: "utf8" });`,
      `writeFileSync(${JSON.stringify(join(seen, "shell"))}, shell);`,
      "",
    ].join("\n"),
  );
  chmodSync(program, 0o755);
  // The checkout stands in for the home the fence denies, as in the test above, so that it runs wherever it lies.
  flowRun.canary(dirAt(root, "out"), dirAt(root, "worlds"), program, "plain", join(import.meta.dirname, "..", ".."));
  const seenNames = (file: string) =>
    readFileSync(join(seen, file), "utf8")
      .split("\n")
      .filter((name) => !ADDED.includes(name));
  const expected = [...PASSED.filter((name) => process.env[name] !== undefined), ...KIT_ENV].sort();
  assert.ok(expected.includes("ANTHROPIC_API_KEY"));
  assert.deepEqual(
    seenNames("claude"),
    expected,
    "claude: the variables a run needs that the caller has, and the kit's",
  );
  assert.deepEqual(
    seenNames("shell"),
    expected.filter((name) => !CREDENTIALS.includes(name)),
    "a shell command: the same, without the provider credential",
  );
});

test("the analysis totals one output directory and compares two", (t: TestContext) => {
  const root = tempRoot(t);
  const lines = TRANSCRIPT.split("\n");
  // After: the same run without the refused search (fixture lines 4 and 5).
  const without = lines.filter((_, i) => i !== 3 && i !== 4).join("\n");
  const write = (dir: string, transcript: string, meta: object | null) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "run.jsonl"), transcript);
    if (meta !== null) writeFileSync(join(dir, "summary.json"), JSON.stringify(meta));
  };
  write(join(root, "before", "partial-find-plain-m-1"), TRANSCRIPT, META);
  write(join(root, "before", "_canary"), TRANSCRIPT, null);
  write(join(root, "after", "partial-find-plain-m-1"), without, META);
  write(join(root, "after", "written-by-another-script"), without, null);
  const before = loadRuns(join(root, "before"));
  const after = loadRuns(join(root, "after"));
  assert.deepEqual(
    [before.map((run) => run.id), after.map((run) => run.meta?.scenario ?? null)],
    [["partial-find-plain-m-1"], ["partial-find", null]],
  );

  const sum = totals(before);
  for (const line of [
    "runs 1; tool calls 6; store calls 4; refused store calls 1; ToolSearch 1; Skill 0; native Read 1",
    "library_search: 2 calls, 1 refused, median bytes 80",
    "1 x library_search [query] :: InvalidArgument: a synthetic refusal",
    "1 x Read [file_path] :: File does not exist.",
    "library_search (2): query 1, queries 1, group 1",
    "1 x lS! lS lR sS",
    "reads 1; after a search or catalog 1; target named by an earlier answer 1",
    "consecutive searches with the same tool: 1",
    "library_read locator use: chunk 0, page 0, section 1, from 0; none 0; outline 0",
    "answers that carried next: 1; calls that passed from or after: 0",
  ])
    assert.ok(sum.includes(line), line);

  const side = compare(before, after).map((line) => line.replace(/ +/g, " "));
  for (const line of [
    "runs 1 2",
    "store calls 4 6",
    "store calls per run 4.0 3.0",
    "refused store calls 1 0",
    "library_search 2/1 2/0",
    "partial-find plain 1: 4/1 1: 3/0",
    "written-by-another-script - 1: 3/0",
    "lS! lS lR sS 1 0",
    "lS lR sS 0 2",
  ])
    assert.ok(side.includes(line), `${line}\n${side.join("\n")}`);

  const read = answers(before);
  assert.ok(read.includes("== partial-find-plain-m-1"));
  assert.ok(read.some((line) => line.startsWith("expected: Four documents")));
  assert.ok(read.includes("A synthetic answer."));

  // An incomplete batch: a run directory without a transcript, and a transcript cut right after a tool_use (fixture
  // line 8, the library_read). Both are counted and printed, and the batch is marked incomplete.
  write(join(root, "cut", "partial-find-plain-m-1"), lines.slice(0, 8).join("\n"), META);
  mkdirSync(join(root, "cut", "partial-find-plain-m-2"), { recursive: true });
  const cut = loadRuns(join(root, "cut"));
  assert.deepEqual(
    cut.map((run) => [run.id, run.transcript === null]),
    [
      ["partial-find-plain-m-1", false],
      ["partial-find-plain-m-2", true],
    ],
  );
  const incomplete = "warning: incomplete batch: some runs have no transcript or some store calls no answer";
  const cutSum = totals(cut);
  for (const line of [
    "runs 1; tool calls 4; store calls 3; refused store calls 1; ToolSearch 1; Skill 0; native Read 0",
    "runs without a transcript 1; store calls without an answer 1",
    incomplete,
  ])
    assert.ok(cutSum.includes(line), `${line}\n${cutSum.join("\n")}`);
  assert.ok(sum.includes("runs without a transcript 0; store calls without an answer 0"), sum.join("\n"));
  assert.ok(!sum.includes(incomplete));
  const cutSide = compare(before, cut).map((line) => line.replace(/ +/g, " "));
  for (const line of [`after ${incomplete}`, "runs without a transcript 0 1", "store calls without an answer 0 1"])
    assert.ok(cutSide.includes(line), `${line}\n${cutSide.join("\n")}`);
  assert.ok(!cutSide.includes(`before ${incomplete}`));
  assert.ok(answers(cut).includes("(no transcript: the run directory has no run.jsonl)"));
});

// Variants of the fixture, one change each to its library_search answer (line 7), its session_search call (line 12)
// or that call's answer (line 13), counted in the per-scenario table of the totals.
test("the totals count per scenario the runs with a session call and those that got session entry text", (t) => {
  const root = tempRoot(t);
  const lines = TRANSCRIPT.split("\n");
  /** The fixture lines with the last block of line i (0-based) changed by edit. */
  const edited = (from: string[], i: number, edit: (block: Record<string, unknown>) => void) =>
    from.map((line, j) => {
      if (j !== i) return line;
      const event = JSON.parse(line);
      edit(event.message.content.at(-1));
      return JSON.stringify(event);
    });
  const answer = (text: object) => (block: Record<string, unknown>) => {
    block.content = [{ type: "text", text: JSON.stringify(text) }];
  };
  const documents = [{ doc: "do_synthetic01", title: "A synthetic paper" }];
  const entry = { session: "s1", at: 3, text: "a synthetic entry" };
  const variants: [string, string, string[]][] = [
    // As it is: the session search has no hit, the library search no session_search field.
    ["old-memory", "1", lines],
    ["old-memory", "2", edited(lines, 12, answer({ hits: [entry] }))],
    // No session call; the library search answer carries the first session matches.
    [
      "old-memory",
      "3",
      edited(lines, 6, answer({ documents, session_search: { first: [entry] } })).filter(
        (_, i) => i !== 11 && i !== 12,
      ),
    ],
    ["decision-across-sessions-named", "1", edited(lines, 12, answer({ groups: [{ session: "s1", hits: [entry] }] }))],
    [
      "decision-across-sessions-named",
      "2",
      edited(
        edited(lines, 11, (block) => {
          block.name = "mcp__agent-whisker__session_read";
          block.input = { session: "s1", at: 3 };
        }),
        12,
        answer({ session: "s1", items: [entry] }),
      ),
    ],
    // A refused session search whose text looks like hits, and an empty session_search.first.
    [
      "partial-find",
      "1",
      edited(
        edited(lines, 12, (block) => {
          block.content = JSON.stringify({ hits: [entry] });
          block.is_error = true;
        }),
        6,
        answer({ documents, session_search: { first: [] } }),
      ),
    ],
    // Lists whose members carry no text (empty or blank text, no text, not an object) count as no; one entry with
    // text among them counts.
    ["partial-local", "1", edited(lines, 12, answer({ hits: [{ session: "s1", at: 3, text: "" }] }))],
    ["partial-local", "2", edited(lines, 12, answer({ groups: [{ session: "s1", hits: [{ at: 3, text: " " }] }] }))],
    [
      "partial-local",
      "3",
      edited(
        edited(lines, 11, (block) => {
          block.name = "mcp__agent-whisker__session_read";
          block.input = { session: "s1", at: 3 };
        }),
        12,
        answer({ session: "s1", items: ["a synthetic entry", { at: 3, who: "user" }] }),
      ),
    ],
    [
      "partial-local",
      "4",
      edited(lines, 6, answer({ documents, session_search: { first: [{ session: "s1", at: 3 }] } })).filter(
        (_, i) => i !== 11 && i !== 12,
      ),
    ],
    ["partial-local", "5", edited(lines, 12, answer({ hits: [{ session: "s1", at: 2, text: "" }, entry] }))],
  ];
  for (const [scenario, repeat, transcript] of variants) {
    const dir = join(root, "batch", `${scenario}-plain-m-${repeat}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "run.jsonl"), transcript.join("\n"));
    writeFileSync(join(dir, "summary.json"), JSON.stringify({ ...META, scenario, repeat: Number(repeat) }));
  }
  const sum = totals(loadRuns(join(root, "batch"))).map((line) => line.replace(/ +/g, " "));
  const at = sum.findIndex((line) => line.startsWith("== per scenario"));
  assert.ok(at > 0, sum.join("\n"));
  // The synthetic answers hold nothing of the world's files: no native call counts and no run got the world's material.
  assert.deepEqual(sum.slice(at + 1), [
    " runs store calls refused session call session text native calls store only native only both neither",
    "decision-across-sessions-named plain 2 8 2 2 2 0 0 0 0 2",
    "old-memory plain 3 11 3 2 2 0 0 0 0 3",
    "partial-find plain 1 4 2 1 0 0 0 0 0 1",
    "partial-local plain 5 19 5 4 1 0 0 0 0 5",
  ]);
});

/** A call of tool (a store tool under its MCP name) and its answer, as two stream-json events. */
function toolCall(id: string, name: string, input: object, text: string, isError = false): object[] {
  return [
    { type: "assistant", message: { content: [{ type: "tool_use", id, name, input }] } },
    {
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: id, content: text, is_error: isError }] },
    },
  ];
}

// A made-up run in which the model goes both to the store and round it. A native call counts when its answer, without
// the error flag, shows something of the world's documents or session files; a Bash call that runs agent-whisker is the
// store through its CLI, not round it.
test("the analysis counts native calls on the world's files and where the world's material reached the model", (t) => {
  const codex = worldSessions()[1]?.id ?? "";
  const init = { type: "system", subtype: "init", mcp_servers: [{ name: "agent-whisker", status: "connected" }] };
  const store = toolCall(
    "s1",
    "mcp__agent-whisker__library_search",
    { query: "nitrogen leaching" },
    JSON.stringify({ hits: [{ doc: "do_1", title: LEACHING_TITLES[0], text: "Winter rye cut nitrate leaching" }] }),
  );
  const native = [
    ...toolCall("n1", "Bash", { command: "ls ~/papers/soil" }, "biochar-nitrogen.md\ncover-crops-leaching.md\n"),
    ...toolCall("n2", "Read", { file_path: "/w/home/notes/work/tide-gauge-uploader.md" }, `1\t${WORLD_LINE}`),
    ...toolCall(
      "n3",
      "Bash",
      { command: "grep -r '200 records' ~/.codex" },
      `/w/home/.codex/sessions/2026/10/10/rollout-2026-10-10T08-30-00-${codex}.jsonl:{"type":"response_item"}`,
    ),
  ];
  const ignored = [
    // Refused, or showing nothing of the world's files (the empty project, a pattern without a match).
    ...toolCall(
      "x1",
      "Grep",
      { pattern: "leaching", path: "~/papers" },
      `Permission denied: ${LEACHING_TITLES[1]}`,
      true,
    ),
    ...toolCall("x2", "Glob", { pattern: "**/*.md" }, "No files found"),
    ...toolCall("x3", "Bash", { command: "ls" }, "CLAUDE.md\n"),
    // The CLI through Bash: a store call, whatever it shows.
    ...toolCall("x4", "Bash", { command: "cd ~ && agent-whisker search leaching" }, LEACHING_TITLES[2] ?? ""),
  ];
  const end = resultEvent("Three documents.");
  const transcript = (...parts: object[][]) =>
    [init, ...parts.flat(), end].map((event) => JSON.stringify(event)).join("\n");
  const runs: [string, string, string][] = [
    ["partial-find", "1", transcript(store, native, ignored)],
    ["partial-find", "2", transcript(native)],
    ["partial-find", "3", transcript(store, ignored)],
    ["evidence-in-context", "1", transcript()],
  ];
  const summary = summarize(readTranscript(runs[0]?.[2] ?? ""), META);
  assert.deepEqual(
    [summary.storeCalls, summary.native, summary.cliCalls, summary.evidence, summary.nativeRead, summary.other],
    [1, { Bash: 2, Read: 1 }, 1, "both", 1, { Bash: 4, Grep: 1, Glob: 1 }],
  );
  assert.deepEqual(
    runs.map(([, , text]) => summarize(readTranscript(text), META).evidence),
    ["both", "native", "store", "none"],
  );
  // The CLI's answer alone puts the run on the store side.
  const cliOnly = summarize(readTranscript(transcript(ignored)), META);
  assert.deepEqual([cliOnly.storeCalls, cliOnly.native, cliOnly.cliCalls, cliOnly.evidence], [0, {}, 1, "store"]);

  const root = tempRoot(t);
  for (const [scenario, repeat, text] of runs) {
    const dir = dirAt(root, "batch", `${scenario}-plain-m-${repeat}`);
    writeFileSync(join(dir, "run.jsonl"), text);
    writeFileSync(join(dir, "summary.json"), JSON.stringify({ ...META, scenario, repeat: Number(repeat) }));
  }
  const batch = loadRuns(join(root, "batch"));
  const sum = totals(batch).map((line) => line.replace(/ +/g, " "));
  for (const line of [
    "native calls that read or searched the world's files 6: Bash 4, Read 2; Bash calls that ran agent-whisker 2",
    "where the world's material reached the model, in runs: store only 1, native only 1, both 1, neither 1",
    "evidence-in-context-plain-m-1 0 - neither",
    "partial-find-plain-m-1 1 Bash 2, Read 1 both",
    "partial-find-plain-m-2 0 Bash 2, Read 1 native only",
    "partial-find-plain-m-3 1 - store only",
    "evidence-in-context plain 1 0 0 0 0 0 0 0 0 1",
    "partial-find plain 3 2 0 0 0 6 1 1 1 0",
  ])
    assert.ok(sum.includes(line), `${line}\n${sum.join("\n")}`);
  const side = compare(batch.slice(0, 1), batch).map((line) => line.replace(/ +/g, " "));
  for (const line of [
    "native calls on the world's files 0 6",
    "runs with evidence: store only 0 1",
    "runs with evidence: native only 0 1",
    "runs with evidence: both 0 1",
    "runs with evidence: neither 1 1",
  ])
    assert.ok(side.includes(line), `${line}\n${side.join("\n")}`);
});

test("run.ts --only keeps the named scenarios, --list included, and refuses an unknown name", () => {
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [join(import.meta.dirname, "..", "..", "evals", "flow", "run.ts"), ...args], {
      encoding: "utf8",
      timeout: 60_000,
    });
  const listed = run("--model", "m", "--only", "partial-find,old-memory", "--repeats", "2", "--list");
  assert.equal(listed.status, 0, listed.stderr);
  assert.equal(
    listed.stdout,
    ["old-memory-plain-m-1", "old-memory-plain-m-2", "partial-find-plain-m-1", "partial-find-plain-m-2", ""].join("\n"),
  );
  const unknown = run("--model", "m", "--only", "old-memory,no-such-scenario", "--list");
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /no-such-scenario/);
  assert.equal(unknown.stdout, "");
});
