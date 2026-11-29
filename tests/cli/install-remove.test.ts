// Tests for `install --remove` beyond the rule blocks: `--remove all` undoes every
// step `--apply all` has an action for, service first and the launchers last, through each program's own command, and
// takes away only what install put there; what a person wrote, an entry that runs something else and a program that
// is not installed are named and left. Every command is answered by the fake machine, whose answers for the remove
// commands are the ones the real programs printed in made-up homes; no installed agent program runs.
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import { REMOVE_ORDER } from "../../packages/cli/src/install/remove.ts";
import {
  agyMcpFile,
  assertKnownCommandsOnly,
  CLAUDE_PLUGIN_DIR,
  changedPaths,
  fakeMachine,
  guardRealEnvironment,
  installJson,
  launcherOf,
  MADE_UP_MACOS,
  MAIN_TS,
  machineCli,
  onlyPrograms,
  PI_EXTENSION_DIR,
  piMcpFile,
  REPO_DIR,
  statuses,
  taskstateOf,
  treeState,
  writeMcpFile,
} from "./fake-machine.ts";

/** The steps that only say what stays: the rule blocks, absent on these machines, Herdr's pi integration and init. */
const SAYS_ONLY = ["rules-codex", "rules-pi", "rules-antigravity", "rules-dsh", "herdr-pi", "init"];

/** A tree as treeState gives it, without file times: a program's own remove command writes its file again. */
function contents(dir: string): Map<string, string> {
  return new Map(
    [...treeState(dir)].map(([path, value]) => [
      path,
      value.startsWith("file ") ? value.split(" ").slice(0, 3).join(" ") : value,
    ]),
  );
}

/** The task state the machines below have used: a made-up line. */
function taskStateDir(home: string): string {
  return join(home, ".local", "state", "agent-whisker-task");
}

/**
 * A machine with every program, whose home they have been used in: the folders install writes into exist, and pi and
 * Antigravity have an `mcp.json` without servers. The key store lies outside the home, so the home's tree is what
 * install and the programs write.
 */
function usedMachine(t: TestContext) {
  guardRealEnvironment(t);
  const machine = fakeMachine(t, onlyPrograms("claude", "codex", "pi", "agy", "dsh", "magpie", "herdr", "herdr-app"));
  const home = machine.homeDir;
  for (const dir of [
    [".local", "bin"],
    ["Library", "LaunchAgents"],
    [".codex"],
    [".gemini", "config", "plugins"],
    [".config", "herdr-app", "mods"],
    [".dsh", "skills"],
  ]) {
    mkdirSync(join(home, ...dir), { recursive: true });
  }
  writeMcpFile(piMcpFile(home), {});
  writeMcpFile(agyMcpFile(home), {});
  write(join(taskStateDir(home), "state.jsonl"), '{"made":"up"}\n');
  const host = machine.host({ env: { AGENT_WHISKER_KEYSTORE: `file:${join(machine.root, "keys")}` } });
  return { machine, host, home, launcher: launcherOf(home), taskstate: taskstateOf(home) };
}

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

/** The notes after the step lines when the launchers and the data directory's step are named. */
function notes(home: string): string[] {
  const data = join(home, ".agent-whisker");
  return [
    "Agent programs already running keep the server and hooks they loaded until they restart.",
    `The data directory ${data} stays; to delete it too: rm -rf ${data}`,
    `The task state ${taskStateDir(home)} stays; to delete it too: rm -rf ${taskStateDir(home)}`,
    "A saved rerank key stays in the key store until it is removed there.",
    `agent-whisker itself runs from the checkout ${REPO_DIR}, which can be deleted.`,
  ];
}

