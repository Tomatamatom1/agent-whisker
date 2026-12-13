// Tests the Antigravity plugin (packages/antigravity-plugin), the folder agy installs with `agy plugin install`. Its
// rule file, skill, review perspectives and review instructions are copies of texts kept elsewhere (the lines every
// program is told, as packages/cli/src/install/rules.ts gives them; the Claude Code plugin's files), so each copy is
// compared with its source here.
// agy runs every hook synchronously and waits for it, so each hook command must exit 0 and print nothing but the
// answer of the command it starts (at session start without agent-whisker on the PATH, a notice to the person), and the
// Stop hook must leave no process holding the pipe agy reads.
// The hooks run this checkout's CLI and taskstate through launchers in a temporary directory, against a made-up data
// directory and task home there, with an environment built from scratch: never the installed commands, the real
// store or the real task state. The last test starts the installed agy (`plugin validate`, `plugin install`, `plugin
// list`, with HOME set to a temporary directory), so it runs only when AGENT_WHISKER_TEST_AGY=1 is set: the tests start
// no installed agent program on their own, since its version, and what it reaches over the network, are unknown.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { type TestContext, test } from "node:test";
import { RULE_BLOCK, UNIT_LINES } from "../../packages/cli/src/install/rules.ts";
import { initStore } from "../../packages/core/src/index.ts";

/** Why the tests named with it are skipped on Windows. */
const HOOKS_NOT_ON_WINDOWS =
  process.platform === "win32" &&
  "taskstate and the programs' hooks run POSIX shell lines, and their Windows form is not built yet";

const PACKAGES = join(import.meta.dirname, "..", "..", "packages");
const PLUGIN = join(PACKAGES, "antigravity-plugin");
const CLAUDE = join(PACKAGES, "claude-plugin");
const MAIN = join(PACKAGES, "cli", "src", "main.ts");

/** The files of the plugin. No mcp_config.json: the install step registers the server, so it never loads twice. */
const FILES = [
  "README.md",
  "README.zh-CN.md",
  "agents/review.md",
  "hooks.json",
  "package.json",
  "plugin.json",
  "review-perspectives.md",
  "rules/agent-whisker.md",
  "skills/task-state/SKILL.md",
];

/**
 * A notice to the person as agy's SessionStart answer: one systemMessage step whose metadata.user_markdown the UI
 * shows, with an empty systemMessage, so the model gets nothing.
 */
const notice = (text: string) => ({
  injectSteps: [{ systemMessage: { systemMessage: "", metadata: { user_markdown: text } } }],
});
/** The notice when agent-whisker is not on the PATH: Claude Code's words, with Antigravity's name. */
const PATH_NOTICE = notice(
  "agent-whisker: the agent-whisker command is not on the PATH Antigravity started with; the plugin gives no start line and no nudge until it is (agent-whisker install --apply wrapper writes it to ~/.local/bin)",
);
const UNINITIALISED = notice("agent-whisker: the data directory is not initialised; run: agent-whisker init");

/** The commands of hooks.json by event. Shell writer attribution does not require a PreToolUse hook. */
const HOOKS: Record<string, readonly string[]> = {
  SessionStart: [
    `if command -v agent-whisker >/dev/null 2>&1; then agent-whisker hook antigravity 2>/dev/null; else printf '%s\\n' '${JSON.stringify(PATH_NOTICE)}'; fi; exit 0`,
    "command -v taskstate >/dev/null 2>&1 && taskstate hook session-start antigravity 2>/dev/null; exit 0",
  ],
  PreInvocation: ["command -v taskstate >/dev/null 2>&1 && taskstate hook prompt antigravity 2>/dev/null; exit 0"],
  Stop: ["agent-whisker nudge >/dev/null 2>&1 & exit 0"],
};
const SYNCHRONOUS = [...(HOOKS.SessionStart ?? []), ...(HOOKS.PreInvocation ?? [])];

const text = (...parts: string[]): string => readFileSync(join(...parts), "utf8");
const claudeVersion = (): string =>
  (JSON.parse(text(CLAUDE, ".claude-plugin", "plugin.json")) as { version: string }).version;

/**
 * The files under root, as sorted relative paths with `/` between their parts, leaving out the `.DS_Store` files
 * macOS's Finder leaves.
 */
function filesUnder(root: string): string[] {
  return readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter((path) => statSync(join(root, path)).isFile() && !path.endsWith(".DS_Store"))
    .map((path) => path.replaceAll(sep, "/"))
    .sort();
}

