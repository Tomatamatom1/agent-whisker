// Tests for the Windows launcher and the steps of `install` and `doctor` that work there: the three files of each
// launcher, their text, what is kept from an earlier one, what is refused, programs found by core's lookup on PATH and
// PATHEXT, and every step not built for Windows yet refusing by name. They run on every platform through the made-up
// Windows machine (fake-machine.ts's windowsHost); the last test starts the three forms on real Windows only.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, join, win32 } from "node:path";
import { type TestContext, test } from "node:test";
import { windowsLauncherState, wrapperContent } from "../../packages/cli/src/install/wrapper.ts";
import { readWrapper } from "../../packages/cli/src/launcher.ts";
import { tempRoot } from "./cli-helpers.ts";
import {
  assertKnownCommandsOnly,
  fakeMachine,
  guardRealEnvironment,
  installJson,
  MAIN_TS,
  MCP_STEPS,
  machineCli,
  REPO_DIR,
  statuses,
  treeState,
  windowsHost,
} from "./fake-machine.ts";

const LAUNCHER_FILES = [
  "agent-whisker",
  "agent-whisker.cmd",
  "agent-whisker.mjs",
  "taskstate",
  "taskstate.cmd",
  "taskstate.mjs",
];
/** The unit steps built for Windows (install-windows-units.test.ts tests them). */
const UNIT_STEPS = ["claude-plugin", "codex-plugin", "antigravity-plugin"];
const TASKSTATE_BIN = join(REPO_DIR, "packages", "claude-plugin", "bin", "taskstate");

/** The settings file as the design gives it (the test's own copy): settings, then the pinned node and the entry. */
function settingsText(node: string, entry: string, settings: string[] = []): string {
  return `${[
    "// agent-whisker launcher, written by agent-whisker install",
    'import { spawnSync } from "node:child_process";',
    'import { realpathSync } from "node:fs";',
    'import { resolve } from "node:path";',
    'import { fileURLToPath, pathToFileURL } from "node:url";',
    ...settings.map((line) => `process.env.${line};`),
    `const node = ${JSON.stringify(node)};`,
    `const entry = ${JSON.stringify(entry)};`,
    "const real = (path) => {",
    "  try {",
    "    return realpathSync.native(path).toLowerCase();",
    "  } catch {",
    "    return resolve(path).toLowerCase();",
    "  }",
    "};",
    "const again = process.env.AGENT_WHISKER_REEXEC !== undefined;",
    "delete process.env.AGENT_WHISKER_REEXEC;",
    "if (!again && real(process.execPath) !== real(node)) {",
    '  const env = { ...process.env, AGENT_WHISKER_REEXEC: "1" };',
    '  const run = spawnSync(node, [fileURLToPath(import.meta.url), ...process.argv.slice(2)], { stdio: "inherit", env });',
    "  if (run.error) throw run.error;",
    "  process.exit(run.status ?? 1);",
    "}",
    "await import(pathToFileURL(entry).href);",
  ].join("\n")}\n`;
}

/** The sh shim as the design gives it (the test's own copy). */
function shText(name: string, node: string): string {
  return [
    "#!/bin/sh",
    'basedir=$(dirname "$0")',
    'command -v cygpath >/dev/null 2>&1 && basedir=$(cygpath -w "$basedir")',
    `exec "${node.replaceAll("\\", "/")}" "$basedir/${name}.mjs" "$@"`,
    "",
  ].join("\n");
}

/** The `.cmd` shim for an ASCII node path: one line, CRLF. */
const cmdText = (name: string, node: string) => `@"${node}" "%~dp0${name}.mjs" %*\r\n`;

/** The `.cmd` shim for a node path that is not ASCII: the console in UTF-8 while the line runs, then back. */
const utf8CmdText = (name: string, node: string) =>
  `${[
    "@setlocal",
    '@for /f "tokens=2 delims=:." %%c in (\'chcp\') do @set "awcp=%%c"',
    "@chcp 65001 >nul",
    `@"${node}" "%~dp0${name}.mjs" %*`,
    '@set "awx=%ERRORLEVEL%"',
    "@chcp %awcp% >nul",
    "@exit /b %awx%",
  ].join("\r\n")}\r\n`;

const binOf = (home: string) => join(home, ".local", "bin");