test("--apply all then --remove all leaves the home as it was but the data directory, directly and through Magpie", {
  skip: MADE_UP_MACOS,
}, async (t) => {
  for (const via of [[], ["--via", "magpie"]]) {
    const { machine, host, home } = usedMachine(t);
    const before = contents(home);
    const applied = await installJson(host, ["--apply", "all", ...via]);
    assert.equal(applied.code, 0, JSON.stringify(applied.steps));
    const removed = await installJson(host, ["--remove", "all"]);
    assert.equal(removed.code, 0, JSON.stringify(removed.steps));
    assert.deepEqual(
      removed.steps.map((step) => step.id),
      REMOVE_ORDER,
    );
    for (const step of removed.steps) {
      const wanted = SAYS_ONLY.includes(step.id) ? "ok" : "applied";
      // Through Magpie, the first client step takes Magpie's entry out, and the others find nothing left.
      const magpie = via.length > 0 && ["mcp-codex", "mcp-pi", "mcp-antigravity"].includes(step.id);
      assert.equal(step.status, magpie ? "ok" : wanted, `${via.join(" ")} ${step.id}: ${step.detail}`);
    }
    const after = contents(home);
    assert.deepEqual(
      changedPaths(before, after).filter((path) => path !== ".agent-whisker" && !path.startsWith(".agent-whisker/")),
      [],
      `${via.join(" ")}: only the data directory is new`,
    );
    assert.ok(after.has(".agent-whisker/store.lock"), "the data directory stays");
    const { state } = machine;
    assert.deepEqual(
      {
        claude: state.claude,
        claudePlugins: state.claudePlugins,
        claudeMarketplace: state.claudeMarketplace,
        codex: state.codex,
        codexPlugins: state.codexPlugins,
        codexMarketplaces: state.codexMarketplaces,
        agyPlugins: state.agyPlugins,
        piPackages: state.piPackages,
        herdrPlugins: state.herdrPlugins,
        magpie: state.magpie,
        loaded: state.loaded,
      },
      {
        claude: null,
        claudePlugins: [],
        claudeMarketplace: null,
        codex: null,
        codexPlugins: [],
        codexMarketplaces: [],
        agyPlugins: [],
        piPackages: [],
        herdrPlugins: [],
        magpie: null,
        loaded: false,
      },
    );
    assert.equal(state.herdrPi, "current (v9)", "Herdr's pi integration is Herdr's own and stays");
    assert.deepEqual(removed.notes, notes(home));
    if (via.length > 0) {
      assert.equal(
        removed.byId["mcp-claude"]?.detail,
        "Claude Code got it through Magpie: removed Magpie's agent-whisker entry, which served agy, antigravity, claude, codex, pi; after any change magpie writes its whole library into every agent's configuration, not only this entry; Claude Code has no agent-whisker server of its own",
      );
      assert.deepEqual(removed.byId["mcp-claude"]?.commands, [["magpie", "library", "mcp", "rm", "agent-whisker"]]);
    }

    // A second run finds nothing and runs nothing that changes the machine.
    const mutations = machine.mutations.length;
    const again = await installJson(host, ["--remove", "all"]);
    assert.equal(again.code, 0);
    assert.deepEqual(new Set(Object.values(statuses(again.steps))), new Set(["ok"]));
    assert.deepEqual(machine.mutations.slice(mutations), [], "a second run changes nothing");
    assertKnownCommandsOnly(machine);
  }
});

test("on a home the programs never used, only empty folders and the programs' own files stay besides the data directory", {
  skip: MADE_UP_MACOS,
}, async (t) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t, onlyPrograms("claude", "codex", "pi", "agy", "dsh", "magpie", "herdr", "herdr-app"));
  const host = machine.host({ env: { AGENT_WHISKER_KEYSTORE: `file:${join(machine.root, "keys")}` } });
  const before = contents(machine.homeDir);
  assert.equal((await installJson(host, ["--apply", "all"])).code, 0);
  assert.equal((await installJson(host, ["--remove", "all"])).code, 0);
  const after = contents(machine.homeDir);
  const left = changedPaths(before, after).filter(
    (path) => path !== ".agent-whisker" && !path.startsWith(".agent-whisker/"),
  );
  assert.deepEqual(
    left.map((path) => `${path} ${(after.get(path) ?? "").split(" ")[0]}`),
    [
      ".codex dir",
      ".config/herdr-app/mods dir",
      ".dsh dir",
      ".dsh/skills dir",
      ".gemini dir",
      ".gemini/config dir",
      ".gemini/config/mcp_config.json file",
      ".gemini/config/plugins dir",
      ".local dir",
      ".local/bin dir",
      ".pi dir",
      ".pi/agent dir",
      ".pi/agent/mcp.json file",
      "Library dir",
      "Library/LaunchAgents dir",
    ],
  );
  // The two files are each program's own, written again by its own remove command without the entry.
  for (const file of [piMcpFile(machine.homeDir), agyMcpFile(machine.homeDir)]) {
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { mcpServers: {} });
  }
});

