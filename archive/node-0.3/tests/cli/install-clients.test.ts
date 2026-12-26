// Tests for install's per-client MCP steps: direct registration through each client's own
// command by default, Magpie only when its entry already lists the client or with --via magpie, and nothing replaced,
// removed or guessed. Every client is faked through Host on a fake machine.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, sep } from "node:path";
import { type TestContext, test } from "node:test";
import { CLIENTS, lookClient } from "../../packages/cli/src/install/clients.ts";
import { fakeHost } from "../helpers/fake-host.ts";
import { tempRoot } from "./cli-helpers.ts";
import {
  agyListText,
  agyMcpFile,
  assertKnownCommandsOnly,
  CLIENT_REMOVES,
  clientAdds,
  fakeMachine,
  guardRealEnvironment,
  installJson,
  launcherOf,
  MADE_UP_MACOS,
  MCP_STEPS,
  machineCli,
  mcpFileEntry,
  onlyPrograms,
  piMcpFile,
  statuses,
  writeMcpFile,
} from "./fake-machine.ts";

/** Commands as details show them: shell-quoted (the test's own copy of the rule). */
const shown = (argv: readonly string[]) =>
  argv.map((word) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`)).join(" ");

/** The program and the name each MCP step's messages use. */
const CLIENT: Record<(typeof MCP_STEPS)[number], { program: string; name: string }> = {
  "mcp-claude": { program: "claude", name: "Claude Code" },
  "mcp-codex": { program: "codex", name: "Codex" },
  "mcp-pi": { program: "pi", name: "pi" },
  "mcp-antigravity": { program: "agy", name: "Antigravity" },
};

const ROUTER = ["magpie", "library", "mcp", "router", "agent-whisker", "direct"];
const magpieAdd = (launcher: string, agents: string) => [
  "magpie",
  "library",
  "mcp",
  "add",
  "agent-whisker",
  launcher,
  "mcp",
  `agents=${agents}`,
  "--local",
];
const magpieAgents = (list: string) => ["magpie", "library", "mcp", "agents", "agent-whisker", list];
const SHOW = "magpie library mcp show agent-whisker";
const SYNCS_WHOLE_LIBRARY =
  "after any change magpie writes its whole library into every agent's configuration, not only this entry";

/** Every argument list a client entry may hold: what the fake machine records for one client. */
function entryOf(machine: ReturnType<typeof fakeMachine>, step: (typeof MCP_STEPS)[number]): unknown {
  if (step === "mcp-claude") return machine.state.claude;
  if (step === "mcp-codex") return machine.state.codex;
  if (step === "mcp-pi") return mcpFileEntry(piMcpFile(machine.homeDir));
  const { disabled, ...entry } = (mcpFileEntry(agyMcpFile(machine.homeDir)) ?? {}) as Record<string, unknown>;
  assert.equal(disabled, false, "agy writes disabled: false");
  return entry;
}

// A person who has one agent program and neither Magpie nor Herdr gets the launcher, a store, the service and the MCP
// server registered at user level through that program's own command; the other clients' steps, pi-package and the
// Herdr steps have nothing to do; Magpie is never asked; a second run does nothing.
test("a machine with one agent program and nothing else is set up through that program alone", {
  skip: MADE_UP_MACOS,
}, async (t: TestContext) => {
  guardRealEnvironment(t);
  for (const step of MCP_STEPS) {
    const { program } = CLIENT[step];
    const machine = fakeMachine(t, onlyPrograms(program as "claude"));
    const host = machine.host();
    const launcher = launcherOf(machine.homeDir);
    const add = clientAdds(launcher)[step];

    const looked = await installJson(host, ["--dry-run"]);
    assert.equal(looked.code, 0, looked.result.stdout);
    for (const entry of looked.steps)
      assert.ok(!["failed", "blocked"].includes(entry.status), `${program}: ${entry.id}`);
    assert.equal(looked.byId.frameworks?.status, "ok", looked.byId.frameworks?.detail ?? "");
    assert.equal(looked.byId[step]?.status, "pending");
    assert.deepEqual(looked.byId[step]?.commands, [add]);
    const detail = looked.byId[step]?.detail ?? "";
    assert.ok(detail.startsWith(`${CLIENT[step].name} has no agent-whisker server; would run: ${shown(add)}`), detail);
    assert.ok(detail.endsWith(`; to do it: agent-whisker install --apply ${step}`), detail);
    assert.ok(!detail.includes(SYNCS_WHOLE_LIBRARY), "a direct registration syncs no Magpie library");
    for (const other of MCP_STEPS.filter((entry) => entry !== step)) {
      assert.equal(looked.byId[other]?.status, "ok", other);
      assert.equal(looked.byId[other]?.detail, `${CLIENT[other].program} is not installed; nothing to do`);
    }
    if (program !== "pi") {
      assert.equal(looked.byId["pi-package"]?.status, "ok");
      assert.equal(looked.byId["pi-package"]?.detail, "pi is not installed; nothing to do");
    }
    for (const id of ["herdr-pi", "herdr-plugin", "herdr-mod"]) assert.equal(looked.byId[id]?.status, "ok", id);

    const all = await installJson(host, ["--apply", "all"]);
    assert.equal(all.code, 0, all.result.stdout);
    const expected: Record<string, string> = {
      node: "ok",
      frameworks: "ok",
      sessions: "ok",
      wrapper: "applied",
      init: "applied",
      "herdr-pi": "ok",
      "pi-package": program === "pi" ? "applied" : "ok",
      "mcp-claude": "ok",
      "mcp-codex": "ok",
      "mcp-pi": "ok",
      "mcp-antigravity": "ok",
      "mcp-dsh": "ok",
      "claude-plugin": program === "claude" ? "applied" : "ok",
      "codex-plugin": program === "codex" ? "applied" : "ok",
      "antigravity-plugin": program === "agy" ? "applied" : "ok",
      "dsh-skill": "ok",
      "dsh-plugin": "ok",
      "rules-claude": "ok",
      "rules-codex": "ok",
      "rules-pi": "ok",
      "rules-antigravity": "ok",
      "rules-dsh": "ok",
      "herdr-plugin": "ok",
      "herdr-mod": "ok",
      service: "applied",
    };
    expected[step] = "applied";
    // `all` installs the program's unit, which gives the rule block's text, so no rules step has a block to add.
    assert.deepEqual(statuses(all.steps), expected);
    assert.deepEqual(all.byId[step]?.commands, [add]);
    assert.equal(
      all.byId[step]?.detail,
      `${CLIENT[step].name} runs ${shown([launcher, "mcp"])} as agent-whisker, registered directly`,
    );
    assert.deepEqual(entryOf(machine, step), { command: launcher, args: ["mcp"] });
    assert.deepEqual(
      host.calls.filter((call) => call.command === "magpie"),
      [],
      "Magpie is never asked on a machine without it",
    );
    assert.ok(!machine.mutations.some((entry) => entry.includes("--env")), "no client entry carries an environment");
    if (program !== "pi") assert.ok(!host.calls.some((call) => call.command === "pi"), "pi is never run without pi");

    const mutations = [...machine.mutations];
    const again = await installJson(host, ["--apply", "all"]);
    assert.equal(again.code, 0);
    for (const entry of again.steps) {
      assert.equal(
        entry.status,
        expected[entry.id] === "pending" ? "pending" : "ok",
        `${program} second run: ${entry.id}`,
      );
    }
    assert.deepEqual(machine.mutations, mutations, "the second run changes nothing");
    assertKnownCommandsOnly(machine);
  }
});

// The Magpie rule: a client goes through Magpie when Magpie's entry already lists it under one of its names, and then
// no direct entry is read or added. With an entry that lists agy, antigravity, claude, codex and pi beside other
// programs' names, which are ignored, all four clients come out "through Magpie" with nothing to run, and Magpie's
// entry is read once per run. A list that names some clients only leaves the others direct.
test("where Magpie already serves the entry, those clients go through Magpie and nothing runs", {
  skip: MADE_UP_MACOS,
}, async (t: TestContext) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t);
  const host = machine.host();
  const launcher = launcherOf(machine.homeDir);
  assert.equal((await installJson(host, ["--apply", "wrapper,init"])).code, 0);
  const listed = ["agy", "antigravity", "claude", "codex", "devin", "dsh", "pi"];
  machine.state.magpie = { command: launcher, args: ["mcp"], agents: listed, local: true, hub: "direct" };
  machine.mutations.length = 0;

  const from = host.calls.length;
  const owner = await installJson(host, ["--apply", "mcp"]);
  assert.equal(owner.code, 0, owner.result.stdout);
  for (const step of MCP_STEPS) {
    assert.equal(owner.byId[step]?.status, "ok", step);
    assert.equal(
      owner.byId[step]?.detail,
      `${CLIENT[step].name} gets it through Magpie: magpie runs ${shown([launcher, "mcp"])} for agent-whisker, kept to this computer, direct, for ${listed.join(", ")}`,
    );
    assert.deepEqual(owner.byId[step]?.commands, []);
  }
  const later = host.calls.slice(from).map((call) => [basename(call.command), ...call.args].join(" "));
  assert.equal(later.filter((entry) => entry === SHOW).length, 1, "Magpie's entry is read once per run");
  assert.ok(!later.some((entry) => / mcp (get|add) /.test(entry)), "no client's own entry is read or added");
  assert.deepEqual(machine.mutations, []);

  // A list with only `antigravity` and `claude`: Antigravity goes through Magpie under either of its names, the others
  // are direct.
  machine.state.magpie.agents = ["antigravity", "claude"];
  const some = await installJson(host, []);
  assert.equal(some.byId["mcp-antigravity"]?.status, "ok");
  assert.ok(some.byId["mcp-antigravity"]?.detail.startsWith("Antigravity gets it through Magpie: "));
  assert.equal(some.byId["mcp-claude"]?.status, "ok");
  for (const step of ["mcp-codex", "mcp-pi"] as const) {
    assert.equal(some.byId[step]?.status, "pending", step);
    assert.deepEqual(some.byId[step]?.commands, [clientAdds(launcher)[step]]);
  }

  // Magpie without an entry: every client is direct, and nothing is asked of Magpie but its entry.
  machine.state.magpie = null;
  const direct = await installJson(host, ["--apply", "mcp"]);
  assert.equal(direct.code, 0, direct.result.stdout);
  for (const step of MCP_STEPS) assert.equal(direct.byId[step]?.status, "applied", step);
  assert.deepEqual(
    machine.mutations,
    MCP_STEPS.map((step) => clientAdds(launcher)[step].join(" ")),
    "only the four clients' own add commands ran",
  );
  assert.equal(machine.state.magpie, null);
  assertKnownCommandsOnly(machine);
});

// When Magpie is installed but its entry cannot be read, install cannot rule out that Magpie serves a client, so no
// client's action runs; the detail names Magpie's command and why.
test("a Magpie entry that cannot be read stops every client's action", {
  skip: MADE_UP_MACOS,
}, async (t: TestContext) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t);
  const host = machine.host();
  assert.equal((await installJson(host, ["--apply", "wrapper,init"])).code, 0);
  machine.mutations.length = 0;

  machine.failNext((entry) => entry === SHOW, { code: 0, stdout: "agent-whisker: ok\n" });
  const garbled = await installJson(host, ["--apply", "mcp"]);
  assert.equal(garbled.code, 1);
  for (const step of MCP_STEPS) {
    assert.equal(garbled.byId[step]?.status, "failed", step);
    assert.match(
      garbled.byId[step]?.detail ?? "",
      new RegExp(`^could not tell whether Magpie serves ${CLIENT[step].name}: unrecognised output from ${SHOW}`),
    );
    assert.deepEqual(garbled.byId[step]?.commands, []);
  }
  machine.failNext((entry) => entry === SHOW, { code: null });
  const silent = await installJson(host, []);
  for (const step of MCP_STEPS) {
    assert.equal(silent.byId[step]?.status, "pending", step);
    assert.match(silent.byId[step]?.detail ?? "", /magpie library mcp show agent-whisker did not finish/);
  }
  assert.deepEqual(machine.mutations, []);
  assertKnownCommandsOnly(machine);
});

// --via magpie: a client that Magpie does not list yet is given to Magpie (the first through `add`, the next through
// `agents`, each warned that Magpie syncs its whole library), and a client with its own entry is refused, since
// Magpie would write over it. Without Magpie the option is refused.
test("--via magpie gives each client to Magpie and refuses one that has its own entry", {
  skip: MADE_UP_MACOS,
}, async (t: TestContext) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t);
  const host = machine.host();
  const launcher = launcherOf(machine.homeDir);
  assert.equal((await installJson(host, ["--apply", "wrapper,init"])).code, 0);
  const own = { command: "/opt/elsewhere/bin/agent-whisker", args: ["mcp"] };
  machine.state.codex = { ...own };
  machine.mutations.length = 0;

  const looked = await installJson(host, ["--via", "magpie"]);
  assert.equal(looked.byId["mcp-claude"]?.status, "pending");
  assert.deepEqual(looked.byId["mcp-claude"]?.commands, [magpieAdd(launcher, "claude"), ROUTER]);
  assert.ok(looked.byId["mcp-claude"]?.detail.endsWith(`; ${SYNCS_WHOLE_LIBRARY}`), looked.byId["mcp-claude"]?.detail);

  const via = await installJson(host, ["--via", "magpie", "--apply", "mcp"]);
  assert.equal(via.code, 1, via.result.stdout);
  assert.equal(via.byId["mcp-claude"]?.status, "applied");
  assert.deepEqual(via.byId["mcp-claude"]?.commands, [magpieAdd(launcher, "claude"), ROUTER]);
  assert.equal(via.byId["mcp-codex"]?.status, "failed");
  const refused = via.byId["mcp-codex"]?.detail ?? "";
  assert.ok(refused.includes("Codex has its own agent-whisker entry"), refused);
  assert.ok(refused.includes(CLIENT_REMOVES["mcp-codex"]) && refused.includes("leave out --via magpie"), refused);
  assert.deepEqual(via.byId["mcp-codex"]?.commands, []);
  assert.equal(via.byId["mcp-pi"]?.status, "applied");
  assert.deepEqual(via.byId["mcp-pi"]?.commands, [magpieAgents("claude,pi")]);
  assert.equal(via.byId["mcp-antigravity"]?.status, "applied");
  assert.deepEqual(via.byId["mcp-antigravity"]?.commands, [magpieAgents("agy,antigravity,claude,pi")]);
  assert.deepEqual(machine.state.magpie?.agents, ["agy", "antigravity", "claude", "pi"]);
  assert.deepEqual(machine.state.codex, own, "Codex's own entry is left as it was");
  assert.ok(!machine.mutations.some((entry) => / mcp add agent-whisker --/.test(entry)), "no client add ran");

  // Once Magpie lists them, the same clients are "through Magpie" without the option.
  const after = await installJson(host, []);
  for (const step of ["mcp-claude", "mcp-pi", "mcp-antigravity"] as const) assert.equal(after.byId[step]?.status, "ok");

  // Without Magpie: refused, naming what is missing.
  const alone = fakeMachine(t, onlyPrograms("claude"));
  const aloneHost = alone.host();
  assert.equal((await installJson(aloneHost, ["--apply", "wrapper,init"])).code, 0);
  const missing = await installJson(aloneHost, ["--via", "magpie", "--apply", "mcp"]);
  assert.equal(missing.byId["mcp-claude"]?.status, "failed");
  assert.match(missing.byId["mcp-claude"]?.detail ?? "", /^--via magpie was given, but magpie is not installed; /);
  assert.equal(alone.state.claude, null);
  for (const made of [machine, alone]) assertKnownCommandsOnly(made);
});

// install never replaces or removes a client's entry: codex, pi and agy would replace an entry of the same name
// without notice, so the step reads it first and, for another command, names the client's remove command instead.
// Nothing of a file is shown but the entry's command and arguments.
test("install never replaces or removes an entry a client already has", {
  skip: MADE_UP_MACOS,
}, async (t: TestContext) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t);
  const host = machine.host();
  const launcher = launcherOf(machine.homeDir);
  assert.equal((await installJson(host, ["--apply", "wrapper,init"])).code, 0);
  const elsewhere = "/opt/elsewhere/bin/agent-whisker";
  const secret = "made-up-secret-value";
  machine.state.claude = { command: elsewhere, args: ["mcp"] };
  machine.state.codex = { command: launcher, args: ["mcp", "--debug"] };
  writeMcpFile(piMcpFile(machine.homeDir), {
    "agent-whisker": {
      command: "/usr/local/bin/node",
      args: ["/src/agent-whisker/packages/cli/src/main.ts", "mcp"],
      env: { TOKEN: secret },
    },
  });
  writeMcpFile(agyMcpFile(machine.homeDir), { "agent-whisker": { command: elsewhere, args: ["mcp"] } });
  const files = [piMcpFile(machine.homeDir), agyMcpFile(machine.homeDir)].map((path) => readFileSync(path, "utf8"));
  machine.mutations.length = 0;
  const others: Record<(typeof MCP_STEPS)[number], string[]> = {
    "mcp-claude": [elsewhere, "mcp"],
    "mcp-codex": [launcher, "mcp", "--debug"],
    "mcp-pi": ["/usr/local/bin/node", "/src/agent-whisker/packages/cli/src/main.ts", "mcp"],
    "mcp-antigravity": [elsewhere, "mcp"],
  };

  for (const args of [[], ["--apply", "mcp"]]) {
    const run = await installJson(host, args);
    for (const step of MCP_STEPS) {
      assert.equal(run.byId[step]?.status, args.length === 0 ? "pending" : "failed", step);
      assert.deepEqual(run.byId[step]?.commands, []);
      assert.equal(
        run.byId[step]?.detail,
        `${CLIENT[step].name} runs ${shown(others[step])} as agent-whisker, not ${shown([launcher, "mcp"])}; install does not replace or remove an entry: for the installer's, run ${CLIENT_REMOVES[step]}, then agent-whisker install --apply ${step}`,
      );
    }
    assert.ok(!run.result.stdout.includes(secret), "no environment value is printed");
  }
  assert.deepEqual(machine.mutations, [], "install ran no add or remove");
  assert.deepEqual(
    [piMcpFile(machine.homeDir), agyMcpFile(machine.homeDir)].map((path) => readFileSync(path, "utf8")),
    files,
  );
  assertKnownCommandsOnly(machine);
});

