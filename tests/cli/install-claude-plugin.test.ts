// Tests for install's claude-plugin step: with Claude Code present,
// the plugin from this checkout is installed through Claude Code's own command, at user scope; a plugin installed
// from another place is never replaced; anything Claude Code answers that install cannot read is "cannot tell".
// Every command is answered by the fake machine; no real `claude` runs.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { basename, join, sep } from "node:path";
import { type TestContext, test } from "node:test";
import {
  assertKnownCommandsOnly,
  CLAUDE_PLUGIN_DIR,
  fakeMachine,
  guardRealEnvironment,
  installJson,
  MADE_UP_MACOS,
  onlyPrograms,
  REPO_DIR,
} from "./fake-machine.ts";

const LIST = ["claude", "plugin", "list", "--json"];
const INSTALL = ["claude", "plugin", "install", "agent-whisker", "--marketplace", REPO_DIR, "--scope", "user"];
const TO_DO = "to do it: agent-whisker install --apply claude-plugin";

// The effect: a person with Claude Code gets the plugin, whose start line tells a new session that earlier sessions
// exist, from the same install that registers the server; a second run does nothing.
test("install gives Claude Code the plugin from this checkout through its own command", {
  skip: MADE_UP_MACOS,
}, async (t: TestContext) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t, onlyPrograms("claude"));
  const host = machine.host();

  const looked = await installJson(host, ["--dry-run"]);
  assert.equal(looked.byId["claude-plugin"]?.status, "pending");
  assert.deepEqual(looked.byId["claude-plugin"]?.commands, [INSTALL]);
  assert.equal(
    looked.byId["claude-plugin"]?.detail,
    `Claude Code does not have the agent-whisker plugin; would run: ${INSTALL.join(" ")}; ${TO_DO}`,
  );

  const from = host.calls.length;
  const all = await installJson(host, ["--apply", "all"]);
  assert.equal(all.code, 0, all.result.stdout);
  assert.equal(all.byId["claude-plugin"]?.status, "applied", all.byId["claude-plugin"]?.detail ?? "");
  assert.deepEqual(all.byId["claude-plugin"]?.commands, [INSTALL]);
  assert.equal(
    all.byId["claude-plugin"]?.detail,
    `Claude Code has the agent-whisker plugin from ${CLAUDE_PLUGIN_DIR}, at user scope`,
  );
  assert.equal(machine.state.claudeMarketplace, REPO_DIR);
  // Its commands run in a new empty directory under TMPDIR, so a project's own plugin settings play no part, with the
  // check deadline and the action deadline.
  const calls = host.calls
    .slice(from)
    .filter((call) => basename(call.command) === "claude" && call.args[0] === "plugin");
  assert.deepEqual(
    calls.map((call) => ["claude", ...call.args].join(" ")),
    [LIST, INSTALL, LIST].map((argv) => argv.join(" ")),
  );
  for (const call of calls) {
    const where = call.cwd ?? "";
    assert.ok(where.startsWith(`${machine.tmp}${sep}`), `ran in ${where}`);
    assert.equal(existsSync(where), false, `${where} was removed`);
    assert.equal(call.timeoutMs, call.args[1] === "install" ? 60_000 : 10_000);
  }

  const mutations = [...machine.mutations];
  const again = await installJson(host, ["--apply", "all"]);
  assert.equal(again.byId["claude-plugin"]?.status, "ok");
  assert.deepEqual(machine.mutations, mutations, "the second run changes nothing");
  assertKnownCommandsOnly(machine);
});

// Without Claude Code the step has nothing to do and runs nothing.
test("without claude the plugin step has nothing to do", async (t: TestContext) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t, onlyPrograms("codex"));
  const host = machine.host();
  const run = await installJson(host, ["--apply", "all"]);
  assert.equal(run.byId["claude-plugin"]?.status, "ok");
  assert.equal(run.byId["claude-plugin"]?.detail, "claude is not installed; nothing to do");
  assert.ok(!host.calls.some((call) => call.command === "claude"), "claude is never run without it");
  assertKnownCommandsOnly(machine);
});