test("--dry-run --remove all says what would go and what would stay, and changes no byte", {
  skip: MADE_UP_MACOS,
}, async (t) => {
  const { machine, host, home, launcher, taskstate } = usedMachine(t);
  assert.equal((await installJson(host, ["--apply", "all"])).code, 0);
  const before = treeState(machine.root);
  const mutations = machine.mutations.length;
  const dry = await installJson(host, ["--dry-run", "--remove", "all"]);
  assert.equal(dry.code, 0);
  assert.deepEqual(treeState(machine.root), before, "a dry run changes no byte");
  assert.deepEqual(machine.mutations.slice(mutations), [], "a dry run runs no command that changes the machine");
  for (const step of dry.steps) {
    assert.equal(step.status, SAYS_ONLY.includes(step.id) ? "ok" : "pending", `${step.id}: ${step.detail}`);
  }
  const plist = join(home, "Library", "LaunchAgents", "dev.agent-whisker.service.plist");
  assert.equal(dry.byId.service?.detail, `would stop the service and delete ${plist}`);
  assert.equal(dry.byId.wrapper?.detail, `would delete ${launcher} and ${taskstate}`);
  assert.equal(dry.byId["mcp-codex"]?.detail, "would run: codex mcp remove agent-whisker");
  assert.deepEqual(dry.byId["mcp-codex"]?.commands, [["codex", "mcp", "remove", "agent-whisker"]]);
  assert.equal(
    dry.byId["codex-plugin"]?.detail,
    "would run: codex plugin remove agent-whisker@agent-whisker; codex plugin marketplace remove agent-whisker",
  );
  assert.equal(
    dry.byId["claude-plugin"]?.detail,
    "would run: claude plugin marketplace remove agent-whisker, which uninstalls its plugin too",
  );
  assert.equal(dry.byId["pi-package"]?.detail, `would run: pi remove ${PI_EXTENSION_DIR} --no-approve`);
  assert.equal(dry.byId["herdr-plugin"]?.detail, "would run: herdr plugin unlink agent-whisker");
  assert.equal(
    dry.byId["mcp-dsh"]?.detail,
    `would delete ${join(home, ".dsh", "cordis.patch.yml")}, which install wrote, once dsh-plugin has taken its row out`,
  );
  assert.equal(dry.byId.init?.detail, `install never removes the data directory ${join(home, ".agent-whisker")}`);
  assert.equal(
    dry.byId["herdr-pi"]?.detail,
    "Herdr's pi integration is Herdr's own and works without agent-whisker, so install does not remove it (herdr integration uninstall pi does)",
  );
  assert.deepEqual(dry.notes, notes(home));
  // The text form ends with the same notes, after the step lines.
  const text = await machineCli(host, ["install", "--dry-run", "--remove", "all"]);
  assert.deepEqual(text.stdout.trimEnd().split("\n").slice(-6), ["", ...notes(home)]);
});

test("a removal's lines name the task home in force: an absolute AGENT_WHISKER_TASK_HOME, else the default", {
  skip: MADE_UP_MACOS,
}, async (t) => {
  guardRealEnvironment(t);
  for (const given of ["relative", "absolute"]) {
    const machine = fakeMachine(t, onlyPrograms("codex"));
    const home = machine.homeDir;
    const own = join(machine.root, "own-tasks");
    for (const dir of [taskStateDir(home), own]) write(join(dir, "state.jsonl"), '{"made":"up"}\n');
    const host = machine.host({ env: { AGENT_WHISKER_TASK_HOME: given === "absolute" ? own : "tasks" } });
    assert.equal((await installJson(host, ["--apply", "all"])).code, 0, given);
    const removed = await installJson(host, ["--remove", "all"]);
    assert.equal(removed.code, 0, JSON.stringify(removed.steps));
    // A relative value is ignored, as taskstate ignores it: never a command that deletes a relative path.
    const inForce = given === "absolute" ? own : taskStateDir(home);
    assert.deepEqual(
      removed.notes.filter((note) => note.startsWith("The task state ")),
      [`The task state ${inForce} stays; to delete it too: rm -rf ${inForce}`],
    );
    const named = given === "absolute" ? own : "~/.local/state/agent-whisker-task";
    assert.equal(
      removed.byId["codex-plugin"]?.detail,
      `Codex no longer has the agent-whisker plugin or its marketplace; if you added ${JSON.stringify(named)} to writable_roots in ${join(home, ".codex", "config.toml")}, take it out there`,
    );
  }
});

