// Checks doctor's per-item status, error codes, timeouts and read-only behaviour, using a temporary home, a fake Host
// and synthetic configuration; every run checks that no command that changes installation state was called.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { lookupCommand } from "../../packages/cli/src/install/external.ts";
import { initStore } from "../../packages/core/src/index.ts";
import { type FakeHost, fakeHost } from "../helpers/fake-host.ts";
import { assertExit, cli, fileAt, securityTable } from "./cli-helpers.ts";
import {
  agyMcpFile,
  assertKnownCommandsOnly,
  CLIENT_REMOVES,
  CONVERTERS,
  type Converter,
  type FakeMachine,
  FRAMEWORKS,
  fakeMachine,
  guardRealEnvironment,
  installJson,
  MADE_UP_MACOS,
  type MachineOptions,
  MCP_STEPS,
  machineCli,
  onlyPrograms,
  piMcpFile,
  treeState,
  windowsHost,
  writeMcpFile,
} from "./fake-machine.ts";

/**
 * The twenty-two basic checks are printed in a fixed order, followed by rerank and embed: one MCP row per client, then one row per
 * program's unit and the Node of the task-state hooks, herdr-mod after service and before ssh. convert and sessions
 * are included too; session status details are covered separately by sessions.test.ts, the unit rows by
 * doctor-units.test.ts.
 */
const CHECK_IDS = [
  "frameworks",
  "cli",
  "wrapper",
  "pi",
  ...MCP_STEPS,
  "mcp-dsh",
  "claude-plugin",
  "codex-plugin",
  "pi-package",
  "antigravity-plugin",
  "dsh-plugin",
  "hook-node",
  "rules",
  "service",
  "herdr-mod",
  "ssh",
  "store",
  "convert",
  "sessions",
  "rerank",
  "embed",
];

type CheckJson = { id: string; status: string; detail: string };

/**
 * Runs doctor once with --json and once as text and checks that they agree (--json prints
 * `{ checks: [{ id, status, detail }] }`; text prints one line per item: status, check name, detail). Returns the exit
 * code and the items keyed by id. Both runs have the same exit code.
 */
async function doctor(host: FakeHost): Promise<{ code: number; byId: Record<string, CheckJson>; text: string }> {
  const json = await machineCli(host, ["doctor", "--json"]);
  assert.equal(json.stderr, "", `doctor --json wrote to standard error: ${json.stderr}`);
  const parsed = JSON.parse(json.stdout) as { checks: CheckJson[] };
  assert.deepEqual(Object.keys(parsed), ["schema", "checks"]);
  assert.deepEqual(
    parsed.checks.map((check) => check.id),
    CHECK_IDS,
  );
  const text = await machineCli(host, ["doctor"]);
  assert.equal(text.code, json.code, "doctor and doctor --json exit alike");
  const lines = text.stdout.trimEnd().split("\n");
  assert.equal(lines.length, CHECK_IDS.length);
  // The id column is as wide as the longest id printed (antigravity-plugin, 18 characters): every detail starts in
  // one column, after a space.
  const width = Math.max(...CHECK_IDS.map((id) => id.length));
  assert.equal(width, "antigravity-plugin".length);
  lines.forEach((line, index) => {
    const id = CHECK_IDS[index] ?? "";
    assert.equal(line.slice(5, 5 + width + 1), `${id.padEnd(width)} `, `the id column of ${id}`);
    assert.match(line.slice(5 + width + 1), /^\S/, `the detail of ${id} starts after the column`);
  });
  const byId: Record<string, CheckJson> = {};
  parsed.checks.forEach((check, index) => {
    assert.deepEqual(Object.keys(check), ["id", "status", "detail"]);
    assert.ok(["ok", "warn", "fail"].includes(check.status), `${check.id}: ${check.status}`);
    const words = (lines[index] ?? "").split(/ +/);
    assert.equal(words[0], check.status, `the text line of ${check.id} has its status`);
    assert.equal(words[1], check.id, `the text line of ${check.id} has its name`);
    assert.ok((lines[index] ?? "").endsWith(check.detail), `the text line of ${check.id} has its detail`);
    byId[check.id] = check;
  });
  return { code: json.code, byId, text: text.stdout };
}

/** Asserts one item's status and returns its detail. */
function expect(result: { byId: Record<string, CheckJson> }, id: string, status: string): string {
  const check = result.byId[id];
  assert.ok(check !== undefined, `no check ${id}`);
  assert.equal(check.status, status, `${id}: ${check.detail}`);
  return check.detail;
}

/** An installed machine: set up by install --apply all; SSH finds the launch wrapper; the service is "running" (the test holds the service lock). */
async function installedMachine(t: TestContext, options: MachineOptions = {}) {
  const machine = fakeMachine(t, options);
  const host = machine.host();
  const installed = await installJson(host, ["--apply", "all"]);
  assert.equal(installed.code, 0, installed.result.stdout);
  const wrapper = join(machine.homeDir, ".local", "bin", "agent-whisker");
  const home = join(machine.homeDir, ".agent-whisker");
  machine.state.sshAgentWhisker = wrapper;
  holdServiceLock(t, home);
  machine.mutations.length = 0;
  return { machine, host, wrapper, home };
}

/**
 * Holds the exclusive lock on `<home>/run/service.lock` like a running service (a live service keeps an exclusive
 * transaction on it) and releases it when the test ends. doctor tries this lock through serviceStatus and reports
 * "service running" when it cannot get it. No service process is started.
 */