/** A Markdown file's frontmatter (the text between its two `---` lines) and the rest. */
function splitFrontmatter(source: string): { front: string; body: string } {
  const match = /^---\n([\s\S]*?)\n---\n/.exec(source);
  assert.ok(match, "the file starts with frontmatter");
  return { front: match[1] ?? "", body: source.slice(match[0].length) };
}

/** A fresh real directory for one test, removed when the test ends. */
function scratch(t: TestContext, prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Writes an executable shell script. */
function script(path: string, body: string): void {
  writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
}

/** Launchers named agent-whisker and taskstate in dir/bin that run this checkout's CLI and taskstate. */
function launchers(dir: string): string {
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const taskstate = join(CLAUDE, "bin", "taskstate");
  assert.ok(!`${process.execPath}${MAIN}${taskstate}`.includes("'"));
  script(join(bin, "agent-whisker"), `exec '${process.execPath}' '${MAIN}' "$@"`);
  script(join(bin, "taskstate"), `exec '${process.execPath}' '${taskstate}' "$@"`);
  return bin;
}

/** Runs one hook command as agy does: through sh -c in the plugin's folder, the hook's JSON on stdin. */
function runHook(command: string, dir: string, PATH: string, input: string) {
  const started = Date.now();
  const r = spawnSync("/bin/sh", ["-c", command], {
    cwd: PLUGIN,
    encoding: "utf8",
    input,
    timeout: 30_000,
    killSignal: "SIGKILL",
    env: {
      PATH,
      HOME: dir,
      AGENT_WHISKER_HOME: join(dir, "store"),
      AGENT_WHISKER_TASK_HOME: join(dir, "task"),
      AGENT_WHISKER_RERANK: "off",
      TZ: "UTC",
    },
  });
  return { status: r.status, signal: r.signal, stdout: r.stdout, stderr: r.stderr, ms: Date.now() - started };
}

/** Waits up to ten seconds for a condition a background process makes true. */
function waitFor(condition: () => boolean, what: string): void {
  const deadline = Date.now() + 10_000;
  while (!condition()) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
    spawnSync("/bin/sleep", ["0.05"]);
  }
}

test("the plugin's files, and plugin.json: the name agent-whisker at the Claude Code plugin's version", () => {
  assert.deepEqual(filesUnder(PLUGIN), FILES);
  const manifest = JSON.parse(text(PLUGIN, "plugin.json")) as Record<string, unknown>;
  // agy drops a top-level field it does not know, so the manifest holds only fields it reads.
  assert.deepEqual(Object.keys(manifest), ["name", "version", "description"]);
  assert.equal(manifest.name, "agent-whisker");
  assert.equal(manifest.version, claudeVersion(), "raise the two plugins' versions together");
});

