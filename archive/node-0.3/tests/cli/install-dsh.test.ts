import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";
import { type TestContext, test } from "node:test";
import { entryLine, homeLayerText, lookDsh, lookDshPlugin, pluginRowLine } from "../../packages/cli/src/install/dsh.ts";
import { openStore, sessionRoots } from "../../packages/core/src/index.ts";
import { events, writeSession } from "../core/dsh-fixtures.ts";
import {
  assertKnownCommandsOnly,
  type FakeMachine,
  fakeMachine,
  guardRealEnvironment,
  installJson,
  launcherOf,
  MADE_UP_MACOS,
  machineCli,
  onlyPrograms,
  taskstateOf,
} from "./fake-machine.ts";

const NAME = "DeepSeek Harness";
const STEP = "agent-whisker install --apply mcp-dsh";

/** The made-up dsh home of a machine (DSH_HOME unset: ~/.dsh) and its files. */
function dshFiles(machine: FakeMachine) {
  const home = join(machine.homeDir, ".dsh");
  return {
    home,
    root: join(home, "cordis.patch.yml"),
    profile: (name: string) => join(home, "profiles", name, "cordis.patch.yml"),
    configYaml: join(home, "config.yaml"),
  };
}

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

const PLUGIN_FILE = join(import.meta.dirname, "..", "..", "packages", "dsh-plugin", "index.js");
const ourBlock = (launcher: string) => homeLayerText([launcher, "mcp"]);
const ourLine = (launcher: string) => entryLine([launcher, "mcp"]);
const rowLine = (launcher: string, taskstate: string) => pluginRowLine({ file: PLUGIN_FILE, launcher, taskstate });
const ourLayer = (launcher: string, taskstate: string, file = PLUGIN_FILE) =>
  homeLayerText([launcher, "mcp"], { file, launcher, taskstate });

/** An entry as Magpie writes it into a dsh patch list (internal/library/dsh.go: marked, its own id, JSON values). */
function magpieBlock(command: string): string {
  return [
    "- insert: # magpie",
    "    - id: magpie-mcp-agent-whisker",
    '      name: "@deepseek-ai/dsh-mcp-client"',
    "      config:",
    '        serverName: "agent-whisker"',
    '        transport: "stdio"',
    `        command: ${JSON.stringify(command)}`,
    '        args: ["mcp"]',
    "",
  ].join("\n");
}

/** A machine with dsh (and the programs named), its host, its launcher and its dsh files. */
function dshMachine(t: TestContext, ...others: ("magpie" | "codex")[]) {
  guardRealEnvironment(t);
  const machine = fakeMachine(t, onlyPrograms("dsh", ...others));
  return { machine, host: machine.host(), launcher: launcherOf(machine.homeDir), files: dshFiles(machine) };
}

/** doctor's dsh row and its sessions row, from --json. */
async function doctorRows(host: ReturnType<FakeMachine["host"]>) {
  const result = await machineCli(host, ["doctor", "--json"]);
  const checks = (JSON.parse(result.stdout) as { checks: { id: string; status: string; detail: string }[] }).checks;
  const row = (id: string) => checks.find((check) => check.id === id) ?? { id, status: "missing", detail: "" };
  return {
    dsh: row("mcp-dsh"),
    sessions: row("sessions"),
    frameworks: row("frameworks"),
    plugin: row("dsh-plugin"),
    rules: row("rules"),
  };
}

async function step(host: ReturnType<FakeMachine["host"]>, args = ["--dry-run"], id = "mcp-dsh") {
  const row = (await installJson(host, args)).byId[id];
  assert.ok(row, id);
  return row;
}

