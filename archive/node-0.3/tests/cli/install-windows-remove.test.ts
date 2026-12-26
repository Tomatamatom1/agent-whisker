// `install --remove` on Windows: each step that is built there goes through the same plan as on macOS, with the
// launchers as three files per name; a step that is not built there says so and counts as nothing to remove. The
// tests run on every platform through the made-up Windows machine (fake-machine.ts's windowsHost).
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { initStore, systemHost } from "../../packages/core/src/index.ts";
import { ensureService, serviceStatus } from "../../packages/service/src/index.ts";
import { startChild } from "../core/store-helpers.ts";
import { tempRoot } from "./cli-helpers.ts";
import {
  assertKnownCommandsOnly,
  fakeMachine,
  guardRealEnvironment,
  installJson,
  machineCli,
  treeState,
  windowsHost,
} from "./fake-machine.ts";

const BUILT = [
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
const NOT_BUILT = ["herdr-mod", "herdr-plugin", "rules-codex", "dsh-plugin", "dsh-skill", "pi-package"];
const LAUNCHER_FILES = [
  "agent-whisker",
  "agent-whisker.cmd",
  "agent-whisker.mjs",
  "taskstate",
  "taskstate.cmd",
  "taskstate.mjs",
];

/** A made-up Windows machine with every program but Magpie and Herdr, and every step built there applied. */
async function applied(t: TestContext) {
  guardRealEnvironment(t);
  const machine = fakeMachine(t, { frameworks: { dsh: true } });
  const host = windowsHost(machine);
  mkdirSync(join(machine.homeDir, ".local", "state", "agent-whisker-task"), { recursive: true });
  const done = await installJson(host, ["--apply", BUILT.join(",")]);
  assert.equal(done.code, 0, JSON.stringify(done.steps.filter((step) => step.status === "failed")));
  return { machine, host, bin: join(machine.homeDir, ".local", "bin") };
}

type Check = { id: string; status: string; detail: string };
async function doctorRows(host: ReturnType<typeof windowsHost>): Promise<Check[]> {
  return (JSON.parse((await machineCli(host, ["doctor", "--json"])).stdout) as { checks: Check[] }).checks;
}

test("--remove all after an apply on Windows runs each remove command once in order, leaves only the data directory, and says which steps are not there", async (t: TestContext) => {
  const { machine, host, bin } = await applied(t);
  assert.deepEqual(readdirSync(bin).sort(), LAUNCHER_FILES);
  const mutations = machine.mutations.length;
  // A running service, held by a child this test started, stops by its stop file before the launchers go.
  const home = join(machine.homeDir, ".agent-whisker");
  const holder = startChild(t, "stop-file-holder.ts", [home], { lifetimeMs: 20_000 });
  await holder.waitForLine((line) => line === "holding", 5_000);
  const removed = await installJson(host, ["--remove", "all"]);
  await holder.exited;
  assert.equal(removed.code, 0, JSON.stringify(removed.steps.filter((step) => step.status === "failed")));
  assert.equal(removed.steps[0]?.id, "service");
  assert.deepEqual([removed.byId.service?.status, removed.byId.service?.detail], ["applied", "stopped the service"]);
  assert.equal(serviceStatus(host).running, false);
  for (const id of BUILT.filter((id) => id !== "init")) {
    assert.equal(removed.byId[id]?.status, "applied", `${id}: ${removed.byId[id]?.detail}`);
  }
  // A step not built on Windows says so, counts as nothing to remove, and does not fail the run.
  for (const id of NOT_BUILT) {
    assert.equal(removed.byId[id]?.status, "ok", id);
    assert.equal(removed.byId[id]?.detail, `the ${id} step is not on Windows yet; nothing was checked`, id);
  }
  assert.deepEqual(
    machine.mutations.slice(mutations),
    [
      "claude plugin marketplace remove agent-whisker",
      "codex plugin remove agent-whisker@agent-whisker",
      "codex plugin marketplace remove agent-whisker",
      "agy plugin uninstall agent-whisker",
      "claude mcp remove --scope user agent-whisker",
      "codex mcp remove agent-whisker",
      "pi mcp remove agent-whisker",
      "agy mcp remove agent-whisker",
    ],
    "each program's remove command once, in REMOVE_ORDER",
  );
  assert.deepEqual(readdirSync(bin), [], "the six launcher files are gone and the folder stays");
  const tree = treeState(machine.homeDir);
  assert.ok(tree.has(".agent-whisker/store.lock"), "the data directory stays");
  assert.equal(tree.has(".dsh/cordis.patch.yml"), false, "dsh's home layer, which install wrote, is gone");
  const notes = removed.notes.join("\n");
  assert.match(notes, /The data directory .* stays; to delete it too: Remove-Item -Recurse -Force /);
  assert.doesNotMatch(notes, /rm -rf/);
  assert.match(notes, /The task state .* stays; to delete it too: Remove-Item -Recurse -Force /);
  assert.match(notes, /A saved rerank key stays in the key store folder .*\.keys; delete the folder to remove it\./);
  assertKnownCommandsOnly(machine);

  // A second run finds nothing; doctor then says what a machine that never had it says.
  const again = await installJson(host, ["--remove", "all"]);
  assert.equal(again.code, 0);
  assert.deepEqual(new Set(again.steps.map((step) => step.status)), new Set(["ok"]));
  const fresh = await doctorRows(windowsHost(fakeMachine(t, { frameworks: { dsh: true } })));
  const shown = (check: Check | undefined) => [
    check?.status,
    check?.detail.replace(/\S*(?:agent-whisker|tmp)\S*/g, ""),
  ];
  for (const check of await doctorRows(host)) {
    if (
      ["wrapper", "claude-plugin", "codex-plugin", "antigravity-plugin"].includes(check.id) ||
      check.id.startsWith("mcp-")
    ) {
      assert.deepEqual(shown(check), shown(fresh.find((row) => row.id === check.id)), check.id);
    }
  }
});

test("a launcher file a person changed is named and left, and the other files still go; an entry that runs something else stays", async (t: TestContext) => {
  const { machine, host, bin } = await applied(t);
  writeFileSync(join(bin, "agent-whisker.cmd"), "@echo mine\r\n");
  assert.equal(host.run("codex", ["mcp", "add", "agent-whisker", "--", "other-server"]).code, 0);
  const removed = await installJson(host, ["--remove", "all"]);
  assert.equal(removed.byId.wrapper?.status, "applied", removed.byId.wrapper?.detail ?? "");
  assert.match(
    removed.byId.wrapper?.detail ?? "",
    /agent-whisker\.cmd was not written by install, so install leaves it/,
  );
  assert.deepEqual(readdirSync(bin), ["agent-whisker.cmd"], "only the changed file stays");
  assert.match(removed.byId["mcp-codex"]?.detail ?? "", /runs other-server as agent-whisker, not /);
  assert.equal(removed.code, 0);
  assert.equal(machine.mutations.includes("codex mcp remove agent-whisker"), false);
});

test("--dry-run --remove all on Windows changes no byte and runs no command that changes the machine; the launchers wait for a step not named", async (t: TestContext) => {
  const { machine, host, bin } = await applied(t);
  const [tree, mutations] = [treeState(machine.root), machine.mutations.length];
  const dry = await installJson(host, ["--dry-run", "--remove", "all"]);
  assert.equal(dry.code, 0);
  assert.deepEqual(treeState(machine.root), tree);
  assert.deepEqual(machine.mutations.slice(mutations), []);
  assert.match(dry.byId.wrapper?.detail ?? "", /^would delete .*agent-whisker\.mjs, .*agent-whisker\.cmd, /);
  // Without a file key store there is none on Windows to name.
  const bare = await installJson(windowsHost(machine, { env: { AGENT_WHISKER_KEYSTORE: "" } }), [
    "--dry-run",
    "--remove",
    "init",
  ]);
  assert.match(
    bare.notes.join("\n"),
    /No rerank key is kept on Windows unless AGENT_WHISKER_KEYSTORE=file:<folder> is set/,
  );
  const some = await installJson(host, ["--remove", "wrapper,claude-plugin"]);
  assert.equal(some.byId.wrapper?.status, "blocked", some.byId.wrapper?.detail ?? "");
  assert.match(some.byId.wrapper?.detail ?? "", /needs .*codex-plugin.* to go first/);
  assert.equal(some.code, 1, "a step that is blocked fails the run, as on macOS");
  assert.deepEqual(readdirSync(bin).sort(), LAUNCHER_FILES);
});

// What a made-up machine cannot show: the files install really wrote on Windows go, in a made-up home under
// os.tmpdir(); the folder and the data directory stay.
test("on real Windows install --remove wrapper,init takes the six launcher files and keeps the folder and the data directory", {
  skip: process.platform !== "win32" && "real Windows only",
}, async (t: TestContext) => {
  const root = tempRoot(t);
  const home = join(root, "home 家");
  mkdirSync(home, { recursive: true });
  const store = join(root, "store 仓库");
  const host = windowsHost(fakeMachine(t), {
    homeDir: home,
    execPath: process.execPath,
    nodeVersion: process.versions.node,
    env: { AGENT_WHISKER_HOME: store, AGENT_WHISKER_RERANK: "off" },
  });
  const bin = join(home, ".local", "bin");
  const written = await installJson(host, ["--apply", "wrapper,init"]);
  assert.equal(written.code, 0, JSON.stringify(written.steps));
  assert.deepEqual(readdirSync(bin).sort(), LAUNCHER_FILES);
  const removed = await installJson(host, ["--remove", "wrapper,init"]);
  assert.equal(removed.code, 0, JSON.stringify(removed.steps));
  assert.equal(removed.byId.wrapper?.status, "applied");
  assert.deepEqual(readdirSync(bin), [], "the six files are gone and the folder stays");
  assert.ok(treeState(store).has("store.lock"), "the data directory stays");
});

// The dangerous one: a real detached service, started by ensure (what nudge and the MCP server's start run) in a made-up
// store under os.tmpdir(), is stopped by `install --remove service,wrapper` before the launchers go. Its pid comes from
// this store's own run/service.json; the finally block ends exactly that pid when it is still alive, never a process by
// name. Every wait is counted: 300 looks of 100 ms at most.
test("on real Windows install --remove service,wrapper stops the running service before the launchers go", {
  skip: process.platform !== "win32" && "real Windows only",
}, async (t: TestContext) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t);
  const home = join(machine.root, "real store");
  const homeDir = join(machine.root, "real home");
  mkdirSync(homeDir, { recursive: true });
  const env = { AGENT_WHISKER_HOME: home, AGENT_WHISKER_RERANK: "off" };
  initStore({ home, deviceId: "remove-test" });
  const host = windowsHost(machine, { homeDir, execPath: process.execPath, nodeVersion: process.versions.node, env });
  assert.equal((await installJson(host, ["--apply", "wrapper"])).byId.wrapper?.status, "applied");
  const real = Object.freeze({ ...systemHost(), homeDir, env: { ...process.env, ...env } });
  const pause = () => new Promise((resolve) => setTimeout(resolve, 100));
  let pid: number | null = null;
  const readPid = async (looks: number) => {
    for (let look = 0; look < looks && pid === null; look++) {
      try {
        pid = (JSON.parse(readFileSync(join(home, "run", "service.json"), "utf8")) as { pid: number }).pid;
      } catch {
        await pause();
      }
    }
  };
  try {
    assert.deepEqual(ensureService(real), { status: "started" });
    // The service rewrites service.json at its start and after its first round, and a reader that has the file open at
    // that moment makes its rename fail on Windows (EPERM) and the service end: look for the file by name only, then
    // let the first round pass before the first read.
    for (let look = 0; look < 300 && !existsSync(join(home, "run", "service.json")); look++) await pause();
    for (let look = 0; look < 20; look++) await pause();
    await readPid(300);
    assert.notEqual(pid, null, "the service wrote service.json within 30 s");
    assert.notEqual(pid, process.pid);
    assert.equal(serviceStatus(real).running, true);
    const removed = await installJson(host, ["--remove", "service,wrapper"]);
    assert.equal(removed.code, 0, JSON.stringify(removed.steps));
    assert.deepEqual(
      removed.steps.map((step) => step.id),
      ["service", "wrapper"],
    );
    assert.deepEqual([removed.byId.service?.status, removed.byId.service?.detail], ["applied", "stopped the service"]);
    assert.equal(removed.byId.wrapper?.status, "applied");
    for (let look = 0; look < 300 && alive(pid); look++) await pause();
    assert.equal(alive(pid), false, "the service process is gone");
    assert.equal(existsSync(join(home, "run", "stop")), false);
    assert.deepEqual(readdirSync(join(homeDir, ".local", "bin")), [], "the launchers went after it");
  } finally {
    await readPid(50);
    if (pid !== null && alive(pid)) process.kill(pid);
  }
  assert.equal(serviceStatus(real).running, false, "the service lock is free at the end");
});

/** Whether a process with this pid exists (signal 0 only asks). */
function alive(pid: number | null): boolean {
  if (pid === null) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