test("on Windows install writes the launcher as three files and taskstate as three, and says how the folder gets on PATH", async (t: TestContext) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t);
  const host = windowsHost(machine);
  const bin = binOf(machine.homeDir);
  const keys = `AGENT_WHISKER_KEYSTORE ??= ${JSON.stringify(`file:${join(machine.homeDir, ".keys")}`)}`;

  const dry = await installJson(host, ["--dry-run"]);
  assert.equal(dry.code, 0);
  assert.equal(dry.byId.wrapper?.status, "pending");
  assert.deepEqual(treeState(machine.root).has(join(bin, "agent-whisker.mjs")), false, "a dry run writes nothing");

  const written = await installJson(host, ["--apply", "wrapper"]);
  assert.equal(written.code, 0);
  assert.equal(written.byId.wrapper?.status, "applied");
  assert.deepEqual(readdirSync(bin).sort(), LAUNCHER_FILES, "six files and no temporary file");
  assert.equal(readFileSync(join(bin, "agent-whisker.mjs"), "utf8"), settingsText(host.execPath, MAIN_TS, [keys]));
  assert.equal(readFileSync(join(bin, "agent-whisker.cmd"), "utf8"), cmdText("agent-whisker", host.execPath));
  assert.equal(readFileSync(join(bin, "agent-whisker"), "utf8"), shText("agent-whisker", host.execPath));
  assert.equal(readFileSync(join(bin, "taskstate.mjs"), "utf8"), settingsText(host.execPath, TASKSTATE_BIN));
  assert.equal(readFileSync(join(bin, "taskstate.cmd"), "utf8"), cmdText("taskstate", host.execPath));
  assert.equal(readFileSync(join(bin, "taskstate"), "utf8"), shText("taskstate", host.execPath));
  const facts = readWrapper(join(bin, "agent-whisker.mjs"));
  assert.equal(facts?.node, host.execPath);
  assert.equal(facts?.main, MAIN_TS);
  assert.deepEqual(facts?.carried, ["AGENT_WHISKER_KEYSTORE"]);

  // The folder is not on this process's PATH: the step says how a person puts it on their own, and nothing changed it.
  const sentence = written.byId.wrapper?.detail ?? "";
  assert.match(sentence, /is not on this process's PATH/);
  assert.match(sentence, /\[Environment\]::SetEnvironmentVariable\('Path', .*GetEnvironmentVariable\('Path', 'User'\)/);
  assert.match(sentence, /install never changes PATH/);
  assert.deepEqual(machine.mutations, []);
  assertKnownCommandsOnly(machine);

  // Done once, done: a second run writes nothing.
  const before = treeState(machine.root);
  const again = await installJson(host, ["--apply", "wrapper"]);
  assert.equal(again.byId.wrapper?.status, "ok");
  assert.deepEqual(treeState(machine.root), before);
});

test("a node path that is not ASCII gets the UTF-8 form of the .cmd, and a backslash path a forward-slash shell script", async (t: TestContext) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t);
  const node = "C:\\Program Files\\nodejs 节点\\node.exe";
  const host = windowsHost(machine, { execPath: node });
  const written = await installJson(host, ["--apply", "wrapper"]);
  assert.equal(written.byId.wrapper?.status, "applied", `${written.byId.wrapper?.detail}`);
  const bin = binOf(machine.homeDir);
  assert.equal(readFileSync(join(bin, "agent-whisker.cmd"), "utf8"), utf8CmdText("agent-whisker", node));
  assert.equal(readFileSync(join(bin, "taskstate.cmd"), "utf8"), utf8CmdText("taskstate", node));
  assert.equal(readFileSync(join(bin, "agent-whisker"), "utf8"), shText("agent-whisker", node));
  assert.match(readFileSync(join(bin, "agent-whisker"), "utf8"), /exec "C:\/Program Files\/nodejs 节点\/node\.exe" /);
  assert.equal(readWrapper(join(bin, "agent-whisker.mjs"))?.node, node, "the settings file keeps the path exactly");
});

