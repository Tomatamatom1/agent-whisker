// The refusal of a shell command that sets the task state's writer or session variables, in every assignment form a
// shell or PowerShell has, through the Claude Code plugin's pre-bash hook (packages/claude-plugin/bin/taskstate) and
// the dsh plugin's tools/pre-execute listener (packages/dsh-plugin/index.js), which must give the same verdict on the
// variables both know. Everything runs against made-up commands; nothing is executed and no task state is read.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { pathToFileURL } from "node:url";

const BIN = join(import.meta.dirname, "..", "..", "packages", "claude-plugin", "bin", "taskstate");
const DSH = join(import.meta.dirname, "..", "..", "packages", "dsh-plugin", "index.js");

/** The variables both checks refuse to see set. */
const COMMON = [
  "AGENT_WHISKER_TASK_AGENT",
  "AGENT_WHISKER_TASK_MODEL",
  "AGENT_WHISKER_TASK_SESSION",
  "CODEX_SESSION_ID",
  "PI_SESSION_ID",
  "ANTIGRAVITY_CONVERSATION_ID",
  "ANTIGRAVITY_SOURCE_METADATA",
  "DSH_AGENT_WHISKER_TASK_SESSION",
];
/** Known to taskstate's check only (dsh's own session id), and to dsh's check only (its plugin's writer variable). */
const SCRIPT_ONLY = "DSH_SESSION_ID";
const DSH_ONLY = "DSH_AGENT_WHISKER_TASK_AGENT";

/** One way to set or take a variable: the command that does it, and the shell it is written for. */
type Form = { name: string; shell: "bash" | "pwsh"; command: (v: string) => string };
const FORMS: Form[] = [
  { name: "plain assignment", shell: "bash", command: (v) => `${v}=other taskstate show` },
  { name: "export with value", shell: "bash", command: (v) => `export ${v}=other; taskstate show` },
  { name: "double-quoted name before =", shell: "bash", command: (v) => `declare -x "${v}"=other; taskstate show` },
  { name: "single-quoted name before =", shell: "bash", command: (v) => `env '${v}'=other taskstate show` },
  { name: "append assignment", shell: "bash", command: (v) => `${v}+=x taskstate show` },
  { name: "quoted append assignment", shell: "bash", command: (v) => `declare "${v}"+=x; taskstate show` },
  { name: "declare operand", shell: "bash", command: (v) => `declare -x ${v}; taskstate show` },
  { name: "typeset operand", shell: "bash", command: (v) => `typeset ${v}; taskstate show` },
  { name: "export operand", shell: "bash", command: (v) => `export ${v}; taskstate show` },
  { name: "readonly operand", shell: "bash", command: (v) => `readonly ${v}; taskstate show` },
  { name: "local operand", shell: "bash", command: (v) => `f() { local ${v}; taskstate show; }; f` },
  { name: "read operand", shell: "bash", command: (v) => `read ${v} < /dev/null; taskstate show` },
  { name: "printf -v operand", shell: "bash", command: (v) => `printf -v ${v} %s other; taskstate show` },
  { name: "env operand", shell: "bash", command: (v) => `env -u ${v} taskstate show` },
  { name: "$env: assignment", shell: "pwsh", command: (v) => `$env:${v} = 'other'; taskstate show` },
  { name: "Set-Item env:", shell: "pwsh", command: (v) => `Set-Item env:${v} other; taskstate show` },
  {
    name: "SetEnvironmentVariable",
    shell: "pwsh",
    command: (v) => `[Environment]::SetEnvironmentVariable("${v}", "other"); taskstate show`,
  },
];

/** Commands that set none of the variables; every one, for every variable, is left to the other rules. */
const NOT_REFUSED: Form[] = [
  { name: "a plain taskstate call", shell: "bash", command: () => "taskstate show" },
  { name: "a claim", shell: "bash", command: () => "taskstate claim 'done' --task T1" },
  { name: "the name as a grep pattern", shell: "bash", command: (v) => `grep ${v} packages; taskstate show` },
  { name: "the quoted name as a grep pattern", shell: "bash", command: (v) => `grep -rn "${v}" . && taskstate show` },
  { name: "the name read through a variable", shell: "bash", command: (v) => `echo "$${v}" && taskstate show` },
  { name: "other names assigned", shell: "bash", command: () => "FOO=1 taskstate show" },
  { name: "other names exported", shell: "bash", command: () => "export PATH=$PATH:/x; taskstate show" },
  {
    name: "other names as operands",
    shell: "bash",
    command: () => "declare -x FOO; read line < /dev/null; taskstate show",
  },
  { name: "printf -v of another name", shell: "bash", command: () => "printf -v msg %s hi; taskstate show" },
  { name: "env of another name", shell: "bash", command: () => "env FOO=1 taskstate show" },
  { name: "$env: of another name", shell: "pwsh", command: () => "$env:FOO = 'x'; taskstate show" },
  {
    name: "SetEnvironmentVariable of another name",
    shell: "pwsh",
    command: () => '[Environment]::SetEnvironmentVariable("FOO", "x"); taskstate show',
  },
];

