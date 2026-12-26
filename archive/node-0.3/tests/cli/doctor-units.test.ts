// Tests for doctor's rows on each program's unit: the Claude Code
// plugin, the Codex plugin with its version against the checkout's, the pi package, the Antigravity plugin, the Node the
// Claude Code plugin's task-state hooks need, the taskstate launcher, and whether the Codex and pi entries are enabled.
// Everything is read through each program's own listing, at the path the login shell found; an answer doctor cannot
// read is "cannot tell", a warning and never a failure. codex app-server, which opens a connection on its own, is never
// started, so the hooks' trust is not read: the row says where Codex shows it.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  ANTIGRAVITY_PLUGIN_DIR,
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
  writeMcpFile,
} from "./fake-machine.ts";

type Row = { id: string; status: string; detail: string };

const VERSION = (
  JSON.parse(readFileSync(join(CLAUDE_PLUGIN_DIR, ".codex-plugin", "plugin.json"), "utf8")) as { version: string }
).version;

const TRUST_UNREAD =
  "Codex itself shows whether the hooks are trusted (/hooks), and asks again after each update of the plugin";

/** doctor's rows by id, and their ids in order. */
async function doctorRows(machine: FakeMachine, host = machine.host()) {
  const result = await machineCli(host, ["doctor", "--json"]);
  assert.equal(result.stderr, "");
  const checks = (JSON.parse(result.stdout) as { checks: Row[] }).checks;
  const rows: Record<string, Row> = Object.fromEntries(checks.map((row) => [row.id, row]));
  return { rows, ids: checks.map((row) => row.id), code: result.code };
}

function row(rows: Record<string, Row>, id: string, status: string): string {
  const found = rows[id];
  assert.ok(found !== undefined, `no row ${id}`);
  assert.equal(found.status, status, `${id}: ${found.detail}`);
  return found.detail;
}

test("doctor has a row for each unit and for the Node of the task-state hooks, after the MCP rows", async (t) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t);
  const { ids } = await doctorRows(machine);
  const at = (id: string) => ids.indexOf(id);
  assert.deepEqual(ids.slice(at("mcp-dsh") + 1, at("rules")), [
    "claude-plugin",
    "codex-plugin",
    "pi-package",
    "antigravity-plugin",
    "dsh-plugin",
    "hook-node",
  ]);
});

test("on a machine install set up, every unit row is ok and says what each program has", {
  skip: MADE_UP_MACOS,
}, async (t) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t);
  const host = machine.host();
  assert.equal((await installJson(host, ["--apply", "all"])).code, 0);
  machine.mutations.length = 0;
  const { rows } = await doctorRows(machine);
  assert.equal(
    row(rows, "claude-plugin", "ok"),
    `Claude Code has the agent-whisker plugin from ${CLAUDE_PLUGIN_DIR}, at user scope`,
  );
  assert.equal(
    row(rows, "codex-plugin", "ok"),
    `Codex has the agent-whisker plugin ${VERSION} from ${CLAUDE_PLUGIN_DIR}, this checkout's version; ${TRUST_UNREAD}`,
  );
  assert.equal(row(rows, "pi-package", "ok"), `pi has the package ${PI_EXTENSION_DIR}`);
  assert.equal(
    row(rows, "antigravity-plugin", "ok"),
    `Antigravity has the agent-whisker plugin ${VERSION}, its files the same as ${ANTIGRAVITY_PLUGIN_DIR}`,
  );
  assert.equal(
    row(rows, "hook-node", "ok"),
    `the login shell runs node 26.13.1 (${machine.node26}); the Claude Code plugin's task-state hooks need node 22 or later there`,
  );
  assert.ok(row(rows, "wrapper", "ok").endsWith(`${taskstateOf(machine.homeDir)} runs this checkout's taskstate`));
  const rules = row(rows, "rules", "ok");
  for (const part of [
    "Claude Code: none, the plugin gives the start line",
    "Codex: none; it gets the rule block's first, second, fourth and fifth lines from the agent-whisker plugin once you have trusted its hooks, and in place of the third the start line when the working directory has earlier sessions",
    "pi: none; it gets the rule block's first, second, fourth and fifth lines from the agent-whisker package, and in place of the third the start line when the working directory has earlier sessions",
    "Antigravity: none; it gets the rule block's first, second, fourth and fifth lines from the agent-whisker plugin's rule file, and in place of the third the start line when the working directory has earlier sessions",
  ]) {
    assert.ok(rules.includes(part), `${part} in ${rules}`);
  }
  assert.ok(!machine.mutations.length, machine.mutations.join("\n"));
  assert.ok(!host.calls.some((call) => call.args.includes("app-server")), "codex app-server is never started");
  assertKnownCommandsOnly(machine);
});

