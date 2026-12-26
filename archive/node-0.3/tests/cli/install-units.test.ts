// The fake machine answers each program’s native commands.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, sep } from "node:path";
import { type TestContext, test } from "node:test";
import { codexTrust } from "../../packages/cli/src/install/codex-plugin.ts";
import { isLauncherPath, samePath, taskHomeOf, windowsPathKey } from "../../packages/cli/src/install/external.ts";
import { tempRoot } from "./cli-helpers.ts";
import {
  ANTIGRAVITY_PLUGIN_DIR,
  agyMcpFile,
  agyPluginDir,
  assertKnownCommandsOnly,
  CLAUDE_PLUGIN_DIR,
  type FakeMachine,
  fakeMachine,
  guardRealEnvironment,
  installJson,
  launcherOf,
  MADE_UP_MACOS,
  machineCli,
  onlyPrograms,
  PI_EXTENSION_DIR,
  piMcpFile,
  REPO_DIR,
  taskstateOf,
  taskstateText,
  treeState,
  writeMcpFile,
} from "./fake-machine.ts";

const CODEX_LIST = ["codex", "plugin", "list", "--json"];
const CODEX_LOCAL = [...CODEX_LIST, "--marketplace", "agent-whisker"];
const CODEX_MARKETS = ["codex", "plugin", "marketplace", "list", "--json"];
const CODEX_MARKET_ADD = ["codex", "plugin", "marketplace", "add", REPO_DIR];
const CODEX_ADD = ["codex", "plugin", "add", "agent-whisker@agent-whisker"];
const AGY_LIST = ["agy", "plugin", "list", "--json"];
const AGY_INSTALL = ["agy", "plugin", "install", ANTIGRAVITY_PLUGIN_DIR];

/** Asserts what the trust line after an action on codex-plugin tells: Codex's own words, its keys, and the paths. */
function assertTrust(line: string, config: string, taskHome = "~/.local/state/agent-whisker-task"): void {
  for (const fact of [
    "'Hooks need review'",
    "'Trust all and continue'",
    "/hooks",
    `${JSON.stringify(taskHome)} to writable_roots under [sandbox_workspace_write] in ${config}.`,
  ])
    assert.ok(line.includes(fact), `${fact}: ${line}`);
}

/** The version of this checkout's Codex manifest, and of the Antigravity plugin (kept equal by their tests). */
const VERSION = (
  JSON.parse(readFileSync(join(CLAUDE_PLUGIN_DIR, ".codex-plugin", "plugin.json"), "utf8")) as { version: string }
).version;

/** The files install writes for dsh, relative to its skill folder, and their sources in the plugin's folder. */
const SKILL_FILES = {
  "SKILL.md": join(CLAUDE_PLUGIN_DIR, "skills", "task-state", "SKILL.md"),
  "agents/review.md": join(CLAUDE_PLUGIN_DIR, "agents", "review.md"),
  "review-perspectives.md": join(CLAUDE_PLUGIN_DIR, "review-perspectives.md"),
};

const toDo = (id: string) => `to do it: agent-whisker install --apply ${id}`;

/** One of doctor's rows, by id. */
async function doctorRow(host: ReturnType<FakeMachine["host"]>, id: string) {
  const result = await machineCli(host, ["doctor", "--json"]);
  const checks = (JSON.parse(result.stdout) as { checks: { id: string; status: string; detail: string }[] }).checks;
  return checks.find((check) => check.id === id);
}

/** The commands of host that ran a program (by its path or name), from index from on, as words. */
function ran(host: ReturnType<FakeMachine["host"]>, machine: FakeMachine, program: string, from: number): string[] {
  const path = machine.state.frameworks[program as "codex"]?.path;
  return host.calls
    .slice(from)
    .filter((call) => call.command === program || call.command === path)
    .map((call) => [program, ...call.args].join(" "));
}

/**
 * Runs `install --apply <steps>` twice more after a first run, asserting that the second run changes no file under the
 * home, runs no command that changes anything, and finds each step of ids ok.
 */
async function secondRunChangesNothing(machine: FakeMachine, steps: string, ids: readonly string[]): Promise<void> {
  const host = machine.host();
  const files = treeState(machine.homeDir);
  const mutations = [...machine.mutations];
  const again = await installJson(host, ["--apply", steps]);
  for (const id of ids) assert.equal(again.byId[id]?.status, "ok", `${id}: ${again.byId[id]?.detail}`);
  assert.deepEqual(machine.mutations, mutations, "the second run runs no command that changes anything");
  assert.deepEqual(treeState(machine.homeDir), files, "the second run changes no file");
}

// ---------------------------------------------------------------------------
// wrapper: the taskstate launcher
// ---------------------------------------------------------------------------

test("wrapper also writes ~/.local/bin/taskstate, three lines that exec the launcher's node on this checkout's taskstate", {
  skip: MADE_UP_MACOS,
}, async (t) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t, onlyPrograms());
  const host = machine.host();
  const path = taskstateOf(machine.homeDir);
  const dry = await installJson(host, ["--dry-run"]);
  assert.match(dry.byId.wrapper?.detail ?? "", new RegExp(`${path} does not exist; install writes it`));
  const applied = await installJson(host, ["--apply", "wrapper"]);
  assert.equal(applied.byId.wrapper?.status, "applied", applied.byId.wrapper?.detail ?? "");
  assert.equal(readFileSync(path, "utf8"), taskstateText(machine.node26));
  assert.equal(readFileSync(path, "utf8").split("\n").length, 4, "three lines and a final newline");
  assert.equal(statSync(path).mode & 0o777, 0o755);
  assert.ok((applied.byId.wrapper?.detail ?? "").includes(`${path} runs this checkout's taskstate`));

  // The launcher stays byte for byte what it was, and is not written again, when only taskstate is missing.
  const launcher = launcherOf(machine.homeDir);
  const bytes = readFileSync(launcher);
  const mtime = statSync(launcher).mtimeMs;
  rmSync(path);
  const again = await installJson(host, ["--apply", "wrapper"]);
  assert.equal(again.byId.wrapper?.status, "applied", again.byId.wrapper?.detail ?? "");
  assert.deepEqual(readFileSync(launcher), bytes, "the launcher is byte for byte the same");
  assert.equal(statSync(launcher).mtimeMs, mtime, "the launcher is not written again");
  assert.equal(readFileSync(path, "utf8"), taskstateText(machine.node26));
  await secondRunChangesNothing(machine, "wrapper", ["wrapper"]);

  // One written by an install on another node is install's own: rewritten.
  writeFileSync(path, taskstateText(machine.node24));
  const other = await installJson(host, ["--apply", "wrapper"]);
  assert.equal(other.byId.wrapper?.status, "applied");
  assert.equal(readFileSync(path, "utf8"), taskstateText(machine.node26));
});

test("a taskstate there that install did not write is refused, as a foreign launcher is", async (t) => {
  guardRealEnvironment(t);
  for (const [what, make] of [
    ["a script of the person's own", (path: string) => writeFileSync(path, "#!/bin/sh\necho mine\n", { mode: 0o755 })],
    ["a symbolic link", (path: string) => symlinkSync(join(CLAUDE_PLUGIN_DIR, "bin", "taskstate"), path)],
  ] as const) {
    const machine = fakeMachine(t, onlyPrograms());
    const host = machine.host();
    const path = taskstateOf(machine.homeDir);
    mkdirSync(dirname(path), { recursive: true });
    make(path);
    const before = treeState(machine.homeDir);
    const dry = await installJson(host, ["--dry-run"]);
    assert.equal(dry.byId.wrapper?.status, "pending", what);
    const named = await installJson(host, ["--apply", "wrapper"]);
    assert.equal(named.byId.wrapper?.status, "failed", what);
    const sentence = `${path} was not written by install, so install does not write over it; move it away, then run agent-whisker install --apply wrapper`;
    assert.equal(named.byId.wrapper?.detail, sentence, what);
    assert.deepEqual(treeState(machine.homeDir), before, `${what}: nothing is written`);
    // doctor's wrapper row says the same in the same words.
    const wrapper = (await doctorRow(host, "wrapper")) ?? { status: "", detail: "" };
    assert.equal(wrapper.status, "warn", what);
    assert.ok(wrapper.detail.endsWith(`; ${sentence}`), `${what}: ${wrapper.detail}`);
  }
});