// A client whose state install cannot read is "cannot tell": the detail names the command or the file and the reason
// class, the action does not run, and nothing of the file is printed.
test("a client whose registration cannot be read is left alone", { skip: MADE_UP_MACOS }, async (t: TestContext) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t);
  const host = machine.host();
  assert.equal((await installJson(host, ["--apply", "wrapper,init"])).code, 0);
  machine.mutations.length = 0;
  const pi = piMcpFile(machine.homeDir);

  machine.failNext((entry) => entry === "codex mcp get agent-whisker --json", {
    code: 1,
    stderr: "Error: failed to load bootstrap configuration\n\nCaused by:\n    0: config.toml:1:9\n",
  });
  machine.failNext((entry) => entry === "claude mcp get agent-whisker", { code: 0, stdout: "agent-whisker: fine\n" });
  mkdirSync(join(pi, ".."), { recursive: true });
  writeFileSync(pi, '{ "mcpServers": { "agent-whisker": { "command": "made-up-value",, } } }\n');
  const unparsable =
    "Error: failed to parse /made-up/mcp_config.json: failed to parse JSON config: invalid character 'm' looking for beginning of object key string";
  machine.failNext((entry) => entry === "agy mcp list", { code: 1, stderr: `${unparsable}\n` });
  const run = await installJson(host, ["--apply", "mcp"]);
  assert.equal(run.code, 1);
  const says: Record<(typeof MCP_STEPS)[number], string> = {
    "mcp-claude": "unrecognised output from claude mcp get agent-whisker",
    "mcp-codex": "codex mcp get agent-whisker --json exited with 1: Error: failed to load bootstrap configuration",
    "mcp-pi": `${pi} is not valid JSON`,
    "mcp-antigravity": `agy mcp list exited with 1: ${unparsable}`,
  };
  for (const step of MCP_STEPS) {
    assert.equal(run.byId[step]?.status, "failed", step);
    assert.equal(run.byId[step]?.detail, `${says[step]}; the check did not finish, so the action is not run`);
    assert.deepEqual(run.byId[step]?.commands, []);
  }
  assert.ok(!run.result.stdout.includes("made-up-value"), "nothing of the files is printed");

  // An unexpected answer from agy's own list is not guessed at either.
  machine.failNext((entry) => entry === "agy mcp list", { code: 0, stdout: "NAME  TYPE  COMMAND\n" });
  const odd = await installJson(host, []);
  assert.equal(
    odd.byId["mcp-antigravity"]?.detail,
    "unrecognised output from agy mcp list; the check did not finish, so the action is not run",
  );

  // pi's file follows PI_CODING_AGENT_DIR when it is absolute, and a relative one is not guessed.
  const elsewhere = join(machine.root, "pi-agent");
  writeMcpFile(join(elsewhere, "mcp.json"), {
    "agent-whisker": { command: launcherOf(machine.homeDir), args: ["mcp"] },
  });
  const moved = await installJson(machine.host({ env: { PI_CODING_AGENT_DIR: elsewhere } }), []);
  assert.equal(moved.byId["mcp-pi"]?.status, "ok", moved.byId["mcp-pi"]?.detail ?? "");
  const relative = await installJson(machine.host({ env: { PI_CODING_AGENT_DIR: "pi-agent" } }), ["--apply", "mcp-pi"]);
  assert.equal(relative.byId["mcp-pi"]?.status, "failed");
  assert.match(relative.byId["mcp-pi"]?.detail ?? "", /^PI_CODING_AGENT_DIR is "pi-agent", not an absolute path/);
  assert.deepEqual(machine.mutations, []);
  assertKnownCommandsOnly(machine);
});