function holdServiceLock(t: TestContext, home: string): void {
  const lock = join(home, "run", "service.lock");
  closeSync(openSync(lock, "a", 0o600));
  const db = new DatabaseSync(lock, { timeout: 0 });
  db.exec("BEGIN EXCLUSIVE");
  t.after(() => db.close());
}

/** Breaks an installed machine: the Node named in the wrapper does not exist and the command Claude Code registered is not the wrapper. node in the login shell becomes 24, which breaks nothing: pi may run on it. */
function breakMachine(machine: FakeMachine, wrapper: string): void {
  const main = join(import.meta.dirname, "..", "..", "packages", "cli", "src", "main.ts");
  writeFileSync(wrapper, `#!/bin/sh\nexec "${join(machine.sys, "gone", "node")}" "${main}" "$@"\n`);
  machine.state.loginNode = { path: machine.node24, version: "24.18.0" };
  const entry = machine.state.claude;
  assert.ok(entry !== null);
  entry.command = "/opt/elsewhere/bin/agent-whisker";
}

// Guards the completion criterion for doctor (and its table): doctor reports whether each program is present and its
// version, and which Node each entry point actually runs on (CLI, launch wrapper, pi, each client's MCP entry,
// background service). Three machines:
// - nothing installed: every item is warn or ok, none fail, exit code 0, and the details say what is still missing;
//   an absent program is no warning at all (nothing is required), and a client that is not installed is ok.
// - fully installed: every item is ok; every entry point's Node path and version are reported; the data directory
//   item reports the device id, the writer instance and the number of indexed documents.
// - badly installed: the wrapper's Node does not exist, pi runs on 24, Claude Code registered another command: the
//   matching items fail (Claude Code's entry is a warning, since another command may work), exit code 1.
// --json and text agree (doctor() compares them item by item). Details never include document titles.
test("doctor reports the programs and the node each entry point runs on", {
  skip: MADE_UP_MACOS,
}, async (t: TestContext) => {
  guardRealEnvironment(t);

  // Nothing installed.
  const bare = fakeMachine(t, { loginNode: null, ...onlyPrograms() });
  const bareWrapper = join(bare.homeDir, ".local", "bin", "agent-whisker");
  const nothing = await doctor(bare.host());
  assert.equal(nothing.code, 0, nothing.text);
  for (const id of CHECK_IDS)
    assert.notEqual(nothing.byId[id]?.status, "fail", `${id} is not a failure on a bare machine`);
  const frameworks = expect(nothing, "frameworks", "ok");
  for (const name of FRAMEWORKS) assert.match(frameworks, new RegExp(`${name} not found`));
  assert.ok(expect(nothing, "cli", "ok").includes(`node 26.13.1 (${bare.node26})`));
  assert.match(expect(nothing, "wrapper", "warn"), /install --apply wrapper/);
  assert.equal(expect(nothing, "pi", "ok"), "pi not found in the login shell");
  for (const [step, program] of [
    ["mcp-claude", "claude"],
    ["mcp-codex", "codex"],
    ["mcp-pi", "pi"],
    ["mcp-antigravity", "agy"],
    ["mcp-dsh", "dsh"],
  ] as const) {
    assert.equal(expect(nothing, step, "ok"), `${program} is not installed`);
  }
  assert.match(expect(nothing, "service", "warn"), /install --apply service/);
  assert.ok(expect(nothing, "ssh", "warn").includes(bareWrapper), "ssh names the wrapper to call by its path");
  assert.match(expect(nothing, "store", "warn"), /not initialised.*agent-whisker init/);
  assert.match(expect(nothing, "herdr-mod", "ok"), /the Herdr app is not installed/);
  assert.deepEqual(bare.mutations, []);

  // Fully installed: every item ok, every entry point's Node reported. One document is ingested and indexed as well:
  // the data directory item reports the document count but not the title.
  const { machine, host, wrapper, home } = await installedMachine(t);
  const note = fileAt(join(machine.homeDir, "notes", "zebra.md"), "# Quarterly zebra migration\n\nStripes.\n");
  assertExit(await cli(host, ["ingest", note]), 0, "ingest");
  assertExit(await cli(host, ["index"]), 0, "index");
  machine.mutations.length = 0;
  const good = await doctor(host);
  assert.equal(good.code, 0, good.text);
  for (const id of CHECK_IDS) expect(good, id, "ok");
  const node = `node 26.13.1 (${machine.node26})`;
  const all = expect(good, "frameworks", "ok");
  for (const [name, version] of [
    ["claude", "2.1.332 (Claude Code)"],
    ["codex", "codex-cli 0.172.0"],
    ["pi", "7.1.2"],
    ["agy", "1.5.18"],
    ["magpie", "0.2.17"],
    ["herdr", "3.4.5"],
  ] as const) {
    assert.ok(all.includes(`${name} ${version} (${join(machine.sys, "bin", name)})`), `${name}: ${all}`);
  }
  assert.ok(expect(good, "cli", "ok").includes(node));
  assert.ok(expect(good, "wrapper", "ok").includes(node));
  const pi = expect(good, "pi", "ok");
  assert.ok(pi.includes(node), pi);
  assert.ok(pi.includes(join(machine.sys, "lib", "pi", "cli.js")), `pi names the file its link resolves to: ${pi}`);
  for (const step of MCP_STEPS) {
    const mcp = expect(good, step, "ok");
    assert.ok(mcp.includes(wrapper) && mcp.includes(node) && /registered directly/.test(mcp), mcp);
  }
  const service = expect(good, "service", "ok");
  assert.ok(service.includes(wrapper) && service.includes(node) && /running/.test(service), service);
  assert.ok(expect(good, "ssh", "ok").includes(wrapper));
  const store = expect(good, "store", "ok");
  assert.ok(store.includes(home) && store.includes("fake-host") && /1 document/.test(store), store);
  assert.doesNotMatch(good.text, /zebra/i, "doctor never prints what is in the store");

  // Badly installed.
  breakMachine(machine, wrapper);
  const broken = await doctor(host);
  assert.equal(broken.code, 1, broken.text);
  const gone = expect(broken, "wrapper", "fail");
  assert.match(gone, /gone\/node.*does not exist/);
  assert.ok(gone.includes(`${wrapper} calls ${join(machine.sys, "gone", "node")}, which does not exist`), gone);
  assert.ok(gone.includes("run agent-whisker install --apply wrapper with node 24.22.1 or later"), gone);
  assert.ok(
    gone.includes(
      `node "${join(import.meta.dirname, "..", "..", "packages", "cli", "src", "main.ts")}" install --apply wrapper`,
    ),
    gone,
  );
  // pi on another Node is fine: the pi extension starts the launcher, which names its own Node.
  const piOn24 = expect(broken, "pi", "ok");
  assert.ok(piOn24.includes(`node 24.18.0 (${machine.node24})`), piOn24);
  assert.ok(expect(broken, "mcp-claude", "warn").includes("/opt/elsewhere/bin/agent-whisker"));
  expect(broken, "store", "ok");
  // The wrapper's Node exists but is outside the supported range: also fail.
  writeFileSync(wrapper, `#!/bin/sh\nexec "${machine.node24}" "/somewhere/main.ts" "$@"\n`);
  assert.ok(expect(await doctor(host), "wrapper", "fail").includes(`node 24.18.0 (${machine.node24})`));
  // The Node the CLI itself runs on: fail outside the range, saying the range.
  for (const [version, status] of [
    ["24.18.0", "fail"],
    ["24.22.0", "fail"],
    ["24.22.1", "ok"],
    ["25.2.1", "fail"],
    ["26.13.0", "ok"],
    ["27.0.0", "fail"],
  ] as const) {
    const cliRow = expect(
      await doctor(machine.host({ execPath: machine.node24, nodeVersion: version })),
      "cli",
      status,
    );
    const range = cliRow.includes("24.22.1 or later below 25, or 26.13.0 or later below 27");
    assert.equal(range, status === "fail", `${version}: ${cliRow}`);
  }

  assert.deepEqual(machine.mutations, [], "doctor ran nothing that changes the machine");
  for (const made of [bare, machine]) assertKnownCommandsOnly(made);
});