test("a person's rule file keeps its own text: the block goes, every other byte stays", {
  skip: MADE_UP_MACOS,
}, async (t) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t, onlyPrograms("codex"));
  const host = machine.host();
  assert.equal((await installJson(host, ["--apply", "wrapper,init,mcp-codex"])).code, 0);
  const file = join(machine.homeDir, ".codex", "AGENTS.md");
  write(file, "Mine, made up.\n");
  assert.equal((await installJson(host, ["--apply", "rules-codex"])).byId["rules-codex"]?.status, "applied");
  assert.notEqual(readFileSync(file, "utf8"), "Mine, made up.\n");
  const removed = await installJson(host, ["--remove", "all"]);
  assert.equal(removed.code, 0, JSON.stringify(removed.steps));
  assert.equal(removed.byId["rules-codex"]?.detail, `removed the agent-whisker block from ${file}`);
  assert.equal(readFileSync(file, "utf8"), "Mine, made up.\n");
  assert.equal(machine.state.codex, null);
  assert.equal(existsSync(launcherOf(machine.homeDir)), false);
});

test("a launcher install did not write, and one that holds the key in plain text, are left; another copy's goes", {
  skip: MADE_UP_MACOS,
}, async (t) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t, onlyPrograms());
  const host = machine.host();
  const launcher = launcherOf(machine.homeDir);
  const taskstate = taskstateOf(machine.homeDir);
  const exec = (main: string) => `exec "${machine.node26}" "${main}" "$@"\n`;
  for (const [text, detail] of [
    [
      "#!/bin/sh\n# made up: a person's own script\necho hi\n",
      `${launcher} was not written by install, so install leaves it`,
    ],
    [
      `#!/bin/sh\nif [ "\${AGENT_WHISKER_RERANK_KEY+set}" != set ]; then AGENT_WHISKER_RERANK_KEY='made-up-key'; fi; export AGENT_WHISKER_RERANK_KEY\n${exec(MAIN_TS)}`,
      `${launcher} holds the rerank key in plain text, so install leaves it and the key is not lost: run agent-whisker install --apply wrapper to move the key into the key store, then remove again`,
    ],
  ] as const) {
    write(launcher, text);
    const removed = await installJson(host, ["--remove", "wrapper"]);
    assert.deepEqual(
      [removed.byId.wrapper?.status, removed.byId.wrapper?.detail],
      ["ok", detail],
      removed.byId.wrapper?.detail ?? "",
    );
    assert.equal(readFileSync(launcher, "utf8"), text, "the launcher is left byte for byte");
    assert.equal(removed.result.stdout.includes("made-up-key"), false, "the key is never printed");
  }
  assert.equal(existsSync(taskstate), false);
  // A launcher install wrote for another checkout is install's own, as `--apply wrapper` rewrites it.
  write(launcher, `#!/bin/sh\n${exec("/elsewhere/agent-whisker/packages/cli/src/main.ts")}`);
  const other = await installJson(host, ["--remove", "wrapper"]);
  assert.deepEqual([other.byId.wrapper?.status, other.byId.wrapper?.detail], ["applied", `deleted ${launcher}`]);
  assert.equal(existsSync(launcher), false);
});

test("a dsh home layer that is a symbolic link is left with the lines to delete, and the launchers wait for it", {
  skip: MADE_UP_MACOS,
}, async (t) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t, onlyPrograms("dsh"));
  const host = machine.host();
  assert.equal((await installJson(host, ["--apply", "wrapper,init,mcp-dsh,dsh-plugin"])).code, 0);
  const root = join(machine.homeDir, ".dsh", "cordis.patch.yml");
  const ours = readFileSync(root, "utf8");
  const target = join(machine.homeDir, "dotfiles", "cordis.patch.yml");
  write(target, ours);
  // The home layer becomes a link to a dotfiles copy of the same text.
  rmSync(root);
  symlinkSync(target, root);
  const removed = await installJson(host, ["--remove", "all"]);
  assert.equal(removed.code, 1);
  assert.deepEqual(
    [removed.byId["dsh-plugin"]?.status, removed.byId["dsh-plugin"]?.detail],
    [
      "failed",
      `install does not write over a symbolic link: delete the plugin row in ${root} at line 11; dsh stops loading the plugin when it next starts`,
    ],
  );
  assert.deepEqual(
    [removed.byId["mcp-dsh"]?.status, removed.byId["mcp-dsh"]?.detail],
    [
      "failed",
      `${root} is a symbolic link, which install does not write over: delete the agent-whisker entry in it at line 6`,
    ],
  );
  assert.deepEqual(
    [removed.byId.wrapper?.status, removed.byId.wrapper?.detail],
    ["blocked", "needs dsh-plugin and mcp-dsh to go first, since what they leave runs the launchers"],
  );
  assert.ok(lstatSync(root).isSymbolicLink(), "the link stays");
  assert.equal(readFileSync(target, "utf8"), ours, "the file it points to stays byte for byte");
  assert.ok(existsSync(launcherOf(machine.homeDir)), "the launchers stay");
});