test("rules/agent-whisker.md: always on, the lines every program is told, which are the rule block's but its third", () => {
  // The lines Codex's and pi's units give, which the rule block holds with where to start work as its third: the start
  // line of `agent-whisker hook antigravity` gives that with the count of earlier sessions.
  const lines = RULE_BLOCK.split("\n").slice(1, -2);
  assert.equal(lines.length, 5, "the rule block changed: decide which of its lines the plugin's rule carries");
  assert.equal(lines[2], "Set `cwd` to the project folder for local history.");
  assert.deepEqual([lines[0], lines[1], lines[3], lines[4]], UNIT_LINES);
  assert.doesNotMatch(UNIT_LINES.join("\n"), /The user's library|DeepSeek Harness sessions/);
  const expected = `---\ntrigger: always_on\n---\n${UNIT_LINES.join("\n")}\n`;
  assert.equal(text(PLUGIN, "rules", "agent-whisker.md"), expected, "write UNIT_LINES of install/rules.ts there");
});

test("the task-state skill and the review perspectives are the Claude Code plugin's, byte for byte", () => {
  const skills = filesUnder(join(CLAUDE, "skills"));
  assert.deepEqual(filesUnder(join(PLUGIN, "skills")), skills);
  for (const file of [...skills.map((path) => join("skills", path)), "review-perspectives.md"]) {
    assert.deepEqual(
      readFileSync(join(PLUGIN, file)),
      readFileSync(join(CLAUDE, file)),
      `${file} differs from the Claude Code plugin's: copy it`,
    );
  }
});

test("agents/review.md: agy's frontmatter, with agy's tool names, around the Claude Code review agent's instructions", () => {
  const agy = splitFrontmatter(text(PLUGIN, "agents", "review.md"));
  assert.doesNotMatch(agy.body, /CLAUDE_PLUGIN_ROOT/);
  assert.ok(agy.body.includes("`../review-perspectives.md`"));
  assert.equal(
    agy.body,
    splitFrontmatter(text(CLAUDE, "agents", "review.md")).body,
    "the instructions differ from the Claude Code review agent's: copy its body",
  );
  const fields = Object.fromEntries(
    agy.front.split("\n").map((line) => [line.slice(0, line.indexOf(": ")), line.slice(line.indexOf(": ") + 2)]),
  );
  assert.deepEqual(Object.keys(fields), ["name", "description", "subagent", "mainAgent", "tools", "model"]);
  // A subagent only, on the model of the agent that starts it. Claude Code's Read, Grep and Glob are agy's read_file;
  // its Bash is run_command and manage_task (agy's own mapping, in its migrate-agent-settings skill).
  assert.deepEqual(
    [fields.name, fields.subagent, fields.mainAgent, fields.tools, fields.model],
    ["review", "true", "false", "[read_file, run_command, manage_task]", "inherit"],
  );
});

test("hooks.json: one named hook with SessionStart, PreInvocation and Stop, each command with a 5-second timeout", () => {
  const file = JSON.parse(text(PLUGIN, "hooks.json")) as Record<string, Record<string, unknown>>;
  assert.deepEqual(Object.keys(file), ["agent-whisker"]);
  const hook = file["agent-whisker"] ?? {};
  assert.deepEqual(Object.keys(hook), Object.keys(HOOKS));
  for (const [event, commands] of Object.entries(HOOKS)) {
    assert.deepEqual(
      hook[event],
      commands.map((command) => ({ type: "command", command, timeout: 5 })),
      event,
    );
  }
});

test("the start and prompt hooks exit 0 and print what their command prints, or a notice without agent-whisker", {
  skip: HOOKS_NOT_ON_WINDOWS,
}, (t) => {
  const dir = scratch(t, "antigravity-hook-test-");
  const work = join(dir, "work");
  mkdirSync(work);
  const input = JSON.stringify({
    conversationId: "conv-a",
    cwd: work,
    workspacePaths: [work],
    hookEventName: "SessionStart",
  });
  const silent = (command: string, PATH: string) => {
    const r = runHook(command, dir, PATH, input);
    assert.deepEqual([r.status, r.signal, r.stdout, r.stderr], [0, null, "", ""], command);
  };
  const [start, ...others] = SYNCHRONOUS;
  assert.ok(start);
  const told = (PATH: string, expected: unknown) => {
    const r = runHook(start, dir, PATH, input);
    assert.deepEqual([r.status, r.signal, r.stderr], [0, null, ""], PATH);
    assert.match(r.stdout, /^\{[^\n]*\}\n$/, "one line of JSON");
    assert.deepEqual(JSON.parse(r.stdout), expected, PATH);
  };

  // Neither command on the PATH: the start hook tells the person, the others say nothing.
  told(join(dir, "nothing-here"), PATH_NOTICE);
  for (const command of others) silent(command, join(dir, "nothing-here"));

  // Commands that fail loudly.
  const failing = join(dir, "failing");
  mkdirSync(failing);
  for (const name of ["agent-whisker", "taskstate"]) script(join(failing, name), 'echo "broken" >&2; exit 1');
  for (const command of SYNCHRONOUS) silent(command, `${failing}:/usr/bin:/bin`);

  // Commands that answer: the answer passes through unchanged, and each command got agy's input on stdin.
  const answering = join(dir, "answering");
  mkdirSync(answering);
  const seen = join(dir, "seen");
  for (const name of ["agent-whisker", "taskstate"])
    script(join(answering, name), `cat > '${seen}'; printf '%s' '{"injectSteps":[]}'`);
  for (const command of SYNCHRONOUS) {
    rmSync(seen, { force: true });
    const r = runHook(command, dir, `${answering}:/usr/bin:/bin`, input);
    assert.deepEqual([r.status, r.stdout, r.stderr], [0, '{"injectSteps":[]}', ""], command);
    assert.equal(text(seen), input, command);
  }

  // First use gives the person the setup notice and the model one task hint.
  const bin = launchers(dir);
  told(`${bin}:/usr/bin:/bin`, UNINITIALISED);
  for (const command of others) {
    const path = `${bin}:/usr/bin:/bin`;
    if (!command.includes("taskstate hook session-start")) silent(command, path);
    else {
      const result = runHook(command, dir, path, input);
      assert.equal(result.status, 0);
      assert.match(
        JSON.parse(result.stdout).injectSteps[0].systemMessage.systemMessage,
        /taskstate open "goal" --expect/,
      );
    }
  }
  assert.equal(existsSync(join(dir, "store")), false, "no hook creates the data directory");
});

test("Antigravity shell metadata names the writer only for the matching safe conversation", (t) => {
  const home = scratch(t, "antigravity-writer-");
  const root = "root-01";
  const child = "child-02";
  const metadata = (conversationId: string, rootConversationId: unknown) =>
    JSON.stringify({
      tool: {},
      conversationId,
      rootConversationId,
      stepIndex: 10,
      contentKind: "CONTENT_KIND_CONVERSATION",
    });
  const task = (args: string[], extra: NodeJS.ProcessEnv) => {
    const result = spawnSync(process.execPath, [join(CLAUDE, "bin", "taskstate"), ...args], {
      cwd: home,
      env: { HOME: home, AGENT_WHISKER_TASK_HOME: home, ...extra },
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
  };
  task(["open", "plant beans"], {});
  const cases: [string, string, NodeJS.ProcessEnv, unknown][] = [
    [root, metadata(root, root), {}, "main"],
    [child, metadata(child, root), {}, { id: child, type: "antigravity" }],
    [child, metadata(root, root), {}, null],
    [child, metadata(child, "../bad"), {}, null],
    [child, metadata(child, null), {}, null],
    [child, metadata(child, [root]), {}, null],
    ["../bad", metadata("../bad", root), {}, null],
    [child, "not JSON", {}, null],
    [child, metadata(child, root), { CODEX_SESSION_ID: "codex" }, null],
    [child, metadata(child, root), { AGENT_WHISKER_TASK_AGENT: "named/review" }, { id: "named", type: "review" }],
  ];
  for (const [id, source, extra, writer] of cases) {
    task(["claim", "observation", "--task", "T1"], {
      ANTIGRAVITY_CONVERSATION_ID: id,
      ANTIGRAVITY_SOURCE_METADATA: source,
      ...extra,
    });
    const entry = JSON.parse(text(home, "state.jsonl").trimEnd().split("\n").pop() ?? "");
    assert.deepEqual(entry.agent, writer);
    assert.equal(entry.session, extra.CODEX_SESSION_ID ?? (id === "../bad" ? null : id));
  }
});

test("Antigravity child hooks read a bound parent's view without taking or changing any binding", {
  skip: HOOKS_NOT_ON_WINDOWS,
}, (t) => {
  const home = scratch(t, "antigravity-child-");
  const taskHome = join(home, "task");
  const bin = launchers(home);
  const PATH = `${bin}:/usr/bin:/bin`;
  const shellEnv = { HOME: home, AGENT_WHISKER_TASK_HOME: taskHome, ANTIGRAVITY_CONVERSATION_ID: "root" };
  for (const args of [
    ["open", "plant beans"],
    ["hold", "T1"],
  ]) {
    const result = spawnSync(join(bin, "taskstate"), args, { cwd: home, env: shellEnv, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  }
  const journal = text(taskHome, "state.jsonl");
  const binding = text(taskHome, "sessions", "root.json");
  for (const command of [HOOKS.SessionStart?.[1], HOOKS.PreInvocation?.[0]]) {
    assert.ok(command);
    const invoke = (fields: Record<string, unknown>) => {
      const result = runHook(command, home, PATH, JSON.stringify({ conversationId: "child", cwd: home, ...fields }));
      assert.deepEqual([result.status, result.stderr], [0, ""]);
      return result.stdout;
    };
    for (const fields of [
      { rootConversationId: "root" },
      { parentConversationId: "root" },
      { rootConversationId: "child", parentConversationId: "root" },
      { rootConversationId: "unbound", parentConversationId: "root" },
    ]) {
      const answer = JSON.parse(invoke(fields)).injectSteps[0].systemMessage.systemMessage;
      assert.match(answer, /^Task T1:/);
      assert.match(answer, /--task T1/);
    }
    for (const fields of [
      { rootConversationId: "unbound" },
      { parentConversationId: "../root" },
      { conversationId: "../child", rootConversationId: "root" },
    ])
      assert.equal(invoke(fields), "");
  }
  assert.deepEqual(readdirSync(join(taskHome, "sessions")), ["root.json"]);
  assert.equal(text(taskHome, "sessions", "root.json"), binding);
  assert.equal(text(taskHome, "state.jsonl"), journal);
});

test("the Stop hook starts agent-whisker nudge in the background and returns at once, holding no pipe agy reads", {
  skip: HOOKS_NOT_ON_WINDOWS,
}, (t) => {
  const dir = scratch(t, "antigravity-stop-test-");
  const [command] = HOOKS.Stop ?? [];
  assert.ok(command);
  const input = JSON.stringify({ conversationId: "conv-a", hookEventName: "Stop", terminationReason: "NO_TOOL_CALL" });

  // A slow nudge that leaves a mark when it ends. Node's spawnSync, like agy, waits until every holder of the child's
  // stdout has closed it, so a hook that returns before the nudge ends holds no pipe.
  const slow = join(dir, "slow");
  mkdirSync(slow);
  const mark = join(dir, "nudged");
  script(join(slow, "agent-whisker"), `sleep 2; printf '%s' "$*" > '${mark}'`);
  const r = runHook(command, dir, `${slow}:/usr/bin:/bin`, input);
  assert.deepEqual([r.status, r.signal, r.stdout, r.stderr], [0, null, "", ""]);
  assert.ok(r.ms < 1_500, `the hook returned after ${r.ms} ms, before the two-second nudge ended`);
  waitFor(() => existsSync(mark) && text(mark) === "nudge", "the background nudge");

  // agent-whisker not on the PATH, then a data directory that is not initialised: silent, nothing created.
  for (const PATH of [join(dir, "nothing-here"), `${launchers(dir)}:/usr/bin:/bin`]) {
    const quiet = runHook(command, dir, PATH, input);
    assert.deepEqual([quiet.status, quiet.signal, quiet.stdout, quiet.stderr], [0, null, "", ""], PATH);
  }

  // A made-up store, in a directory of its own so that a nudge still running from above cannot touch it: the
  // background nudge sets run/nudge's modification time to now.
  const live = scratch(t, "antigravity-stop-test-");
  const home = join(live, "store");
  initStore({ home, deviceId: "antigravity-stop-test" });
  const nudgeFile = join(home, "run", "nudge");
  mkdirSync(join(home, "run"), { recursive: true });
  writeFileSync(nudgeFile, "");
  utimesSync(nudgeFile, 1_000_000, 1_000_000);
  const before = Date.now();
  assert.equal(runHook(command, live, `${launchers(live)}:/usr/bin:/bin`, input).status, 0);
  waitFor(() => statSync(nudgeFile).mtimeMs >= before - 1_000, "run/nudge to be touched");
});

test("agy reads the folder: validate --strict finds nothing wrong; install and list show the rule, hooks, skill and agent", (t) => {
  if (process.env.AGENT_WHISKER_TEST_AGY !== "1") {
    t.skip(
      "set AGENT_WHISKER_TEST_AGY=1 to run the installed agy's plugin validate --strict, install and list on this folder, with a made-up HOME",
    );
    return;
  }
  const PATH = process.env.PATH ?? "";
  if (spawnSync("/bin/sh", ["-c", "command -v agy"], { env: { PATH } }).status !== 0) {
    t.skip("AGENT_WHISKER_TEST_AGY=1 is set, but agy is not installed: agy's own validator and installer were not run");
    return;
  }
  const home = scratch(t, "antigravity-agy-test-");
  const agy = (args: string[]) => {
    const r = spawnSync("agy", args, {
      cwd: home,
      encoding: "utf8",
      timeout: 60_000,
      killSignal: "SIGKILL",
      env: { HOME: home, PATH, TMPDIR: home },
    });
    assert.equal(r.status, 0, `agy ${args.join(" ")}: ${r.stdout}${r.stderr}`);
    return r.stdout;
  };
  type Finding = { severity: string; file?: string; message: string };
  const report = JSON.parse(agy(["plugin", "validate", PLUGIN, "--strict", "--json"])) as {
    name: string;
    components: Record<string, number>;
    findings: Finding[];
  };
  assert.equal(report.name, "agent-whisker");
  assert.deepEqual(
    report.findings.filter((finding) => finding.severity !== "note"),
    [],
  );
  assert.deepEqual(report.components, { agents: 1, hooks: 1, mcpServers: 0, rules: 1, sidecars: 0, skills: 1 });

  agy(["plugin", "install", PLUGIN]);
  type Listed = { name: string; enabled: boolean; version: string; mcpServers?: unknown[] } & Record<string, unknown>;
  const listed = JSON.parse(agy(["plugin", "list", "--json"])) as Listed[];
  assert.deepEqual(
    listed.map((plugin) => ({
      name: plugin.name,
      enabled: plugin.enabled,
      version: plugin.version,
      skills: plugin.skills,
      agents: plugin.agents,
      rules: plugin.rules,
      hooks: plugin.hooks,
      mcpServers: plugin.mcpServers ?? [],
    })),
    [
      {
        name: "agent-whisker",
        enabled: true,
        version: claudeVersion(),
        skills: ["task-state"],
        agents: ["review"],
        rules: ["agent-whisker.md"],
        hooks: ["agent-whisker"],
        mcpServers: [],
      },
    ],
  );
});