test("doctor uses the owning pi manifest and falls back for a different bin entry", {
  skip: MADE_UP_MACOS,
}, async (t) => {
  const machine = fakeMachine(t);
  const pkg = join(machine.sys, "node_modules", "@earendil-works", "pi-coding-agent");
  const entry = fileAt(join(pkg, "dist", "cli.js"), "#!/usr/bin/env node\n");
  const path = join(machine.sys, "npm-pi");
  symlinkSync(entry, path);
  machine.state.frameworks.pi = { path, version: "8.1.0" };
  for (const [bin, version, calls] of [
    ["dist/cli.js", "8.0.0", 0],
    ["other.js", "8.1.0", 1],
  ] as const) {
    fileAt(
      join(pkg, "package.json"),
      JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "8.0.0", bin: { pi: bin } }),
    );
    const host = machine.host();
    const result = await machineCli(host, ["doctor", "--json"]);
    const frameworks = (JSON.parse(result.stdout).checks as CheckJson[]).find((row) => row.id === "frameworks");
    assert.ok(frameworks?.detail.includes(version));
    assert.equal(host.calls.filter((call) => call.command === path && call.args[0] === "--version").length, calls);
  }
});

// A launcher that runs an installed package (main.js) is install's own; once that package is gone (a Node version
// manager removes it with its Node), every entry point fails, so doctor fails the row; and npm's own link found first
// on the login shell's PATH runs without the launcher's Node and settings, which doctor says, with the order to set.
test("doctor fails a launcher whose entry is gone and says when the shell finds another agent-whisker first", {
  skip: MADE_UP_MACOS,
}, async (t: TestContext) => {
  const { machine, host, wrapper } = await installedMachine(t);
  const gone = join(machine.sys, "gone", "lib", "node_modules", "agent-whisker", "packages", "cli", "src", "main.js");
  writeFileSync(wrapper, `#!/bin/sh\nexec "${machine.node26}" "${gone}" "$@"\n`);
  const row = expect(await doctor(host), "wrapper", "fail");
  assert.ok(row.includes(`${wrapper} runs ${gone}, which does not exist`), row);
  assert.ok(!row.includes("not written by install"), row);
  // install takes such a launcher for its own and writes it again for this checkout.
  const rewritten = await installJson(host, ["--apply", "wrapper"]);
  assert.equal(rewritten.byId.wrapper?.status, "applied", rewritten.byId.wrapper?.detail ?? "no wrapper step");
  assert.equal(expect(await doctor(host), "wrapper", "ok").includes("finds agent-whisker at"), false);

  const npmLink = join(machine.sys, "npm", "bin", "agent-whisker");
  machine.state.otherAgentWhisker = npmLink;
  const first = expect(await doctor(host), "wrapper", "warn");
  assert.ok(first.includes(`the login shell finds agent-whisker at ${npmLink} before ${wrapper}`), first);
  assert.ok(
    first.includes(`put ${join(machine.homeDir, ".local", "bin")} before ${join(machine.sys, "npm", "bin")} in PATH`),
    first,
  );
  assertKnownCommandsOnly(machine);
});