test("a launcher there that install did not write is refused and left as it was, also by --apply all", async (t) => {
  guardRealEnvironment(t);
  /** The launcher install writes on the fake machine for node, as its own test copy (no data directory line). */
  const launcherText = (machine: FakeMachine, node: string) =>
    [
      "#!/bin/sh",
      `if [ "\${AGENT_WHISKER_KEYSTORE+set}" != set ]; then AGENT_WHISKER_KEYSTORE='file:${join(machine.homeDir, ".keys")}'; fi; export AGENT_WHISKER_KEYSTORE`,
      `exec "${node}" "${join(REPO_DIR, "packages", "cli", "src", "main.ts")}" "$@"`,
      "",
    ].join("\n");
  const elsewhere = (machine: FakeMachine) => join(machine.root, "elsewhere", "agent-whisker");
  for (const [what, make] of [
    ["a script of the person's own", (path: string) => writeFileSync(path, "#!/bin/sh\necho mine\n", { mode: 0o755 })],
    [
      "a launcher of install's with a line of the person's own",
      (path: string, machine: FakeMachine) =>
        writeFileSync(
          path,
          launcherText(machine, machine.node24).replace("#!/bin/sh\n", "#!/bin/sh\nulimit -n 4096\n"),
          {
            mode: 0o755,
          },
        ),
    ],
    [
      "a link to a file elsewhere",
      (path: string, machine: FakeMachine) => {
        mkdirSync(dirname(elsewhere(machine)), { recursive: true });
        writeFileSync(elsewhere(machine), "#!/bin/sh\necho elsewhere\n", { mode: 0o755 });
        symlinkSync(elsewhere(machine), path);
      },
    ],
    [
      "a link to a launcher of install's",
      (path: string, machine: FakeMachine) => {
        mkdirSync(dirname(elsewhere(machine)), { recursive: true });
        writeFileSync(elsewhere(machine), launcherText(machine, machine.node24), { mode: 0o755 });
        symlinkSync(elsewhere(machine), path);
      },
    ],
    ["a folder", (path: string) => mkdirSync(path)],
  ] as const) {
    for (const apply of ["wrapper", "all"]) {
      const machine = fakeMachine(t, onlyPrograms());
      const host = machine.host();
      const path = launcherOf(machine.homeDir);
      mkdirSync(dirname(path), { recursive: true });
      make(path, machine);
      const seen = () => {
        const stats = lstatSync(path);
        const link = stats.isSymbolicLink() ? readlinkSync(path) : null;
        const bytes = stats.isDirectory() ? null : readFileSync(path);
        const target = existsSync(elsewhere(machine)) ? readFileSync(elsewhere(machine)) : null;
        return { ino: stats.ino, mode: stats.mode, mtime: stats.mtimeMs, link, bytes, target };
      };
      const before = seen();
      const dry = await installJson(host, ["--dry-run"]);
      assert.equal(dry.byId.wrapper?.status, "pending", what);
      const run = await installJson(host, ["--apply", apply]);
      assert.equal(run.byId.wrapper?.status, "failed", `${what}, --apply ${apply}`);
      const sentence = `${path} was not written by install, so install does not write over it; move it away, then run agent-whisker install --apply wrapper`;
      assert.equal(run.byId.wrapper?.detail, sentence, `${what}, --apply ${apply}`);
      assert.deepEqual(seen(), before, `${what}, --apply ${apply}: left byte for byte and by lstat as it was`);
      if (apply === "all") continue;
      // doctor's wrapper row says the same in the same words, and does not point at the step as if it would fix it.
      const wrapper = (await doctorRow(host, "wrapper")) ?? { status: "", detail: "" };
      assert.ok(["warn", "fail"].includes(wrapper.status), `${what}: ${wrapper.status}`);
      assert.ok(wrapper.detail.includes(sentence), `${what}: ${wrapper.detail}`);
      assert.ok(!wrapper.detail.includes("write it with"), `${what}: ${wrapper.detail}`);
    }
  }
});

test("the taskstate launcher runs this checkout's taskstate", { skip: MADE_UP_MACOS }, async (t) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t, onlyPrograms());
  const host = machine.host({ execPath: process.execPath, nodeVersion: process.versions.node });
  assert.equal((await installJson(host, ["--apply", "wrapper"])).byId.wrapper?.status, "applied");
  const r = spawnSync(taskstateOf(machine.homeDir), ["help"], {
    encoding: "utf8",
    env: { PATH: "/usr/bin:/bin", HOME: machine.homeDir, AGENT_WHISKER_TASK_HOME: join(machine.root, "task") },
    timeout: 30_000,
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^taskstate: the task state of agent sessions/);
});

/**
 * AGENT_WHISKER_TASK_HOME as a person may give it: unset, empty, relative in several forms (`~` too: no shell expands
 * it here), and absolute.
 */
const TASK_HOME_VALUES = [undefined, "", "tasks", ".", "./tasks", "../tasks", "~/tasks", "/made/up/tasks"];
const taskHomeEnv = (value: string | undefined): Record<string, string> =>
  value === undefined ? {} : { AGENT_WHISKER_TASK_HOME: value };

test("the task home in force is one rule: install's and taskstate's own agree on every value", {
  skip: MADE_UP_MACOS,
}, (t) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t, onlyPrograms());
  const taskstate = join(CLAUDE_PLUGIN_DIR, "bin", "taskstate");
  for (const value of TASK_HOME_VALUES) {
    const env = taskHomeEnv(value);
    // `help` names the task home it would use and touches no file.
    const r = spawnSync(process.execPath, [taskstate, "help"], {
      encoding: "utf8",
      cwd: machine.root,
      env: { PATH: "/usr/bin:/bin", HOME: machine.homeDir, ...env },
      timeout: 30_000,
    });
    assert.equal(r.status, 0, r.stderr);
    const used = /\(state in (.*)\)$/m.exec(r.stdout)?.[1];
    assert.equal(used, taskHomeOf({ env, homeDir: machine.homeDir }), String(value));
  }
  assert.equal(taskHomeOf({ env: taskHomeEnv("tasks"), homeDir: machine.homeDir }), taskHomeOf(machine.host()));
});

test("the Codex trust line names the task home in force, and the default as before when the variable does not count", {
  skip: MADE_UP_MACOS,
}, (t) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t, onlyPrograms());
  const config = join(machine.homeDir, ".codex", "config.toml");
  for (const value of TASK_HOME_VALUES.filter((v) => v !== "/made/up/tasks")) {
    assertTrust(codexTrust(machine.host({ env: taskHomeEnv(value) })), config);
  }
  assertTrust(codexTrust(machine.host({ env: taskHomeEnv("/made/up/tasks") })), config, "/made/up/tasks");
});

// ---------------------------------------------------------------------------
// codex-plugin
// ---------------------------------------------------------------------------