// Claude Code's `get` shows a project's local-scope entry in that project, so every client command runs in a new empty
// directory under TMPDIR, removed afterwards; a local entry in the directory install was started from is not taken
// for the user-level one.
test("client commands run in an empty directory, so a project's local entry is not taken for the user one", {
  skip: MADE_UP_MACOS,
}, async (t: TestContext) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t);
  const host = machine.host();
  const launcher = launcherOf(machine.homeDir);
  assert.equal((await installJson(host, ["--apply", "wrapper,init"])).code, 0);
  machine.state.claudeLocal.set(host.cwd, { command: launcher, args: ["mcp"] });

  const from = host.calls.length;
  const run = await installJson(host, ["--apply", "mcp-claude,mcp-codex"]);
  assert.equal(run.byId["mcp-claude"]?.status, "applied", run.byId["mcp-claude"]?.detail ?? "");
  const clientCalls = host.calls.slice(from).filter((call) => ["claude", "codex"].includes(basename(call.command)));
  assert.ok(clientCalls.length >= 6, "check, add and check again for each");
  for (const call of clientCalls) {
    const where = call.cwd ?? "";
    assert.ok(where.startsWith(`${machine.tmp}${sep}`), `${call.command} ${call.args.join(" ")} ran in ${where}`);
    assert.equal(existsSync(where), false, `${where} was removed`);
    assert.equal(
      call.timeoutMs,
      call.args.includes("add")
        ? 60_000
        : basename(call.command) === "codex" && call.args.join(" ") === "plugin list --json"
          ? 120_000
          : 10_000,
    );
  }
  assert.deepEqual(machine.state.claude, { command: launcher, args: ["mcp"] });
  assertKnownCommandsOnly(machine);
});