// Guards doctor's read-only contract: it changes nothing, including not creating the data directory, the index
// database or `<home>/run/`; it runs only read-only commands, each with a 10-second deadline. Text and --json are run
// once each on four machines (nothing installed, initialized but with no index database or run/ yet, fully
// installed, badly installed): no file under the temp directory is added, removed or changed (content, permissions,
// modification time), no state-changing command runs, and every external command carries the 10-second deadline.
test("doctor changes nothing", { skip: MADE_UP_MACOS }, async (t: TestContext) => {
  guardRealEnvironment(t);
  const machines: { what: string; machine: FakeMachine; host: FakeHost; check?: () => void }[] = [];

  const bare = fakeMachine(t, { frameworks: { herdr: false } });
  const bareHome = join(bare.homeDir, ".agent-whisker");
  machines.push({
    what: "a bare machine",
    machine: bare,
    host: bare.host(),
    check: () => assert.equal(existsSync(bareHome), false, "doctor did not create the data directory"),
  });

  const fresh = fakeMachine(t);
  const freshHost = fresh.host();
  assert.equal((await installJson(freshHost, ["--apply", "wrapper,init"])).code, 0);
  const freshHome = join(fresh.homeDir, ".agent-whisker");
  assert.equal(existsSync(join(freshHome, "derived", "index.db")), false);
  assert.equal(existsSync(join(freshHome, "run")), false);
  machines.push({
    what: "an initialised store without an index",
    machine: fresh,
    host: freshHost,
    check: () => {
      assert.equal(existsSync(join(freshHome, "derived", "index.db")), false, "doctor did not create the index");
      assert.equal(existsSync(join(freshHome, "run")), false, "doctor did not create run/");
    },
  });

  const installed = await installedMachine(t);
  machines.push({ what: "an installed machine", machine: installed.machine, host: installed.host });

  const broken = await installedMachine(t);
  breakMachine(broken.machine, broken.wrapper);
  machines.push({ what: "a broken machine", machine: broken.machine, host: broken.host });

  for (const { what, machine, host, check } of machines) {
    machine.mutations.length = 0;
    const before = treeState(machine.root);
    const callsBefore = host.calls.length;
    await doctor(host);
    assert.deepEqual(treeState(machine.root), before, `doctor changed a file on ${what}`);
    assert.deepEqual(machine.mutations, [], `doctor ran a command that changes ${what}`);
    for (const call of host.calls.slice(callsBefore)) {
      // A catalogue refresh must not hold the report for the install timeout.
      const cold =
        (basename(call.command) === "codex" && call.args.join(" ") === "plugin list --json") ||
        call.args.join(" ") === "library mcp show agent-whisker";
      assert.equal(call.timeoutMs, cold ? 2_000 : 10_000, `${call.command} ${call.args.join(" ")}`);
    }
    check?.();
    assertKnownCommandsOnly(machine);
  }
});

// Guards that doctor's data directory item asks no key store: with the Keychain
// chosen and every `security` call answered with a failure, the item is ok and no `security` call runs.
test("doctor checks the data directory without the key store", { skip: MADE_UP_MACOS }, async (t: TestContext) => {
  guardRealEnvironment(t);
  const { machine } = await installedMachine(t);
  const host = machine.host({
    env: { AGENT_WHISKER_KEYSTORE: "" },
    commands: securityTable(() => ({ code: 36, stdout: "sensitive stdout" })),
  });
  const result = await doctor(host);
  expect(result, "store", "ok");
  assert.deepEqual(
    host.calls.filter((call) => call.command === "/usr/bin/security"),
    [],
    "doctor runs no security command",
  );
  assert.deepEqual(machine.mutations, []);
  assertKnownCommandsOnly(machine);
});

// On Windows there is no POSIX login shell to find a program through, and install sets up only the launcher so far
// (install-windows.test.ts checks the frameworks and wrapper rows): each other row that looks at what install sets up,
// or at a program found through the shell, says so in one plain sentence and runs nothing. The cli, store, convert and
// sessions rows check as they do elsewhere, and service is ok when it is not running (it starts on demand).
test("on Windows doctor names the rows it cannot check there yet and runs no login shell", async (t: TestContext) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t);
  initStore({
    home: join(machine.homeDir, ".agent-whisker"),
    deviceId: "made-up",
  });
  const host = machine.host({ platform: "win32" });
  const result = await doctor(host);
  // The client rows are checked there too (install-windows-mcp.test.ts).
  const clients = CHECK_IDS.filter((id) => id.startsWith("mcp-"));
  const checked = [
    "frameworks",
    "wrapper",
    "cli",
    "service",
    "store",
    "convert",
    "sessions",
    "rerank",
    "embed",
    ...clients,
    "claude-plugin",
    "codex-plugin",
    "antigravity-plugin",
  ];
  for (const id of CHECK_IDS.filter((id) => !checked.includes(id))) {
    assert.equal(expect(result, id, "warn"), "doctor does not check this integration on Windows yet", id);
  }
  expect(result, "cli", "ok");
  expect(result, "store", "ok");
  expect(result, "sessions", "ok");
  assert.match(expect(result, "service", "ok"), /^not running; it starts at the next nudge/);
  assert.deepEqual(
    host.calls.filter((call) => call.command === "/bin/zsh" || call.command === "/bin/sh"),
    [],
    "no login shell is started",
  );
  assert.deepEqual(machine.mutations, []);
});