test("an entry or a plugin that is not install's is named and left; a program that is not installed is passed", {
  skip: MADE_UP_MACOS,
}, async (t) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t, onlyPrograms("codex", "claude"));
  const host = machine.host();
  assert.equal((await installJson(host, ["--apply", "wrapper,init"])).code, 0);
  const other = { command: "/usr/local/bin/made-up-server", args: ["serve"] };
  machine.state.codex = other;
  // Claude Code's plugin of another copy of agent-whisker: its hooks run the launchers, which therefore stay.
  const elsewhere = join(machine.homeDir, "elsewhere");
  const plugin = {
    id: "agent-whisker@agent-whisker",
    scope: "user",
    enabled: true,
    readFromFolder: join(elsewhere, "packages", "claude-plugin"),
  };
  machine.state.claudePlugins = [plugin];
  machine.state.claudeMarketplace = elsewhere;
  const removed = await installJson(host, ["--remove", "all"]);
  assert.equal(removed.code, 1, JSON.stringify(removed.steps));
  assert.deepEqual(
    [removed.byId["mcp-codex"]?.status, removed.byId["mcp-codex"]?.detail],
    [
      "ok",
      `Codex runs /usr/local/bin/made-up-server serve as agent-whisker, not ${launcherOf(machine.homeDir)} mcp, so install leaves it; to take it out: codex mcp remove agent-whisker`,
    ],
  );
  assert.deepEqual(machine.state.codex, other);
  assert.equal(
    machine.mutations.some((line) => line.startsWith("codex mcp remove")),
    false,
  );
  assert.deepEqual(
    [removed.byId["claude-plugin"]?.status, removed.byId["claude-plugin"]?.detail],
    [
      "ok",
      `Claude Code has the agent-whisker plugin from ${plugin.readFromFolder} (agent-whisker@agent-whisker, user scope), not from ${CLAUDE_PLUGIN_DIR}, so install leaves it; to take it out: claude plugin marketplace remove agent-whisker`,
    ],
  );
  assert.deepEqual(machine.state.claudePlugins, [plugin]);
  assert.deepEqual(
    [removed.byId.wrapper?.status, removed.byId.wrapper?.detail],
    ["blocked", "needs claude-plugin to go first, since what it leaves runs the launchers"],
  );
  // pi, agy, dsh and Herdr are not installed here: nothing to remove, and none of them is started.
  for (const [id, program] of [
    ["mcp-pi", "pi"],
    ["pi-package", "pi"],
    ["mcp-antigravity", "agy"],
    ["mcp-dsh", "dsh"],
    ["dsh-skill", "dsh"],
  ] as const) {
    assert.deepEqual(
      [removed.byId[id]?.status, removed.byId[id]?.detail],
      ["ok", `${program} is not installed; nothing to remove`],
    );
  }
  assert.equal(removed.byId["herdr-plugin"]?.detail, "Herdr TUI is not installed; nothing to remove");
  assert.equal(removed.byId["herdr-mod"]?.detail, "the Herdr app is not installed; nothing to remove");
  const started = host.calls.filter((call) =>
    ["pi", "agy", "dsh", "herdr", "herdr-app"].some(
      (name) => call.command === name || call.command.endsWith(`/bin/${name}`),
    ),
  );
  assert.deepEqual(started, []);
});