// An add that fails fails the step with the command; an add that exits 0 but leaves the client as it was is not taken
// for done.
test("a failed add fails the step, and an add that changes nothing is not taken for done", {
  skip: MADE_UP_MACOS,
}, async (t: TestContext) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t);
  const host = machine.host();
  const launcher = launcherOf(machine.homeDir);
  assert.equal((await installJson(host, ["--apply", "wrapper,init"])).code, 0);
  const adds = clientAdds(launcher);
  machine.failNext((entry) => entry === adds["mcp-claude"].join(" "), { code: 1, stderr: "made-up failure\n" });
  machine.failNext((entry) => entry === adds["mcp-antigravity"].join(" "), { code: 0, stdout: "Saved\n" });
  const run = await installJson(host, ["--apply", "mcp"]);
  assert.equal(run.code, 1);
  assert.equal(run.byId["mcp-claude"]?.status, "failed");
  assert.equal(run.byId["mcp-claude"]?.detail, `${shown(adds["mcp-claude"])} exited with 1: made-up failure`);
  assert.deepEqual(run.byId["mcp-claude"]?.commands, [adds["mcp-claude"]]);
  assert.equal(run.byId["mcp-antigravity"]?.status, "failed");
  assert.equal(
    run.byId["mcp-antigravity"]?.detail,
    "still not done after the action: Antigravity has no agent-whisker server",
  );
  for (const step of ["mcp-codex", "mcp-pi"] as const) assert.equal(run.byId[step]?.status, "applied", step);
  assertKnownCommandsOnly(machine);
});