test("a node path the .cmd or the shell script cannot quote is refused and nothing is written", async (t: TestContext) => {
  guardRealEnvironment(t);
  for (const bad of ["C:\\100%\\node.exe", 'C:\\a"b\\node.exe', "C:\\$HOME\\node.exe", "C:\\a`b\\node.exe"]) {
    const machine = fakeMachine(t);
    const host = windowsHost(machine, { execPath: bad });
    const refused = await installJson(host, ["--apply", "wrapper"]);
    assert.equal(refused.code, 1, bad);
    assert.equal(refused.byId.wrapper?.status, "failed");
    assert.match(refused.byId.wrapper?.detail ?? "", /refused: the node path .* cannot quote/, bad);
    assert.equal(treeState(machine.root).has(binOf(machine.homeDir)), false, `${bad}: no folder, no file`);
  }
  // The data directory and the checkout are JSON strings in the settings file: any characters do.
  const machine = fakeMachine(t);
  const home = join(machine.root, 'data "dir" $x');
  const host = windowsHost(machine, { env: { AGENT_WHISKER_HOME: home } });
  const written = await installJson(host, ["--apply", "wrapper"]);
  assert.equal(written.byId.wrapper?.status, "applied", `${written.byId.wrapper?.detail}`);
  assert.equal(readWrapper(join(binOf(machine.homeDir), "agent-whisker.mjs"))?.home, home);
});

test("an earlier Windows launcher is recognised as install's own and its values kept; another file is never written over", async (t: TestContext) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t);
  const bin = binOf(machine.homeDir);
  const mjs = join(bin, "agent-whisker.mjs");
  const first = windowsHost(machine, {
    env: { AGENT_WHISKER_RERANK: "off", AGENT_WHISKER_RERANK_URL: "https://rerank.example/v1" },
  });
  await installJson(first, ["--apply", "wrapper"]);

  // Another Node, and none of the settings in the environment: the three files are written again, the values stay.
  const other = windowsHost(machine, { execPath: join(machine.sys, "winbin", "other", "node.exe") });
  const plan = await installJson(other, ["--dry-run"]);
  assert.equal(plan.byId.wrapper?.status, "pending");
  assert.match(
    plan.byId.wrapper?.detail ?? "",
    /keeps AGENT_WHISKER_RERANK and AGENT_WHISKER_RERANK_URL from the launcher/,
  );
  const rewritten = await installJson(other, ["--apply", "wrapper"]);
  assert.equal(rewritten.byId.wrapper?.status, "applied");
  assert.deepEqual(readWrapper(mjs)?.values, {
    AGENT_WHISKER_RERANK: "off",
    AGENT_WHISKER_RERANK_URL: "https://rerank.example/v1",
    AGENT_WHISKER_KEYSTORE: `file:${join(machine.homeDir, ".keys")}`,
  });
  assert.equal(readWrapper(mjs)?.node, other.execPath);
  assert.equal(readFileSync(join(bin, "agent-whisker.cmd"), "utf8"), cmdText("agent-whisker", other.execPath));

  // A shim install did not write: refused by name, none of the three files is touched.
  writeFileSync(join(bin, "agent-whisker.cmd"), "@echo mine\r\n");
  const stamp = treeState(machine.root);
  const refused = await installJson(first, ["--apply", "wrapper"]);
  assert.equal(refused.code, 1);
  assert.equal(refused.byId.wrapper?.status, "failed");
  assert.match(
    refused.byId.wrapper?.detail ?? "",
    /agent-whisker\.cmd was not written by install, so install does not write over it/,
  );
  assert.deepEqual(treeState(machine.root), stamp);
  assert.equal(windowsLauncherState(mjs, readFileSync(mjs, "utf8"), other.execPath).ok, false);
});