test("doctor's unit rows when a unit is missing, older, disabled or from elsewhere", async (t) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t);
  const empty = (await doctorRows(machine)).rows;
  assert.equal(
    row(empty, "claude-plugin", "warn"),
    "Claude Code does not have the agent-whisker plugin; install it with: agent-whisker install --apply claude-plugin",
  );
  assert.equal(
    row(empty, "codex-plugin", "warn"),
    "Codex does not have the agent-whisker plugin; install it with: agent-whisker install --apply codex-plugin",
  );
  assert.equal(
    row(empty, "pi-package", "warn"),
    `pi does not have the package ${PI_EXTENSION_DIR}; install it with: agent-whisker install --apply pi-package`,
  );
  assert.equal(
    row(empty, "antigravity-plugin", "warn"),
    "Antigravity does not have the agent-whisker plugin; install it with: agent-whisker install --apply antigravity-plugin",
  );
  assert.match(row(empty, "wrapper", "warn"), /install --apply wrapper/);

  // Older, disabled, from elsewhere.
  const codex = { id: "agent-whisker@agent-whisker", path: CLAUDE_PLUGIN_DIR, marketplace: REPO_DIR };
  machine.state.codexMarketplaces = [{ name: "agent-whisker", source: REPO_DIR }];
  machine.state.codexPlugins = [{ ...codex, version: "0.0.1", enabled: true }];
  machine.state.claudePlugins = [
    { id: "agent-whisker@agent-whisker", scope: "user", enabled: false, readFromFolder: CLAUDE_PLUGIN_DIR },
  ];
  const dir = agyPluginDir(machine.homeDir, "agent-whisker");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "plugin.json"), '{ "name": "agent-whisker", "version": "0.0.1" }\n');
  // Every copy of ours runs the start hook, by which an older one is told from another plugin of that name.
  writeFileSync(join(dir, "hooks.json"), readFileSync(join(ANTIGRAVITY_PLUGIN_DIR, "hooks.json")));
  machine.state.agyPlugins = [{ name: "agent-whisker", version: "0.0.1", enabled: true, source: "antigravity" }];
  const source = "git:github.com/example/agent-whisker";
  const copy = join(machine.root, "pi-copy");
  mkdirSync(copy, { recursive: true });
  const root = JSON.parse(readFileSync(join(REPO_DIR, "package.json"), "utf8")) as {
    name: string;
    pi: { extensions: string[] };
  };
  writeFileSync(
    join(copy, "package.json"),
    JSON.stringify({ name: root.name, pi: { extensions: root.pi.extensions } }),
  );
  machine.state.piPackages = [{ source, path: copy }];
  const stale = (await doctorRows(machine)).rows;
  assert.equal(
    row(stale, "codex-plugin", "warn"),
    `Codex has the agent-whisker plugin 0.0.1 from ${CLAUDE_PLUGIN_DIR}, and this checkout's is ${VERSION}; update it with: agent-whisker install --apply codex-plugin; ${TRUST_UNREAD}`,
  );
  assert.equal(
    row(stale, "claude-plugin", "warn"),
    `Claude Code has the agent-whisker plugin from ${CLAUDE_PLUGIN_DIR}, at user scope, but has it disabled; turn it on with: claude plugin enable agent-whisker@agent-whisker`,
  );
  assert.equal(
    row(stale, "antigravity-plugin", "warn"),
    `Antigravity has the agent-whisker plugin 0.0.1, older than this checkout's ${VERSION}; update it with: agent-whisker install --apply antigravity-plugin`,
  );
  assert.equal(
    row(stale, "pi-package", "warn"),
    `pi has an older copy of the extension from ${source}; update it with: pi update ${source}`,
  );

  machine.state.codexPlugins = [{ ...codex, version: VERSION, enabled: false }];
  machine.state.agyPlugins = [{ name: "agent-whisker", version: "1.0.0", enabled: true, source: "claude-code" }];
  machine.state.piPackages = [PI_EXTENSION_DIR, { source, path: copy }];
  const other = (await doctorRows(machine)).rows;
  assert.equal(
    row(other, "codex-plugin", "warn"),
    `Codex has the agent-whisker plugin ${VERSION} from ${CLAUDE_PLUGIN_DIR}, but has it disabled; codex plugin add agent-whisker@agent-whisker turns it on; ${TRUST_UNREAD}`,
  );
  assert.equal(
    row(other, "antigravity-plugin", "warn"),
    `Antigravity has a plugin agent-whisker converted from a claude-code plugin, not the one in ${ANTIGRAVITY_PLUGIN_DIR}; install does not replace or remove a plugin: for this checkout's, run agy plugin uninstall agent-whisker, then agent-whisker install --apply antigravity-plugin`,
  );
  assert.match(
    row(other, "pi-package", "warn"),
    new RegExp(`^pi loads this extension 2 times, from .*; keep one, for example: pi remove ${source}$`),
  );
  assert.deepEqual(machine.mutations, []);
  assertKnownCommandsOnly(machine);
});

