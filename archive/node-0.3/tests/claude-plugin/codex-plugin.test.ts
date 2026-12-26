// The Codex manifest of the plugin's folder: `.codex-plugin/plugin.json`
// names the folder's own hooks file for Codex, `hooks/codex.json`, so Codex never runs the Claude Code one. The test
// reads both files: the two manifests' versions stay equal (Codex sees only the version of a copied plugin), the eight
// handlers are the design's, every taskstate hook names Codex as its program (so a start never writes Claude Code's
// CLAUDE_ENV_FILE), and no command's text names a path or a version, so a new version never changes it.
// The shell filter in front of the PreToolUse handler, and the SessionStart handler with its notices to the person,
// are run through /bin/sh with made-up commands, or this checkout's CLI against a made-up data directory, on the PATH.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

/** Why the tests named with it are skipped on Windows. */
const HOOKS_NOT_ON_WINDOWS =
  process.platform === "win32" &&
  "taskstate and the programs' hooks run POSIX shell lines, and their Windows form is not built yet";

const PLUGIN_ROOT = join(import.meta.dirname, "..", "..", "packages", "claude-plugin");
const read = (...path: string[]): Record<string, unknown> =>
  JSON.parse(readFileSync(join(PLUGIN_ROOT, ...path), "utf8")) as Record<string, unknown>;

type Handler = { type: string; command: string; commandWindows?: string; timeout?: number; async?: boolean };
type Group = { matcher?: string; hooks: Handler[] };

/** `command -v <program>` first, stderr dropped, exit 0: the form every handler of the folder has. */
const guarded = (program: string, command: string): string =>
  `[ "$AGENT_WHISKER_TASK_STATE" = on ] || exit 0; command -v ${program} >/dev/null 2>&1 && ${command} 2>/dev/null; exit 0`;
const FILTER =
  '[ "$AGENT_WHISKER_TASK_STATE" = on ] || exit 0; i=$(cat); case "$i" in *taskstate*) command -v taskstate >/dev/null 2>&1 && printf %s "$i" | taskstate hook pre-bash codex 2>/dev/null;; esac; exit 0';
const NUDGE = "agent-whisker nudge >/dev/null 2>&1; exit 0";
/** The notice to the person when agent-whisker is not on the PATH: Claude Code's words, with Codex's name. */
const PATH_NOTICE =
  "agent-whisker: the agent-whisker command is not on the PATH Codex started with; the plugin gives no start line and no nudge until it is (agent-whisker install --apply wrapper writes it to ~/.local/bin)";
/** SessionStart's first handler: the start text, or, without agent-whisker on the PATH, the notice as systemMessage. */
const START = `if command -v agent-whisker >/dev/null 2>&1; then agent-whisker hook codex 2>/dev/null; else printf '%s\\n' '${JSON.stringify({ systemMessage: PATH_NOTICE })}'; fi; exit 0`;

test("the Codex manifest names the folder's Codex hooks, with the Claude Code manifest's name and version", () => {
  const codex = read(".codex-plugin", "plugin.json");
  const claude = read(".claude-plugin", "plugin.json");
  assert.equal(codex.name, claude.name);
  assert.equal(codex.version, claude.version);
  assert.equal(codex.hooks, "./hooks/codex.json");
  assert.equal(codex.mcpServers, undefined, "the server stays the mcp-codex step's, never loaded twice");
});

test("hooks/codex.json: the eight handlers, each command free of paths and versions", () => {
  const hooks = (read("hooks", "codex.json") as { hooks: Record<string, Group[]> }).hooks;
  // The POSIX lines below are the whole of this expectation; each handler's commandWindows is checked against the
  // table of handlers in tests/cli/hook-handlers.test.ts.
  const posix = Object.fromEntries(
    Object.entries(hooks).map(([event, groups]) => [
      event,
      groups.map((g) => ({ ...g, hooks: g.hooks.map(({ commandWindows: _, ...rest }) => rest) })),
    ]),
  );
  assert.deepEqual(posix, {
    SessionStart: [
      {
        hooks: [
          { type: "command", command: START, timeout: 5 },
          { type: "command", command: guarded("taskstate", "taskstate hook session-start codex"), timeout: 5 },
        ],
      },
    ],
    UserPromptSubmit: [
      { hooks: [{ type: "command", command: guarded("taskstate", "taskstate hook prompt codex"), timeout: 5 }] },
    ],
    SubagentStart: [
      {
        hooks: [{ type: "command", command: guarded("taskstate", "taskstate hook subagent-start codex"), timeout: 5 }],
      },
    ],
    PreToolUse: [{ matcher: "^Bash$", hooks: [{ type: "command", command: FILTER, timeout: 5 }] }],
    Stop: [{ hooks: [{ type: "command", async: true, command: NUDGE }] }],
    SubagentStop: [{ hooks: [{ type: "command", async: true, command: NUDGE }] }],
    SessionEnd: [{ hooks: [{ type: "command", command: NUDGE }] }],
  });
  const commands = Object.values(hooks).flatMap((groups) => groups.flatMap((g) => g.hooks.map((h) => h.command)));
  assert.equal(commands.length, 8);
  for (const command of commands) {
    // The notice names the launcher's default directory, the same in every version.
    const code = command.replace(PATH_NOTICE, "");
    assert.equal(code.replaceAll("/dev/null", "").includes("/"), false, `a path in: ${command}`);
    assert.doesNotMatch(command, /PLUGIN_ROOT|\d+\.\d+/, command);
  }
});