test("on Windows programs are found by PATH and PATHEXT, install works for node, frameworks, sessions, wrapper, init, the MCP steps and service, and every other step refuses", async (t: TestContext) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t);
  const host = windowsHost(machine);
  const bin = join(machine.sys, "winbin");

  const dry = await installJson(host, ["--dry-run"]);
  assert.equal(dry.code, 0);
  assert.equal(dry.byId.node?.status, "ok");
  assert.match(dry.byId.node?.detail ?? "", /^this process's PATH runs node 26\.13\.1/);
  const frameworks = dry.byId.frameworks?.detail ?? "";
  assert.equal(dry.byId.frameworks?.status, "ok");
  assert.ok(frameworks.includes(`claude ${win32.join(bin, "claude.exe")}`), frameworks);
  assert.ok(frameworks.includes(`codex ${win32.join(bin, "codex.cmd")}`), frameworks);
  assert.ok(frameworks.includes("dsh not installed"), frameworks);
  assert.equal(dry.byId.wrapper?.status, "pending");
  const built = [
    "node",
    "frameworks",
    "sessions",
    "wrapper",
    "init",
    ...MCP_STEPS,
    "mcp-dsh",
    ...UNIT_STEPS,
    "service",
  ];
  const unbuilt = dry.steps.filter((step) => !built.includes(step.id));
  assert.equal(unbuilt.length, 11, "the steps still not on Windows");
  for (const step of unbuilt) {
    assert.ok(["pending", "manual"].includes(step.status), step.id);
    assert.ok(step.detail.includes(`the ${step.id} step is not on Windows yet`), `${step.id}: ${step.detail}`);
    assert.deepEqual(step.commands, [], step.id);
  }

  // The two that work: the launcher and the data directory.
  const applied = await installJson(host, ["--apply", "wrapper,init"]);
  assert.equal(applied.code, 0, JSON.stringify(applied.steps.filter((step) => step.status === "failed")));
  assert.deepEqual([applied.byId.wrapper?.status, applied.byId.init?.status], ["applied", "applied"]);

  // Naming a step that is not built: it fails with the sentence, and changes nothing.
  const before = treeState(machine.root);
  for (const id of ["pi-package", "herdr-mod"]) {
    const named = await installJson(host, ["--apply", id]);
    assert.equal(named.code, 1, id);
    assert.equal(named.byId[id]?.status, "failed", id);
    assert.match(named.byId[id]?.detail ?? "", new RegExp(`the ${id} step is not on Windows yet`));
  }
  assert.deepEqual(treeState(machine.root), before);
  assert.deepEqual(machine.mutations, []);
  assertKnownCommandsOnly(machine);
  assert.deepEqual(statuses(applied.steps).wrapper, "applied");
});

test("on Windows --apply all leaves out the steps that are not there yet, so they do not fail the run", async (t: TestContext) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t);
  const host = windowsHost(machine);
  const applied = await installJson(host, ["--apply", "all"]);
  const gated = applied.steps.filter((step) => step.detail.includes("is not on Windows yet"));
  assert.equal(gated.length, 11, "the steps still not on Windows");
  for (const step of gated) assert.ok(["pending", "manual"].includes(step.status), `${step.id}: ${step.status}`);
  assert.deepEqual(
    applied.steps.filter((step) => step.status === "failed" || step.status === "blocked").map((step) => step.id),
    [],
  );
  assert.equal(applied.code, 0);
  // Named by its own id, a step that is not there still refuses.
  const named = await installJson(host, ["--apply", "all,pi-package"]);
  assert.equal(named.byId["pi-package"]?.status, "failed");
  assert.equal(named.code, 1);
});

test("on Windows an unsupported Node cannot pass the dry run, even with pi and Claude off", async (t) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t);
  for (const agents of ["all", "codex"]) {
    const host = windowsHost(machine, { nodeVersion: "24.19.0", env: { AGENT_WHISKER_AGENTS: agents } });
    machine.state.nodes.set(win32.join(machine.sys, "winbin", "node.exe"), "24.19.0");
    const { byId } = await installJson(host, []);
    assert.equal(byId.node?.status, "manual");
    assert.match(byId.node?.detail ?? "", /requires Node/);
    assert.match(byId.wrapper?.detail ?? "", /24\.19\.0/);
  }
});

