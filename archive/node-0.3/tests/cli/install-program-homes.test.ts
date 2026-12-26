// Contract tests for where install, doctor and --remove look for each agent program's files when the program's own
// variable moves them (PI_CODING_AGENT_DIR, CODEX_HOME, DSH_HOME), on a made-up machine. Every directory is made up
// under the test's own directory.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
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
  writeMcpFile,
} from "./fake-machine.ts";

/** The block's marker lines, which every rule file install writes holds. */
const BEGIN = "<!-- agent-whisker:begin -->";

const refusal = (variable: string, value: string, program: string) =>
  `${variable} is ${JSON.stringify(value)}, not an absolute path, so install cannot tell which files ${program} reads`;

function makeDir(path: string): string {
  mkdirSync(path, { recursive: true });
  return path;
}

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

/** The dsh home layer holding the agent-whisker entry, as install-rules.test.ts writes it. */
function dshLayer(launcher: string): string {
  return [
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
  ].join("\n");
}

/** A machine with pi, Codex and dsh and nothing of agent-whisker's registered; the directories are made by each test. */
async function machineOf(t: TestContext): Promise<FakeMachine> {
  guardRealEnvironment(t);
  const machine = fakeMachine(t, onlyPrograms("codex", "pi", "dsh"));
  // The steps under test need the launcher and the store first.
  const prepared = await installJson(machine.host(), ["--apply", "wrapper,init"]);
  assert.equal(prepared.code, 0, prepared.result.stdout);
  return machine;
}

function hostWith(machine: FakeMachine, variable: string, value: string | undefined) {
  return machine.host({ env: value === undefined ? {} : { [variable]: value } });
}

const dir$ = (machine: FakeMachine, ...parts: string[]) => join(machine.homeDir, ...parts);

// pi ------------------------------------------------------------------------------------------------------------------

for (const label of ["~/pi-work", "a file:// URL"]) {
  test(`pi: PI_CODING_AGENT_DIR as ${label} moves both the registration and the rule file`, {
    skip: MADE_UP_MACOS,
  }, async (t) => {
    const machine = await machineOf(t);
    const dir = join(machine.homeDir, label === "a file:// URL" ? "url-work" : "pi-work");
    const value = label === "a file:// URL" ? `file://${dir}` : "~/pi-work";
    makeDir(dir);
    const host = hostWith(machine, "PI_CODING_AGENT_DIR", value);
    // The fake pi's `mcp add` writes to the default directory whatever its environment holds, so the registration is
    // put where pi reads it and the registration step must find it there (and offer nothing).
    writeMcpFile(join(dir, "mcp.json"), { "agent-whisker": { command: launcherOf(machine.homeDir), args: ["mcp"] } });
    const mcp = await installJson(host, ["--apply", "mcp-pi"]);
    assert.equal(mcp.byId["mcp-pi"]?.status, "ok", mcp.byId["mcp-pi"]?.detail ?? "");
    assert.deepEqual(mcp.byId["mcp-pi"]?.commands, []);
    assert.equal(existsSync(join(machine.homeDir, ".pi")), false, "nothing is written under the default directory");
    const rules = await installJson(host, ["--apply", "rules-pi"]);
    assert.equal(rules.byId["rules-pi"]?.status, "applied", rules.byId["rules-pi"]?.detail ?? "");
    assert.ok(readFileSync(join(dir, "AGENTS.md"), "utf8").includes(BEGIN));
    assert.equal(existsSync(join(machine.homeDir, ".pi")), false);
    assertKnownCommandsOnly(machine);
  });
}

test("pi: a relative PI_CODING_AGENT_DIR is refused by both steps, in the sentence install always used", {
  skip: MADE_UP_MACOS,
}, async (t) => {
  const machine = await machineOf(t);
  const host = hostWith(machine, "PI_CODING_AGENT_DIR", "rel/pi");
  const sentence = refusal("PI_CODING_AGENT_DIR", "rel/pi", "pi");
  const mcp = await installJson(host, ["--apply", "mcp-pi"]);
  assert.equal(mcp.byId["mcp-pi"]?.status, "failed");
  assert.ok(mcp.byId["mcp-pi"]?.detail.startsWith(sentence), mcp.byId["mcp-pi"]?.detail);
  const rules = await installJson(host, ["--apply", "rules-pi"]);
  // pi's rule step waits for pi's registration, which it cannot look for, so it writes nothing (the sentence is the
  // registration step's).
  assert.notEqual(rules.byId["rules-pi"]?.status, "applied");
  assert.equal(existsSync(dir$(machine, ".pi")), false);
  assert.equal(existsSync(dir$(machine, "rel")), false);
  assert.deepEqual(machine.mutations, []);
});