type Verdict = "deny" | "pass";

/** taskstate's pre-bash hook on a Bash call carrying command: deny when it printed a denial, else pass. */
function scriptVerdict(home: string, command: string): Verdict {
  const input = JSON.stringify({
    session_id: "sess-a",
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_input: { command },
    tool_use_id: "toolu_1",
  });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    AGENT_WHISKER_TASK_STATE: "on",
    AGENT_WHISKER_TASK_HOME: home,
    HOME: home,
  };
  for (const k of Object.keys(env)) if (k.startsWith("GIT_")) delete env[k];
  delete env.AGENT_WHISKER_TASK_SESSION;
  delete env.AGENT_WHISKER_TASK_AGENT;
  delete env.AGENT_WHISKER_TASK_MODEL;
  const r = spawnSync(process.execPath, [BIN, "hook", "pre-bash"], { encoding: "utf8", input, cwd: home, env });
  assert.equal(r.status, 0, r.stderr);
  if (r.stdout === "") return "pass";
  const out = (JSON.parse(r.stdout) as { hookSpecificOutput: { permissionDecision?: string } }).hookSpecificOutput;
  return out.permissionDecision === "deny" ? "deny" : "pass";
}

type Listener = (payload: unknown, next: () => Promise<unknown>) => unknown;
/** dsh's tools/pre-execute listener, registered by the plugin on a made-up Cordis context with no services. */
async function dshListener(): Promise<(shell: string, command: string) => Promise<Verdict>> {
  const loaded = (await import(pathToFileURL(DSH).href)) as {
    createPlugin: (deps: unknown) => (ctx: unknown, config?: unknown) => void;
  };
  const listeners = new Map<string, Listener>();
  const ctx = {
    on: (event: string, listener: Listener) => listeners.set(event, listener),
    inject: () => undefined,
    get: () => undefined,
  };
  loaded.createPlugin({
    launcher: "/nonexistent/agent-whisker",
    taskstate: "/nonexistent/taskstate",
    env: { AGENT_WHISKER_TASK_STATE: "on", PATH: "/usr/bin:/bin" },
    limits: { hook: 1000 },
  })(ctx);
  const listener = listeners.get("tools/pre-execute");
  assert.ok(listener, "the plugin listens to tools/pre-execute");
  return async (shell, command) => {
    const answer = await listener({ name: shell, arguments: { command } }, async () => "next");
    if (answer === "next") return "pass";
    assert.equal((answer as { kind?: unknown }).kind, "deny");
    return "deny";
  };
}

function home(t: TestContext): string {
  const h = mkdtempSync(join(tmpdir(), "taskstate-forms-"));
  t.after(() => rmSync(h, { recursive: true, force: true }));
  return h;
}

for (const form of FORMS) {
  test(`both checks refuse ${form.name} of each shared variable`, async (t) => {
    const h = home(t);
    const dsh = await dshListener();
    for (const v of COMMON) {
      const command = form.command(v);
      assert.equal(scriptVerdict(h, command), "deny", `taskstate: ${command}`);
      assert.equal(await dsh(form.shell, command), "deny", `dsh: ${command}`);
    }
  });

  test(`taskstate refuses ${form.name} of DSH_SESSION_ID, dsh's check of its own writer variable`, async (t) => {
    const h = home(t);
    const dsh = await dshListener();
    assert.equal(scriptVerdict(h, form.command(SCRIPT_ONLY)), "deny", form.command(SCRIPT_ONLY));
    assert.equal(await dsh(form.shell, form.command(DSH_ONLY)), "deny", form.command(DSH_ONLY));
  });
}

for (const row of NOT_REFUSED) {
  test(`neither check refuses ${row.name}`, async (t) => {
    const h = home(t);
    const dsh = await dshListener();
    for (const v of [...COMMON, SCRIPT_ONLY, DSH_ONLY]) {
      const command = row.command(v);
      if (v !== DSH_ONLY) assert.equal(scriptVerdict(h, command), "pass", `taskstate: ${command}`);
      if (v !== SCRIPT_ONLY) assert.equal(await dsh(row.shell, command), "pass", `dsh: ${command}`);
    }
  });
}

test("a call that is not for the Bash tool or dsh's shell tools is left alone by both", async (t) => {
  const h = home(t);
  const dsh = await dshListener();
  const command = "AGENT_WHISKER_TASK_AGENT=main taskstate show";
  assert.equal(await dsh("read", command), "pass");
  const input = JSON.stringify({ tool_name: "Monitor", tool_input: { command } });
  const r = spawnSync(process.execPath, [BIN, "hook", "pre-bash"], {
    encoding: "utf8",
    input,
    cwd: h,
    env: { ...process.env, AGENT_WHISKER_TASK_STATE: "on", AGENT_WHISKER_TASK_HOME: h, HOME: h },
  });
  assert.deepEqual([r.status, r.stdout], [0, ""]);
});