test("on Windows doctor's frameworks and wrapper rows use the lookup, say which PATH, and check the shims", async (t: TestContext) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t);
  const bin = binOf(machine.homeDir);
  const npm = join(machine.sys, "npm");
  mkdirSync(npm, { recursive: true });
  const row = async (host: ReturnType<typeof windowsHost>, id: string) => {
    const result = await machineCli(host, ["doctor", "--json"]);
    const checks = (JSON.parse(result.stdout) as { checks: { id: string; status: string; detail: string }[] }).checks;
    const found = checks.find((check) => check.id === id);
    assert.ok(found, id);
    return found;
  };
  const host = windowsHost(machine);

  const frameworks = await row(host, "frameworks");
  assert.equal(frameworks.status, "ok");
  assert.match(frameworks.detail, /claude 2\.1\.332 \(.*claude\.exe\)/);
  assert.match(frameworks.detail, /dsh not found on this process's PATH/);
  assert.equal((await row(host, "wrapper")).status, "warn", "no launcher yet");

  await installJson(host, ["--apply", "wrapper"]);
  const placed = windowsHost(machine, { env: { PATH: `${join(machine.sys, "winbin")};${bin}` } });
  const ok = await row(placed, "wrapper");
  assert.equal(ok.status, "ok", ok.detail);
  assert.match(ok.detail, /agent-whisker\.mjs calls node 26\.13\.1/);
  assert.doesNotMatch(
    (await installJson(placed, [])).byId.wrapper?.detail ?? "",
    /takes precedence|not on this process's PATH/,
  );

  // A shim gone, another one of ours of another text, and npm's own agent-whisker found first.
  rmSync(join(bin, "agent-whisker.cmd"));
  assert.match((await row(placed, "wrapper")).detail, /the \.cmd and shell script beside .* are missing or differ/);
  await installJson(host, ["--apply", "wrapper"]);
  writeFileSync(join(npm, "agent-whisker.cmd"), "@echo npm\r\n");
  const first = windowsHost(machine, { env: { PATH: `${npm};${join(machine.sys, "winbin")};${bin}` } });
  const found = await row(first, "wrapper");
  assert.equal(found.status, "warn");
  assert.match(found.detail, /this process's PATH finds agent-whisker at .*agent-whisker\.cmd before /);
  assert.match((await installJson(first, [])).byId.wrapper?.detail ?? "", /takes precedence/);

  // The rows not built yet say so.
  assert.equal((await row(host, "pi-package")).detail, "doctor does not check this integration on Windows yet");

  // winget's upgrade of Node removes the versioned folder of the node the launcher pins: doctor fails the row, names
  // that node and gives the fix.
  const mjs = join(bin, "agent-whisker.mjs");
  const pinned = win32.join("C:\\Program Files", "WinGet", "Packages", "node-v24.19.0-win-x64", "node.exe");
  writeFileSync(
    mjs,
    readFileSync(mjs, "utf8").replace(/^const node = .*$/m, `const node = ${JSON.stringify(pinned)};`),
  );
  const gone = await row(placed, "wrapper");
  assert.equal(gone.status, "fail", gone.detail);
  assert.ok(gone.detail.includes(`${mjs} calls ${pinned}, which does not exist`), gone.detail);
  assert.match(gone.detail, /run agent-whisker install --apply wrapper with node .* on PATH/);
  assert.match(gone.detail, /node ".*main\.ts" install --apply wrapper/);
  await installJson(host, ["--apply", "wrapper"]);
  assert.equal((await row(placed, "wrapper")).status, "ok", "install writes the launcher again for this node");
});

/** A made-up entry that reports its process id, the guard variable it sees and the one a child of it sees. */
const PROBE_ENTRY = [
  'import { spawnSync } from "node:child_process";',
  'const child = spawnSync(process.execPath, ["-p", "process.env.AGENT_WHISKER_REEXEC ?? \'unset\'"], { encoding: "utf8" });',
  "console.log(JSON.stringify({ pid: process.pid, exec: process.execPath, guard: process.env.AGENT_WHISKER_REEXEC ?? null, child: child.stdout.trim() }));",
].join("\n");

/** The settings file for node with the made-up entry written beside it; returns its path. */
function probeFile(host: ReturnType<typeof windowsHost>, dir: string): string {
  const entry = join(dir, "probe-entry.mjs");
  writeFileSync(entry, PROBE_ENTRY);
  const text = wrapperContent(host, join(dir, "data"));
  const file = join(dir, "probe.mjs");
  writeFileSync(file, text.replace(/^const entry = .*$/m, `const entry = ${JSON.stringify(entry)};`));
  return file;
}