test("install gives Codex the plugin from this checkout through its own commands, then prints the trust line", {
  skip: MADE_UP_MACOS,
}, async (t) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t, onlyPrograms("codex"));
  const host = machine.host();
  const dry = await installJson(host, ["--dry-run"]);
  assert.equal(dry.byId["codex-plugin"]?.status, "pending");
  assert.deepEqual(dry.byId["codex-plugin"]?.commands, [CODEX_MARKET_ADD, CODEX_ADD]);
  assert.equal(
    dry.byId["codex-plugin"]?.detail,
    `Codex does not have the agent-whisker plugin; would run: ${CODEX_MARKET_ADD.join(" ")}; ${CODEX_ADD.join(" ")}; ${toDo("codex-plugin")}`,
  );
  assert.deepEqual(machine.mutations, []);

  const from = host.calls.length;
  const all = await installJson(host, ["--apply", "all"]);
  assert.equal(all.code, 0, all.result.stdout);
  const step = all.byId["codex-plugin"];
  assert.equal(step?.status, "applied", step?.detail ?? "");
  assert.deepEqual(step?.commands, [CODEX_MARKET_ADD, CODEX_ADD]);
  assert.ok(step?.detail.startsWith(`Codex has the agent-whisker plugin ${VERSION} from ${CLAUDE_PLUGIN_DIR}; `));
  assertTrust(step?.detail ?? "", join(machine.homeDir, ".codex", "config.toml"));
  assert.deepEqual(machine.state.codexMarketplaces, [{ name: "agent-whisker", source: REPO_DIR }]);
  // Its commands run in a new empty directory under TMPDIR, as the client checks do; app-server never runs.
  const calls = host.calls.slice(from).filter((call) => call.args[0] === "plugin");
  assert.deepEqual(
    ran(host, machine, "codex", from).filter((line) => line.startsWith("codex plugin")),
    [CODEX_LOCAL, CODEX_LIST, CODEX_MARKETS, CODEX_MARKET_ADD, CODEX_ADD, CODEX_LOCAL].map((argv) => argv.join(" ")),
  );
  for (const call of calls) assert.ok((call.cwd ?? "").startsWith(`${machine.tmp}${sep}`), `ran in ${call.cwd}`);
  assert.ok(!host.calls.some((call) => call.args.includes("app-server")), "codex app-server is never started");
  await secondRunChangesNothing(machine, "all", ["codex-plugin"]);
  assertKnownCommandsOnly(machine);
});

test("codex-plugin replaces an older copy from this checkout and leaves a disabled one disabled", {
  skip: MADE_UP_MACOS,
}, async (t) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t, onlyPrograms("codex"));
  const host = machine.host();
  assert.equal((await installJson(host, ["--apply", "wrapper"])).byId.wrapper?.status, "applied");
  machine.state.codexMarketplaces = [{ name: "agent-whisker", source: REPO_DIR }];
  const older = { id: "agent-whisker@agent-whisker", version: "0.0.1", path: CLAUDE_PLUGIN_DIR, marketplace: REPO_DIR };
  machine.state.codexPlugins = [{ ...older, enabled: true }];
  machine.mutations.length = 0;
  const dry = await installJson(host, ["--dry-run"]);
  assert.equal(dry.byId["codex-plugin"]?.status, "pending");
  assert.deepEqual(dry.byId["codex-plugin"]?.commands, [CODEX_ADD]);
  assert.equal(
    dry.byId["codex-plugin"]?.detail,
    `Codex has the agent-whisker plugin 0.0.1 from ${CLAUDE_PLUGIN_DIR}, and this checkout's is ${VERSION}; would run: ${CODEX_ADD.join(" ")}; ${toDo("codex-plugin")}`,
  );
  const applied = await installJson(host, ["--apply", "codex-plugin"]);
  assert.equal(applied.byId["codex-plugin"]?.status, "applied", applied.byId["codex-plugin"]?.detail ?? "");
  assert.deepEqual(machine.mutations, [CODEX_ADD.join(" ")]);
  assert.equal(machine.state.codexPlugins[0]?.version, VERSION);
  await secondRunChangesNothing(machine, "codex-plugin", ["codex-plugin"]);

  // Disabled: `codex plugin add` would turn it on, so it is left as the person set it.
  for (const version of [VERSION, "0.0.1"]) {
    machine.state.codexPlugins = [{ ...older, version, enabled: false }];
    machine.mutations.length = 0;
    const run = await installJson(host, ["--apply", "all"]);
    assert.equal(run.byId["codex-plugin"]?.status, "ok", version);
    const stale = version === VERSION ? "" : `, at ${version} where this checkout's is ${VERSION}`;
    assert.equal(
      run.byId["codex-plugin"]?.detail,
      `Codex has the agent-whisker plugin ${version} from ${CLAUDE_PLUGIN_DIR}, but has it disabled${stale}; codex plugin add agent-whisker@agent-whisker turns it on`,
    );
    assert.ok(!machine.mutations.some((line) => line.startsWith("codex plugin")), "install does not turn it on");
  }
  assertKnownCommandsOnly(machine);
});

test("codex-plugin refuses a marketplace or a plugin from another source, naming Codex's remove commands", {
  skip: MADE_UP_MACOS,
}, async (t) => {
  guardRealEnvironment(t);
  const remove = "codex plugin remove agent-whisker@agent-whisker; codex plugin marketplace remove agent-whisker";
  for (const [what, markets, plugins, detail, advice] of [
    [
      "a marketplace of that name from another folder",
      [{ name: "agent-whisker", source: "/src/other" }],
      [],
      `Codex has the agent-whisker marketplace from /src/other, not from ${REPO_DIR}`,
      "install does not replace or remove a marketplace: for this checkout's, run codex plugin marketplace remove agent-whisker, then agent-whisker install --apply codex-plugin",
    ],
    [
      "the plugin from another checkout",
      [{ name: "agent-whisker", source: "/src/other" }],
      [
        {
          id: "agent-whisker@agent-whisker",
          version: VERSION,
          enabled: true,
          path: "/src/other/packages/claude-plugin",
          marketplace: "/src/other",
        },
      ],
      `Codex has the agent-whisker plugin from /src/other/packages/claude-plugin (agent-whisker@agent-whisker), not from ${CLAUDE_PLUGIN_DIR}`,
      `install does not replace or remove a plugin: for this checkout's, run ${remove}, then agent-whisker install --apply codex-plugin`,
    ],
    [
      "a plugin of that name from another marketplace",
      [{ name: "made-up-market", source: "/src/market" }],
      [
        {
          id: "agent-whisker@made-up-market",
          version: "1.0.0",
          enabled: true,
          path: "/src/market/agent-whisker",
          marketplace: "/src/market",
        },
      ],
      `Codex has the agent-whisker plugin from /src/market/agent-whisker (agent-whisker@made-up-market), not from ${CLAUDE_PLUGIN_DIR}`,
      "install does not replace or remove a plugin: for this checkout's, run codex plugin remove agent-whisker@made-up-market, then agent-whisker install --apply codex-plugin",
    ],
  ] as const) {
    const machine = fakeMachine(t, onlyPrograms("codex"));
    const host = machine.host();
    assert.equal((await installJson(host, ["--apply", "wrapper"])).code, 0);
    machine.state.codexMarketplaces = markets.map((market) => ({ ...market }));
    machine.state.codexPlugins = plugins.map((plugin) => ({ ...plugin }));
    machine.mutations.length = 0;
    for (const args of [[], ["--apply", "codex-plugin"]]) {
      const run = await installJson(host, args);
      assert.equal(run.byId["codex-plugin"]?.status, args.length === 0 ? "pending" : "failed", what);
      assert.deepEqual(run.byId["codex-plugin"]?.commands, [], what);
      assert.equal(run.byId["codex-plugin"]?.detail, `${detail}; ${advice}`, what);
    }
    assert.deepEqual(machine.mutations, [], `${what}: nothing is changed`);
    assertKnownCommandsOnly(machine);
  }
});