// Guards the supplementary specification's completion criterion for doctor:
// - frameworks reports whether each of the three Herdr commands (herdr, herdr-app, hc) is present and its version
//   (the first line of `--version`). The absence of either or both is not a warning; a present command whose version
//   cannot be read is warn (hc included).
// - herdr-mod: no app is ok (the detail says the app is not installed); with an app, a missing mod, a mod needing an
//   update, a target not written by install, or a relative HERDR_APP_HOME are all warn, with the detail saying what
//   to do; three identical files are ok. The detail always names the app directory.
// - doctor only compares files and **never runs herdr-app check**: no command that changes anything runs, and
//   herdr-app is only asked for `--version`.
test("doctor reports which Herdr is installed and whether the mod is current", {
  skip: MADE_UP_MACOS,
}, async (t: TestContext) => {
  guardRealEnvironment(t);
  const { machine, host } = await installedMachine(t);
  const target = join(machine.appHome, "mods", "agent-whisker");

  const good = await doctor(host);
  assert.equal(good.code, 0, good.text);
  const frameworks = expect(good, "frameworks", "ok");
  for (const [name, version] of [
    ["herdr", "3.4.5"],
    ["herdr-app", "0.1.16"],
    ["hc", "0.1.21"],
  ] as const) {
    assert.ok(frameworks.includes(`${name} ${version} (${join(machine.sys, "bin", name)})`), `${name}: ${frameworks}`);
  }
  const current = expect(good, "herdr-mod", "ok");
  assert.ok(current.includes(target) && current.includes(machine.appHome), current);

  // Needs an update: warn, naming the file and how to update it.
  const status = join(target, "status.js");
  const original = readFileSync(status, "utf8");
  writeFileSync(status, "// edited by hand\n");
  const stale = expect(await doctor(host), "herdr-mod", "warn");
  assert.match(stale, /differs from this checkout \(status\.js\)/);
  assert.match(stale, /agent-whisker install --apply herdr-mod/);
  assert.ok(stale.includes(machine.appHome), stale);
  writeFileSync(status, original);
  expect(await doctor(host), "herdr-mod", "ok");

  // Not written by install: warn, asking the user to move it away.
  const main = join(target, "main.js");
  const mainText = readFileSync(main, "utf8");
  writeFileSync(main, "// someone else's mod\n");
  const foreign = expect(await doctor(host), "herdr-mod", "warn");
  assert.match(foreign, /was not written by install.*move it away/);
  assert.ok(foreign.includes(target), foreign);
  writeFileSync(main, mainText);

  // HERDR_APP_HOME is a relative path: warn, without falling back to the default directory for the comparison.
  const relative = expect(await doctor(machine.host({ env: { HERDR_APP_HOME: "herdr-app" } })), "herdr-mod", "warn");
  assert.match(relative, /HERDR_APP_HOME is "herdr-app", a relative path/);
  // Switching to another (absolute) app directory where nothing is installed yet: warn, with that directory and the
  // command to run in the detail.
  const elsewhere = join(machine.root, "elsewhere");
  mkdirSync(elsewhere);
  const missing = expect(await doctor(machine.host({ env: { HERDR_APP_HOME: elsewhere } })), "herdr-mod", "warn");
  assert.ok(missing.includes(elsewhere), missing);
  assert.match(missing, /is not installed.*agent-whisker install --apply herdr-mod/);

  // doctor does not run herdr-app check.
  assert.deepEqual(machine.mutations, [], "doctor ran nothing that changes the machine");
  assert.equal(machine.state.appChecks.length, 1, "only install ever ran herdr-app check");

  // App only: frameworks does not warn about the missing TUI.
  const onlyApp = fakeMachine(t, { frameworks: { herdr: false } });
  const appOnly = await doctor(onlyApp.host());
  const appFrameworks = expect(appOnly, "frameworks", "ok");
  assert.match(appFrameworks, /herdr not found in the login shell/);
  assert.ok(appFrameworks.includes("herdr-app 0.1.16"), appFrameworks);
  assert.match(expect(appOnly, "herdr-mod", "warn"), /is not installed/);
  // TUI only: no warning either; without an app the mod item has nothing to check.
  const onlyTui = fakeMachine(t, { frameworks: { "herdr-app": false, hc: false } });
  const tuiOnly = await doctor(onlyTui.host());
  assert.match(expect(tuiOnly, "frameworks", "ok"), /herdr-app not found in the login shell/);
  assert.match(expect(tuiOnly, "herdr-mod", "ok"), /the Herdr app is not installed/);
  // Neither present: no warning either.
  const neither = fakeMachine(t, { frameworks: { herdr: false, "herdr-app": false, hc: false } });
  assert.match(expect(await doctor(neither.host()), "frameworks", "ok"), /herdr-app not found in the login shell/);
  // A present command whose version cannot be read (hc included): warn.
  const hcPath = join(onlyApp.sys, "bin", "hc");
  onlyApp.failNext((entry) => entry === `${hcPath} --version`, { code: 1, stderr: "hc: broken\n" });
  onlyApp.failNext((entry) => entry === `${hcPath} --version`, { code: 1, stderr: "hc: broken\n" });
  assert.match(expect(await doctor(onlyApp.host()), "frameworks", "warn"), /hc at .*exited with 1/);
  for (const made of [machine, onlyApp, onlyTui, neither]) {
    assert.deepEqual(made.mutations, []);
    assertKnownCommandsOnly(made);
  }
});