// Antigravity's registration is read from `agy mcp list` as agy 1.5.18 printed it with a made-up HOME:
// each line cut at the header's columns, counted in characters, and
// anything else is "cannot tell". A disabled server is present and says so.
test("Antigravity's own list is read strictly", (t: TestContext) => {
  const root = tempRoot(t);
  const row = CLIENTS.find((entry) => entry.id === "antigravity");
  assert.ok(row !== undefined);
  const launcher = "/Users/example/.local/bin/agent-whisker";
  const look = (answer: { code?: number; stdout?: string; stderr?: string }, path = launcher) =>
    lookClient(fakeHost({ homeDir: root, env: { TMPDIR: root }, commands: { "agy mcp list": answer } }), row, path);
  const observed = [
    "NAME           TYPE   STATUS    COMMAND/URL",
    "agent-whisker  stdio  enabled   /Users/example/.local/bin/agent-whisker mcp",
    "remote-one     http   enabled   https://example.invalid/mcp",
    "x              stdio  disabled  /opt/made up/bin/server serve",
    "",
  ].join("\n");
  const ours = { kind: "present", entry: { command: launcher, args: ["mcp"] } };
  assert.deepEqual(look({ stdout: observed }), ours);
  assert.equal(
    agyListText({
      "agent-whisker": { command: launcher, args: ["mcp"], disabled: false },
      "remote-one": { serverUrl: "https://example.invalid/mcp", disabled: false },
      x: { command: "/opt/made up/bin/server", args: ["serve"], disabled: true },
    }),
    observed,
    "the fake machine prints what agy printed",
  );
  const list = (servers: Parameters<typeof agyListText>[0], path = launcher) =>
    look({ stdout: agyListText(servers) }, path);

  assert.deepEqual(look({ stdout: "No MCP servers configured.\n" }), { kind: "absent" });
  assert.deepEqual(list({ other: { command: "/opt/other", args: [] } }), { kind: "absent" });
  assert.deepEqual(list({ "agent-whisker": { command: launcher, args: ["mcp"], disabled: true } }), {
    ...ours,
    disabled: true,
  });
  assert.deepEqual(list({ "agent-whisker": { serverUrl: "https://example.invalid/mcp" } }), {
    kind: "present",
    entry: { command: "https://example.invalid/mcp", args: [] },
  });
  // agy joins the command and its arguments with spaces: a launcher path with a space is still the launcher, and any
  // other text is read as words.
  const spaced = "/Users/Jane Doe/.local/bin/agent-whisker";
  assert.deepEqual(list({ "agent-whisker": { command: spaced, args: ["mcp"] } }, spaced), {
    kind: "present",
    entry: { command: spaced, args: ["mcp"] },
  });
  assert.deepEqual(
    list({
      "agent-whisker": { command: "/usr/local/bin/node", args: ["/src/agent-whisker/packages/cli/src/main.ts", "mcp"] },
    }),
    {
      kind: "present",
      entry: { command: "/usr/local/bin/node", args: ["/src/agent-whisker/packages/cli/src/main.ts", "mcp"] },
    },
  );
  // Other servers' names may hold spaces and characters of any width; the columns still hold.
  assert.deepEqual(
    list({
      "a  b": { command: "/opt/x", args: [] },
      "笔记📎x": { command: "/opt/n", args: [] },
      "zzzzzzzzzzzzzzzzzzzz-long-name-for-width": { command: "/opt/y", args: [] },
      "agent-whisker": { command: launcher, args: ["mcp"] },
    }),
    ours,
  );

  const unrecognised = { kind: "unknown", why: "unrecognised output from agy mcp list" };
  for (const [what, stdout] of [
    ["another header", observed.replace("COMMAND/URL", "COMMAND")],
    [
      "a status agy did not print",
      observed.replace("agent-whisker  stdio  enabled ", "agent-whisker  stdio  unknown "),
    ],
    ["a type agy did not print", observed.replace("agent-whisker  stdio  enabled", "agent-whisker  sse    enabled")],
    ["two lines for the server", `${observed}agent-whisker  stdio  enabled   /opt/other mcp\n`],
    ["one space between columns", observed.replace("agent-whisker  stdio", "agent-whisker stdio ")],
    ["a line cut short", `${observed}y            stdio\n`],
    ["a blank line", `${observed}\n`],
    ["no final newline", observed.slice(0, -1)],
    ["a header alone", `${observed.split("\n")[0]}\n`],
    ["nothing", ""],
  ] as const) {
    assert.deepEqual(look({ stdout }), unrecognised, what);
  }
  assert.deepEqual(look({ code: 1, stderr: "Error: failed to parse /made-up/mcp_config.json: made-up reason\n" }), {
    kind: "unknown",
    why: "agy mcp list exited with 1: Error: failed to parse /made-up/mcp_config.json: made-up reason",
  });
});