test("a fresh home layer is written once and serves every profile", { skip: MADE_UP_MACOS }, async (t) => {
  const { machine, host, launcher, files } = dshMachine(t);
  const dry = await step(host);
  assert.equal(dry.status, "pending");
  assert.ok(dry.detail.includes(`would write ${files.root}`) && dry.detail.endsWith(STEP));
  assert.deepEqual(dry.commands, []);
  assert.ok(!existsSync(files.home));
  const { byId } = await installJson(host, ["--apply", "all"]);
  for (const id of ["mcp-dsh", "dsh-plugin"]) assert.equal(byId[id]?.status, "applied");
  assert.equal(readFileSync(files.root, "utf8"), ourLayer(launcher, taskstateOf(machine.homeDir)));
  assert.equal((await step(host, ["--apply", "all"])).status, "ok");
  const { dsh, frameworks } = await doctorRows(host);
  assert.equal(dsh.status, "ok");
  assert.ok(
    dsh.detail.includes(`${launcher} mcp on node 26.13.1`) &&
      dsh.detail.endsWith(`from ${files.root}, for every profile`),
  );
  assert.match(frameworks.detail, /dsh 0\.2\.2-rc\.5 \(/);
  assert.ok(!machine.mutations.some((line) => line.startsWith("dsh ")));
  assertKnownCommandsOnly(machine);
});

// A write cut off midway leaves no home layer, so the next run writes it whole rather than refusing a partial file as
// one install did not write. The cut is a file size limit of 0 for the writing process: its first write of a byte
// fails (EFBIG), after the file was opened.
test("an interrupted write of the home layer leaves no partial file", { skip: MADE_UP_MACOS }, async (t) => {
  const { host, launcher, files } = dshMachine(t);
  const dsh = new URL("../../packages/cli/src/install/dsh.ts", import.meta.url).href;
  const script = `const { writeHomeLayer } = await import(process.env.DSH_TS); writeHomeLayer(process.env.ROOT, [process.env.LAUNCHER, "mcp"], []);`;
  const cut = spawnSync(
    "/bin/sh",
    ["-c", 'ulimit -f 0; exec "$0" --input-type=module -e "$1"', process.execPath, script],
    {
      encoding: "utf8",
      env: { PATH: "/usr/bin:/bin", DSH_TS: dsh, ROOT: files.root, LAUNCHER: launcher, AGENT_WHISKER_RERANK: "off" },
      timeout: 30_000,
    },
  );
  assert.notEqual(cut.status, 0, "the write was cut off");
  assert.match(cut.stderr, /EFBIG/);
  assert.deepEqual(readdirSync(files.home), [], "neither the home layer nor a temporary file is left");
  const applied = await installJson(host, ["--apply", "wrapper,init,mcp-dsh"]);
  assert.equal(applied.byId["mcp-dsh"]?.status, "applied", applied.byId["mcp-dsh"]?.detail ?? "");
  assert.equal(readFileSync(files.root, "utf8"), ourBlock(launcher));
  assert.deepEqual(readdirSync(files.home), ["cordis.patch.yml"], "no temporary file is left");
});

// The temporary file a cut-off write of the home layer leaves is told by its exact name and cleared by the step's next
// run, whether the cut came before the link (no home layer) or after it (the home layer whole, the temporary name a
// second link to it): the name the shared writer gives, `.cordis.patch.yml.agent-whisker-<12 hex>.tmp`, and the one
// versions before it gave, `cordis.patch.yml.agent-whisker-<12 hex>.tmp`. A name that merely looks like it stays.
for (const name of [
  ".cordis.patch.yml.agent-whisker-0123456789ab.tmp",
  "cordis.patch.yml.agent-whisker-0123456789ab.tmp",
]) {
  test(`the step clears the temporary file a cut-off write of the home layer left: ${name}`, {
    skip: MADE_UP_MACOS,
  }, async (t) => {
    const { host, launcher, files } = dshMachine(t);
    assert.equal((await installJson(host, ["--apply", "wrapper,init"])).code, 0);
    const temp = join(files.home, name);
    const mine = join(files.home, "cordis.patch.yml.mine.tmp");
    write(temp, ourBlock(launcher).slice(0, 40));
    write(mine, "Mine.\n");
    const held = `${files.home} holds ${name}, the temporary file of an interrupted write; install removes it`;
    const before = await installJson(host, ["--dry-run"]);
    assert.equal(before.byId["mcp-dsh"]?.status, "pending");
    assert.equal(
      before.byId["mcp-dsh"]?.detail,
      `${NAME} has no agent-whisker entry in a file it reads; would write ${files.root} with agent-whisker's entry; ${held}; to do it: ${STEP}`,
    );
    assert.equal((await installJson(host, ["--apply", "mcp-dsh"])).byId["mcp-dsh"]?.status, "applied");
    assert.deepEqual(readdirSync(files.home).sort(), ["cordis.patch.yml", "cordis.patch.yml.mine.tmp"]);
    assert.equal(readFileSync(files.root, "utf8"), ourBlock(launcher));

    // Cut after the link: the home layer is whole, and the temporary name is left beside it.
    write(temp, ourBlock(launcher));
    const after = await installJson(host, ["--dry-run"]);
    assert.equal(after.byId["mcp-dsh"]?.status, "pending");
    assert.equal(
      after.byId["mcp-dsh"]?.detail,
      `${NAME} runs ${launcher} mcp as agent-whisker, from ${files.root}, for every profile; ${held}; to do it: ${STEP}`,
    );
    const cleared = await installJson(host, ["--apply", "mcp-dsh"]);
    assert.equal(cleared.byId["mcp-dsh"]?.status, "applied", cleared.byId["mcp-dsh"]?.detail ?? "");
    assert.deepEqual(readdirSync(files.home).sort(), ["cordis.patch.yml", "cordis.patch.yml.mine.tmp"]);
    assert.equal(readFileSync(files.root, "utf8"), ourBlock(launcher));
    assert.equal((await installJson(host, ["--dry-run"])).byId["mcp-dsh"]?.status, "ok");

    // Left beside the home layer, the temporary file goes with it when the entry is removed.
    write(temp, ourBlock(launcher));
    const removed = await installJson(host, ["--remove", "mcp-dsh"]);
    assert.equal(removed.byId["mcp-dsh"]?.status, "applied", removed.byId["mcp-dsh"]?.detail ?? "");
    assert.deepEqual(readdirSync(files.home).sort(), ["cordis.patch.yml.mine.tmp"]);
  });
}

test("Magpie's legacy config is reported but never activates or changes the DSH registration", {
  skip: MADE_UP_MACOS,
}, async (t) => {
  const { machine, host, launcher, files } = dshMachine(t, "magpie");
  machine.state.magpie = { command: launcher, args: ["mcp"], agents: ["claude", "dsh"], local: true, hub: "direct" };
  write(files.configYaml, magpieBlock(launcher));
  write(files.profile("web"), "- id: agent-default-model\n  config: {model: made-up}\n");
  const note = `Magpie lists dsh, but no file dsh reads holds an agent-whisker entry; an agent-whisker entry marked as Magpie's is in ${files.configYaml}, a file this dsh does not read`;
  const plan = await step(host);
  const { dsh } = await doctorRows(host);
  assert.equal(plan.status, "pending");
  assert.equal(dsh.status, "warn");
  for (const row of [plan, dsh]) assert.ok(row.detail.includes(note) && row.detail.endsWith(STEP));
  await installJson(host, ["--apply", "all"]);
  assert.equal(readFileSync(files.root, "utf8"), ourLayer(launcher, taskstateOf(machine.homeDir)));
  assert.equal(readFileSync(files.configYaml, "utf8"), magpieBlock(launcher));
});

test("a user home layer offers a pasteable row, refuses apply and recognizes the hand edit", {
  skip: MADE_UP_MACOS,
}, async (t) => {
  const { host, launcher, files } = dshMachine(t);
  const own = "# my own settings\n- id: agent-default-model\n  config: {model: made-up}\n";
  write(files.root, own);
  const plan = await step(host);
  const { dsh } = await doctorRows(host);
  assert.equal(plan.status, "pending");
  assert.equal(dsh.status, "warn");
  for (const row of [plan, dsh]) assert.ok(row.detail.includes(files.root) && row.detail.endsWith(ourLine(launcher)));
  assert.equal((await step(host, ["--apply", "all"])).status, "failed");
  assert.equal(readFileSync(files.root, "utf8"), own);
  write(files.root, `${own}${ourLine(launcher)}\n`);
  const after = await step(host);
  assert.equal(after.status, "ok");
  assert.ok(after.detail.endsWith(`from ${files.root}, for every profile`));
});

test("profile layers only register their own profile; node_modules is not a profile", {
  skip: MADE_UP_MACOS,
}, async (t) => {
  const { host, launcher, files } = dshMachine(t);
  const other = "- id: agent-default-model\n  config: {model: made-up}\n";
  write(files.profile("web"), magpieBlock(launcher));
  write(files.profile("desktop"), other + magpieBlock(launcher));
  mkdirSync(dirname(files.profile("node_modules")), { recursive: true });
  const all = await step(host);
  assert.equal(all.status, "ok");
  assert.match(all.detail, /profiles desktop, web .*a profile made later gets none/);
  for (const missing of ["headless", "sdk"]) {
    if (missing === "headless") write(files.profile(missing), other);
    else mkdirSync(dirname(files.profile(missing)), { recursive: true });
    const plan = await step(host);
    assert.equal(plan.status, "pending");
    assert.ok(plan.detail.includes(`not ${missing}; install does not write ${files.root}`));
    assert.ok(plan.detail.includes(`add the entry to ${files.profile(missing)}`));
    assert.equal((await doctorRows(host)).dsh.status, "warn");
    assert.ok(!existsSync(files.root));
    write(files.profile(missing), magpieBlock(launcher));
  }
});

test("duplicate entries name every affected profile and only suggest deleting an unmodified MCP-only layer", async (t) => {
  const { host, launcher, files } = dshMachine(t);
  write(files.root, ourBlock(launcher));
  write(files.profile("web"), magpieBlock(launcher));
  const plan = await step(host);
  const { dsh } = await doctorRows(host);
  assert.equal(plan.status, "pending");
  assert.equal(dsh.status, "warn");
  assert.equal(plan.detail, dsh.detail);
  assert.ok(plan.detail.includes(`profile web, in ${files.profile("web")} (Magpie's) and ${files.root}`));
  assert.ok(plan.detail.includes("dsh starts one and refuses the other"));
  assert.ok(plan.detail.includes(`delete ${files.root}, which agent-whisker install wrote`));
  for (const text of [`${ourBlock(launcher)}# keep my notes\n`, ourLayer(launcher, "/bin/taskstate")]) {
    write(files.root, text);
    const advice = (await doctorRows(host)).dsh.detail;
    assert.ok(advice.includes(`remove the agent-whisker entry from ${files.root}`));
    assert.ok(!advice.includes(`delete ${files.root}`));
  }
  write(files.root, ourBlock(launcher));
  write(files.profile("headless"), magpieBlock(launcher));
  assert.ok(
    (await step(host)).detail.includes(
      `profiles headless, web, in ${files.profile("headless")} (Magpie's), ${files.profile("web")} (Magpie's)`,
    ),
  );
  rmSync(join(files.home, "profiles"), { recursive: true });
  for (const [file, scope] of [
    [files.root, "every profile"],
    [files.profile("web"), "profile web"],
  ] as const) {
    write(file, `${magpieBlock(launcher)}${ourLine(launcher)}\n`);
    const { detail } = await step(host);
    assert.ok(detail.includes(`two agent-whisker entries for ${scope}`));
    assert.ok(detail.endsWith(`remove all but one agent-whisker entry from ${file}`));
    rmSync(file);
  }
});

test("an entry that runs another command is not replaced, and a disabled one is left disabled", {
  skip: MADE_UP_MACOS,
}, async (t) => {
  const { host, launcher, files } = dshMachine(t);
  write(files.root, ourBlock(launcher).replace(JSON.stringify(launcher), '"/usr/local/bin/other"'));
  const other = await installJson(host, ["--dry-run"]);
  assert.equal(other.byId["mcp-dsh"]?.status, "pending");
  assert.equal(
    other.byId["mcp-dsh"]?.detail,
    `${NAME} runs /usr/local/bin/other mcp as agent-whisker, from ${files.root}, not ${launcher} mcp; install does not replace or remove an entry: remove the agent-whisker entry from ${files.root}, then ${STEP}`,
  );
  const doctorOther = await doctorRows(host);
  assert.equal(doctorOther.dsh.status, "warn");
  assert.equal(
    doctorOther.dsh.detail,
    `${NAME} runs /usr/local/bin/other mcp as agent-whisker, from ${files.root}; install would write ${launcher} mcp; for that, remove the agent-whisker entry from ${files.root}, then ${STEP}`,
  );
  write(files.root, ourBlock(launcher).replace("      config:", "      disabled: true\n      config:"));
  const disabled = await installJson(host, ["--dry-run"]);
  assert.equal(disabled.byId["mcp-dsh"]?.status, "ok");
  assert.equal(
    disabled.byId["mcp-dsh"]?.detail,
    `${NAME} runs ${launcher} mcp as agent-whisker, from ${files.root}, for every profile, but has it disabled in ${files.root}`,
  );
  assert.equal((await doctorRows(host)).dsh.status, "warn");
});

test("JSON, flow YAML and CRLF identify entries without claiming ownership", (t) => {
  const { files, host } = dshMachine(t);
  const config = { serverName: "agent-whisker", transport: "stdio", command: "my # launcher", args: ["a,b", "mcp"] };
  const json = JSON.stringify([{ insert: [{ name: "@deepseek-ai/dsh-mcp-client", config }] }]);
  const flow =
    "- insert: # magpie\r\n    - {name: '@deepseek-ai/dsh-mcp-client', config: {serverName: agent-whisker, transport: stdio, command: 'my # launcher', args: ['a,b', mcp]}}";
  for (const [text, line, magpie] of [
    [json, 1, false],
    [flow, 2, true],
  ] as const) {
    write(files.root, text);
    const look = lookDsh(host);
    assert.equal(look.kind, "read");
    assert.equal(look.own, null);
    assert.deepEqual(look.rootEntries, [
      { file: files.root, line, entry: { command: config.command, args: config.args }, disabled: false, magpie },
    ]);
  }
  write(files.root, ourBlock("other").replaceAll("\n", "\r\n"));
  const crlf = lookDshPlugin(host);
  assert.equal(crlf.kind, "read");
  assert.equal(crlf.own, null);
});

test("unsafe patch values refuse the shared lookup at their source line without exposing other values", (t) => {
  const { files, host, launcher } = dshMachine(t);
  const profile = files.profile("nested");
  const block = ourBlock(launcher);
  for (const [text, line] of [
    [block.replace("args: [mcp]", "args: [!!js SECRET]"), 9],
    [block.replace("args: [mcp]", "args: [42]"), 9],
    [block.replace("transport: stdio", "transport: stdio\n        transport: SECRET"), 8],
    [
      block
        .replace("serverName: agent-whisker", "serverName: &server agent-whisker")
        .replace("args: [mcp]", "args: [*server]"),
      9,
    ],
    [block.replace("config:", "config:\n        <<: { serverName: SECRET }"), 6],
    [block.replace("transport: stdio", "transport: stdio\n        <<: { other: SECRET }"), 8],
    [block.replace("@deepseek-ai/dsh-mcp-client", "other-plugin"), 4],
    [block.replace("config:", 'disabled: "false"\n      config:'), 5],
    [rowLine(launcher, "test").replace('taskstate: "test"', "taskstate: !!js SECRET"), 1],
  ] as const) {
    write(profile, text);
    const look = lookDshPlugin(host);
    assert.equal(look.kind, "unknown");
    assert.match(look.why, new RegExp(`line ${line}\\b`));
    assert.ok(look.why.includes(profile) && !look.why.includes("SECRET"));
    assert.equal(existsSync(files.root), false);
  }
});

test("disabled patches take effect in order; doctor sees a disabled later profile", async (t) => {
  const { files, launcher, host } = dshMachine(t);
  write(files.profile("first"), ourBlock(launcher));
  const file = files.profile("last");
  const patch = (id: string, disabled: boolean) => `- {id: ${id}, disabled: ${disabled}}\n`;
  const text = ourLayer(launcher, "taskstate") + patch("agent-whisker", true) + patch("agent-whisker-plugin", true);
  write(file, text);
  const { dsh } = await doctorRows(host);
  assert.equal(dsh.status, "warn");
  assert.ok(dsh.detail.includes(`disabled in ${file}`));
  write(file, text + patch("agent-whisker-plugin", false));
  const look = lookDshPlugin(host);
  assert.equal(look.kind, "read");
  assert.equal(look.rows[0]?.disabled, false);
  assert.equal(look.profiles[1]?.entries[0]?.disabled, true);
});

test("patch-file guards distinguish missing paths from non-files, oversized files and dangling links", (t) => {
  const { files, host } = dshMachine(t);
  write(files.home, "not a directory");
  assert.equal(lookDsh(host).kind, "read");
  rmSync(files.home);
  mkdirSync(files.root, { recursive: true });
  assert.deepEqual(lookDsh(host), { kind: "unknown", why: `${files.root} is not a file` });
  rmSync(files.root, { recursive: true });
  write(files.root, " ".repeat(4 * 1024 * 1024 + 1));
  assert.deepEqual(lookDsh(host), { kind: "unknown", why: `${files.root} is larger than 4 MiB` });
  rmSync(files.root);
  if (MADE_UP_MACOS) return;
  write(join(files.home, "ordinary-file"), "not a directory");
  for (const target of ["missing", "ordinary-file/child"]) {
    symlinkSync(join(files.home, target), files.root);
    assert.deepEqual(lookDshPlugin(host), {
      kind: "unknown",
      why: `${files.root} is a symbolic link with a missing target`,
    });
    assert.ok(lstatSync(files.root).isSymbolicLink());
    rmSync(files.root);
  }
});

test("what install cannot read it says it cannot tell, and no value but the entry's command reaches a message", async (t) => {
  const { machine, launcher, files } = dshMachine(t);
  const relative = machine.host({ env: { DSH_HOME: "rel/dsh" } });
  const rel = await installJson(relative, ["--dry-run"]);
  assert.equal(rel.byId["mcp-dsh"]?.status, "pending");
  assert.equal(
    rel.byId["mcp-dsh"]?.detail,
    'DSH_HOME is "rel/dsh", not an absolute path, so install cannot tell which files dsh reads; the check did not finish, so the action is not run',
  );
  const host = machine.host();
  write(
    files.root,
    ourBlock(launcher).replace(`command: ${JSON.stringify(launcher)}`, "command: !!js process.env.SECRET_CMD"),
  );
  const js = await installJson(host, ["--dry-run"]);
  assert.equal(
    js.byId["mcp-dsh"]?.detail,
    `${files.root} has an agent-whisker entry at line 8 that install cannot read: a value that is not plain text (such as !!js); the check did not finish, so the action is not run`,
  );
  write(files.root, "- id: mcp\n  config:\n    servers:\n      x:\n        serverName: agent-whisker\n");
  const outside = await installJson(host, ["--dry-run"]);
  assert.equal(
    outside.byId["mcp-dsh"]?.detail,
    `${files.root} has an agent-whisker entry at line 5 that install cannot read: it is not an item of a top-level insert; the check did not finish, so the action is not run`,
  );
  const secret = "made-up-secret-value-1234";
  write(
    files.root,
    `${ourBlock(launcher)}- insert:\n    - id: other\n      name: '@deepseek-ai/dsh-mcp-client'\n      config:\n        serverName: other\n        transport: stdio\n        command: other-server\n        env:\n          OTHER_TOKEN: ${secret}\n`,
  );
  const fine = await installJson(host, ["--dry-run"]);
  assert.equal(fine.byId["mcp-dsh"]?.status, "ok");
  const { dsh } = await doctorRows(host);
  for (const text of [JSON.stringify(fine.steps), dsh.detail]) {
    assert.ok(!text.includes(secret) && !text.includes("other-server"), "another entry's values are never printed");
  }
});

test("doctor's sessions row counts the dsh session directories the reader does not read, and names a SQLite store", async (t) => {
  const { host, files } = dshMachine(t);
  const sessions = join(files.home, "sessions");
  write(join(sessions, "--made-up--", "older", "session.v3.jsonl.zstd"), "");
  write(join(sessions, "--made-up--", "plain", "session.v4.jsonl"), "");
  write(join(sessions, ".segments", "sessions.sqlite"), "");
  const { sessions: row } = await doctorRows(host);
  assert.ok(
    row.detail.includes(
      `dsh ${sessions} found (not read: 1 session directory in an older format only, read once dsh converts it; 1 session directory with plain lines; a SQLite session store at ${join(sessions, ".segments", "sessions.sqlite")}, which this source does not read: sessions dsh keeps there are not collected)`,
    ),
    row.detail,
  );
});

// ---------------------------------------------------------------------------
// The plugin row (the dsh-plugin step and doctor's row)
// ---------------------------------------------------------------------------

const PLUGIN_STEP = "agent-whisker install --apply dsh-plugin";
const RESTART = "dsh loads the plugin when it next starts: restart it";

test("dsh-plugin: written with the entry where no home layer is, into install's own, kept, and taken out by --remove", {
  skip: MADE_UP_MACOS,
}, async (t) => {
  const { machine, host, launcher, files } = dshMachine(t);
  const taskstate = taskstateOf(machine.homeDir);
  const loads = `${NAME} loads the agent-whisker plugin ${PLUGIN_FILE}, running ${launcher} and ${taskstate}, from ${files.root}, for every profile`;
  assert.equal((await installJson(host, ["--apply", "wrapper,init"])).code, 0);
  const dry = await installJson(host, ["--dry-run"]);
  assert.equal(dry.byId["dsh-plugin"]?.status, "pending");
  assert.equal(
    dry.byId["dsh-plugin"]?.detail,
    `${files.root} does not exist; install writes it with agent-whisker's entry and the plugin row ${PLUGIN_FILE}, running ${launcher} and ${taskstate}; to do it: ${PLUGIN_STEP}`,
  );
  // Without the mcp-dsh step: the home layer is written whole, the entry beside the row.
  const applied = await installJson(host, ["--apply", "dsh-plugin"]);
  assert.equal(applied.byId["dsh-plugin"]?.status, "applied", applied.byId["dsh-plugin"]?.detail ?? "");
  assert.equal(applied.byId["dsh-plugin"]?.detail, `${loads}; ${RESTART}`);
  assert.equal(readFileSync(files.root, "utf8"), ourLayer(launcher, taskstate));
  const again = await installJson(host, ["--dry-run"]);
  assert.equal(again.byId["dsh-plugin"]?.status, "ok");
  assert.equal(again.byId["dsh-plugin"]?.detail, loads);
  assert.equal(again.byId["mcp-dsh"]?.status, "ok", "the entry beside the row serves dsh");
  // --remove takes the row out of install's own file and keeps the entry; the step then writes it back in.
  const wouldRemove = await installJson(host, ["--remove", "dsh-plugin", "--dry-run"]);
  assert.equal(wouldRemove.byId["dsh-plugin"]?.status, "pending");
  assert.equal(readFileSync(files.root, "utf8"), ourLayer(launcher, taskstate), "a dry run writes nothing");
  const removed = await installJson(host, ["--remove", "dsh-plugin"]);
  assert.equal(removed.byId["dsh-plugin"]?.status, "applied");
  assert.equal(
    removed.byId["dsh-plugin"]?.detail,
    `removed the plugin row from ${files.root}; dsh stops loading the plugin when it next starts: restart it`,
  );
  assert.equal(readFileSync(files.root, "utf8"), ourBlock(launcher));
  const nothing = await installJson(host, ["--remove", "dsh-plugin"]);
  assert.deepEqual(
    [nothing.byId["dsh-plugin"]?.status, nothing.byId["dsh-plugin"]?.detail],
    ["ok", "no agent-whisker plugin row in a file dsh reads"],
  );
  const back = await installJson(host, ["--dry-run"]);
  assert.equal(
    back.byId["dsh-plugin"]?.detail,
    `${files.root}, which agent-whisker install wrote, has no plugin row; install writes the row ${PLUGIN_FILE}, running ${launcher} and ${taskstate} into it, keeping the server's entry; to do it: ${PLUGIN_STEP}`,
  );
  assert.equal((await installJson(host, ["--apply", "dsh-plugin"])).byId["dsh-plugin"]?.status, "applied");
  assert.equal(readFileSync(files.root, "utf8"), ourLayer(launcher, taskstate));
  assert.deepEqual(readdirSync(files.home).sort(), ["cordis.patch.yml"], "no temporary file is left");
  assertKnownCommandsOnly(machine);
});

test("dsh-plugin: install's own text for another checkout is written over, its entry kept; a row switched off stays off", {
  skip: MADE_UP_MACOS,
}, async (t) => {
  const { host, launcher, files, machine } = dshMachine(t);
  const taskstate = taskstateOf(machine.homeDir);
  assert.equal((await installJson(host, ["--apply", "wrapper,init"])).code, 0);
  const old = ourLayer(
    "/old/bin/agent-whisker",
    "/old/bin/taskstate",
    "/old/agent-whisker/packages/dsh-plugin/index.js",
  );
  write(files.root, old);
  const applied = await installJson(host, ["--apply", "dsh-plugin"]);
  assert.equal(applied.byId["dsh-plugin"]?.status, "applied", applied.byId["dsh-plugin"]?.detail ?? "");
  assert.equal(
    readFileSync(files.root, "utf8"),
    ourLayer(launcher, taskstate).replace(`command: ${JSON.stringify(launcher)}`, 'command: "/old/bin/agent-whisker"'),
    "the row is this machine's; the entry is the mcp-dsh step's, so its command is kept",
  );
  // A row switched off by a later patch in the same file: left so, and no unit for the rules steps.
  write(files.root, `${ourLayer(launcher, taskstate)}- id: agent-whisker-plugin\n  disabled: true\n`);
  const off = await installJson(host, ["--dry-run"]);
  assert.equal(off.byId["dsh-plugin"]?.status, "ok");
  assert.match(
    off.byId["dsh-plugin"]?.detail ?? "",
    /, but has it disabled in .+: a person switched it off, so install leaves it$/,
  );
  assert.match(
    off.byId["rules-dsh"]?.detail ?? "",
    /the block is offered because DeepSeek Harness has no agent-whisker plugin on/,
  );
  const { plugin } = await doctorRows(host);
  assert.equal(plugin.status, "warn");
  assert.match(plugin.detail, new RegExp(`; it is disabled in ${files.root.replaceAll("/", "\\/")}`));
});

test("dsh-plugin: a person's home layer is never edited; the row as a line to add or to replace, and taken once there", {
  skip: MADE_UP_MACOS,
}, async (t) => {
  const { host, launcher, files, machine } = dshMachine(t);
  const taskstate = taskstateOf(machine.homeDir);
  assert.equal((await installJson(host, ["--apply", "wrapper,init"])).code, 0);
  const mine = `${ourLine(launcher)}\n- insert:\n    - id: other\n      name: '@made-up/other'\n`;
  write(files.root, mine);
  const line = rowLine(launcher, taskstate);
  const refused = await installJson(host, ["--apply", "dsh-plugin"]);
  assert.equal(refused.byId["dsh-plugin"]?.status, "failed");
  assert.ok(
    refused.byId["dsh-plugin"]?.detail.endsWith(
      `install does not edit ${files.root}, which it did not write: add this line to it: ${line}`,
    ),
  );
  // The guide's line without a config: dsh loads the plugin, which then looks the commands up on dsh's PATH.
  const byHand = `- insert: [{ id: agent-whisker-plugin, name: '${PLUGIN_FILE}' }]`;
  write(files.root, `${mine}${byHand}\n`);
  const replace = await installJson(host, ["--dry-run"]);
  assert.match(
    replace.byId["dsh-plugin"]?.detail ?? "",
    /has the plugin row .+, with no launcher and taskstate of its own at line 5/,
  );
  assert.ok(replace.byId["dsh-plugin"]?.detail.includes(`replace the row at line 5 with this line: ${line}`));
  const { plugin } = await doctorRows(host);
  assert.equal(plugin.status, "warn");
  assert.match(
    plugin.detail,
    /it gives no launcher and taskstate, so the plugin looks agent-whisker and taskstate up on the PATH dsh was started with, which has no ~\/\.local\/bin when dsh is started from the Finder/,
  );
  // The person's file with install's line in it: ok, and no block is offered for dsh.
  write(files.root, `${mine}${line}\n`);
  const placed = await installJson(host, ["--dry-run"]);
  assert.equal(placed.byId["dsh-plugin"]?.status, "ok", placed.byId["dsh-plugin"]?.detail ?? "");
  assert.match(
    placed.byId["rules-dsh"]?.detail ?? "",
    /^DeepSeek Harness gets the server's instructions in full and, from the agent-whisker plugin, the start line/,
  );
  // --remove names the line to delete, and changes nothing.
  const kept = await installJson(host, ["--remove", "dsh-plugin"]);
  assert.equal(kept.byId["dsh-plugin"]?.status, "failed");
  assert.equal(
    kept.byId["dsh-plugin"]?.detail,
    `install does not edit a file it did not write: delete the plugin row in ${files.root} at line 5; dsh stops loading the plugin when it next starts`,
  );
  assert.equal(readFileSync(files.root, "utf8"), `${mine}${line}\n`);
  const jsonRow = `${mine}- insert: [{"id": "x", "name": ${JSON.stringify(PLUGIN_FILE)}}]\n`;
  write(files.root, jsonRow);
  const odd = await installJson(host, ["--apply", "dsh-plugin"]);
  assert.equal(odd.byId["dsh-plugin"]?.status, "failed");
  assert.match(odd.byId["dsh-plugin"]?.detail ?? "", /with no launcher and taskstate of its own at line 5/);
  assert.equal(readFileSync(files.root, "utf8"), jsonRow);
  assertKnownCommandsOnly(machine);
});

// A home layer that is a symbolic link (a dotfiles setup) is never written over, even when the file it points to holds
// exactly install's text: replacing it would put a plain file where the link was. The step refuses with the line to
// add, and --remove names the line to delete, as for a file install did not write; the link and its file stay.
test("dsh-plugin: a home layer that is a symbolic link is refused with the line, never replaced", {
  skip: MADE_UP_MACOS,
}, async (t) => {
  const { host, launcher, files, machine } = dshMachine(t);
  const taskstate = taskstateOf(machine.homeDir);
  assert.equal((await installJson(host, ["--apply", "wrapper,init"])).code, 0);
  const target = join(machine.homeDir, "dotfiles", "cordis.patch.yml");
  write(target, ourBlock(launcher));
  mkdirSync(files.home, { recursive: true });
  symlinkSync(target, files.root);
  const line = rowLine(launcher, taskstate);
  const refused = await installJson(host, ["--apply", "dsh-plugin"]);
  assert.equal(refused.byId["dsh-plugin"]?.status, "failed");
  assert.equal(
    refused.byId["dsh-plugin"]?.detail,
    `${files.root} has no agent-whisker plugin row; install does not write over ${files.root}, a symbolic link: add this line to it: ${line}`,
  );
  assert.ok(lstatSync(files.root).isSymbolicLink(), "the link is kept");
  assert.equal(readFileSync(target, "utf8"), ourBlock(launcher));
  write(target, ourLayer(launcher, taskstate));
  const kept = await installJson(host, ["--remove", "dsh-plugin"]);
  assert.equal(kept.byId["dsh-plugin"]?.status, "failed");
  assert.equal(
    kept.byId["dsh-plugin"]?.detail,
    `install does not write over a symbolic link: delete the plugin row in ${files.root} at line 11; dsh stops loading the plugin when it next starts`,
  );
  assert.ok(lstatSync(files.root).isSymbolicLink(), "the link is kept");
  assert.equal(readFileSync(target, "utf8"), ourLayer(launcher, taskstate));
});

// Under umask 000 what install makes is still 0755 for a folder, 0644 for a file and 0755 for a launcher, so no other
// local user can change the launchers every agent runs or the layer and skill dsh loads; a folder that already exists
// keeps its mode.
test("under umask 000 install makes folders 0755, files 0644 and launchers 0755, and leaves an existing folder's mode", {
  skip: MADE_UP_MACOS,
}, async (t) => {
  const { host, launcher, files, machine } = dshMachine(t);
  const local = join(machine.homeDir, ".local");
  mkdirSync(local, { mode: 0o700 });
  const skill = join(files.home, "skills", "task-state");
  const modes: Record<string, string> = {};
  const record = (...paths: string[]): void => {
    for (const path of paths) modes[relative(machine.homeDir, path)] = (statSync(path).mode & 0o777).toString(8);
  };
  const saved = process.umask(0);
  try {
    assert.equal((await installJson(host, ["--apply", "wrapper,init"])).code, 0);
    record(local, join(local, "bin"), launcher, taskstateOf(machine.homeDir));
    assert.equal((await installJson(host, ["--apply", "mcp-dsh"])).byId["mcp-dsh"]?.status, "applied");
    record(files.home, files.root);
    assert.equal((await installJson(host, ["--apply", "dsh-skill"])).byId["dsh-skill"]?.status, "applied");
    const written = ["SKILL.md", join("agents", "review.md"), "review-perspectives.md"].map((file) =>
      join(skill, file),
    );
    record(join(files.home, "skills"), skill, join(skill, "agents"), ...written);
    assert.equal((await installJson(host, ["--apply", "dsh-plugin"])).byId["dsh-plugin"]?.status, "applied");
    modes["the home layer the dsh-plugin step wrote over"] = (statSync(files.root).mode & 0o777).toString(8);
  } finally {
    process.umask(saved);
  }
  assert.deepEqual(modes, {
    ".local": "700",
    ".local/bin": "755",
    ".local/bin/agent-whisker": "755",
    ".local/bin/taskstate": "755",
    ".dsh": "755",
    ".dsh/cordis.patch.yml": "644",
    ".dsh/skills": "755",
    ".dsh/skills/task-state": "755",
    ".dsh/skills/task-state/agents": "755",
    ".dsh/skills/task-state/SKILL.md": "644",
    ".dsh/skills/task-state/agents/review.md": "644",
    ".dsh/skills/task-state/review-perspectives.md": "644",
    "the home layer the dsh-plugin step wrote over": "644",
  });
});

test("doctor's dsh-plugin row: the row, the file, the launchers, dsh's version, and the load record against the newest session", {
  skip: MADE_UP_MACOS,
}, async (t) => {
  const { machine, host, launcher, files } = dshMachine(t);
  const taskstate = taskstateOf(machine.homeDir);
  assert.equal((await installJson(host, ["--apply", "all"])).code, 0);
  const row = `${NAME} has the agent-whisker plugin row ${PLUGIN_FILE}, running ${launcher} and ${taskstate} in ${files.root}, for every profile; dsh 0.2.2-rc.5, a version the plugin was checked with`;
  const cannot = "whether its texts reach dsh's model is not something doctor can tell";
  const before = await doctorRows(host);
  assert.equal(before.plugin.status, "ok", before.plugin.detail);
  assert.equal(
    before.plugin.detail,
    `${row}; the session index has not been built yet, so no collected dsh session to compare the load record with; ${cannot}`,
  );
  assert.match(
    before.rules.detail,
    /DeepSeek Harness: none; it gets the server's instructions in full and, from the agent-whisker plugin, the start line when the working directory has earlier sessions; the task-state skill of this checkout in /,
  );
  // The row written on 2026-11-01; a dsh session started on 2026-11-20 and none wrote the load record.
  utimesSync(files.root, new Date("2026-11-01T00:00:00Z"), new Date("2026-11-01T00:00:00Z"));
  const sessions = join(files.home, "sessions");
  const session = (id: string, start: string) => {
    const at = Date.parse(start);
    const e = events(at);
    writeSession(sessions, { id, createdAt: at, cwd: "/made/up/orchard" }, [
      [e.user("Prune the roses"), e.assistant("Noted")],
    ]);
  };
  session("session-11111111-0000-4000-8000-000000000001", "2026-11-20T09:00:00.000Z");
  const sync = () => {
    const store = openStore({ home: join(machine.homeDir, ".agent-whisker"), check: false, yieldCheck: false });
    try {
      store.syncSessions(sessionRoots({}, machine.homeDir));
    } finally {
      store.close();
    }
  };
  sync();
  const without = await doctorRows(host);
  assert.equal(without.plugin.status, "warn");
  assert.match(
    without.plugin.detail,
    /; dsh sessions since 2026-11-01T00:00:00\.000Z ran without the plugin: none wrote its load record \(.+agent-whisker-plugin\.json\); /,
  );
  // That session wrote the record: ok. A later one that did not: dsh sessions since the record ran without it.
  const record = join(files.home, "agent-whisker-plugin.json");
  write(
    record,
    `${JSON.stringify({ at: "2026-11-20T08:59:59.000Z", dsh: "0.2.2-rc.5", session: "session-11111111-0000-4000-8000-000000000001" })}\n`,
  );
  const loaded = await doctorRows(host);
  assert.equal(loaded.plugin.status, "ok", loaded.plugin.detail);
  assert.equal(
    loaded.plugin.detail,
    `${row}; the newest dsh session collected loaded it (load record of 2026-11-20T08:59:59.000Z, dsh 0.2.2-rc.5); ${cannot}`,
  );
  session("session-22222222-0000-4000-8000-000000000002", "2026-11-25T09:00:00.000Z");
  sync();
  const broke = await doctorRows(host);
  assert.equal(broke.plugin.status, "warn");
  assert.match(
    broke.plugin.detail,
    /; dsh sessions since 2026-11-20T08:59:59\.000Z ran without the plugin: the newest, started 2026-11-25T09:00:00\.000Z, wrote no load record /,
  );
  // A dsh version not checked, and a launcher gone: each a warning that says what to do.
  rmSync(record);
  utimesSync(files.root, new Date(), new Date());
  const dsh = machine.state.frameworks.dsh;
  assert.ok(dsh);
  dsh.version = "0.2.4";
  rmSync(taskstate);
  const later = await doctorRows(host);
  assert.equal(later.plugin.status, "warn");
  assert.match(
    later.plugin.detail,
    /; dsh 0\.2\.4 is not a version the plugin was checked with \(0\.2\.2-rc\.5, 0\.2\.3-alpha\.2\): it may load all the same; start a dsh session, then run agent-whisker doctor again, which says whether that session loaded it/,
  );
  assert.ok(
    later.plugin.detail.includes(
      `${taskstate} is not an executable file; agent-whisker install --apply wrapper writes it`,
    ),
    later.plugin.detail,
  );
  assert.ok(!machine.mutations.some((line) => line.startsWith("dsh ")));
});