test("service advice agrees with what install supports on all three systems without a LaunchAgent", async (t) => {
  const machine = fakeMachine(t);
  for (const platform of ["darwin", "win32", "linux"] as const) {
    const host = platform === "win32" ? windowsHost(machine) : machine.host({ platform });
    const { stdout } = await machineCli(host, ["doctor", "--json"]);
    const service = (JSON.parse(stdout).checks as CheckJson[]).find((row) => row.id === "service");
    assert.ok(service);
    const advice = {
      darwin: /install --apply service/,
      win32: /starts at the next nudge/,
      linux: /service run in the foreground/,
    };
    assert.match(service.detail, advice[platform]);
    if (platform === "linux") {
      const refused = await machineCli(host, ["install", "--dry-run", "--json"]);
      assert.notEqual(refused.code, 0);
      assert.match(refused.stdout + refused.stderr, /NotAvailable/);
      assert.doesNotMatch(stdout, /LaunchAgents|install --apply/);
    } else {
      const plan = await installJson(host, ["--dry-run"]);
      const step = plan.byId.service;
      assert.ok(step);
      assert.equal(step.status, "pending", step.detail);
      assert.match(step.detail, platform === "darwin" ? /LaunchAgents/ : /install --apply wrapper/);
    }
    if (platform !== "darwin") assert.ok(!host.calls.some((call) => call.command.endsWith("launchctl")));
  }
  const host = machine.host({ platform: "linux" });
  const home = join(machine.homeDir, ".agent-whisker");
  initStore({ home, deviceId: "made-up" });
  mkdirSync(join(home, "run"), { recursive: true });
  writeFileSync(join(home, "run", "service.json"), JSON.stringify({ lastError: { code: "Busy", message: "locked" } }));
  assert.match((await machineCli(host, ["doctor"])).stdout, /the last round failed at .* with Busy: locked/);
  assert.deepEqual(machine.mutations, []);
});

test("a missing command is not a missing shell, including dash's exit 127", () => {
  for (const platform of ["linux", "darwin", "win32"] as const) {
    let shellStarted = true;
    const host = fakeHost({
      homeDir: import.meta.dirname,
      platform,
      env: { PATH: "" },
      fallback: ({ command, args }) => {
        assert.notEqual(platform, "win32", "Windows looks up PATH without starting a shell");
        assert.equal(command, platform === "linux" ? "/bin/sh" : "/bin/zsh");
        if (!shellStarted) return { code: 127 };
        const probe = spawnSync(
          "bash",
          ["-c", `command() { return ${platform === "linux" ? 127 : 1}; }; printf 'login banner\\n'; ${args.at(-1)}`],
          { encoding: "utf8", env: { ...process.env, BASH_ENV: "" } },
        );
        assert.ifError(probe.error);
        return { code: probe.status, stdout: probe.stdout, stderr: probe.stderr };
      },
    });
    assert.deepEqual(lookupCommand(host, "absent", true), { kind: "missing" }, platform);
    if (platform === "win32") assert.equal(host.calls.length, 0);
    else {
      shellStarted = false;
      assert.equal(lookupCommand(host, "absent", true).kind, "unknown", platform);
    }
  }
});

// Guards doctor's converter check: an extra convert line reports whether pdftotext, qpdf and
// pandoc are present and their versions (asked directly via PATH, the same way ingest runs them); missing pdftotext
// or pandoc is warn (that format cannot be ingested), missing qpdf is warn (PDFs get no sections). Output is tested
// once with each of the three missing while the other two still report versions; none of them is fail, exit code 0.
test("doctor reports the converters, and each missing one is a warning", async (t: TestContext) => {
  guardRealEnvironment(t);
  const all = fakeMachine(t);
  assert.equal(expect(await doctor(all.host()), "convert", "ok"), "pdftotext 26.03.0; qpdf 12.4.0; pandoc 3.10.2");
  assertKnownCommandsOnly(all);
  const says: Record<Converter, RegExp> = {
    pdftotext:
      /^pdftotext not found, so \.pdf files cannot be ingested; install Poppler \(poppler on Homebrew, poppler-utils on Debian\/Ubuntu\); qpdf 12\.4\.0; pandoc 3\.10\.2$/,
    qpdf: /^pdftotext 26\.03\.0; qpdf not found, so PDF files are ingested without sections; install qpdf; pandoc 3\.10\.2$/,
    pandoc:
      /^pdftotext 26\.03\.0; qpdf 12\.4\.0; pandoc not found, so \.docx files cannot be ingested; install pandoc$/,
  };
  for (const name of CONVERTERS) {
    const machine = fakeMachine(t, { converters: { [name]: false } });
    const result = await doctor(machine.host());
    assert.equal(result.code, 0, `doctor exits 0 without ${name}`);
    assert.match(expect(result, "convert", "warn"), says[name]);
    assertKnownCommandsOnly(machine);
    assert.deepEqual(machine.mutations, []);
  }
});

// Xpdf's pdftotext (Git for Windows ships it; exit 99 for -v) is named with the sentence ingest refuses it with, and so is a
// pdftotext that names no maker; an empty answer stays "unrecognised".
test("doctor names a pdftotext that is not Poppler's", async (t: TestContext) => {
  guardRealEnvironment(t);
  const asks = (entry: string): boolean => entry === "pdftotext -v";
  const answers: [{ code: number; stderr: string }, RegExp][] = [
    [
      { code: 99, stderr: "pdftotext version 4.06 [www.xpdfreader.com]\nCopyright 1996-2024 Glyph & Cog, LLC\n" },
      /^the pdftotext on PATH did not identify itself as Poppler's \(Git for Windows ships Xpdf's under the same name\); .*first on PATH; qpdf/,
    ],
    [{ code: 0, stderr: "frobnicate 1.0\n" }, /^the pdftotext on PATH did not identify itself as Poppler's/],
    [{ code: 0, stderr: "" }, /^unrecognised output from pdftotext -v/],
  ];
  for (const [result, expected] of answers) {
    const machine = fakeMachine(t);
    machine.failNext(asks, result); // doctor runs twice, as JSON and as text
    machine.failNext(asks, result);
    assert.match(expect(await doctor(machine.host()), "convert", "warn"), expected);
  }
});