test("an answer doctor cannot read is cannot tell, never a failure", async (t) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t);
  for (const [line, id, why] of [
    ["codex plugin list --json", "codex-plugin", "Codex"],
    ["agy plugin list --json", "antigravity-plugin", "Antigravity"],
    ["claude plugin list --json", "claude-plugin", "Claude Code"],
    ["pi list --no-approve", "pi-package", "pi"],
  ] as const) {
    machine.failNext((asked) => asked === line, { code: 0, stdout: "something else\n" });
    const { rows, code } = await doctorRows(machine);
    assert.equal(code, 0, id);
    assert.equal(
      row(rows, id, "warn"),
      `cannot tell whether ${why} has ${id === "pi-package" ? "the agent-whisker package" : "the agent-whisker plugin"}: unrecognised output from ${line}`,
    );
  }
});

test("hook-node: no node, or one older than 22, in the login shell is a warning naming the hooks that stay silent", {
  skip: MADE_UP_MACOS,
}, async (t) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t);
  const silent =
    "the Claude Code plugin's task-state hooks stay silent (the task's view at session start, at a prompt and at a subagent's start, and the writer named before a taskstate call); the other programs run taskstate through";
  machine.state.loginNode = null;
  const none = row((await doctorRows(machine)).rows, "hook-node", "warn");
  assert.ok(none.startsWith(`the login shell finds no node, so ${silent} ${taskstateOf(machine.homeDir)}`), none);
  machine.state.loginNode = { path: machine.node24, version: "20.11.0" };
  machine.state.nodes.set(machine.node24, "20.11.0");
  const old = row((await doctorRows(machine)).rows, "hook-node", "warn");
  assert.ok(old.startsWith(`the login shell runs node 20.11.0 (${machine.node24}), older than 22, so ${silent}`), old);
  machine.state.loginNode = { path: machine.node24, version: "24.18.0" };
  row((await doctorRows(machine)).rows, "hook-node", "ok");
  // Without Claude Code, no hook runs on the login shell's node.
  const bare = fakeMachine(t, { loginNode: null, ...onlyPrograms("codex") });
  assert.equal(
    row((await doctorRows(bare)).rows, "hook-node", "ok"),
    "claude is not installed, so no task-state hook runs on the login shell's node",
  );
});