// A plugin of that name installed from another folder, from GitHub (a copy in Claude Code's cache) or from another
// marketplace is reported with where it comes from and the command that takes it out, and nothing is installed.
test("a plugin installed from another place is never replaced", { skip: MADE_UP_MACOS }, async (t: TestContext) => {
  guardRealEnvironment(t);
  for (const [what, rows, marketplace, advice] of [
    [
      "another checkout",
      [
        {
          id: "agent-whisker@agent-whisker",
          scope: "user",
          enabled: true,
          readFromFolder: "/src/other/packages/claude-plugin",
        },
      ],
      "/src/other",
      "claude plugin marketplace remove agent-whisker",
    ],
    [
      "a copy in the cache",
      [
        {
          id: "agent-whisker@agent-whisker",
          scope: "user",
          enabled: true,
          installPath: "/cache/agent-whisker/agent-whisker/0.5.0",
        },
      ],
      "github",
      "claude plugin marketplace remove agent-whisker",
    ],
    [
      "another marketplace, at project scope",
      [
        {
          id: "agent-whisker@made-up-market",
          scope: "project",
          enabled: true,
          installPath: "/cache/made-up-market/agent-whisker/1",
        },
      ],
      null,
      "claude plugin uninstall agent-whisker@made-up-market --scope project",
    ],
  ] as const) {
    const machine = fakeMachine(t, onlyPrograms("claude"));
    const host = machine.host();
    machine.state.claudePlugins = rows.map((row) => ({ ...row }));
    machine.state.claudeMarketplace = marketplace;
    assert.equal((await installJson(host, ["--apply", "wrapper"])).code, 0);
    machine.mutations.length = 0;
    const row = rows[0];
    const where = "readFromFolder" in row ? row.readFromFolder : row.installPath;
    for (const args of [[], ["--apply", "claude-plugin"]]) {
      const run = await installJson(host, args);
      assert.equal(run.byId["claude-plugin"]?.status, args.length === 0 ? "pending" : "failed", what);
      assert.deepEqual(run.byId["claude-plugin"]?.commands, [], what);
      assert.equal(
        run.byId["claude-plugin"]?.detail,
        `Claude Code has the agent-whisker plugin from ${where} (${row.id}, ${row.scope} scope), not from ${CLAUDE_PLUGIN_DIR}; install does not replace or remove a plugin: for this checkout's, run ${advice}, then agent-whisker install --apply claude-plugin`,
        what,
      );
    }
    assert.deepEqual(machine.mutations, [], `${what}: nothing was installed`);
    assertKnownCommandsOnly(machine);
  }
});

// A person who switched the plugin off keeps it off: install says so, with the command that switches it on.
test("a disabled plugin is reported, not changed", async (t: TestContext) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t, onlyPrograms("claude"));
  const host = machine.host();
  machine.state.claudeMarketplace = REPO_DIR;
  machine.state.claudePlugins = [
    { id: "agent-whisker@agent-whisker", scope: "user", enabled: false, readFromFolder: CLAUDE_PLUGIN_DIR },
  ];
  const run = await installJson(host, ["--apply", "all"]);
  assert.equal(run.byId["claude-plugin"]?.status, "ok");
  assert.equal(
    run.byId["claude-plugin"]?.detail,
    `Claude Code has the agent-whisker plugin from ${CLAUDE_PLUGIN_DIR}, at user scope, but has it disabled; turn it on with: claude plugin enable agent-whisker@agent-whisker`,
  );
  assert.ok(!machine.mutations.some((line) => line.startsWith("claude plugin")), "install does not enable it");
  assertKnownCommandsOnly(machine);
});

// What install cannot read is not guessed at, and what Claude Code refuses fails the step with its own words.
test("an unreadable list stops the action, and a refused install fails with Claude Code's reason", {
  skip: MADE_UP_MACOS,
}, async (t: TestContext) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t, onlyPrograms("claude"));
  const host = machine.host();
  assert.equal((await installJson(host, ["--apply", "wrapper"])).code, 0);
  machine.mutations.length = 0;
  const unfinished = "the check did not finish, so the action is not run";
  for (const [answer, why] of [
    [{ code: 1, stderr: "made-up failure\n" }, `${LIST.join(" ")} exited with 1: made-up failure`],
    [{ code: 0, stdout: "not json\n" }, `unrecognised output from ${LIST.join(" ")}`],
    [{ code: 0, stdout: '{"id":"agent-whisker@agent-whisker"}\n' }, `unrecognised output from ${LIST.join(" ")}`],
    [
      { code: 0, stdout: '[{"id":"agent-whisker@agent-whisker","scope":"user"}]\n' },
      `unrecognised output from ${LIST.join(" ")}`,
    ],
  ] as const) {
    machine.failNext((line) => line === LIST.join(" "), answer);
    const run = await installJson(host, ["--apply", "claude-plugin"]);
    assert.equal(run.byId["claude-plugin"]?.status, "failed");
    assert.equal(run.byId["claude-plugin"]?.detail, `${why}; ${unfinished}`);
  }
  assert.deepEqual(machine.mutations, [], "no install ran");

  // The marketplace was added from another folder, and no plugin is installed from it: Claude Code refuses the add.
  machine.state.claudeMarketplace = "/src/other";
  const refused = await installJson(host, ["--apply", "claude-plugin"]);
  assert.equal(refused.byId["claude-plugin"]?.status, "failed");
  // The step shows the first 200 characters of Claude Code's first stderr line, as for every command.
  const said = refused.byId["claude-plugin"]?.detail ?? "";
  assert.ok(
    said.startsWith(
      `${INSTALL.join(" ")} exited with 1: ✘ Failed to add marketplace: Marketplace "agent-whisker" is already added from a different source (dir:/src/other).`,
    ),
    said,
  );
  assert.deepEqual(machine.state.claudePlugins, []);
  assertKnownCommandsOnly(machine);
});

// The plugin and marketplace names install uses are the ones this checkout's marketplace file declares.
test("the plugin install names is the one the marketplace file declares", () => {
  const market = JSON.parse(readFileSync(join(REPO_DIR, ".claude-plugin", "marketplace.json"), "utf8")) as {
    name: string;
    plugins: { name: string; source: string }[];
  };
  assert.equal(market.name, "agent-whisker");
  assert.deepEqual(
    market.plugins.map((plugin) => [plugin.name, join(REPO_DIR, plugin.source)]),
    [["agent-whisker", CLAUDE_PLUGIN_DIR]],
  );
});