// pandoc runs with --sandbox, which is new in pandoc 2.15: an older pandoc is a warning that says .docx files cannot be
// ingested and which version is needed. A version that does not begin with numbers is reported as it is, no warning.
test("doctor warns about a pandoc older than 2.15 and reports a version it cannot read as it is", async (t: TestContext) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t);
  const convert = async (version: string, status: string): Promise<string> => {
    machine.state.converters.pandoc = version;
    return expect(await doctor(machine.host()), "convert", status);
  };
  assert.equal(
    await convert("2.9.2.1", "warn"),
    "pdftotext 26.03.0; qpdf 12.4.0; pandoc 2.9.2.1 is older than 2.15, so .docx files cannot be ingested; install pandoc 2.15 or later",
  );
  assert.equal(await convert("2.15", "ok"), "pdftotext 26.03.0; qpdf 12.4.0; pandoc 2.15");
  assert.equal(await convert("2.19.2", "ok"), "pdftotext 26.03.0; qpdf 12.4.0; pandoc 2.19.2");
  assert.equal(await convert("nightly", "ok"), "pdftotext 26.03.0; qpdf 12.4.0; pandoc nightly");
  assertKnownCommandsOnly(machine);
});

// Guards doctor's MCP rows: one per client, each read-only, saying whether the client gets the
// server directly, through Magpie, twice, not at all, or with another command, and the command that changes it:
// - registered directly: ok, naming the launcher and its Node; Claude Code's health check failing is a warning with
//   what it reports;
// - another command: a warning (the README registers a source checkout by hand), naming the command registered, the
//   one install would write, and the client's remove command;
// - not registered: a warning naming the install step; a file or a list that cannot be read: a warning naming the file
//   or the command and why;
// - through Magpie (one entry listing agy, antigravity, claude, codex, devin, dsh and pi): ok for all four, other
//   programs' names ignored; Magpie's router sharing it while the client has its own entry: twice, a warning with
//   both fixes; Magpie running another command: fail, as before.
test("doctor says for each client how the MCP server reaches it", { skip: MADE_UP_MACOS }, async (t: TestContext) => {
  guardRealEnvironment(t);
  const { machine, host, wrapper } = await installedMachine(t);
  const node = `node 26.13.1 (${machine.node26})`;
  const launched = `${wrapper} mcp`;
  const names = { "mcp-claude": "Claude Code", "mcp-codex": "Codex", "mcp-pi": "pi", "mcp-antigravity": "Antigravity" };

  const good = await doctor(host);
  for (const step of MCP_STEPS) {
    assert.equal(expect(good, step, "ok"), `${names[step]} runs ${launched} on ${node}, registered directly`);
  }

  machine.state.claudeIssue = "CONNECTION_CLOSED: Connection closed";
  const elsewhere = "/opt/elsewhere/bin/agent-whisker";
  machine.state.codex = { command: elsewhere, args: ["mcp"] };
  writeMcpFile(piMcpFile(machine.homeDir), { other: { command: "made-up" } });
  writeFileSync(agyMcpFile(machine.homeDir), "{ not json made-up-value\n");
  const mixed = await doctor(host);
  assert.equal(mixed.code, 0, mixed.text);
  assert.equal(
    expect(mixed, "mcp-claude", "warn"),
    `Claude Code runs ${launched} on ${node}, registered directly; Claude Code reports: ✘ Failed to connect (CONNECTION_CLOSED: Connection closed)`,
  );
  assert.equal(
    expect(mixed, "mcp-codex", "warn"),
    `Codex runs ${elsewhere} mcp as agent-whisker; install would write ${launched}; for that, run ${CLIENT_REMOVES["mcp-codex"]}, then agent-whisker install --apply mcp-codex`,
  );
  assert.equal(
    expect(mixed, "mcp-pi", "warn"),
    "pi has no agent-whisker server; register it with: agent-whisker install --apply mcp-pi",
  );
  assert.match(expect(mixed, "mcp-antigravity", "warn"), /^agy mcp list exited with 1: Error: failed to parse /);
  assert.doesNotMatch(mixed.text, /made-up/, "nothing of the files is printed");

  // One Magpie entry that lists every client among other programs: Magpie serves all four; the clients' own entries
  // are not read.
  const listed = ["agy", "antigravity", "claude", "codex", "devin", "dsh", "pi"];
  machine.state.magpie = { command: wrapper, args: ["mcp"], agents: listed, local: true, hub: "direct" };
  const from = host.calls.length;
  const owner = await doctor(host);
  assert.equal(owner.code, 0, owner.text);
  for (const step of MCP_STEPS) {
    assert.equal(
      expect(owner, step, "ok"),
      `${names[step]} gets it through Magpie: magpie runs ${launched} on ${node}, direct, for ${listed.join(", ")}`,
    );
  }
  assert.ok(
    !host.calls.slice(from).some((call) => call.args[0] === "mcp" && call.args[1] === "get"),
    "a client Magpie serves directly is not asked for its own entry",
  );

  // Shared through Magpie's router while Claude Code has its own entry: twice.
  machine.state.magpie.hub = "";
  machine.state.claudeIssue = null;
  const twice = expect(await doctor(host), "mcp-claude", "warn");
  assert.equal(
    twice,
    `Claude Code gets it through Magpie: magpie runs ${launched} on ${node}, shared through the MCP router (not direct), for ${listed.join(", ")}; Claude Code also has its own agent-whisker entry, so it gets every tool twice, as mcp__agent-whisker__… and again through Magpie's router; keep one: magpie library mcp router agent-whisker direct, or ${CLIENT_REMOVES["mcp-claude"]}`,
  );
  // Magpie runs another command: fail, as before.
  machine.state.magpie.hub = "direct";
  machine.state.magpie.command = elsewhere;
  const wrong = await doctor(host);
  assert.equal(wrong.code, 1);
  assert.equal(
    expect(wrong, "mcp-codex", "fail"),
    `Codex gets it through Magpie, but magpie runs ${elsewhere} mcp for agent-whisker, not the wrapper ${launched}`,
  );
  assert.deepEqual(machine.mutations, [], "doctor ran nothing that changes the machine");
  assertKnownCommandsOnly(machine);
});