test("the MCP rows of Codex and pi warn when the entry is switched off", { skip: MADE_UP_MACOS }, async (t) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t);
  const host = machine.host();
  assert.equal((await installJson(host, ["--apply", "all"])).code, 0);
  machine.state.codexEnabled = false;
  const launcher = launcherOf(machine.homeDir);
  writeMcpFile(piMcpFile(machine.homeDir), { "agent-whisker": { command: launcher, args: ["mcp"], enabled: false } });
  const { rows } = await doctorRows(machine);
  assert.match(row(rows, "mcp-codex", "warn"), /registered directly; Codex has it disabled/);
  assert.match(row(rows, "mcp-pi", "warn"), /registered directly; pi has it disabled/);
  // install says so too, and leaves it.
  const run = await installJson(host, ["--apply", "all"]);
  assert.match(run.byId["mcp-codex"]?.detail ?? "", /but has it disabled/);
  assert.match(run.byId["mcp-pi"]?.detail ?? "", /but has it disabled/);
  assert.equal(run.byId["mcp-codex"]?.status, "ok");

  // An enabled that is not a boolean is neither on nor off: "cannot tell", in doctor and in install.
  machine.state.codexEnabled = "false";
  const file = piMcpFile(machine.homeDir);
  writeMcpFile(file, { "agent-whisker": { command: launcher, args: ["mcp"], enabled: "false" } });
  const unread = (await doctorRows(machine)).rows;
  const codexWhy =
    "Codex's agent-whisker entry has an enabled that is neither true nor false, so whether Codex loads it cannot be told";
  const piWhy = `${file} has another shape: its agent-whisker entry's enabled is neither true nor false`;
  assert.equal(row(unread, "mcp-codex", "warn"), codexWhy);
  assert.equal(row(unread, "mcp-pi", "warn"), piWhy);
  const told = await installJson(host, ["--dry-run"]);
  assert.equal(told.byId["mcp-codex"]?.status, "pending");
  assert.equal(told.byId["mcp-codex"]?.detail, `${codexWhy}; the check did not finish, so the action is not run`);
  assert.equal(told.byId["mcp-pi"]?.status, "pending");
  assert.equal(told.byId["mcp-pi"]?.detail, `${piWhy}; the check did not finish, so the action is not run`);
});

test("doctor runs each program at the path the login shell found", { skip: MADE_UP_MACOS }, async (t) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t);
  const host = machine.host();
  assert.equal((await installJson(host, ["--apply", "all"])).code, 0);
  machine.state.onPath = false;
  const from = host.calls.length;
  const { rows } = await doctorRows(machine, host);
  for (const id of [
    "mcp-claude",
    "mcp-codex",
    "mcp-antigravity",
    "claude-plugin",
    "codex-plugin",
    "antigravity-plugin",
    "pi-package",
  ]) {
    row(rows, id, "ok");
  }
  const programs = ["claude", "codex", "pi", "agy"];
  const ran = host.calls
    .slice(from)
    .filter((call) => programs.some((name) => call.command === name || call.command.endsWith(`/${name}`)));
  assert.ok(ran.length > 0);
  for (const call of ran)
    assert.ok(call.command.startsWith(machine.sys), `${call.command} is a path the login shell found`);
});

test("a second copy of the rule block beside a unit is a warning in doctor's rules row, naming each unit by its word", {
  skip: MADE_UP_MACOS,
}, async (t) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t);
  const host = machine.host();
  assert.equal((await installJson(host, ["--apply", "all"])).code, 0);
  const files = {
    codex: join(machine.homeDir, ".codex", "AGENTS.md"),
    pi: join(machine.homeDir, ".pi", "agent", "AGENTS.md"),
    antigravity: join(machine.homeDir, ".gemini", "config", "rules", "agent-whisker.md"),
  };
  for (const file of Object.values(files)) {
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, "<!-- agent-whisker:begin -->\nAn older line.\n<!-- agent-whisker:end -->\n");
  }
  const rules = row((await doctorRows(machine)).rows, "rules", "warn");
  for (const part of [
    `Codex: a second copy of the agent-whisker plugin's text in ${files.codex}; remove it with: agent-whisker install --remove rules-codex`,
    `pi: a second copy of the agent-whisker package's text in ${files.pi}; remove it with: agent-whisker install --remove rules-pi`,
    `Antigravity: a second copy of the agent-whisker plugin's text in ${files.antigravity}; remove it with: agent-whisker install --remove rules-antigravity`,
  ]) {
    assert.ok(rules.includes(part), `${part} in ${rules}`);
  }
  for (const file of Object.values(files)) rmSync(file);
});