test("codex-plugin: without codex nothing runs; an answer install cannot read stops the action", {
  skip: MADE_UP_MACOS,
}, async (t) => {
  guardRealEnvironment(t);
  const without = fakeMachine(t, onlyPrograms("claude"));
  const none = await installJson(without.host(), ["--apply", "all"]);
  assert.equal(none.byId["codex-plugin"]?.status, "ok");
  assert.equal(none.byId["codex-plugin"]?.detail, "codex is not installed; nothing to do");

  const machine = fakeMachine(t, onlyPrograms("codex"));
  const host = machine.host();
  assert.equal((await installJson(host, ["--apply", "wrapper"])).code, 0);
  machine.mutations.length = 0;
  const unfinished = "the check did not finish, so the action is not run";
  for (const [answer, why] of [
    [
      { code: 2, stderr: "error: unrecognized subcommand 'plugin'\n" },
      `${CODEX_LIST.join(" ")} exited with 2: error: unrecognized subcommand 'plugin'`,
    ],
    [{ code: 0, stdout: "not json\n" }, `unrecognised output from ${CODEX_LIST.join(" ")}`],
    [
      { code: 0, stdout: '{"installed":[{"pluginId":"agent-whisker@agent-whisker"}]}\n' },
      `unrecognised output from ${CODEX_LIST.join(" ")}`,
    ],
  ] as const) {
    machine.failNext((line) => line === CODEX_LIST.join(" "), answer);
    const run = await installJson(host, ["--apply", "codex-plugin"]);
    assert.equal(run.byId["codex-plugin"]?.status, "failed");
    assert.equal(run.byId["codex-plugin"]?.detail, `${why}; ${unfinished}`);
  }
  assert.deepEqual(machine.mutations, []);
  assertKnownCommandsOnly(machine);
});

// The first `codex plugin list --json` after a while has taken 77 s while Codex refreshed its own plugin catalogue (0.4 s
// the next time): the 10 s bound stays, and the message says what to do.
test("codex-plugin: a listing that answers past its bound names Codex's own refresh and what to run", {
  skip: MADE_UP_MACOS,
}, async (t) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t, onlyPrograms("codex"));
  const host = machine.host();
  assert.equal((await installJson(host, ["--apply", "wrapper"])).code, 0);
  machine.mutations.length = 0;
  const late = `${CODEX_LIST.join(" ")} did not finish within 120 s, most likely because Codex was refreshing its own plugin catalogue, which its first plugin command after a while can take more than a minute to do: run ${CODEX_LIST.join(" ")} once yourself, then run this again`;
  // A command killed at its deadline is what host.run reports as code null.
  machine.failNext((line) => line === CODEX_LIST.join(" "), { code: null });
  const from = host.calls.length;
  const run = await installJson(host, ["--apply", "codex-plugin"]);
  assert.equal(run.byId["codex-plugin"]?.status, "failed");
  assert.equal(run.byId["codex-plugin"]?.detail, `${late}; the check did not finish, so the action is not run`);
  const listing = host.calls.slice(from).find((call) => call.args.join(" ") === CODEX_LIST.slice(1).join(" "));
  assert.equal(listing?.timeoutMs, 120_000, "the first plugin catalogue refresh has a bounded cold-start allowance");
  assert.deepEqual(machine.mutations, []);

  machine.failNext((line) => line === CODEX_LIST.join(" "), { code: null });
  const row = await doctorRow(host, "codex-plugin");
  // doctor waits far less than install does for the same listing, and says it gave up on that command
  assert.match(
    row?.detail ?? "",
    /^cannot tell whether Codex has the agent-whisker plugin: codex plugin list --json did not finish/,
  );

  // A codex that could not start is not said to be refreshing.
  machine.failNext((line) => line === CODEX_LIST.join(" "), { code: 127 });
  const failed = await installJson(host, ["--apply", "codex-plugin"]);
  assert.equal(
    failed.byId["codex-plugin"]?.detail,
    `${CODEX_LIST.join(" ")} could not start; the check did not finish, so the action is not run`,
  );
  assertKnownCommandsOnly(machine);
});

test("the trust line names config.toml in the Codex home CODEX_HOME gives", { skip: MADE_UP_MACOS }, async (t) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t, onlyPrograms("codex"));
  const codexHome = join(machine.root, "made-up-codex-home");
  mkdirSync(codexHome);
  const host = machine.host({ env: { CODEX_HOME: codexHome } });
  const run = await installJson(host, ["--apply", "wrapper,codex-plugin"]);
  assert.equal(run.byId["codex-plugin"]?.status, "applied", run.byId["codex-plugin"]?.detail ?? "");
  assertTrust(run.byId["codex-plugin"]?.detail ?? "", join(codexHome, "config.toml"));
  assertKnownCommandsOnly(machine);
});

// ---------------------------------------------------------------------------
// antigravity-plugin
// ---------------------------------------------------------------------------

/** Puts a made-up copy of the Antigravity plugin where agy keeps it, and agy's list entry for it. */
function agyCopy(
  machine: FakeMachine,
  options: { version?: string; enabled?: boolean; source?: string; from?: string; edit?: boolean; hooks?: string } = {},
): void {
  const dir = agyPluginDir(machine.homeDir, "agent-whisker");
  rmSync(dir, { recursive: true, force: true });
  cpSync(options.from ?? ANTIGRAVITY_PLUGIN_DIR, dir, { recursive: true });
  const version = options.version ?? VERSION;
  // agy writes a plugin.json at the root of a plugin it converts, as for a native one.
  const manifest = join(dir, "plugin.json");
  const text = existsSync(manifest) ? readFileSync(manifest, "utf8") : '{ "name": "agent-whisker", "version": "" }\n';
  writeFileSync(manifest, text.replace(/"version": "[^"]*"/, `"version": "${version}"`));
  if (options.edit === true) writeFileSync(join(dir, "README.md"), "Someone else's copy.\n");
  if (options.hooks !== undefined) writeFileSync(join(dir, "hooks.json"), options.hooks);
  machine.state.agyPlugins = [
    { name: "agent-whisker", version, enabled: options.enabled ?? true, source: options.source ?? "antigravity" },
  ];
}

test("install gives Antigravity its plugin through agy's own command, and a second run changes nothing", {
  skip: MADE_UP_MACOS,
}, async (t) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t, onlyPrograms("agy"));
  const host = machine.host();
  const dry = await installJson(host, ["--dry-run"]);
  assert.equal(dry.byId["antigravity-plugin"]?.status, "pending");
  assert.deepEqual(dry.byId["antigravity-plugin"]?.commands, [AGY_INSTALL]);
  assert.equal(
    dry.byId["antigravity-plugin"]?.detail,
    `Antigravity does not have the agent-whisker plugin; would run: ${AGY_INSTALL.join(" ")}; ${toDo("antigravity-plugin")}`,
  );
  const from = host.calls.length;
  const all = await installJson(host, ["--apply", "all"]);
  assert.equal(all.code, 0, all.result.stdout);
  assert.equal(all.byId["antigravity-plugin"]?.status, "applied", all.byId["antigravity-plugin"]?.detail ?? "");
  assert.deepEqual(all.byId["antigravity-plugin"]?.commands, [AGY_INSTALL]);
  assert.equal(
    all.byId["antigravity-plugin"]?.detail,
    `Antigravity has the agent-whisker plugin ${VERSION}, its files the same as ${ANTIGRAVITY_PLUGIN_DIR}`,
  );
  assert.deepEqual(
    ran(host, machine, "agy", from).filter((line) => line.startsWith("agy plugin")),
    [AGY_LIST, AGY_INSTALL, AGY_LIST].map((argv) => argv.join(" ")),
  );
  await secondRunChangesNothing(machine, "all", ["antigravity-plugin"]);
  assertKnownCommandsOnly(machine);
});