// The settings file starts under the pinned node once (found by real path, so a link to it is the same node), and
// the guard it sets for that one re-run reaches neither the entry nor what the entry starts.
test("the settings file re-runs under the pinned node only when it is another one, and leaves no guard behind", {
  skip: process.platform === "win32" && "the made-up nodes are links and a shell script",
}, (t: TestContext) => {
  const root = tempRoot(t);
  const link = join(root, "node-link");
  symlinkSync(process.execPath, link);
  const script = join(root, "node-script");
  writeFileSync(script, `#!/bin/sh\nexec "${process.execPath}" "$@"\n`);
  chmodSync(script, 0o755);
  const start = (pinned: string) => {
    const host = windowsHost(fakeMachine(t), { execPath: pinned });
    const dir = join(root, `run-${basename(pinned)}`);
    mkdirSync(dir);
    const run = spawnSync(process.execPath, [probeFile(host, dir)], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    return { run, seen: JSON.parse(run.stdout) as { pid: number; guard: string | null; child: string } };
  };
  const linked = start(link);
  assert.equal(linked.seen.pid, linked.run.pid, "a link to this node is this node: no second process");
  const other = start(script);
  assert.notEqual(other.seen.pid, other.run.pid, "another node: the file runs again under the pinned one");
  for (const { seen } of [linked, other]) assert.deepEqual([seen.guard, seen.child], [null, "unset"]);
});

// What a made-up machine cannot show: the three forms really start, in a folder whose name has a space and
// non-ASCII letters, with a Node whose path is not ASCII, against a made-up home under os.tmpdir().
test("on real Windows the three launcher forms start the CLI", {
  skip: process.platform !== "win32" && "real Windows only",
}, async (t: TestContext) => {
  const root = tempRoot(t);
  const home = join(root, "home 家");
  const nodeDir = join(root, "节点 dir");
  mkdirSync(nodeDir, { recursive: true });
  const node = join(nodeDir, "node.exe");
  copyFileSync(process.execPath, node);
  const machine = fakeMachine(t);
  const host = windowsHost(machine, {
    homeDir: home,
    execPath: node,
    nodeVersion: process.versions.node,
    env: { AGENT_WHISKER_HOME: join(root, "store 仓库"), AGENT_WHISKER_RERANK: "off" },
  });
  mkdirSync(home, { recursive: true });
  const written = await installJson(host, ["--apply", "wrapper"]);
  assert.equal(written.byId.wrapper?.status, "applied", `${written.byId.wrapper?.detail}`);
  const bin = binOf(home);
  const env = { ...process.env, AGENT_WHISKER_HOME: join(root, "store 仓库"), AGENT_WHISKER_RERANK: "off" };
  const version = (run: ReturnType<typeof spawnSync>) => {
    assert.equal(run.status, 0, `${run.stderr}${run.error}`);
    assert.match(String(run.stdout), /agent-whisker/);
  };
  version(spawnSync(node, [join(bin, "agent-whisker.mjs"), "version"], { env, encoding: "utf8" }));
  // The same file started by another Node runs the pinned one.
  version(spawnSync(process.execPath, [join(bin, "agent-whisker.mjs"), "version"], { env, encoding: "utf8" }));
  version(
    spawnSync("cmd.exe", ["/d", "/s", "/c", `""${join(bin, "agent-whisker.cmd")}" version"`], {
      env,
      encoding: "utf8",
      windowsVerbatimArguments: true,
    }),
  );
  const bash = spawnSync("bash", ["-c", "echo ok"], { encoding: "utf8" });
  if (bash.status === 0)
    version(
      spawnSync("bash", [join(bin, "agent-whisker").replaceAll("\\", "/"), "version"], { env, encoding: "utf8" }),
    );
  assert.equal(readFileSync(join(bin, "agent-whisker.cmd"), "utf8").includes("chcp 65001"), true);
  // A second copy of Node starts the file: the entry runs under the pinned one, with no guard left for its children.
  const second = join(root, "second node", "node.exe");
  mkdirSync(join(root, "second node"));
  copyFileSync(process.execPath, second);
  const probe = probeFile(host, bin);
  const run = spawnSync(second, [probe], { encoding: "utf8" });
  assert.equal(run.status, 0, `${run.stderr}${run.error}`);
  const seen = JSON.parse(run.stdout) as { pid: number; exec: string; guard: string | null; child: string };
  assert.notEqual(seen.pid, run.pid);
  assert.equal(seen.exec.toLowerCase(), node.toLowerCase());
  assert.deepEqual([seen.guard, seen.child], [null, "unset"]);
});