// Codex ---------------------------------------------------------------------------------------------------------------

test("Codex: CODEX_HOME=~/cx is refused, an absolute value and the default are written under", {
  skip: MADE_UP_MACOS,
}, async (t) => {
  const machine = await machineOf(t);
  machine.state.codex = { command: launcherOf(machine.homeDir), args: ["mcp"] };

  const tilde = await installJson(hostWith(machine, "CODEX_HOME", "~/cx"), ["--apply", "rules-codex"]);
  assert.equal(tilde.byId["rules-codex"]?.status, "failed");
  assert.ok(
    tilde.byId["rules-codex"]?.detail.startsWith(
      'CODEX_HOME is "~/cx", not an absolute path, so install cannot tell which files Codex reads',
    ),
    tilde.byId["rules-codex"]?.detail,
  );
  assert.equal(existsSync(dir$(machine, "cx")), false);
  assert.equal(existsSync(dir$(machine, ".codex", "AGENTS.md")), false);

  const elsewhere = makeDir(join(machine.root, "codex-elsewhere"));
  const absolute = await installJson(hostWith(machine, "CODEX_HOME", elsewhere), ["--apply", "rules-codex"]);
  assert.equal(absolute.byId["rules-codex"]?.status, "applied", absolute.byId["rules-codex"]?.detail ?? "");
  assert.ok(readFileSync(join(elsewhere, "AGENTS.md"), "utf8").includes(BEGIN));
  assert.equal(existsSync(dir$(machine, ".codex", "AGENTS.md")), false);

  for (const value of [undefined, ""]) {
    const fresh = await machineOf(t);
    fresh.state.codex = { command: launcherOf(fresh.homeDir), args: ["mcp"] };
    makeDir(dir$(fresh, ".codex"));
    const run = await installJson(hostWith(fresh, "CODEX_HOME", value), ["--apply", "rules-codex"]);
    assert.equal(
      run.byId["rules-codex"]?.status,
      "applied",
      `${JSON.stringify(value)}: ${run.byId["rules-codex"]?.detail}`,
    );
    assert.ok(readFileSync(dir$(fresh, ".codex", "AGENTS.md"), "utf8").includes(BEGIN), JSON.stringify(value));
  }
});

// An absolute CODEX_HOME whose `..` follows a symbolic link names the directory the file system gives it, as Codex
// reads it: the rule file goes under the link target's parent, not under the directory the text names lexically
// (which does not exist here). POSIX only: Windows' own path rules take `..` lexically.
test("Codex: CODEX_HOME with .. after a symbolic link has the rule file written under the real directory", {
  skip: MADE_UP_MACOS || (process.platform === "win32" && "symbolic links and .. differ on Windows"),
}, async (t) => {
  const machine = await machineOf(t);
  machine.state.codex = { command: launcherOf(machine.homeDir), args: ["mcp"] };
  const real = makeDir(join(machine.root, "real", "codex"));
  makeDir(join(machine.root, "real", "x"));
  const link = join(machine.root, "home-links", "link");
  makeDir(dirname(link));
  symlinkSync(join(machine.root, "real", "x"), link);
  const value = `${link}/../codex`;
  const run = await installJson(hostWith(machine, "CODEX_HOME", value), ["--apply", "rules-codex"]);
  assert.equal(run.byId["rules-codex"]?.status, "applied", run.byId["rules-codex"]?.detail ?? "");
  assert.ok(readFileSync(join(real, "AGENTS.md"), "utf8").includes(BEGIN));
  assert.equal(existsSync(join(machine.root, "home-links", "codex")), false, "nothing where the text names lexically");
  const again = await installJson(hostWith(machine, "CODEX_HOME", value), ["--dry-run"]);
  assert.equal(again.byId["rules-codex"]?.status, "ok", again.byId["rules-codex"]?.detail ?? "");
});