test("antigravity-plugin replaces an older copy, keeping it disabled, and refuses one from another source", {
  skip: MADE_UP_MACOS,
}, async (t) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t, onlyPrograms("agy"));
  const host = machine.host();
  assert.equal((await installJson(host, ["--apply", "wrapper"])).code, 0);
  for (const enabled of [true, false]) {
    agyCopy(machine, { version: "0.0.1", enabled });
    machine.mutations.length = 0;
    const dry = await installJson(host, ["--dry-run"]);
    assert.equal(dry.byId["antigravity-plugin"]?.status, "pending");
    assert.deepEqual(dry.byId["antigravity-plugin"]?.commands, [AGY_INSTALL]);
    const off = enabled ? "" : "; it stays disabled";
    assert.equal(
      dry.byId["antigravity-plugin"]?.detail,
      `Antigravity has the agent-whisker plugin 0.0.1, older than this checkout's ${VERSION}${off}; would run: ${AGY_INSTALL.join(" ")}; ${toDo("antigravity-plugin")}`,
    );
    const applied = await installJson(host, ["--apply", "antigravity-plugin"]);
    assert.equal(
      applied.byId["antigravity-plugin"]?.status,
      "applied",
      applied.byId["antigravity-plugin"]?.detail ?? "",
    );
    assert.deepEqual(machine.mutations, [AGY_INSTALL.join(" ")]);
    assert.deepEqual(machine.state.agyPlugins[0], {
      name: "agent-whisker",
      version: VERSION,
      enabled,
      source: "antigravity",
    });
    const said = enabled ? "" : ", but has it disabled; turn it on with: agy plugin enable agent-whisker";
    assert.equal(
      applied.byId["antigravity-plugin"]?.detail,
      `Antigravity has the agent-whisker plugin ${VERSION}, its files the same as ${ANTIGRAVITY_PLUGIN_DIR}${said}`,
    );
    await secondRunChangesNothing(machine, "antigravity-plugin", ["antigravity-plugin"]);
  }

  const uninstall =
    "install does not replace or remove a plugin: for this checkout's, run agy plugin uninstall agent-whisker, then agent-whisker install --apply antigravity-plugin";
  for (const [what, options, detail] of [
    [
      "the Claude Code plugin converted by agy",
      { source: "claude-code", from: CLAUDE_PLUGIN_DIR },
      `Antigravity has a plugin agent-whisker converted from a claude-code plugin, not the one in ${ANTIGRAVITY_PLUGIN_DIR}`,
    ],
    [
      "a copy of the same version with other files",
      { edit: true },
      `Antigravity has a plugin agent-whisker ${VERSION} whose files differ from those in ${ANTIGRAVITY_PLUGIN_DIR}`,
    ],
    [
      "a plugin of agy's kind at a lower version whose hooks do not run agent-whisker hook antigravity",
      {
        version: "0.0.1",
        hooks: '{ "agent-whisker": { "SessionStart": [{ "type": "command", "command": "echo mine" }] } }\n',
      },
      `Antigravity has a plugin agent-whisker 0.0.1 whose hooks.json does not run agent-whisker hook antigravity, as every copy of the one in ${ANTIGRAVITY_PLUGIN_DIR} does`,
    ],
  ] as const) {
    agyCopy(machine, options);
    const before = treeState(machine.homeDir);
    machine.mutations.length = 0;
    for (const args of [[], ["--apply", "antigravity-plugin"]]) {
      const run = await installJson(host, args);
      assert.equal(run.byId["antigravity-plugin"]?.status, args.length === 0 ? "pending" : "failed", what);
      assert.equal(run.byId["antigravity-plugin"]?.detail, `${detail}; ${uninstall}`, what);
    }
    assert.deepEqual(machine.mutations, [], what);
    assert.deepEqual(treeState(machine.homeDir), before, `${what}: its files are left as they are`);
    // doctor's row says the same in the same words.
    const row = await doctorRow(host, "antigravity-plugin");
    assert.equal(row?.status, "warn", what);
    assert.equal(row?.detail, `${detail}; ${uninstall}`, what);
  }
  assertKnownCommandsOnly(machine);
});

// ---------------------------------------------------------------------------
// dsh-skill
// ---------------------------------------------------------------------------

test("dsh-skill writes the skill and the review files into $DSH_HOME/skills/task-state, and a second run changes nothing", {
  skip: MADE_UP_MACOS,
}, async (t) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t, onlyPrograms("dsh"));
  const host = machine.host();
  const dir = join(machine.homeDir, ".dsh", "skills", "task-state");
  const dry = await installJson(host, ["--dry-run"]);
  assert.equal(dry.byId["dsh-skill"]?.status, "pending");
  assert.match(
    dry.byId["dsh-skill"]?.detail ?? "",
    new RegExp(`^${dir} does not exist; install writes the task-state skill and the review files there; `),
  );
  assert.ok((dry.byId["dsh-skill"]?.detail ?? "").endsWith(toDo("dsh-skill")));
  assert.equal(existsSync(dir), false, "a dry run writes nothing");
  const all = await installJson(host, ["--apply", "all"]);
  assert.equal(all.byId["dsh-skill"]?.status, "applied", all.byId["dsh-skill"]?.detail ?? "");
  assert.deepEqual(all.byId["dsh-skill"]?.commands, []);
  assert.match(
    all.byId["dsh-skill"]?.detail ?? "",
    new RegExp(`^DeepSeek Harness has the task-state skill of this checkout in ${dir}`),
  );
  for (const [file, source] of Object.entries(SKILL_FILES)) {
    assert.deepEqual(readFileSync(join(dir, file)), readFileSync(source), file);
  }
  // The review file reaches review-perspectives.md one level above agents/, and the skill finds agents/review.md here
  // and two folders above it in the plugins and the pi package.
  assert.ok(existsSync(join(dir, "agents", "..", "review-perspectives.md")));
  assert.ok(existsSync(join(dir, "agents", "review.md")));
  for (const unit of [CLAUDE_PLUGIN_DIR, ANTIGRAVITY_PLUGIN_DIR, PI_EXTENSION_DIR]) {
    assert.ok(existsSync(join(unit, "skills", "task-state", "..", "..", "agents", "review.md")), unit);
  }
  // Before the plugin row is written, what dsh does not get is said.
  assert.match(
    dry.byId["dsh-skill"]?.detail ?? "",
    /no start line, no injected view \(the skill says taskstate show\)/,
  );
  await secondRunChangesNothing(machine, "all", ["dsh-skill"]);
  assert.ok(!machine.mutations.some((line) => line.startsWith("dsh ")), "no dsh command runs");
  assertKnownCommandsOnly(machine);
});

test("dsh-skill says what dsh lacks only while the plugin row is absent or disabled", {
  skip: MADE_UP_MACOS,
}, async (t) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t, onlyPrograms("dsh"));
  const host = machine.host();
  const lost = "dsh runs no hook of agent-whisker's: no start line";
  const given = "dsh's plugin gives the start line, the injected view, the writer named in each entry and the nudge";
  const says = async (args: string[], plugin: string) => {
    const run = await installJson(host, args);
    assert.equal(run.byId["dsh-plugin"]?.status, plugin, run.byId["dsh-plugin"]?.detail ?? "");
    return run.byId["dsh-skill"]?.detail ?? "";
  };
  const none = await says(["--dry-run"], "pending");
  assert.ok(none.includes(lost) && !none.includes(given), none);
  // --apply all writes the row before the skill step looks.
  const all = await says(["--apply", "all"], "applied");
  assert.ok(all.includes(given) && !all.includes(lost), all);
  const later = await says(["--dry-run"], "ok");
  assert.ok(later.includes(given) && !later.includes(lost), later);
  const root = join(machine.homeDir, ".dsh", "cordis.patch.yml");
  writeFileSync(root, `${readFileSync(root, "utf8")}- id: agent-whisker-plugin\n  disabled: true\n`);
  const off = await says(["--dry-run"], "ok");
  assert.ok(off.includes(lost) && !off.includes(given), off);
});