// A disabled entry that runs the launcher is registered: install does not switch it back on, since a person turned
// it off, but says so with the command that does; doctor warns, since Antigravity does not load it.
test("a disabled Antigravity entry is reported, not changed", { skip: MADE_UP_MACOS }, async (t: TestContext) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t, onlyPrograms("agy"));
  const host = machine.host();
  const launcher = launcherOf(machine.homeDir);
  assert.equal((await installJson(host, ["--apply", "wrapper,init"])).code, 0);
  writeMcpFile(agyMcpFile(machine.homeDir), { "agent-whisker": { command: launcher, args: ["mcp"], disabled: true } });
  machine.mutations.length = 0;
  const run = await installJson(host, ["--apply", "mcp-antigravity"]);
  assert.equal(run.byId["mcp-antigravity"]?.status, "ok");
  assert.equal(
    run.byId["mcp-antigravity"]?.detail,
    `Antigravity runs ${shown([launcher, "mcp"])} as agent-whisker, registered directly, but has it disabled; turn it on with: agy mcp enable agent-whisker`,
  );
  assert.deepEqual(machine.mutations, [], "install does not enable it");
  const doctor = await machineCli(host, ["doctor", "--json"]);
  const check = (JSON.parse(doctor.stdout).checks as { id: string; status: string; detail: string }[]).find(
    (entry) => entry.id === "mcp-antigravity",
  );
  assert.equal(check?.status, "warn");
  assert.match(
    check?.detail ?? "",
    /registered directly; Antigravity has it disabled; turn it on with: agy mcp enable agent-whisker$/,
  );
  assertKnownCommandsOnly(machine);
});
