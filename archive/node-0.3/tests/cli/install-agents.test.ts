// Tests for AGENT_WHISKER_AGENTS in install and doctor: the steps of a program that is off
// run nothing, --apply all included; the sessions line says what will be collected before anything is written; a
// rewrite of the launcher keeps the carried values the environment does not set, and only all clears the list; a run
// that turns a program on needs wrapper first; a wrong name refuses the run; a service older than the launcher is
// restarted. Every machine, home and store is made up under the test's directory.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import cliManifest from "../../packages/cli/package.json" with { type: "json" };
import { readWrapper } from "../../packages/cli/src/launcher.ts";
import { fileAt } from "./cli-helpers.ts";
import {
  type FakeMachine,
  fakeMachine,
  guardRealEnvironment,
  installJson,
  launcherOf,
  MADE_UP_MACOS,
  machineCli,
} from "./fake-machine.ts";

const LIST = "AGENT_WHISKER_AGENTS";

/** A machine with Claude Code, Codex, pi and the Antigravity CLI (and Herdr); dsh absent, as fakeMachine has it. */
function machine(t: TestContext): FakeMachine {
  guardRealEnvironment(t);
  return fakeMachine(t);
}

/** doctor's rows by id, from --json. */
async function doctorRows(host: ReturnType<FakeMachine["host"]>) {
  const result = await machineCli(host, ["doctor", "--json"]);
  const checks = (JSON.parse(result.stdout) as { checks: { id: string; status: string; detail: string }[] }).checks;
  return Object.fromEntries(checks.map((check) => [check.id, check]));
}

const offText = (name: string, list: string, turnedOn: string) =>
  `${name} is off for agent-whisker (${LIST}=${list}); nothing to do; to turn it on: ${LIST}=${turnedOn} agent-whisker install --apply all`;

test("with a list, every step of a program that is off is ok and runs nothing, --apply all included", {
  skip: MADE_UP_MACOS,
}, async (t) => {
  const m = machine(t);
  const host = m.host({ env: { [LIST]: "claude" } });
  const run = await installJson(host, ["--apply", "all"]);
  assert.equal(run.code, 0, run.result.stdout);
  assert.equal(run.byId["mcp-codex"]?.status, "ok");
  assert.equal(run.byId["mcp-codex"]?.detail, offText("Codex", "claude", "claude,codex"));
  assert.equal(run.byId["mcp-pi"]?.detail, offText("pi", "claude", "claude,pi"));
  assert.equal(run.byId["mcp-antigravity"]?.detail, offText("Antigravity", "claude", "claude,antigravity"));
  assert.equal(run.byId["mcp-dsh"]?.detail, offText("DeepSeek Harness", "claude", "claude,dsh"));
  for (const id of ["pi-package", "herdr-pi", "rules-codex", "rules-pi", "rules-antigravity", "rules-dsh"]) {
    assert.equal(run.byId[id]?.status, "ok", id);
    assert.match(
      run.byId[id]?.detail ?? "",
      /is off for agent-whisker \(AGENT_WHISKER_AGENTS=claude\); nothing to do/,
      id,
    );
  }
  assert.equal(run.byId["mcp-claude"]?.status, "applied");
  for (const line of m.mutations) assert.doesNotMatch(line, /^(codex|pi|agy|herdr integration)\b/, line);
  assert.match(
    readFileSync(launcherOf(m.homeDir), "utf8"),
    /AGENT_WHISKER_AGENTS='claude'; fi; export AGENT_WHISKER_AGENTS/,
  );
});