// dsh -----------------------------------------------------------------------------------------------------------------

test("dsh: DSH_HOME blank, ~/d and ~\\d name the directories dsh reads; a relative value is refused", {
  skip: MADE_UP_MACOS,
}, async (t) => {
  const cases: [string, (home: string) => string][] = [
    ["   ", (home) => join(home, ".dsh")],
    ["~/d", (home) => join(home, "d")],
    ["~\\d", (home) => join(home, "d")],
  ];
  for (const [value, dirOf] of cases) {
    const machine = await machineOf(t);
    const launcher = launcherOf(machine.homeDir);
    const dir = makeDir(dirOf(machine.homeDir));
    write(join(dir, "cordis.patch.yml"), dshLayer(launcher));
    const run = await installJson(hostWith(machine, "DSH_HOME", value), ["--apply", "rules-dsh"]);
    assert.equal(
      run.byId["rules-dsh"]?.status,
      "applied",
      `${JSON.stringify(value)}: ${run.byId["rules-dsh"]?.detail}`,
    );
    assert.ok(readFileSync(join(dir, "AGENTS.md"), "utf8").includes(BEGIN), JSON.stringify(value));
    assert.equal(existsSync(join(machine.homeDir, "~")), false);
    assert.equal(existsSync(join(machine.homeDir, "~\\d")), false);
  }

  const machine = await machineOf(t);
  const host = hostWith(machine, "DSH_HOME", "rel/dsh");
  const sentence = refusal("DSH_HOME", "rel/dsh", "dsh");
  const rules = await installJson(host, ["--apply", "rules-dsh"]);
  // The rule step waits for dsh's registration, which it cannot look for either; the sentence is the registration step's.
  assert.notEqual(rules.byId["rules-dsh"]?.status, "applied");
  const dry = await installJson(host, ["--dry-run"]);
  assert.ok((dry.byId["mcp-dsh"]?.detail ?? "").startsWith(sentence), dry.byId["mcp-dsh"]?.detail ?? "");
  assert.equal(existsSync(join(machine.homeDir, "rel")), false);
});

// doctor and --remove ---------------------------------------------------------------------------------------------------

test("doctor and --remove use the directory install used for the same value (pi, PI_CODING_AGENT_DIR=~/pi-work)", {
  skip: MADE_UP_MACOS,
}, async (t) => {
  const machine = await machineOf(t);
  const dir = makeDir(dir$(machine, "pi-work"));
  const host = hostWith(machine, "PI_CODING_AGENT_DIR", "~/pi-work");
  const launcher = launcherOf(machine.homeDir);
  // The fake pi's own commands ignore the variable, so the registration is written where pi reads it.
  writeMcpFile(join(dir, "mcp.json"), { "agent-whisker": { command: launcher, args: ["mcp"] } });
  assert.equal((await installJson(host, ["--apply", "rules-pi"])).byId["rules-pi"]?.status, "applied");
  assert.ok(readFileSync(join(dir, "AGENTS.md"), "utf8").includes(BEGIN));

  const rows = async (h: typeof host) => {
    const result = await machineCli(h, ["doctor", "--json"]);
    const checks = (JSON.parse(result.stdout) as { checks: { id: string; status: string; detail: string }[] }).checks;
    return (id: string) => checks.find((check) => check.id === id);
  };
  const moved = await rows(host);
  assert.equal(moved("mcp-pi")?.status, "ok", moved("mcp-pi")?.detail ?? "");
  assert.ok(!/not an absolute path/.test(moved("rules")?.detail ?? ""), moved("rules")?.detail ?? "");
  // A host with the default directory does not find what is in the moved one: doctor read the moved directory above.
  const plain = await rows(machine.host());
  assert.notEqual(plain("mcp-pi")?.status, "ok");

  const removed = await installJson(host, ["--remove", "rules-pi"]);
  assert.equal(removed.byId["rules-pi"]?.status, "applied", removed.byId["rules-pi"]?.detail ?? "");
  assert.equal(existsSync(join(dir, "AGENTS.md")), false);
  assert.equal(existsSync(dir$(machine, ".pi")), false);
  assertKnownCommandsOnly(machine);
});