// With a second stage configured, the rerank row probes both and shows each model and its latency, first stage first;
// plain http to another machine on the second stage's address is a warning as on the first's, and a failing second
// stage is a warning that names it. The probes go to a fake fetch only.
test("doctor reports both stages of a rerank cascade", async (t: TestContext) => {
  const stage1 = "http://127.0.0.1:18189/v1/systemone";
  const env = (choiceUrl: string, local: boolean) => ({
    AGENT_WHISKER_RERANK_URL: `${stage1}#parallel`,
    AGENT_WHISKER_RERANK_MODEL: "d1-2b",
    AGENT_WHISKER_RERANK_THRESHOLD: "0.21",
    AGENT_WHISKER_RERANK_CHOICE_URL: choiceUrl,
    AGENT_WHISKER_RERANK_CHOICE_MODEL: "clef-flash-4bit",
    ...(local ? { AGENT_WHISKER_RERANK_LOCAL: "1" } : {}),
  });
  const fetch =
    (stage2Status: number) =>
    async (url: string): Promise<Response> =>
      url === stage1
        ? Response.json({ answers: { a: { noul: 0.9 } } })
        : stage2Status === 200
          ? Response.json({ answers: { best: { choice: "p0", probabilities: { p0: 0.9, none: 0.1 } } } })
          : new Response("{}", { status: stage2Status });
  const row = async (host: FakeHost) => {
    const doctor = await machineCli(host, ["doctor", "--json"]);
    const checks = JSON.parse(doctor.stdout).checks as { id: string; status: string; detail: string }[];
    return checks.find((check) => check.id === "rerank");
  };
  const machine = fakeMachine(t);
  const local = await row(machine.host({ env: env("http://127.0.0.1:18190/v1/systemone", true), fetch: fetch(200) }));
  assert.deepEqual([local?.status, local?.detail], ["ok", "d1-2b: 0 ms -> clef-flash-4bit: 0 ms"]);

  const lan = await row(machine.host({ env: env("http://clef.lan:18190/v1/systemone", false), fetch: fetch(200) }));
  assert.deepEqual(
    [lan?.status, lan?.detail],
    [
      "warn",
      "d1-2b: 0 ms -> clef-flash-4bit: 0 ms; the rerank address http://clef.lan:18190 is plain http to another machine, so queries, passages and any key travel unencrypted; an https or loopback address avoids that",
    ],
  );

  const failed = await row(machine.host({ env: env("http://127.0.0.1:18190/v1/systemone", true), fetch: fetch(503) }));
  assert.deepEqual([failed?.status, failed?.detail], ["warn", "the choice stage: the gateway answered HTTP 503"]);
});

// A chat endpoint's row names the model and the format, the probe's latency and, when the endpoint's prompt cache
// served some, the cached tokens; a model DeepSeek retired is a warning. The probe goes to a fake fetch only.
test("doctor reports a chat endpoint with its cached tokens and warns on a retired model", async (t: TestContext) => {
  const url = "https://chat.test/chat/completions";
  const answer = (cached: number) => async (_url: string, init: { body: string }) => {
    const user = (JSON.parse(init.body) as { messages: { content: string }[] }).messages[1]?.content ?? "";
    const tag = /^\[([0-9a-f]+)\]$/mu.exec(user)?.[1] ?? "";
    return Response.json({
      choices: [
        {
          finish_reason: "stop",
          message: { content: JSON.stringify({ best: tag, none: 0, scores: { [tag]: 95 } }) },
        },
      ],
      usage: { prompt_tokens: 1300, prompt_cache_hit_tokens: cached },
    });
  };
  const row = async (host: FakeHost) => {
    const doctor = await machineCli(host, ["doctor", "--json"]);
    const checks = JSON.parse(doctor.stdout).checks as { id: string; status: string; detail: string }[];
    return checks.find((check) => check.id === "rerank");
  };
  const machine = fakeMachine(t);
  const env = (model: string) => ({ AGENT_WHISKER_RERANK_URL: url, AGENT_WHISKER_RERANK_MODEL: model });
  const cached = await row(machine.host({ env: env("deepseek-flash"), fetch: answer(1280) }));
  assert.deepEqual([cached?.status, cached?.detail], ["ok", "deepseek-flash (chat): 0 ms, cached 1280 tokens"]);
  const cold = await row(machine.host({ env: env("deepseek-flash"), fetch: answer(0) }));
  assert.deepEqual([cold?.status, cold?.detail], ["ok", "deepseek-flash (chat): 0 ms"]);
  const retired = await row(machine.host({ env: env("deepseek-chat"), fetch: answer(0) }));
  assert.deepEqual(
    [retired?.status, retired?.detail],
    [
      "warn",
      "deepseek-chat (chat): 0 ms; deepseek-chat and deepseek-reasoner were retired; use deepseek-flash or deepseek-v4-pro",
    ],
  );
});