test("dsh-skill replaces an older copy of its files and refuses a folder that holds anything else", {
  skip: MADE_UP_MACOS,
}, async (t) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t, onlyPrograms("dsh"));
  const host = machine.host();
  const dir = join(machine.homeDir, ".dsh", "skills", "task-state");
  mkdirSync(dir, { recursive: true });
  // An older copy: this checkout's front matter (the skill's name, and a description naming the taskstate command), an
  // older text below it.
  const source = readFileSync(SKILL_FILES["SKILL.md"], "utf8");
  const front = source.slice(0, source.indexOf("\n---\n") + "\n---\n".length);
  writeFileSync(join(dir, "SKILL.md"), `${front}An older text.\n`);
  const dry = await installJson(host, ["--dry-run"]);
  assert.equal(dry.byId["dsh-skill"]?.status, "pending");
  assert.match(dry.byId["dsh-skill"]?.detail ?? "", new RegExp(`^${dir} holds an older task-state skill`));
  const applied = await installJson(host, ["--apply", "dsh-skill"]);
  assert.equal(applied.byId["dsh-skill"]?.status, "applied", applied.byId["dsh-skill"]?.detail ?? "");
  for (const [file, source] of Object.entries(SKILL_FILES)) {
    assert.deepEqual(readFileSync(join(dir, file)), readFileSync(source), file);
  }

  writeFileSync(join(dir, "notes.md"), "Mine.\n");
  const before = treeState(machine.homeDir);
  for (const args of [[], ["--apply", "dsh-skill"]]) {
    const run = await installJson(host, args);
    assert.equal(run.byId["dsh-skill"]?.status, args.length === 0 ? "pending" : "failed");
    assert.match(
      run.byId["dsh-skill"]?.detail ?? "",
      new RegExp(
        `^${dir} holds notes\\.md, which install does not write; install does not change a folder that holds other files: move it away, then agent-whisker install --apply dsh-skill`,
      ),
    );
  }
  assert.deepEqual(treeState(machine.homeDir), before);

  const relative = await installJson(machine.host({ env: { DSH_HOME: "rel/dsh" } }), ["--dry-run"]);
  assert.equal(
    relative.byId["dsh-skill"]?.detail,
    'DSH_HOME is "rel/dsh", not an absolute path, so install cannot tell which files dsh reads; the check did not finish, so the action is not run',
  );
});

test("dsh-skill leaves a task-state skill a person wrote as it is, also by --apply all", async (t) => {
  guardRealEnvironment(t);
  const mine = "---\nname: task-state\ndescription: My own notes on the tasks of the week.\n---\nMine.\n";
  for (const [what, files] of [
    ["a SKILL.md of the person's own", { "SKILL.md": mine }],
    ["install's file names without install's SKILL.md", { "review-perspectives.md": "Mine.\n" }],
  ] as const) {
    for (const apply of ["dsh-skill", "all"]) {
      const machine = fakeMachine(t, onlyPrograms("dsh"));
      const host = machine.host();
      const dir = join(machine.homeDir, ".dsh", "skills", "task-state");
      mkdirSync(dir, { recursive: true });
      for (const [file, text] of Object.entries(files)) writeFileSync(join(dir, file), text);
      const before = treeState(dir);
      const run = await installJson(host, ["--apply", apply]);
      assert.equal(run.byId["dsh-skill"]?.status, "failed", `${what}, --apply ${apply}`);
      assert.equal(
        run.byId["dsh-skill"]?.detail,
        `${dir} has no SKILL.md of the task-state skill install writes; install does not change a folder that holds other files: move it away, then agent-whisker install --apply dsh-skill`,
        `${what}, --apply ${apply}`,
      );
      assert.deepEqual(treeState(dir), before, `${what}, --apply ${apply}: left as it was`);
      // doctor's rules row says the same in the same words.
      const rules = (await doctorRow(host, "rules"))?.detail ?? "";
      assert.ok(rules.includes(run.byId["dsh-skill"]?.detail ?? "-"), `${what}: ${rules}`);
    }
  }
});

// The names of the temporary files an interrupted write of the skill leaves: the shared writer's, with a leading dot,
// and the one versions before it gave, without. Either is install's own: cleared by the step, and no reason to leave
// the folder at a removal.
for (const name of [".review.md.agent-whisker-0123456789ab.tmp", "review.md.agent-whisker-0123456789ab.tmp"]) {
  test(`dsh-skill clears the temporary files an interrupted write of its own left: ${name}`, {
    skip: MADE_UP_MACOS,
  }, async (t) => {
    guardRealEnvironment(t);
    const machine = fakeMachine(t, onlyPrograms("dsh"));
    const host = machine.host();
    const dir = join(machine.homeDir, ".dsh", "skills", "task-state");
    assert.equal((await installJson(host, ["--apply", "dsh-skill"])).byId["dsh-skill"]?.status, "applied");
    // An interrupted write: the temporary file of the review file is there, the review file itself is still the old one.
    const temp = join("agents", name);
    writeFileSync(join(dir, temp), "half a file");
    writeFileSync(join(dir, "agents", "review.md"), "An older review file.\n");
    const dry = await installJson(host, ["--dry-run"]);
    assert.equal(dry.byId["dsh-skill"]?.status, "pending", dry.byId["dsh-skill"]?.detail ?? "");
    assert.match(
      dry.byId["dsh-skill"]?.detail ?? "",
      new RegExp(
        `^${dir} holds an older task-state skill \\(agents/review\\.md differ\\) and ${temp.replaceAll(".", "\\.")}, the temporary file of an interrupted write; install replaces it with this checkout's`,
      ),
    );
    const applied = await installJson(host, ["--apply", "dsh-skill"]);
    assert.equal(applied.byId["dsh-skill"]?.status, "applied", applied.byId["dsh-skill"]?.detail ?? "");
    assert.deepEqual(readdirSync(join(dir, "agents")), ["review.md"], "the temporary file is gone");
    for (const [file, source] of Object.entries(SKILL_FILES)) {
      assert.deepEqual(readFileSync(join(dir, file)), readFileSync(source), file);
    }
    await secondRunChangesNothing(machine, "dsh-skill", ["dsh-skill"]);

    writeFileSync(join(dir, temp), "half a file");
    const removed = await installJson(host, ["--remove", "dsh-skill"]);
    assert.equal(removed.byId["dsh-skill"]?.status, "applied", removed.byId["dsh-skill"]?.detail ?? "");
    assert.equal(existsSync(dir), false, "the folder goes with its temporary file");
  });
}

// ---------------------------------------------------------------------------
// The rules steps once a unit gives the block's text
// ---------------------------------------------------------------------------

/** The block install writes (its first line), to put one in a file by hand. */
const BLOCK_BEGIN = "<!-- agent-whisker:begin -->";

/** A machine with Codex, pi, agy and dsh, each with the server registered as install registers it. */
function servedMachine(t: TestContext) {
  guardRealEnvironment(t);
  const machine = fakeMachine(t, onlyPrograms("codex", "pi", "agy", "dsh"));
  const launcher = launcherOf(machine.homeDir);
  const entry = { command: launcher, args: ["mcp"] };
  machine.state.codex = { ...entry };
  mkdirSync(join(machine.homeDir, ".codex"), { recursive: true });
  writeMcpFile(piMcpFile(machine.homeDir), { "agent-whisker": entry });
  writeMcpFile(agyMcpFile(machine.homeDir), { "agent-whisker": entry });
  // dsh's home layer as install writes it, holding the one agent-whisker entry.
  mkdirSync(join(machine.homeDir, ".dsh"), { recursive: true });
  const layer = [
    "# agent-whisker: the document library and earlier sessions (written by agent-whisker install)",
    "- insert:",
    "    - id: agent-whisker",
    "      name: '@deepseek-ai/dsh-mcp-client'",
    "      config:",
    "        serverName: agent-whisker",
    "        transport: stdio",
    `        command: ${JSON.stringify(launcher)}`,
    "        args: [mcp]",
    "",
  ];
  writeFileSync(join(machine.homeDir, ".dsh", "cordis.patch.yml"), layer.join("\n"));
  return { machine, host: machine.host() };
}

