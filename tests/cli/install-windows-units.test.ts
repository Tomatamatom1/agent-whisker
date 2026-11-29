// The Claude Code, Codex and Antigravity unit steps and doctor rows on Windows, through the made-up Windows machine
// (fake-machine.ts's windowsHost): the Git Bash note for Claude Code, the Codex plugin, and the Antigravity plugin
// installed from a staged copy whose hooks.json is generated for cmd.exe; and where the temporary folders go. No
// installed program runs.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { withNote } from "../../packages/cli/src/commands/doctor.ts";
import { gitBashCandidates, gitBashNote } from "../../packages/cli/src/install/claude-plugin.ts";
import { StepFailure, tempBase } from "../../packages/cli/src/install/external.ts";
import { antigravityWindowsHooks } from "../../packages/cli/src/install/handlers.ts";
import { systemHost } from "../../packages/core/src/index.ts";
import {
  ANTIGRAVITY_PLUGIN_DIR,
  agyPluginDir,
  assertKnownCommandsOnly,
  fakeMachine,
  guardRealEnvironment,
  installJson,
  machineCli,
  windowsHost,
} from "./fake-machine.ts";

async function row(host: ReturnType<typeof windowsHost>, id: string) {
  const result = await machineCli(host, ["doctor", "--json"]);
  const checks = (JSON.parse(result.stdout) as { checks: { id: string; status: string; detail: string }[] }).checks;
  const found = checks.find((check) => check.id === id);
  assert.ok(found, id);
  return found;
}

test("on Windows the Claude Code plugin step and doctor row say that its hooks need Git Bash, and stop saying it when it is found", async (t: TestContext) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t);
  const without = windowsHost(machine);
  await installJson(without, ["--apply", "wrapper"]);
  const dry = await installJson(without, ["--dry-run"]);
  assert.match(dry.byId["claude-plugin"]?.detail ?? "", /its hooks need Git Bash, which was not found/);

  const applied = await installJson(without, ["--apply", "claude-plugin"]);
  assert.equal(applied.byId["claude-plugin"]?.status, "applied", applied.byId["claude-plugin"]?.detail ?? "");
  const warned = await row(without, "claude-plugin");
  assert.equal(warned.status, "warn");
  assert.match(warned.detail, /has the agent-whisker plugin.*its hooks need Git Bash/);

  const bash = join(machine.root, "git-bash.exe");
  writeFileSync(bash, "fake bash\n");
  const found = windowsHost(machine, { env: { CLAUDE_CODE_GIT_BASH_PATH: bash } });
  const ok = await row(found, "claude-plugin");
  assert.equal(ok.status, "ok", ok.detail);
  assert.doesNotMatch(ok.detail, /Git Bash/);
  assertKnownCommandsOnly(machine);
});

test("on Windows the Codex plugin step installs and its doctor row checks it", async (t: TestContext) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t);
  const host = windowsHost(machine);
  await installJson(host, ["--apply", "wrapper"]);
  const applied = await installJson(host, ["--apply", "codex-plugin"]);
  assert.equal(applied.byId["codex-plugin"]?.status, "applied", applied.byId["codex-plugin"]?.detail ?? "");
  assert.equal((await row(host, "codex-plugin")).status, "ok");
  assertKnownCommandsOnly(machine);
});

test("on Windows agy installs a staged copy whose hooks.json is generated for cmd.exe, and the staging is gone afterwards", async (t: TestContext) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t);
  const host = windowsHost(machine);
  await installJson(host, ["--apply", "wrapper"]);

  const dry = await installJson(host, ["--dry-run"]);
  assert.equal(dry.byId["antigravity-plugin"]?.status, "pending");
  assert.match(dry.byId["antigravity-plugin"]?.commands[0]?.at(-1) ?? "", /hooks\.json is generated for cmd\.exe/);

  const applied = await installJson(host, ["--apply", "antigravity-plugin"]);
  assert.equal(applied.byId["antigravity-plugin"]?.status, "applied", applied.byId["antigravity-plugin"]?.detail ?? "");
  const copy = agyPluginDir(machine.homeDir, "agent-whisker");
  const hooks = readFileSync(join(copy, "hooks.json"), "utf8");
  assert.equal(hooks, antigravityWindowsHooks());
  assert.doesNotMatch(hooks, /\/dev\/null|command -v/);
  assert.notEqual(
    hooks,
    readFileSync(join(ANTIGRAVITY_PLUGIN_DIR, "hooks.json"), "utf8"),
    "the repository's file stays POSIX",
  );
  assert.deepEqual(
    readdirSync(copy).sort(),
    readdirSync(ANTIGRAVITY_PLUGIN_DIR).sort(),
    "every other file is the plugin's own",
  );
  assert.deepEqual(readdirSync(join(machine.root, "tmp")), [], "the staging folder is removed");

  const again = await installJson(host, ["--apply", "antigravity-plugin"]);
  assert.equal(again.byId["antigravity-plugin"]?.status, "ok", again.byId["antigravity-plugin"]?.detail ?? "");
  const ok = await row(host, "antigravity-plugin");
  assert.equal(ok.status, "ok", ok.detail);
  assert.match(ok.detail, /generated for cmd\.exe \(not verified on Windows\)/);

  // The repository's own POSIX file in agy's copy is not the generated one: another plugin's files, refused.
  writeFileSync(join(copy, "hooks.json"), readFileSync(join(ANTIGRAVITY_PLUGIN_DIR, "hooks.json")));
  const drift = await row(host, "antigravity-plugin");
  assert.equal(drift.status, "warn");
  assert.match(drift.detail, /whose files differ/);
  assertKnownCommandsOnly(machine);
});