test("the sessions line says before anything is written which directories will be collected", async (t) => {
  const m = machine(t);
  mkdirSync(join(m.homeDir, ".claude", "projects"), { recursive: true });
  mkdirSync(join(m.homeDir, ".codex", "sessions"), { recursive: true });
  const none = await installJson(m.host(), ["--dry-run"]);
  assert.equal(none.byId.sessions?.status, "ok");
  assert.equal(
    none.byId.sessions?.detail,
    `collects every program's sessions (${LIST} is not set): claude from ${join(m.homeDir, ".claude", "projects")}, codex from ${join(m.homeDir, ".codex", "sessions")}, pi: no directory at ${join(m.homeDir, ".pi", "agent", "sessions")}, antigravity: no directory at ${join(m.homeDir, ".gemini")}, dsh: no directory at ${join(m.homeDir, ".dsh", "sessions")}`,
  );
  const some = await installJson(m.host({ env: { [LIST]: "claude,pi" } }), ["--dry-run"]);
  assert.equal(
    some.byId.sessions?.detail,
    `${LIST}=claude,pi from this environment, once wrapper writes it (the launcher does not exist yet): collects claude from ${join(m.homeDir, ".claude", "projects")}, pi: no directory at ${join(m.homeDir, ".pi", "agent", "sessions")}; leaves alone, without reading them: codex ${join(m.homeDir, ".codex", "sessions")}, antigravity (no directory), dsh (no directory); to collect one, add its id to ${LIST}`,
  );
  assert.deepEqual(m.mutations, []);
});