/** Gives the machine each program's unit, current, as the unit steps find it. */
function withUnits(machine: FakeMachine): void {
  machine.state.codexMarketplaces = [{ name: "agent-whisker", source: REPO_DIR }];
  machine.state.codexPlugins = [
    {
      id: "agent-whisker@agent-whisker",
      version: VERSION,
      enabled: true,
      path: CLAUDE_PLUGIN_DIR,
      marketplace: REPO_DIR,
    },
  ];
  machine.state.piPackages = [PI_EXTENSION_DIR];
  agyCopy(machine);
}

test("an enabled local Codex plugin needs no global catalogue refresh", async (t) => {
  const { machine, host } = servedMachine(t);
  withUnits(machine);
  const run = await installJson(host, ["--dry-run"]);
  assert.equal(run.byId["codex-plugin"]?.status, "ok");
  assert.equal(run.byId["rules-codex"]?.status, "ok");
  const calls = ran(host, machine, "codex", 0).filter((line) => line.startsWith("codex plugin"));
  assert.deepEqual(calls, [CODEX_LOCAL.join(" ")]);
});

test("an inconclusive plugin check never writes or recommends a duplicate fallback block", async (t) => {
  const { machine, host } = servedMachine(t);
  const file = join(machine.homeDir, ".codex", "AGENTS.md");
  writeFileSync(file, "My rules.\n");
  const late = () => machine.failNext((line) => line === CODEX_LIST.join(" "), { code: null });
  late();
  const run = await installJson(host, ["--apply", "rules-codex"]);
  assert.equal(run.byId["rules-codex"]?.status, "failed");
  assert.match(run.byId["rules-codex"]?.detail ?? "", /could not confirm.*codex-plugin/);
  assert.equal(readFileSync(file, "utf8"), "My rules.\n");
  late();
  const rules = await doctorRow(host, "rules");
  assert.match(rules?.detail ?? "", /could not confirm.*codex-plugin/);
  assert.doesNotMatch(rules?.detail ?? "", /--apply rules-codex/);
});

test("rules steps: a program whose unit gives the text is offered no block, and a block already there is a second copy", async (t) => {
  const { machine, host } = servedMachine(t);
  withUnits(machine);
  const files = {
    codex: join(machine.homeDir, ".codex", "AGENTS.md"),
    pi: join(machine.homeDir, ".pi", "agent", "AGENTS.md"),
    agy: join(machine.homeDir, ".gemini", "config", "rules", "agent-whisker.md"),
  };
  const dry = await installJson(host, ["--dry-run"]);
  for (const [id, said] of [
    [
      "rules-codex",
      "Codex gets the rule block's first, second, fourth and fifth lines from the agent-whisker plugin once you have trusted its hooks, and in place of the third the start line when the working directory has earlier sessions, so install writes no block",
    ],
    [
      "rules-pi",
      "pi gets the rule block's first, second, fourth and fifth lines from the agent-whisker package, and in place of the third the start line when the working directory has earlier sessions, so install writes no block",
    ],
    [
      "rules-antigravity",
      "Antigravity gets the rule block's first, second, fourth and fifth lines from the agent-whisker plugin's rule file, and in place of the third the start line when the working directory has earlier sessions, so install writes no block",
    ],
  ] as const) {
    assert.equal(dry.byId[id]?.status, "ok", `${id}: ${dry.byId[id]?.detail}`);
    assert.equal(dry.byId[id]?.detail, said, id);
  }
  // dsh keeps its block.
  assert.equal(dry.byId["rules-dsh"]?.status, "pending");
  const applied = await installJson(host, ["--apply", "rules"]);
  for (const file of Object.values(files)) assert.equal(existsSync(file), false, `${file} is not written`);
  assert.equal(applied.byId["rules-dsh"]?.status, "applied", applied.byId["rules-dsh"]?.detail ?? "");

  // A block written earlier, or by hand: a second copy, with the command that takes it out.
  writeFileSync(files.codex, `Mine.\n\n${BLOCK_BEGIN}\nAn older line.\n<!-- agent-whisker:end -->\n`);
  const second = await installJson(host, ["--dry-run"]);
  assert.equal(second.byId["rules-codex"]?.status, "pending");
  assert.equal(
    second.byId["rules-codex"]?.detail,
    `Codex gets the rule block's first, second, fourth and fifth lines from the agent-whisker plugin once you have trusted its hooks, and in place of the third the start line when the working directory has earlier sessions, so install writes no block; ${files.codex} has the agent-whisker block too, a second copy of that text; remove it with: agent-whisker install --remove rules-codex`,
  );
  const named = await installJson(host, ["--apply", "rules-codex"]);
  assert.equal(named.byId["rules-codex"]?.status, "failed");
  assert.equal(
    readFileSync(files.codex, "utf8"),
    `Mine.\n\n${BLOCK_BEGIN}\nAn older line.\n<!-- agent-whisker:end -->\n`,
  );
  const removed = await installJson(host, ["--remove", "rules-codex"]);
  assert.equal(removed.byId["rules-codex"]?.status, "applied");
  assert.equal(readFileSync(files.codex, "utf8"), "Mine.\n");
  assertKnownCommandsOnly(machine);
});

test("rules steps: without the unit, or with it disabled, the block is still offered, and the step says why", async (t) => {
  const { machine, host } = servedMachine(t);
  const offered = (name: string, what: string, step: string) =>
    `the block is offered because ${name} has no agent-whisker ${what} on, which would give this text in its place (agent-whisker install --apply ${step})`;
  const dry = await installJson(host, ["--dry-run"]);
  for (const [id, said] of [
    ["rules-codex", offered("Codex", "plugin", "codex-plugin")],
    ["rules-pi", offered("pi", "package", "pi-package")],
    ["rules-antigravity", offered("Antigravity", "plugin", "antigravity-plugin")],
    ["rules-dsh", offered("DeepSeek Harness", "plugin", "dsh-plugin")],
  ] as const) {
    assert.equal(dry.byId[id]?.status, "pending", id);
    assert.ok((dry.byId[id]?.detail ?? "").includes(said), `${id}: ${dry.byId[id]?.detail}`);
  }

  // A unit switched off gives nothing: the block is offered.
  withUnits(machine);
  const plugin = machine.state.codexPlugins[0];
  assert.ok(plugin);
  plugin.enabled = false;
  const agy = machine.state.agyPlugins[0];
  assert.ok(agy);
  agy.enabled = false;
  const off = await installJson(host, ["--dry-run"]);
  assert.equal(off.byId["rules-codex"]?.status, "pending", off.byId["rules-codex"]?.detail ?? "");
  assert.ok((off.byId["rules-codex"]?.detail ?? "").includes(offered("Codex", "plugin", "codex-plugin")));
  assert.equal(off.byId["rules-antigravity"]?.status, "pending", off.byId["rules-antigravity"]?.detail ?? "");
  assert.equal(off.byId["rules-pi"]?.status, "ok", "pi's package has no off switch");
});

// ---------------------------------------------------------------------------
// pi-package: an older copy from Git
// ---------------------------------------------------------------------------