test("--remove with step ids takes them in the order that keeps things working, and the launchers wait", {
  skip: MADE_UP_MACOS,
}, async (t) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t, onlyPrograms("codex"));
  const host = machine.host();
  assert.equal((await installJson(host, ["--apply", "all"])).code, 0);
  const alone = await installJson(host, ["--remove", "wrapper"]);
  assert.equal(alone.code, 1);
  assert.deepEqual(
    [alone.byId.wrapper?.status, alone.byId.wrapper?.detail],
    ["blocked", "needs service, codex-plugin and mcp-codex to go first, since what they leave runs the launchers"],
  );
  assert.ok(existsSync(launcherOf(machine.homeDir)));
  const named = await installJson(host, ["--remove", "wrapper,mcp-codex,service,codex-plugin"]);
  assert.equal(named.code, 0, JSON.stringify(named.steps));
  assert.deepEqual(
    named.steps.map((step) => [step.id, step.status]),
    [
      ["service", "applied"],
      ["codex-plugin", "applied"],
      ["mcp-codex", "applied"],
      ["wrapper", "applied"],
    ],
  );
  assert.match(
    named.byId["codex-plugin"]?.detail ?? "",
    /^Codex no longer has the agent-whisker plugin or its marketplace; if you added "~\/\.local\/state\/agent-whisker-task" to writable_roots in .+config\.toml, take it out there$/,
  );
  const init = await installJson(host, ["--remove", "init"]);
  assert.deepEqual(
    [init.byId.init?.status, init.byId.init?.detail],
    ["ok", `install never removes the data directory ${join(machine.homeDir, ".agent-whisker")}`],
  );
  assert.ok(init.notes.some((line) => line.startsWith("The data directory ")));
  for (const argv of [
    ["install", "--remove", "node"],
    ["install", "--remove", "rules-claude"],
    ["install", "--remove", "mcp"],
    ["install", "--remove", "all,nope"],
  ]) {
    assert.equal((await machineCli(host, argv)).code, 2, `${argv.join(" ")} is a usage error`);
  }
});

test("a step that fails stops only what needs it: the service's failure keeps the launchers, a second run finishes", {
  skip: MADE_UP_MACOS,
}, async (t) => {
  const { machine, host, launcher } = usedMachine(t);
  assert.equal((await installJson(host, ["--apply", "all"])).code, 0);
  machine.failNext((line) => line.startsWith("/bin/launchctl bootout"), {
    code: 5,
    stderr: "Boot-out failed: 5: Input/output error\n",
  });
  const first = await installJson(host, ["--remove", "all"]);
  assert.equal(first.code, 1);
  assert.equal(first.byId.service?.status, "failed");
  assert.match(first.byId.service?.detail ?? "", /bootout .+ exited with 5: Boot-out failed/);
  for (const id of ["herdr-mod", "claude-plugin", "codex-plugin", "mcp-codex", "pi-package", "mcp-dsh"]) {
    assert.equal(first.byId[id]?.status, "applied", `${id} does not need the service: ${first.byId[id]?.detail}`);
  }
  assert.deepEqual(
    [first.byId.wrapper?.status, first.byId.wrapper?.detail],
    ["blocked", "needs service to go first, since what it leaves runs the launchers"],
  );
  assert.ok(existsSync(launcher), "the launcher stays while the service may still run it");
  const second = await installJson(host, ["--remove", "all"]);
  assert.equal(second.code, 0, JSON.stringify(second.steps));
  assert.equal(second.byId.service?.status, "applied");
  assert.equal(second.byId.wrapper?.status, "applied");
  assert.equal(existsSync(launcher), false);
});

test("Herdr without its server cannot unlink: the step says what to do, and the launchers wait", {
  skip: MADE_UP_MACOS,
}, async (t) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t, onlyPrograms("herdr"));
  const host = machine.host();
  assert.equal((await installJson(host, ["--apply", "all"])).code, 0);
  machine.failNext((line) => line === "herdr plugin unlink agent-whisker", {
    code: 1,
    stderr: `{"id":"cli:plugin","error":{"code":"server_not_running","message":"no herdr server is running at ${machine.homeDir}/.config/herdr/herdr.sock; run \`herdr\` to start or attach it"}}\n`,
  });
  const removed = await installJson(host, ["--remove", "all"]);
  assert.deepEqual(
    [removed.byId["herdr-plugin"]?.status, removed.byId["herdr-plugin"]?.detail],
    [
      "failed",
      "herdr plugin unlink agent-whisker needs Herdr's server, which is not running: start herdr, then run this again",
    ],
  );
  assert.equal(removed.byId.wrapper?.status, "blocked");
  assert.equal(machine.state.herdrPlugins.length, 1);
});