test("gitBashNote looks under PROGRAMFILES in any case, and beside git.exe in cmd or in mingw64/bin, never at the PATH's bash.exe", () => {
  const caps = gitBashCandidates({ PROGRAMFILES: "C:\\Program Files", SYSTEMROOT: "C:\\Windows" }, null);
  assert.deepEqual(caps, ["C:\\Program Files\\Git\\bin\\bash.exe"], "Git Bash capitalises the name");
  assert.deepEqual(gitBashCandidates({ ProgramFiles: "C:\\PF" }, null), ["C:\\PF\\Git\\bin\\bash.exe"]);
  assert.deepEqual(gitBashCandidates({ CLAUDE_CODE_GIT_BASH_PATH: "D:\\b\\bash.exe" }, null), ["D:\\b\\bash.exe"]);
  assert.deepEqual(gitBashCandidates({}, "C:\\Git\\cmd\\git.exe"), ["C:\\Git\\bin\\bash.exe", "C:\\bin\\bash.exe"]);
  assert.deepEqual(gitBashCandidates({}, "C:\\Git\\mingw64\\bin\\git.exe"), [
    "C:\\Git\\mingw64\\bin\\bash.exe",
    "C:\\Git\\bin\\bash.exe",
  ]);
});

test("doctor's Git Bash note raises ok to warn and keeps a worse status", () => {
  assert.deepEqual(withNote({ status: "ok" as const, detail: "a" }, "; b"), { status: "warn", detail: "a; b" });
  assert.deepEqual(withNote({ status: "fail" as const, detail: "a" }, "; b"), { status: "fail", detail: "a; b" });
  assert.deepEqual(withNote({ status: "ok" as const, detail: "a" }, ""), { status: "ok", detail: "a" });
});

test("on real Windows, run from Git Bash, gitBashNote finds Git Bash", { skip: process.platform !== "win32" }, () => {
  assert.equal(gitBashNote(systemHost()), "");
});

// On Windows the temporary folders install and doctor make go under TEMP, then TMP (their names read in any case),
// then an absolute TMPDIR; never under /tmp, which is \tmp on the current drive there. With none of the three, the step
// that needs a folder fails with the sentence below. POSIX keeps an absolute TMPDIR, else /tmp.
test("tempBase takes TEMP, then TMP, then an absolute TMPDIR on Windows, and fails naming them without one", () => {
  const on = (platform: "darwin" | "linux" | "win32", env: Record<string, string>) => tempBase({ platform, env });
  assert.equal(on("win32", { TEMP: "C:\\T", TMP: "C:\\M", TMPDIR: "C:\\D" }), "C:\\T");
  assert.equal(on("win32", { temp: "C:\\T", TMPDIR: "C:\\D" }), "C:\\T");
  assert.equal(on("win32", { Tmp: "C:\\M", TMPDIR: "C:\\D" }), "C:\\M");
  assert.equal(on("win32", { TEMP: "relative", TMP: "C:\\M" }), "C:\\M");
  assert.equal(on("win32", { TEMP: "", TMP: "D:", TMPDIR: "C:\\D" }), "C:\\D");
  const none = (error: unknown) =>
    error instanceof StepFailure &&
    error.message ===
      "TEMP, TMP and TMPDIR name no absolute folder, so there is nowhere to make a temporary folder; set TEMP to one, as Windows does for every user";
  for (const env of [{}, { TMPDIR: "relative" }, { TEMP: "x", TMP: "", tmpdir: "C:\\D" }]) {
    assert.throws(() => on("win32", env), none, JSON.stringify(env));
  }
  assert.equal(on("darwin", { TMPDIR: "/x", TEMP: "/y" }), "/x");
  assert.equal(on("darwin", { TEMP: "/y" }), "/tmp");
  assert.equal(on("linux", { TMPDIR: "relative" }), "/tmp");
});