test("SessionStart's first handler: a notice without agent-whisker on the PATH or a data directory, nothing on a failure", {
  skip: HOOKS_NOT_ON_WINDOWS,
}, (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "codex-start-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const work = join(dir, "work");
  mkdirSync(work);
  const input = JSON.stringify({ session_id: "sess-a", cwd: work, hook_event_name: "SessionStart", source: "startup" });
  const home = join(dir, "store");
  const sh = (PATH: string) =>
    spawnSync("/bin/sh", ["-c", START], {
      input,
      encoding: "utf8",
      timeout: 30_000,
      killSignal: "SIGKILL",
      env: { PATH, HOME: dir, AGENT_WHISKER_HOME: home, AGENT_WHISKER_RERANK: "off" },
    });
  const notice = (PATH: string) => {
    const r = sh(PATH);
    assert.deepEqual([r.status, r.signal, r.stderr], [0, null, ""], PATH);
    assert.match(r.stdout, /^\{[^\n]*\}\n$/, "one line of JSON, which Codex reads as its hook answer");
    return JSON.parse(r.stdout) as unknown;
  };
  // Not on the PATH: the notice, and no additionalContext, so the model gets nothing.
  assert.deepEqual(notice(join(dir, "nothing-here")), { systemMessage: PATH_NOTICE });
  // A failing agent-whisker: nothing.
  const failing = join(dir, "failing");
  mkdirSync(failing);
  writeFileSync(join(failing, "agent-whisker"), '#!/bin/sh\necho "broken" >&2\nexit 1\n', { mode: 0o755 });
  const broken = sh(`${failing}:/usr/bin:/bin`);
  assert.deepEqual([broken.status, broken.stdout, broken.stderr], [0, "", ""]);
  // This checkout's CLI and a data directory that is not initialised: that notice, nothing created.
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const main = join(PLUGIN_ROOT, "..", "cli", "src", "main.ts");
  assert.ok(!`${process.execPath}${main}`.includes("'"));
  writeFileSync(join(bin, "agent-whisker"), `#!/bin/sh\nexec '${process.execPath}' '${main}' "$@"\n`, { mode: 0o755 });
  assert.deepEqual(notice(`${bin}:/usr/bin:/bin`), {
    systemMessage: "agent-whisker: the data directory is not initialised; run: agent-whisker init",
  });
  assert.equal(existsSync(home), false);
});

test("the PreToolUse filter starts taskstate only for a command that names it, and never fails", {
  skip: HOOKS_NOT_ON_WINDOWS,
}, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "codex-filter-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const got = join(dir, "got");
  writeFileSync(join(dir, "taskstate"), `#!/bin/sh\ncat > '${got}'\necho '{"answered":true}'\n`, { mode: 0o755 });
  const sh = (input: string, PATH: string) =>
    spawnSync("/bin/sh", ["-c", FILTER], {
      input,
      encoding: "utf8",
      env: { PATH, AGENT_WHISKER_TASK_STATE: "on" },
      timeout: 10_000,
    });
  const call = (command: string) => JSON.stringify({ tool_name: "Bash", tool_input: { command } });
  const plain = sh(call("npm test"), `${dir}:/usr/bin:/bin`);
  assert.deepEqual([plain.status, plain.stdout, plain.stderr], [0, "", ""]);
  const named = sh(call("taskstate show"), `${dir}:/usr/bin:/bin`);
  assert.deepEqual([named.status, named.stdout.trim()], [0, '{"answered":true}']);
  assert.equal(readFileSync(got, "utf8"), call("taskstate show"));
  const none = sh(call("taskstate show"), "/usr/bin:/bin");
  assert.deepEqual([none.status, none.stdout, none.stderr], [0, "", ""]);
});