test("a rewrite keeps the carried values its environment does not set; a blank list, or one of only separators, is not given, and only all clears it", {
  skip: MADE_UP_MACOS,
}, async (t) => {
  const m = machine(t);
  const first = { [LIST]: "claude,pi", AGENT_WHISKER_RERANK_URL: "http://127.0.0.1:9/rerank" };
  await installJson(m.host({ env: first }), ["--apply", "wrapper"]);
  const launcher = launcherOf(m.homeDir);
  const written = readFileSync(launcher, "utf8");
  assert.match(written, /AGENT_WHISKER_KEYSTORE='file:/, "the launcher carries the key store install used");
  // A process started through the launcher from an environment without the variable reads the rerank key and the
  // private key from that store: the launcher's own lines set it before exec.
  const assignments = written.slice(0, written.lastIndexOf("\nexec "));
  const seen = spawnSync("/bin/sh", ["-c", `${assignments}\nprintf %s "$AGENT_WHISKER_KEYSTORE"`], {
    env: {},
    encoding: "utf8",
    timeout: 5000,
  }).stdout;
  assert.equal(seen, `file:${join(m.homeDir, ".keys")}`);
  // Another Node, so that the launcher is written again, from an environment without the carried values.
  for (const blank of [undefined, "", " ", ",", " , ,"]) {
    const host = m.host({
      execPath: join(m.sys, "node-26b", "bin", "node"),
      env: { [LIST]: blank, AGENT_WHISKER_RERANK_URL: undefined, AGENT_WHISKER_KEYSTORE: undefined },
    });
    const dry = await installJson(host, ["--dry-run"]);
    assert.match(
      dry.byId.wrapper?.detail ?? "",
      /keeps AGENT_WHISKER_RERANK_URL, AGENT_WHISKER_KEYSTORE and AGENT_WHISKER_AGENTS=claude,pi from the launcher/,
      dry.byId.wrapper?.detail ?? "",
    );
    assert.match(dry.byId.sessions?.detail ?? "", /^AGENT_WHISKER_AGENTS=claude,pi \(kept from the launcher\): /);
  }
  const host = m.host({
    execPath: join(m.sys, "node-26b", "bin", "node"),
    env: { [LIST]: undefined, AGENT_WHISKER_RERANK_URL: undefined, AGENT_WHISKER_KEYSTORE: undefined },
  });
  const applied = await installJson(host, ["--apply", "wrapper"]);
  assert.equal(applied.byId.wrapper?.status, "applied");
  const kept = readFileSync(launcher, "utf8");
  for (const line of [
    "AGENT_WHISKER_AGENTS='claude,pi'",
    "AGENT_WHISKER_RERANK_URL='http://127.0.0.1:9/rerank'",
    "AGENT_WHISKER_KEYSTORE='file:",
  ]) {
    assert.ok(kept.includes(line), `${line} in ${kept}`);
  }
  const cleared = await installJson(m.host({ env: { [LIST]: "all" } }), ["--apply", "wrapper"]);
  assert.equal(cleared.byId.wrapper?.status, "applied");
  assert.doesNotMatch(readFileSync(launcher, "utf8"), /AGENT_WHISKER_AGENTS/);
  assert.match(
    cleared.byId.sessions?.detail ?? "",
    /^AGENT_WHISKER_AGENTS=all from this environment, once wrapper writes it \(the launcher carries claude,pi\): collects every program's sessions, including ones a later version adds: /,
  );
});

test("a launcher naming the list in a form install did not write is not rewritten, and a wrong name refuses the run", async (t) => {
  const m = machine(t);
  const launcher = launcherOf(m.homeDir);
  const own = `#!/bin/sh\nexport AGENT_WHISKER_AGENTS=claude\nexec "${m.node26}" "/made/up/main.ts" "$@"\n`;
  fileAt(launcher, own);
  const given = await installJson(m.host({ env: { [LIST]: "claude" } }), ["--apply", "wrapper"]);
  assert.equal(given.byId.wrapper?.status, "failed");
  assert.match(
    given.byId.wrapper?.detail ?? "",
    /take AGENT_WHISKER_AGENTS out of .* yourself and give it to install in the environment/,
  );
  assert.equal(readFileSync(launcher, "utf8"), own);
  const unread = await machineCli(m.host(), ["install", "--dry-run"]);
  assert.equal(unread.code, 2);
  assert.match(
    unread.stderr,
    /names AGENT_WHISKER_AGENTS in a line install did not write, so the list it carries cannot be read/,
  );
  const wrong = await machineCli(m.host({ env: { [LIST]: "claud" } }), ["install", "--apply", "all"]);
  assert.equal(wrong.code, 2);
  assert.match(
    wrong.stderr,
    /AGENT_WHISKER_AGENTS names 'claud', which is no agent program \(claude, codex, pi, antigravity or dsh\)/,
  );
  assert.deepEqual(m.mutations, []);
});

test("a run that turns a program on needs wrapper first", { skip: MADE_UP_MACOS }, async (t) => {
  const m = machine(t);
  await installJson(m.host({ env: { [LIST]: "claude" } }), ["--apply", "all"]);
  const host = m.host({ env: { [LIST]: "claude,codex" } });
  const named = await installJson(host, ["--apply", "mcp"]);
  assert.equal(named.byId["mcp-codex"]?.status, "blocked");
  assert.match(
    named.byId["mcp-codex"]?.detail ?? "",
    /needs wrapper first \(wrapper is pending; this environment turns codex on, and the launcher carries claude\)/,
  );
  assert.match(readFileSync(launcherOf(m.homeDir), "utf8"), /AGENT_WHISKER_AGENTS='claude';/);
  const all = await installJson(host, ["--apply", "all"]);
  assert.equal(all.byId.wrapper?.status, "applied");
  assert.equal(all.byId["mcp-codex"]?.status, "applied");
});

test("the service step restarts a service that started before the launcher was written", {
  skip: MADE_UP_MACOS,
}, async (t) => {
  const m = machine(t);
  await installJson(m.host(), ["--apply", "all"]);
  const home = join(m.homeDir, ".agent-whisker");
  const lock = join(home, "run", "service.lock");
  closeSync(openSync(lock, "a", 0o600));
  const held = new DatabaseSync(lock, { timeout: 0 });
  held.exec("BEGIN EXCLUSIVE");
  t.after(() => held.close());
  const launcher = launcherOf(m.homeDir);
  const written = statSync(launcher).mtimeMs;
  const state = { pid: 1, startedMs: Math.floor(written) - 60_000, lastRunMs: null, lastResult: null, lastError: null };
  writeFileSync(join(home, "run", "service.json"), `${JSON.stringify(state)}\n`);
  utimesSync(launcher, new Date(written), new Date(written));
  const dry = await installJson(m.host(), ["--dry-run"]);
  assert.equal(dry.byId.service?.status, "pending");
  assert.match(
    dry.byId.service?.detail ?? "",
    new RegExp(
      `the service started before ${launcher.replaceAll("/", "\\/")} was written, and runs with that launcher's settings`,
    ),
  );
  const rows = await doctorRows(m.host());
  assert.equal(rows.service?.status, "warn");
  assert.match(rows.service?.detail ?? "", /restart it with: agent-whisker install --apply service/);
  const applied = await installJson(m.host(), ["--apply", "service"]);
  assert.ok(
    m.mutations.includes("/bin/launchctl kickstart -k gui/501/dev.agent-whisker.service"),
    m.mutations.join("\n"),
  );
  assert.notEqual(applied.byId.service?.status, "failed");
});

// After an update in place (npm's at the same prefix), the launcher is unchanged but the running service still runs the
// code it started with: a service whose recorded version is not this command's is restarted, as one older than the
// launcher is.
test("the service step restarts a service of another version than this command", { skip: MADE_UP_MACOS }, async (t) => {
  const m = machine(t);
  await installJson(m.host(), ["--apply", "all"]);
  const home = join(m.homeDir, ".agent-whisker");
  const lock = join(home, "run", "service.lock");
  closeSync(openSync(lock, "a", 0o600));
  const held = new DatabaseSync(lock, { timeout: 0 });
  held.exec("BEGIN EXCLUSIVE");
  t.after(() => held.close());
  const startedMs = Math.ceil(statSync(launcherOf(m.homeDir)).mtimeMs) + 1_000;
  const state = { pid: 1, startedMs, lastRunMs: null, lastResult: null, lastError: null, version: "0.0.0-earlier" };
  writeFileSync(join(home, "run", "service.json"), `${JSON.stringify(state)}\n`);
  const said = `the service runs version 0.0.0-earlier of agent-whisker, not this command's ${cliManifest.version}`;
  const dry = await installJson(m.host(), ["--dry-run"]);
  assert.equal(dry.byId.service?.status, "pending");
  assert.ok(dry.byId.service?.detail.includes(said), dry.byId.service?.detail);
  const rows = await doctorRows(m.host());
  assert.equal(rows.service?.status, "warn");
  assert.ok(rows.service?.detail.includes(`${said}; restart it with: agent-whisker install --apply service`));
  const applied = await installJson(m.host(), ["--apply", "service"]);
  assert.ok(
    m.mutations.includes("/bin/launchctl kickstart -k gui/501/dev.agent-whisker.service"),
    m.mutations.join("\n"),
  );
  assert.equal(applied.byId.service?.status, "applied", applied.byId.service?.detail ?? "no service step");
  writeFileSync(join(home, "run", "service.json"), `${JSON.stringify({ ...state, version: cliManifest.version })}\n`);
  assert.equal((await installJson(m.host(), [])).byId.service?.status, "ok", "the same version is not restarted");
});

test("doctor does not warn about a program that is off, names its server when it still has one, and fails on a wrong name", {
  skip: MADE_UP_MACOS,
}, async (t) => {
  const m = machine(t);
  await installJson(m.host(), ["--apply", "all"]);
  mkdirSync(join(m.homeDir, ".codex", "sessions"), { recursive: true });
  const rows = await doctorRows(m.host({ env: { [LIST]: "claude" } }));
  assert.equal(rows["mcp-codex"]?.status, "ok");
  assert.match(
    rows["mcp-codex"]?.detail ?? "",
    /^Codex is off for agent-whisker \(AGENT_WHISKER_AGENTS=claude\); it still has the agent-whisker server \(.*agent-whisker mcp\); to take it away: codex mcp remove agent-whisker$/,
  );
  assert.equal(rows["mcp-dsh"]?.detail, `DeepSeek Harness is off for agent-whisker (${LIST}=claude)`);
  assert.match(rows.sessions?.detail ?? "", /codex off: .* not read/);
  const wrong = await doctorRows(m.host({ env: { [LIST]: "claud" } }));
  assert.equal(wrong.sessions?.status, "fail");
  assert.match(wrong.sessions?.detail ?? "", /AGENT_WHISKER_AGENTS names 'claud'/);
  assert.equal(wrong["mcp-codex"]?.status, "warn");
  assert.match(
    wrong["mcp-codex"]?.detail ?? "",
    /^cannot tell whether Codex is on for agent-whisker: AGENT_WHISKER_AGENTS names 'claud'/,
  );
});

// The login shell finds no node, which pi needs, and pi's lookup does not answer: for a program that is on, doctor's pi
// row fails and install's node and frameworks steps are not done. With pi and Claude Code off, nothing of that is
// theirs to fail, and no program that is off is started for its version.
test("a program that is off fails no row and is not started: doctor's pi and frameworks rows, install's node and frameworks steps", async (t) => {
  guardRealEnvironment(t);
  const m = fakeMachine(t, { loginNode: null });
  const env = { [LIST]: "codex" };
  const host = m.host({ env });
  const from = host.calls.length;
  const rows = await doctorRows(host);
  assert.equal(rows.pi?.status, "ok", rows.pi?.detail ?? "");
  assert.equal(rows.pi?.detail, `pi is off for agent-whisker (${LIST}=codex)`);
  assert.equal(rows.frameworks?.status, "ok", rows.frameworks?.detail ?? "");
  for (const name of ["claude", "pi", "agy", "dsh"]) {
    assert.ok(rows.frameworks?.detail.includes(`${name} off for agent-whisker`), rows.frameworks?.detail ?? "");
  }
  const off = ["claude", "pi", "agy", "dsh"].map((name) => join(m.sys, "bin", name));
  const started = host.calls.slice(from).filter((call) => off.includes(call.command) && call.args[0] === "--version");
  assert.deepEqual(started, [], "no program that is off is started for its version");

  m.failNext((line) => line.endsWith("; command -v pi || exit 1"), { code: null });
  const install = await installJson(m.host({ env }), ["--dry-run"]);
  assert.equal(install.byId.node?.status, "ok", install.byId.node?.detail ?? "");
  assert.equal(
    install.byId.node?.detail,
    "pi and Claude Code are off for agent-whisker, so nothing install sets up runs on the login shell's node",
  );
  assert.equal(install.byId.frameworks?.status, "ok", install.byId.frameworks?.detail ?? "");
  assert.ok(
    install.byId.frameworks?.detail.includes("pi off for agent-whisker"),
    install.byId.frameworks?.detail ?? "",
  );
});

/**
 * The environment of an install started through the launcher: the given one, plus each of the launcher's own lines
 * that the given one does not set, as the launcher's `${X+set}` decides.
 */
function throughLauncher(
  m: FakeMachine,
  given: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const env = { ...given };
  for (const [name, value] of Object.entries(readWrapper(launcherOf(m.homeDir))?.values ?? {})) {
    if (env[name] === undefined) env[name] = value;
  }
  return env;
}

// The same rewrite started two ways gives the same launcher: through the launcher (which has already exported its
// values) and as node packages/cli/src/main.ts from a shell that sets nothing. With nothing new given, the launcher is
// byte for byte what it was, which is the check after a deploy.
test("a rewrite gives the same launcher through the launcher and from a shell that sets nothing", {
  skip: MADE_UP_MACOS,
}, async (t) => {
  const cases: { name: string; first: string | undefined; given: string | undefined; carries: string | null }[] = [
    { name: "nothing set anywhere", first: undefined, given: undefined, carries: null },
    { name: "a list in the launcher only", first: "claude,pi", given: undefined, carries: "claude,pi" },
    { name: "another list given", first: "claude,pi", given: "codex", carries: "codex" },
    { name: "all given", first: "claude,pi", given: "all", carries: null },
  ];
  for (const { name, first, given, carries } of cases) {
    const results: string[] = [];
    for (const route of ["launcher", "shell"] as const) {
      const m = machine(t);
      const setup = { [LIST]: first, AGENT_WHISKER_RERANK_URL: "http://127.0.0.1:9/rerank" };
      await installJson(m.host({ env: setup }), ["--apply", "wrapper"]);
      const before = readFileSync(launcherOf(m.homeDir), "utf8");
      const shell = { [LIST]: given, AGENT_WHISKER_RERANK_URL: undefined, AGENT_WHISKER_KEYSTORE: undefined };
      const env = route === "launcher" ? throughLauncher(m, shell) : shell;
      const run = await installJson(m.host({ env }), ["--apply", "wrapper"]);
      assert.notEqual(run.byId.wrapper?.status, "failed", `${name}, ${route}: ${run.byId.wrapper?.detail}`);
      const after = readFileSync(launcherOf(m.homeDir), "utf8");
      if (given === undefined) assert.equal(after, before, `${name}, ${route}: the launcher is unchanged`);
      assert.equal(
        /AGENT_WHISKER_AGENTS='([^']*)'/.exec(after)?.[1] ?? null,
        carries,
        `${name}, ${route}: the list the launcher carries`,
      );
      assert.match(after, /AGENT_WHISKER_RERANK_URL='http:\/\/127\.0\.0\.1:9\/rerank'/, `${name}, ${route}`);
      results.push(after.replaceAll(m.homeDir, "<home>").replaceAll(m.sys, "<sys>"));
    }
    assert.equal(results[0], results[1], `${name}: both routes write the same launcher`);
  }
});