test("pi-package recognises a Git copy of an older layout by the root's name and its extension entry, and names pi update", async (t) => {
  guardRealEnvironment(t);
  const root = JSON.parse(readFileSync(join(REPO_DIR, "package.json"), "utf8")) as {
    name: string;
    pi: { extensions: string[]; skills?: string[] };
  };
  assert.ok(root.pi.skills !== undefined, "the root's pi field has skills now");
  const machine = fakeMachine(t, onlyPrograms("pi"));
  const host = machine.host();
  const dir = join(machine.root, "pi-copies", "git");
  mkdirSync(dir, { recursive: true });
  // As a Git copy from before the pi field named the skills.
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: root.name, pi: { extensions: root.pi.extensions } }));
  const source = "git:github.com/example/agent-whisker";
  machine.state.piPackages = [{ source, path: dir }];
  const dry = await installJson(host, ["--dry-run"]);
  assert.equal(dry.byId["pi-package"]?.status, "pending");
  assert.deepEqual(dry.byId["pi-package"]?.commands, [], "no second copy is installed beside it");
  assert.equal(
    dry.byId["pi-package"]?.detail,
    `pi has an older copy of the extension from ${source}; install adds no second copy from ${PI_EXTENSION_DIR}; update it with: pi update ${source}`,
  );
  const named = await installJson(host, ["--apply", "pi-package"]);
  assert.equal(named.byId["pi-package"]?.status, "failed");
  assert.ok(!machine.mutations.some((line) => line.startsWith("pi install") || line.startsWith("pi update")));

  // A package of the root's name whose pi field names another extension is not this one.
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: root.name, pi: { extensions: ["./other.ts"] } }));
  const other = await installJson(host, ["--dry-run"]);
  assert.deepEqual(other.byId["pi-package"]?.commands, [["pi", "install", PI_EXTENSION_DIR, "--no-approve"]]);
  assertKnownCommandsOnly(machine);
});

// ---------------------------------------------------------------------------
// AGENT_WHISKER_AGENTS
// ---------------------------------------------------------------------------

test("a program that is off has its unit step ok and off, and runs none of its commands", {
  skip: MADE_UP_MACOS,
}, async (t) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t, onlyPrograms("claude", "codex", "agy", "dsh"));
  const host = machine.host({ env: { AGENT_WHISKER_AGENTS: "claude" } });
  const run = await installJson(host, ["--apply", "all"]);
  assert.equal(run.code, 0, run.result.stdout);
  for (const [id, name, turned] of [
    ["codex-plugin", "Codex", "claude,codex"],
    ["antigravity-plugin", "Antigravity", "claude,antigravity"],
    ["dsh-skill", "DeepSeek Harness", "claude,dsh"],
  ] as const) {
    assert.equal(run.byId[id]?.status, "ok", id);
    assert.equal(
      run.byId[id]?.detail,
      `${name} is off for agent-whisker (AGENT_WHISKER_AGENTS=claude); nothing to do; to turn it on: AGENT_WHISKER_AGENTS=${turned} agent-whisker install --apply all`,
    );
  }
  assert.ok(!machine.mutations.some((line) => /^(codex|agy) plugin/.test(line)), machine.mutations.join("\n"));
  assert.equal(existsSync(join(machine.homeDir, ".dsh", "skills")), false);
  assert.ok(
    !host.calls.some(
      (call) => call.args[0] === "plugin" && call.command !== "claude" && !call.command.endsWith("/claude"),
    ),
  );
});

test("doctor names the unit of a program that is off, with its program's remove command", {
  skip: MADE_UP_MACOS,
}, async (t) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t, onlyPrograms("codex", "agy", "pi", "dsh"));
  withUnits(machine);
  const skill = join(machine.homeDir, ".dsh", "skills", "task-state");
  for (const [file, source] of Object.entries(SKILL_FILES)) {
    mkdirSync(dirname(join(skill, file)), { recursive: true });
    writeFileSync(join(skill, file), readFileSync(source));
  }
  const host = machine.host({ env: { AGENT_WHISKER_AGENTS: "claude" } });
  const result = await machineCli(host, ["doctor", "--json"]);
  const rows = Object.fromEntries(
    (JSON.parse(result.stdout) as { checks: { id: string; status: string; detail: string }[] }).checks.map((row) => [
      row.id,
      row,
    ]),
  );
  const off = (name: string) => `${name} is off for agent-whisker (AGENT_WHISKER_AGENTS=claude)`;
  assert.equal(rows["codex-plugin"]?.status, "ok");
  assert.equal(
    rows["codex-plugin"]?.detail,
    `${off("Codex")}; it still has the agent-whisker plugin ${VERSION}; to take it away: codex plugin remove agent-whisker@agent-whisker; codex plugin marketplace remove agent-whisker`,
  );
  assert.equal(rows["antigravity-plugin"]?.status, "ok");
  assert.equal(
    rows["antigravity-plugin"]?.detail,
    `${off("Antigravity")}; it still has the agent-whisker plugin ${VERSION}; to take it away: agy plugin uninstall agent-whisker`,
  );
  assert.equal(rows["pi-package"]?.status, "ok");
  assert.equal(
    rows["pi-package"]?.detail,
    `${off("pi")}; it still has the package ${PI_EXTENSION_DIR}; to take it away: pi remove ${PI_EXTENSION_DIR}`,
  );
  assert.ok(
    (rows.rules?.detail ?? "").includes(
      `DeepSeek Harness: off; the task-state skill is still in ${skill}; to take it away: delete ${skill}`,
    ),
    rows.rules?.detail ?? "",
  );
  assert.deepEqual(machine.mutations, []);
});

// A plugin folder or launcher a program reports in another spelling is still install's own: on Windows a path names one
// folder in any case, with either separator and with or without the `\\?\` prefix of a long path; elsewhere exactly.
test("samePath and isLauncherPath: Windows spellings of one path are one path, POSIX ones only by real path", (t) => {
  const plugin = "C:\\Users\\me\\agent-whisker\\packages\\claude-plugin";
  for (const other of [
    "c:\\users\\me\\agent-whisker\\packages\\claude-plugin",
    "\\\\?\\C:\\Users\\me\\agent-whisker\\packages\\claude-plugin\\",
    "C:/Users/me/agent-whisker/packages/claude-plugin/",
    "C:\\Users\\me\\agent-whisker\\packages\\cli\\..\\claude-plugin",
  ]) {
    assert.equal(samePath(other, plugin, true), true, other);
  }
  assert.equal(samePath("C:\\Users\\me\\agent-whisker2\\packages\\claude-plugin", plugin, true), false);
  assert.equal(samePath("\\\\?\\UNC\\NAS\\Share\\x", "\\\\nas\\share\\X", true), true);
  assert.equal(windowsPathKey("\\\\?\\D:\\"), "d:\\", "a drive root keeps its separator");
  assert.equal(samePath("/Users/me/Plugin", "/Users/me/plugin", false), false, "POSIX compares as written");

  const root = realpathSync.native(tempRoot(t));
  const real = join(root, "real");
  mkdirSync(real);
  symlinkSync(real, join(root, "link"), process.platform === "win32" ? "junction" : "dir");
  assert.equal(samePath(join(root, "link"), real), true, "a link and its target");
  assert.equal(samePath(join(root, "gone"), join(root, "gone2")), false);

  const wrapper = "C:\\Users\\me\\.local\\bin\\agent-whisker.mjs";
  assert.equal(isLauncherPath("c:\\users\\ME\\.local\\bin\\AGENT-WHISKER.CMD", wrapper, true), true);
  assert.equal(isLauncherPath("\\\\?\\C:\\Users\\me\\.local\\bin\\agent-whisker.cmd", wrapper, true), true);
  assert.equal(isLauncherPath("C:\\Users\\me\\.local\\bin\\agent-whisker.mjs", wrapper, true), false);
});
