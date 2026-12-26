import assert from "node:assert/strict";
import {
  closeSync,
  cpSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import cliManifest from "../../packages/cli/package.json" with { type: "json" };
import { inspectInit } from "../../packages/cli/src/commands/init.ts";
import { REMOVE_ORDER } from "../../packages/cli/src/install/remove.ts";
import { STEP_IDS, type StepId } from "../../packages/cli/src/install/steps.ts";
import { isPlainObject } from "../../packages/core/src/index.ts";
import type { FakeCall, FakeHost } from "../helpers/fake-host.ts";
import { fileAt } from "./cli-helpers.ts";
import {
  ANTIGRAVITY_PLUGIN_DIR,
  agyPluginDir,
  assertKnownCommandsOnly,
  CLAUDE_PLUGIN_DIR,
  type FakeMachine,
  fakeMachine,
  guardRealEnvironment,
  launcherOf,
  MADE_UP_MACOS,
  type MachineOptions,
  machineCli,
  onlyPrograms,
  piMcpFile,
  REPO_DIR,
  windowsHost,
  writeMcpFile,
} from "./fake-machine.ts";

const GOLDEN_DIR = join(import.meta.dirname, "..", "fixtures", "golden-install-doctor");
const UPDATE = process.env.UPDATE_GOLDEN === "1";
const GOLDENS = new Set([
  "fresh",
  "applied",
  "fresh-agents-claude",
  "applied-via-magpie",
  "windows-fresh",
  "windows-applied",
]);
const COVERAGE = readFileSync(join(GOLDEN_DIR, "COVERAGE.txt"), "utf8");
const DOCTOR_IDS = [...COVERAGE.matchAll(/^doctor ([\w-]+):/gm)].map(([, id]) => id);
const LIST = "AGENT_WHISKER_AGENTS";

const PLUGIN_VERSION = (
  JSON.parse(readFileSync(join(CLAUDE_PLUGIN_DIR, ".codex-plugin", "plugin.json"), "utf8")) as { version: string }
).version;

// ---------------------------------------------------------------------------
// Substitution
// ---------------------------------------------------------------------------

/** The version number `version` as a whole SemVer token: not inside 0.1.0.5, 10.1.0, or 0.2.2-rc.5. */
function versionPattern(version: string): RegExp {
  return new RegExp(`(?<![\\d.-])${version.replaceAll(".", "\\.")}(?![\\d+]|\\.\\d|-[0-9A-Za-z])`, "g");
}

/** A path in the three spellings an output can hold it in: as is, with backslashes (win32.join), JSON-escaped. */
function spellings(path: string): string[] {
  const back = path.replaceAll("/", "\\");
  return [path, back, back.replaceAll("\\", "\\\\")];
}

/**
 * Replaces, by exact text, the values this run knows: the home, the root, this checkout (each in its spellings, the
 * longest first), then the two versions as whole tokens. Fails when a name only this run's temporary directory has, or
 * the real Node's version when it is not the fake machine's, is still in the text.
 */
function normalise(text: string, machine: FakeMachine, deviceId: string | null, scratch: readonly string[]): string {
  const pairs: [string, string][] = [];
  for (const [path, mark] of [
    [machine.homeDir, "<HOME>"],
    [machine.root, "<ROOT>"],
    [REPO_DIR, "<REPO>"],
  ] as const)
    for (const spelling of spellings(path)) pairs.push([spelling, mark]);
  pairs.sort((a, b) => b[0].length - a[0].length);
  let out = text;
  for (const [from, to] of pairs) out = out.replaceAll(from, to);
  if (deviceId !== null) out = out.replaceAll(deviceId, "<DEVICE>");
  for (const name of scratch) out = out.replaceAll(name, `${name.slice(0, -SCRATCH_SUFFIX)}<RAND>`);
  out = out.replace(versionPattern(cliManifest.version), "<VERSION>");
  if (PLUGIN_VERSION !== cliManifest.version) out = out.replace(versionPattern(PLUGIN_VERSION), "<PLUGIN_VERSION>");
  const unique = machine.root.split(/[\\/]/).pop() ?? "";
  assert.ok(unique.length > 8 && !out.includes(unique), `a temporary path survived the substitution near: ${unique}`);
  if (process.versions.node !== "26.13.1")
    assert.ok(!out.includes(process.versions.node), "the running Node's version is in an output");
  return out;
}

// ---------------------------------------------------------------------------
// Capturing
// ---------------------------------------------------------------------------

type Capture = { command: string; code: number; stdout: string; stderr: string };

/** The text of one capture: the command, its exit code, then each stream announced with its byte length. */
function captureText(c: Capture): string {
  const bytes = (s: string) => Buffer.byteLength(s, "utf8");
  return [
    `### ${c.command}`,
    `exit ${c.code}`,
    `stdout ${bytes(c.stdout)} bytes`,
    `${c.stdout}`,
    `stderr ${bytes(c.stderr)} bytes`,
    `${c.stderr}`,
    "### end",
    "",
  ].join("\n");
}

/**
 * The device id of the machine's store, once init has made it: `init` mints it from the host name and six random
 * characters, so it is the one value of an output the test cannot know beforehand. It is read back from the store
 * (the data directory is `<home>/.agent-whisker`) and must have exactly that shape, then substituted as `<DEVICE>`.
 * Null while the store does not exist.
 */
function deviceIdOf(machine: FakeMachine): string | null {
  const state = inspectInit(join(machine.homeDir, ".agent-whisker"));
  if (state.status !== "ready") return null;
  const id = state.identity.deviceId;
  assert.match(id, /^fake-host-[a-z2-7]{6}$/, "the device id has the shape init mints");
  return id;
}

/** The length of the random suffix mkdtemp gives a directory. */
const SCRATCH_SUFFIX = 6;

/**
 * The names of the directories this command's own commands were given under the machine's TMPDIR, such as
 * `agent-whisker-client-N0Usgk` and `agent-whisker-mod-check-RMJiNe` (install stages a plugin copy and the Herdr mod
 * there, and removes it again). The random suffix is the other value the test cannot know beforehand; it is read from
 * the calls the fake host recorded and substituted as `<RAND>`, the rest of the name kept.
 */
function scratchNames(machine: FakeMachine, calls: readonly FakeCall[]): string[] {
  const names = new Set<string>();
  for (const call of calls)
    for (const arg of call.args) {
      const norm = arg.replaceAll("\\", "/");
      if (!norm.startsWith(`${machine.tmp}/`)) continue;
      const name = norm.slice(machine.tmp.length + 1).split("/")[0] ?? "";
      assert.match(name, /^agent-whisker-[a-z-]+-[A-Za-z0-9]{6}$/, `an unexpected name under TMPDIR: ${name}`);
      names.add(name);
    }
  return [...names];
}

type StatusRow = { id: string; status: string };
type World = { machine: FakeMachine; host: FakeHost };
type State = {
  name: string;
  make: (t: TestContext) => Promise<World> | World;
  apply?: boolean;
  remove?: boolean;
  pending?: StepId[];
  manual?: StepId[];
  warn?: string[];
  fail?: string[];
  refused?: StepId;
  unchangedOnApply?: boolean;
  warnAfterApply?: string[];
};

function distinguishHostVersion({ machine, host }: World) {
  const synthetic = (version: string) =>
    version === process.versions.node ? `${version.split(".").slice(0, 2).join(".")}.9999` : version;
  host.nodeVersion = synthetic(host.nodeVersion);
  for (const [path, version] of machine.state.nodes) machine.state.nodes.set(path, synthetic(version));
  const login = machine.state.loginNode;
  if (login) login.version = synthetic(login.version);
}

function assertNoHostLeaks({ machine, host }: World, output: string) {
  let remaining = output;
  for (const path of [machine.homeDir, machine.sys, machine.modSource, machine.tmp, join(machine.root, "pi-copy")]) {
    for (const spelling of spellings(path)) remaining = remaining.replaceAll(spelling, "<fixture>");
  }
  assert.ok(!remaining.includes(basename(machine.root)), "a path outside the advertised fixture directories leaked");
  if (host.nodeVersion !== process.versions.node && machine.state.loginNode?.version !== process.versions.node)
    assert.doesNotMatch(output, versionPattern(process.versions.node));
}

const coverage = new Set<string>();
function contract(command: readonly string[], result: Capture): StatusRow[] {
  const doctor = command[0] === "doctor";
  const remove = command.includes("--remove");
  const parsed: unknown = JSON.parse(result.stdout);
  assert.ok(isPlainObject(parsed));
  const items: unknown = doctor ? parsed.checks : parsed.steps;
  assert.ok(Array.isArray(items));
  const allowed = doctor
    ? ["ok", "warn", "fail"]
    : command.includes("--dry-run")
      ? remove
        ? ["ok", "pending"]
        : ["ok", "pending", "manual"]
      : ["ok", "pending", "manual", "applied", "blocked", "failed"];
  const rows = items.map((row: unknown) => {
    assert.ok(isPlainObject(row));
    assert.ok(typeof row.id === "string" && typeof row.status === "string" && allowed.includes(row.status));
    assert.ok(typeof row.detail === "string" && row.detail.length > 0, row.id);
    if (!doctor) {
      assert.ok(Array.isArray(row.commands));
      for (const argv of row.commands)
        assert.ok(Array.isArray(argv) && argv.length > 0 && argv.every((arg) => typeof arg === "string"));
    }
    coverage.add(`${doctor ? "doctor" : "step"} ${row.id} ${row.status}`);
    return { id: row.id, status: row.status };
  });
  const ids = rows.map((row) => row.id);
  if (doctor) assert.deepEqual(ids.sort(), DOCTOR_IDS);
  else assert.deepEqual(ids, remove ? REMOVE_ORDER : STEP_IDS);
  if (parsed.rule !== undefined) {
    assert.ok(!doctor && !remove && isPlainObject(parsed.rule) && typeof parsed.rule.text === "string");
    assert.equal(parsed.rule.bytes, Buffer.byteLength(parsed.rule.text));
  }
  if (remove)
    assert.ok(
      Array.isArray(parsed.notes) && parsed.notes.length > 0 && parsed.notes.every((note) => typeof note === "string"),
    );
  assert.equal(result.stderr, "");
  const failure = rows.some((row) => ["failed", "blocked", "fail"].includes(row.status));
  assert.equal(result.code, failure ? 1 : 0, result.command);
  return rows;
}

async function run(world: World, args: string[], captures?: Capture[]): Promise<StatusRow[]> {
  const { machine, host } = world;
  const before = machine.mutations.length;
  const calls = host.calls.length;
  const result = await machineCli(host, args);
  if (args[0] === "doctor" || args.includes("--dry-run"))
    assert.equal(machine.mutations.length, before, args.join(" "));
  const capture = { ...result, command: args.join(" ") };
  if (captures) {
    const device = deviceIdOf(machine);
    const scratch = scratchNames(machine, host.calls.slice(calls));
    const stdout = normalise(result.stdout, machine, device, scratch);
    const stderr = normalise(result.stderr, machine, device, scratch);
    captures.push({ ...capture, stdout, stderr });
  }
  if (!args.includes("--json")) return [];
  assertNoHostLeaks(world, result.stdout);
  return contract(args, capture);
}

const fresh =
  (options: MachineOptions = {}, env: Record<string, string> = {}) =>
  (t: TestContext): World => {
    guardRealEnvironment(t);
    const machine = fakeMachine(t, options);
    return { machine, host: machine.host({ env }) };
  };

/** `install --apply all` already run, ssh finds the launcher, the service lock held as a running service holds it. */
async function installed(
  t: TestContext,
  options: MachineOptions = {},
  env: Record<string, string> = {},
  via: readonly string[] = [],
): Promise<World> {
  const world = fresh({ frameworks: { dsh: true }, ...options }, env)(t);
  const done = await machineCli(world.host, ["install", "--apply", "all", ...via]);
  assert.equal(done.code, 0, done.stdout);
  world.machine.state.sshAgentWhisker = launcherOf(world.machine.homeDir);
  const lock = join(world.machine.homeDir, ".agent-whisker", "run", "service.lock");
  closeSync(openSync(lock, "a", 0o600));
  const db = new DatabaseSync(lock, { timeout: 0 });
  db.exec("BEGIN EXCLUSIVE");
  t.after(() => db.close());
  world.machine.mutations.length = 0;
  return world;
}

/** An installed machine, then one unit made different from what install wrote. */
const changed =
  (change: (world: World) => void | Promise<void>, options: MachineOptions = {}) =>
  async (t: TestContext): Promise<World> => {
    const world = await installed(t, options);
    await change(world);
    return world;
  };

/** The Antigravity plugin's copy, as agy keeps it, at a version and with an edit. */
function agyCopy(machine: FakeMachine, version: string, edit: boolean, source = "antigravity"): void {
  const dir = agyPluginDir(machine.homeDir, "agent-whisker");
  rmSync(dir, { recursive: true, force: true });
  cpSync(source === "claude-code" ? CLAUDE_PLUGIN_DIR : ANTIGRAVITY_PLUGIN_DIR, dir, { recursive: true });
  const manifest = join(dir, "plugin.json");
  const text = existsSync(manifest) ? readFileSync(manifest, "utf8") : '{ "name": "agent-whisker", "version": "" }\n';
  writeFileSync(manifest, text.replace(/"version": "[^"]*"/, `"version": "${version}"`));
  if (edit) writeFileSync(join(dir, "README.md"), "Someone else's copy.\n");
  machine.state.agyPlugins = [{ name: "agent-whisker", version, enabled: true, source }];
}

const BLOCK_BEGIN = "<!-- agent-whisker:begin -->";
const BLOCK_END = "<!-- agent-whisker:end -->";

const dshSkillDir = (machine: FakeMachine) => join(machine.homeDir, ".dsh", "skills", "task-state");

/** Windows: the same machine through windowsHost; the steps built there applied when asked. */
const BUILT_ON_WINDOWS = [
  "wrapper",
  "init",
  "mcp-claude",
  "mcp-codex",
  "mcp-pi",
  "mcp-antigravity",
  "mcp-dsh",
  "claude-plugin",
  "codex-plugin",
  "antigravity-plugin",
];
const windows =
  (applied: boolean, env: Record<string, string> = {}) =>
  async (t: TestContext): Promise<World> => {
    guardRealEnvironment(t);
    const machine = fakeMachine(t, { frameworks: { dsh: true } });
    const host = windowsHost(machine, { env });
    if (applied) {
      mkdirSync(join(machine.homeDir, ".local", "state", "agent-whisker-task"), { recursive: true });
      const done = await machineCli(host, ["install", "--apply", BUILT_ON_WINDOWS.join(",")]);
      assert.equal(done.code, 0, done.stdout);
      machine.mutations.length = 0;
    }
    return { machine, host };
  };

const ALL: MachineOptions = { frameworks: { dsh: true } };
const WINDOWS_PENDING: StepId[] = [
  "herdr-pi",
  "pi-package",
  "dsh-plugin",
  "dsh-skill",
  "rules-codex",
  "rules-pi",
  "rules-antigravity",
  "rules-dsh",
  "herdr-plugin",
  "herdr-mod",
];
const WINDOWS_WARN = ["pi", "claude-plugin", "pi-package", "dsh-plugin", "hook-node", "rules", "herdr-mod", "ssh"];

const STATES: State[] = [
  // Fresh machines: nothing of agent-whisker installed, the store not initialised.
  { name: "fresh", make: fresh(ALL), apply: true, remove: true },
  { name: "fresh-all-programs-json-apply", make: fresh(ALL), apply: true, remove: true },
  { name: "fresh-default-no-dsh", make: fresh(), apply: true },
  { name: "fresh-no-programs", make: fresh(onlyPrograms()), apply: true },
  { name: "fresh-only-claude", make: fresh(onlyPrograms("claude")), apply: true },
  { name: "fresh-only-codex", make: fresh(onlyPrograms("codex")), apply: true },
  { name: "fresh-only-pi", make: fresh(onlyPrograms("pi")), apply: true },
  { name: "fresh-only-agy", make: fresh(onlyPrograms("agy")), apply: true },
  { name: "fresh-only-dsh", make: fresh(onlyPrograms("dsh")), apply: true },
  { name: "fresh-no-claude", make: fresh({ frameworks: { claude: false, dsh: true } }) },
  { name: "fresh-no-codex", make: fresh({ frameworks: { codex: false, dsh: true } }) },
  { name: "fresh-no-pi", make: fresh({ frameworks: { pi: false, dsh: true } }) },
  { name: "fresh-no-agy", make: fresh({ frameworks: { agy: false, dsh: true } }) },
  {
    name: "fresh-no-magpie-no-herdr",
    make: fresh({ frameworks: { magpie: false, herdr: false, "herdr-app": false, hc: false, dsh: true } }),
  },
  { name: "fresh-no-herdr-app-home", make: fresh({ ...ALL, appHome: false }) },
  {
    name: "fresh-no-converters",
    make: fresh({
      ...ALL,
      converters: {
        pdftotext: false,
        qpdf: false,
        pandoc: false,
        python: false,
        python3: false,
        tesseract: false,
        pdftoppm: false,
      },
    }),
  },
  { name: "fresh-no-login-node", manual: ["node"], fail: ["pi"], make: fresh({ ...ALL, loginNode: null }) },
  { name: "fresh-login-node-24", manual: ["node"], make: fresh({ ...ALL, loginNode: "24" }) },
  { name: "fresh-agents-claude", make: fresh(ALL, { [LIST]: "claude" }), apply: true },
  { name: "fresh-agents-claude-codex", make: fresh(ALL, { [LIST]: "claude,codex" }) },
  { name: "fresh-agents-dsh-only", make: fresh(ALL, { [LIST]: "dsh" }) },
  {
    name: "wrapper-applied-store-not-initialised",
    make: async (t) => {
      const world = fresh(ALL)(t);
      const done = await machineCli(world.host, ["install", "--apply", "wrapper"]);
      assert.equal(done.code, 0, done.stdout);
      world.machine.mutations.length = 0;
      return world;
    },
    apply: true,
  },

  // Installed machines.
  { name: "applied", make: (t) => installed(t), remove: true },
  { name: "installed-agents-claude-codex", make: (t) => installed(t, {}, { [LIST]: "claude,codex" }) },
  {
    name: "installed-service-not-running",
    warnAfterApply: ["ssh"],
    pending: ["service"],
    warn: ["service", "ssh"],
    apply: true,
    make: changed(({ machine }) => {
      machine.state.loaded = false;
      machine.state.sshAgentWhisker = null;
    }),
  },
  {
    name: "installed-login-node-none",
    manual: ["node"],
    warn: ["hook-node"],
    fail: ["pi"],
    make: changed(({ machine }) => {
      machine.state.loginNode = null;
    }),
  },
  { name: "applied-via-magpie", make: (t) => installed(t, {}, {}, ["--via", "magpie"]), remove: true },

  // One unit at a time made older, disabled, from elsewhere or different.
  {
    name: "unit-claude-plugin-disabled",
    unchangedOnApply: true,
    warn: ["claude-plugin"],
    apply: true,
    make: changed(({ machine }) => {
      for (const plugin of machine.state.claudePlugins) plugin.enabled = false;
    }),
  },
  {
    name: "unit-claude-plugin-missing",
    pending: ["claude-plugin"],
    warn: ["claude-plugin"],
    apply: true,
    make: changed(({ machine }) => {
      machine.state.claudePlugins = [];
    }),
  },
  {
    name: "unit-claude-plugin-from-elsewhere",
    pending: ["claude-plugin"],
    warn: ["claude-plugin"],
    refused: "claude-plugin",
    apply: true,
    make: changed(({ machine }) => {
      for (const plugin of machine.state.claudePlugins) plugin.readFromFolder = "/opt/elsewhere/agent-whisker";
    }),
  },
  {
    name: "unit-codex-plugin-older",
    pending: ["codex-plugin", "rules-codex"],
    warn: ["codex-plugin", "rules"],
    apply: true,
    make: changed(({ machine }) => {
      for (const plugin of machine.state.codexPlugins) plugin.version = "0.0.1";
    }),
  },
  {
    name: "unit-codex-plugin-disabled",
    unchangedOnApply: true,
    pending: ["rules-codex"],
    warn: ["codex-plugin"],
    apply: true,
    make: changed(({ machine }) => {
      for (const plugin of machine.state.codexPlugins) plugin.enabled = false;
    }),
  },
  {
    name: "unit-codex-marketplace-other-folder",
    pending: ["codex-plugin", "rules-codex"],
    warn: ["codex-plugin"],
    refused: "codex-plugin",
    apply: true,
    make: changed(({ machine }) => {
      machine.state.codexMarketplaces = [{ name: "agent-whisker", source: "/src/other" }];
      machine.state.codexPlugins = [];
    }),
  },
  {
    name: "unit-codex-plugin-other-checkout",
    pending: ["codex-plugin", "rules-codex"],
    warn: ["codex-plugin", "rules"],
    refused: "codex-plugin",
    apply: true,
    make: changed(({ machine }) => {
      machine.state.codexMarketplaces = [{ name: "agent-whisker", source: "/src/other" }];
      machine.state.codexPlugins = [
        {
          id: "agent-whisker@agent-whisker",
          version: PLUGIN_VERSION,
          enabled: true,
          path: "/src/other/packages/claude-plugin",
          marketplace: "/src/other",
        },
      ];
    }),
  },
  {
    name: "unit-codex-plugin-other-marketplace",
    pending: ["codex-plugin", "rules-codex"],
    warn: ["codex-plugin", "rules"],
    refused: "codex-plugin",
    apply: true,
    make: changed(({ machine }) => {
      machine.state.codexMarketplaces = [{ name: "made-up-market", source: "/src/market" }];
      machine.state.codexPlugins = [
        {
          id: "agent-whisker@made-up-market",
          version: "1.0.0",
          enabled: true,
          path: "/src/market/agent-whisker",
          marketplace: "/src/market",
        },
      ];
    }),
  },
  {
    name: "unit-antigravity-plugin-older",
    pending: ["antigravity-plugin", "rules-antigravity"],
    warn: ["antigravity-plugin", "rules"],
    apply: true,
    make: changed(({ machine }) => agyCopy(machine, "0.0.1", false)),
  },
  {
    name: "unit-antigravity-plugin-edited",
    pending: ["antigravity-plugin", "rules-antigravity"],
    warn: ["antigravity-plugin", "rules"],
    refused: "antigravity-plugin",
    apply: true,
    make: changed(({ machine }) => agyCopy(machine, PLUGIN_VERSION, true)),
  },
  {
    name: "unit-antigravity-plugin-converted",
    pending: ["antigravity-plugin", "rules-antigravity"],
    warn: ["antigravity-plugin", "rules"],
    refused: "antigravity-plugin",
    apply: true,
    make: changed(({ machine }) => agyCopy(machine, PLUGIN_VERSION, false, "claude-code")),
  },
  {
    name: "unit-antigravity-plugin-disabled",
    unchangedOnApply: true,
    pending: ["rules-antigravity"],
    warn: ["antigravity-plugin"],
    apply: true,
    make: changed(({ machine }) => {
      for (const plugin of machine.state.agyPlugins) plugin.enabled = false;
    }),
  },
  {
    name: "unit-dsh-skill-older",
    pending: ["dsh-skill"],
    warn: ["rules"],
    refused: "dsh-skill",
    apply: true,
    make: changed(({ machine }) => {
      writeFileSync(join(dshSkillDir(machine), "SKILL.md"), "---\nname: task-state\n---\nAn older text.\n");
    }),
  },
  {
    name: "unit-dsh-skill-foreign-file",
    pending: ["dsh-skill"],
    warn: ["rules"],
    refused: "dsh-skill",
    apply: true,
    make: changed(({ machine }) => {
      writeFileSync(join(dshSkillDir(machine), "notes.md"), "Mine.\n");
    }),
  },
  {
    name: "unit-pi-package-missing",
    pending: ["pi-package", "rules-pi"],
    warn: ["pi-package"],
    apply: true,
    make: changed(({ machine }) => {
      machine.state.piPackages = [];
    }),
  },
  {
    name: "unit-pi-package-older-git-copy",
    pending: ["pi-package", "rules-pi"],
    warn: ["pi-package", "rules"],
    refused: "pi-package",
    apply: true,
    make: changed(({ machine }) => {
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
      machine.state.piPackages = [{ source: "git:github.com/example/agent-whisker", path: copy }];
    }),
  },
  {
    name: "unit-herdr-mod-different",
    pending: ["herdr-mod"],
    warn: ["herdr-mod"],
    refused: "herdr-mod",
    apply: true,
    make: changed(({ machine }) => {
      writeFileSync(join(machine.modTarget, "main.js"), "// somebody else's main\n");
    }),
  },
  {
    name: "unit-herdr-plugin-missing",
    pending: ["herdr-plugin"],
    apply: true,
    make: changed(({ machine }) => {
      machine.state.herdrPlugins = [];
    }),
  },
  {
    name: "unit-herdr-pi-missing",
    pending: ["herdr-pi"],
    apply: true,
    make: changed(({ machine }) => {
      machine.state.herdrPi = "not installed";
    }),
  },

  // MCP entries, the launcher and the rules files.
  {
    name: "mcp-claude-other-command",
    pending: ["mcp-claude"],
    warn: ["mcp-claude"],
    refused: "mcp-claude",
    apply: true,
    make: changed(({ machine }) => {
      if (machine.state.claude !== null) machine.state.claude.command = "/opt/elsewhere/bin/agent-whisker";
    }),
  },
  {
    name: "mcp-claude-missing",
    pending: ["mcp-claude"],
    warn: ["mcp-claude"],
    apply: true,
    make: changed(({ machine }) => {
      machine.state.claude = null;
    }),
  },
  {
    name: "mcp-codex-disabled",
    unchangedOnApply: true,
    warn: ["mcp-codex"],
    apply: true,
    make: changed(({ machine }) => {
      machine.state.codexEnabled = false;
    }),
  },
  {
    name: "mcp-codex-other-command",
    pending: ["mcp-codex"],
    warn: ["mcp-codex"],
    refused: "mcp-codex",
    apply: true,
    make: changed(({ machine }) => {
      if (machine.state.codex !== null) machine.state.codex.command = "/opt/elsewhere/bin/agent-whisker";
    }),
  },
  {
    name: "mcp-pi-other-command",
    pending: ["mcp-pi"],
    warn: ["mcp-pi"],
    refused: "mcp-pi",
    apply: true,
    make: changed(({ machine }) => {
      writeMcpFile(piMcpFile(machine.homeDir), {
        "agent-whisker": { command: "/opt/elsewhere/bin/agent-whisker", args: ["mcp"] },
      });
    }),
  },
  {
    name: "launcher-foreign",
    pending: ["wrapper"],
    warn: ["wrapper"],
    refused: "wrapper",
    apply: true,
    make: changed(({ machine }) => {
      writeFileSync(launcherOf(machine.homeDir), "#!/bin/sh\necho not install's\n");
    }),
  },
  {
    name: "launcher-points-to-missing-node",
    pending: ["wrapper"],
    fail: ["wrapper"],
    apply: true,
    make: changed(({ machine }) => {
      writeFileSync(
        launcherOf(machine.homeDir),
        `#!/bin/sh\nexec "${join(machine.sys, "gone", "node")}" "${join(REPO_DIR, "packages", "cli", "src", "main.ts")}" "$@"\n`,
      );
    }),
  },
  {
    name: "rules-codex-second-copy",
    unchangedOnApply: true,
    pending: ["rules-codex"],
    warn: ["rules"],
    apply: true,
    make: changed(({ machine }) => {
      fileAt(join(machine.homeDir, ".codex", "AGENTS.md"), `Mine.\n\n${BLOCK_BEGIN}\nAn older line.\n${BLOCK_END}\n`);
    }),
  },
  {
    name: "rules-dsh-block-older",
    unchangedOnApply: true,
    pending: ["rules-dsh"],
    warn: ["rules"],
    apply: true,
    make: changed(({ machine }) => {
      fileAt(join(machine.homeDir, ".dsh", "AGENTS.md"), `Mine.\n\n${BLOCK_BEGIN}\nAn older line.\n${BLOCK_END}\n`);
    }),
  },
  {
    name: "rules-dsh-block-broken",
    unchangedOnApply: true,
    pending: ["rules-dsh"],
    warn: ["rules"],
    apply: true,
    make: changed(({ machine }) => {
      fileAt(join(machine.homeDir, ".dsh", "AGENTS.md"), `Mine.\n\n${BLOCK_BEGIN}\nNo end line.\n`);
    }),
  },
  {
    name: "rules-dsh-block-removed",
    apply: true,
    make: changed(({ machine }) => {
      fileAt(join(machine.homeDir, ".dsh", "AGENTS.md"), "Mine.\n");
    }),
  },

  // Windows.
  { name: "windows-fresh", manual: ["rules-claude"], make: windows(false), apply: true },
  { name: "windows-fresh-json-apply", manual: ["rules-claude"], make: windows(false), apply: true },
  {
    name: "windows-applied",
    pending: WINDOWS_PENDING,
    manual: ["rules-claude"],
    warn: WINDOWS_WARN,
    make: windows(true),
    remove: true,
  },
  {
    name: "windows-applied-agents-claude",
    pending: ["herdr-plugin", "herdr-mod"],
    manual: ["rules-claude"],
    warn: WINDOWS_WARN,
    make: windows(true, { [LIST]: "claude" }),
  },
];

// ---------------------------------------------------------------------------
// Test
// ---------------------------------------------------------------------------

function withStatus(rows: StatusRow[], status: string): string[] {
  return rows.filter((row) => row.status === status).map((row) => row.id);
}

function freshStatuses({ machine, host }: World, wrapperReady: boolean) {
  const { frameworks, loginNode, converters } = machine.state;
  const enabled = host.env[LIST]?.split(",");
  const windows = host.platform === "win32";
  const pending = ["init", "service"];
  const warn = ["ssh", "store"];
  if (!wrapperReady) {
    pending.push("wrapper");
    warn.push("wrapper");
  }
  if (!windows) warn.push("service");
  else warn.push("pi");
  if (windows || !loginNode) warn.push("hook-node");
  if (Object.values(converters).every((value) => value === null)) warn.push("convert");
  for (const agent of ["claude", "codex", "pi", "antigravity", "dsh"] as const) {
    if (!frameworks[agent === "antigravity" ? "agy" : agent] || (enabled && !enabled.includes(agent))) continue;
    const unit = agent === "pi" ? "pi-package" : `${agent}-plugin`;
    pending.push(`mcp-${agent}`, unit);
    warn.push(`mcp-${agent}`, unit);
    if (agent !== "claude") pending.push(`rules-${agent}`);
    if (agent === "dsh") {
      pending.push("dsh-skill");
      warn.push("rules");
    }
  }
  if (frameworks.herdr) {
    pending.push("herdr-plugin", "herdr-mod");
    warn.push("herdr-mod");
    if (!enabled || enabled.includes("pi")) pending.push("herdr-pi");
  }
  return { pending, warn };
}

function isFresh(state: State) {
  return state.name.includes("fresh") || state.name === "wrapper-applied-store-not-initialised";
}

function checkInitial(state: State, world: World, plan: StatusRow[], doctor: StatusRow[], removal: StatusRow[]) {
  const wrapperReady = state.name === "wrapper-applied-store-not-initialised";
  const expected = isFresh(state) ? freshStatuses(world, wrapperReady) : state;
  if (isFresh(state)) assert.deepEqual(withStatus(removal, "pending"), wrapperReady ? ["wrapper"] : []);
  assert.deepEqual(new Set(withStatus(plan, "pending")), new Set(expected.pending));
  assert.deepEqual(withStatus(plan, "manual"), state.manual ?? []);
  assert.deepEqual(new Set(withStatus(doctor, "warn")), new Set(expected.warn));
  assert.deepEqual(withStatus(doctor, "fail"), state.fail ?? []);
}

function checkAfterApply(state: State, world: World, plan: StatusRow[], doctor: StatusRow[]) {
  const windows = world.host.platform === "win32";
  const unchanged = state.unchangedOnApply || state.refused;
  const pending: readonly string[] = windows ? WINDOWS_PENDING : unchanged ? (state.pending ?? []) : [];
  const warn = windows
    ? WINDOWS_WARN
    : isFresh(state)
      ? ["service", "ssh"]
      : unchanged
        ? state.warn
        : state.warnAfterApply;
  assert.deepEqual(new Set(withStatus(doctor, "warn")), new Set(warn));
  assert.deepEqual(withStatus(doctor, "fail"), []);
  for (const row of plan) {
    const status = pending.includes(row.id) ? "pending" : state.manual?.some((id) => id === row.id) ? "manual" : "ok";
    assert.equal(row.status, status, `${state.name} after apply: ${row.id}`);
  }
}

for (const state of STATES) {
  test(`install/doctor ${GOLDENS.has(state.name) ? "golden" : "contract"}: ${state.name}`, {
    skip: state.name.startsWith("windows") ? false : MADE_UP_MACOS,
  }, async (t) => {
    const world = await state.make(t);
    const captures = GOLDENS.has(state.name) && process.platform !== "win32" ? ([] as Capture[]) : undefined;
    if (!captures) distinguishHostVersion(world);
    const read = async (args: string[]) => {
      if (captures) await run(world, args, captures);
      return run(world, [...args, "--json"], captures);
    };
    const plan = await read(["install", "--dry-run"]);
    const doctor = await read(["doctor"]);
    checkInitial(state, world, plan, doctor, await read(["install", "--remove", "all", "--dry-run"]));
    if (state.apply) {
      const args = ["install", "--apply", "all"];
      if (captures) await run(world, args, captures);
      else {
        const rows = await run(world, [...args, "--json"]);
        assert.deepEqual(withStatus(rows, "failed"), state.refused ? [state.refused] : []);
        assert.deepEqual(withStatus(rows, "blocked"), []);
      }
      if (captures) await run(world, ["install", "--dry-run"], captures);
      const after = await run(world, ["install", "--dry-run", "--json"]);
      checkAfterApply(state, world, after, await read(["doctor"]));
    }
    if (state.remove) {
      const removed = await run(
        world,
        captures ? ["install", "--remove", "all"] : ["install", "--remove", "all", "--json"],
        captures,
      );
      if (!captures) assert.ok(removed.every((row) => row.status === "ok" || row.status === "applied"));
      if (captures) await run(world, ["doctor"], captures);
      const checks = await run(world, ["doctor", "--json"]);
      assert.deepEqual(withStatus(checks, "fail"), []);
      assert.equal(checks.find((row) => row.id === "wrapper")?.status, "warn");
      assert.equal(checks.find((row) => row.id === "store")?.status, "ok");
    }
    assertKnownCommandsOnly(world.machine);
    if (captures) compare(state.name, captures.map(captureText).join(""));
  });
}

/** Writes the golden when UPDATE_GOLDEN=1; otherwise compares and names the first differing line. */
function compare(name: string, actual: string): void {
  const path = join(GOLDEN_DIR, `${name}.txt`);
  if (UPDATE) {
    mkdirSync(GOLDEN_DIR, { recursive: true });
    writeFileSync(path, actual);
    return;
  }
  assert.ok(existsSync(path), `${name}: no golden at ${path}; run with UPDATE_GOLDEN=1`);
  const expected = readFileSync(path, "utf8");
  if (expected === actual) return;
  const want = expected.split("\n");
  const got = actual.split("\n");
  let at = 0;
  while (at < want.length && at < got.length && want[at] === got[at]) at++;
  assert.fail(
    `${name}: output differs from its golden at line ${at + 1}\n  golden: ${want[at] ?? "(end of file)"}\n  actual: ${got[at] ?? "(end of file)"}`,
  );
}

test("the six text goldens stay within their byte budget", () => {
  const files = readdirSync(GOLDEN_DIR).sort();
  assert.deepEqual(files, ["COVERAGE.txt", ...[...GOLDENS].map((name) => `${name}.txt`)].sort());
  assert.ok(files.reduce((sum, name) => sum + statSync(join(GOLDEN_DIR, name)).size, 0) < 300_000);
});

test("the JSON matrix retains every install step and observed doctor status", { skip: MADE_UP_MACOS }, () => {
  const expected = COVERAGE.trimEnd()
    .split("\n")
    .flatMap((line) => {
      const [key, statuses] = line.split(": ");
      assert.ok(key && statuses);
      return statuses.split(" ").map((status) => `${key} ${status}`);
    });
  assert.deepEqual(coverage, new Set(expected));
  for (const id of STEP_IDS)
    assert.ok(
      expected.some((key) => key.startsWith(`step ${id} `)),
      id,
    );
});
