// The MCP steps and doctor rows on Windows: every client's entry runs the pinned Node with the launcher's settings file
// and `mcp`, registered through the client's own command (a `.cmd` shim through core's rule), and the cases that stay
// refused or unverified there. They run on every platform through the made-up Windows machine.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, realpathSync, rmdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import { mcpArgv } from "../../packages/cli/src/install/clients.ts";
import { launcherNode } from "../../packages/cli/src/install/wrapper.ts";
import { readWrapper } from "../../packages/cli/src/launcher.ts";
import {
  fakeMachine,
  guardRealEnvironment,
  installJson,
  type MachineOptions,
  machineCli,
  windowsHost,
} from "./fake-machine.ts";

const CLIENTS = ["mcp-claude", "mcp-codex", "mcp-pi", "mcp-antigravity", "mcp-dsh"];
const NOT_VERIFIED = "not verified on Windows";

/** A made-up Windows machine and its host, the launcher and data directory already written. */
async function ready(t: TestContext, options: MachineOptions = { frameworks: { dsh: true } }, home?: string) {
  guardRealEnvironment(t);
  const machine = fakeMachine(t, options);
  if (home !== undefined) mkdirSync(join(machine.root, home), { recursive: true });
  const host = windowsHost(machine, home === undefined ? {} : { homeDir: join(machine.root, home) });
  const mjs = join(host.homeDir, ".local", "bin", "agent-whisker.mjs");
  const done = await installJson(host, ["--apply", "wrapper,init"]);
  assert.equal(done.code, 0, JSON.stringify(done.steps.filter((step) => step.status === "failed")));
  return { machine, host, mjs, entry: [host.execPath, mjs, "mcp"] };
}

async function doctorRows(host: ReturnType<typeof windowsHost>) {
  const result = await machineCli(host, ["doctor", "--json"]);
  const checks = (JSON.parse(result.stdout) as { checks: { id: string; status: string; detail: string }[] }).checks;
  return Object.fromEntries(checks.map((check) => [check.id, check]));
}

test("on Windows every client is registered with its own command to run the pinned node, the settings file and mcp", async (t: TestContext) => {
  const { machine, host, mjs, entry } = await ready(t);
  const [node] = entry;
  const plan = await installJson(host, ["--dry-run"]);
  for (const id of CLIENTS) assert.equal(plan.byId[id]?.status, "pending", `${id}: ${plan.byId[id]?.detail}`);

  const applied = await installJson(host, ["--apply", CLIENTS.join(",")]);
  assert.equal(applied.code, 0, JSON.stringify(applied.steps.filter((step) => step.status === "failed")));
  const add = (...head: string[]) => [...head, "--", ...entry];
  assert.deepEqual(applied.byId["mcp-claude"]?.commands, [
    add("claude", "mcp", "add", "--scope", "user", "agent-whisker"),
  ]);
  assert.deepEqual(applied.byId["mcp-codex"]?.commands, [add("codex", "mcp", "add", "agent-whisker")]);
  assert.deepEqual(applied.byId["mcp-pi"]?.commands, [add("pi", "mcp", "add", "agent-whisker")]);
  assert.deepEqual(applied.byId["mcp-antigravity"]?.commands, [add("agy", "mcp", "add", "agent-whisker")]);
  assert.deepEqual(applied.byId["mcp-dsh"]?.commands, []);
  assert.deepEqual(machine.state.claude, { command: node, args: [mjs, "mcp"] });
  assert.deepEqual(machine.state.codex, { command: node, args: [mjs, "mcp"] });
  const layer = readFileSync(join(host.homeDir, ".dsh", "cordis.patch.yml"), "utf8");
  assert.ok(
    layer.includes(`        command: ${JSON.stringify(node)}\n        args: [${JSON.stringify(mjs)}, mcp]\n`),
    layer,
  );
  assert.equal(machine.mutations.filter((line) => line.startsWith("codex mcp add ")).length, 1);

  // Registered, read back by each client's own listing: done, and the doctor rows say the same.
  const again = await installJson(host, ["--apply", CLIENTS.join(",")]);
  for (const id of CLIENTS) assert.equal(again.byId[id]?.status, "ok", `${id}: ${again.byId[id]?.detail}`);
  assert.match(
    again.byId["mcp-claude"]?.detail ?? "",
    /runs .*node\.exe'? .*agent-whisker\.mjs'? mcp as agent-whisker/,
  );
  const rows = await doctorRows(host);
  for (const id of CLIENTS) assert.equal(rows[id]?.status, "ok", `${id}: ${rows[id]?.detail}`);
  // Only Antigravity is labelled: nobody has seen agy run on Windows.
  assert.match(again.byId["mcp-antigravity"]?.detail ?? "", new RegExp(NOT_VERIFIED));
  assert.match(rows["mcp-antigravity"]?.detail ?? "", new RegExp(NOT_VERIFIED));
  for (const id of CLIENTS.filter((other) => other !== "mcp-antigravity")) {
    assert.doesNotMatch(again.byId[id]?.detail ?? "", new RegExp(NOT_VERIFIED));
  }
});

test("on Windows an entry that runs another command is neither replaced nor called right, and a missing program passes", async (t: TestContext) => {
  const { machine, host, mjs, entry } = await ready(t, { frameworks: { dsh: true, codex: false } });
  // The POSIX form (the launcher itself, no node) and the right file under another node: both are another command.
  machine.state.claude = { command: mjs, args: ["mcp"] };
  const before = machine.mutations.length;
  const wrong = await installJson(host, ["--apply", "mcp-claude"]);
  assert.equal(wrong.code, 1);
  assert.equal(wrong.byId["mcp-claude"]?.status, "failed");
  assert.match(
    wrong.byId["mcp-claude"]?.detail ?? "",
    /Claude Code runs .*agent-whisker\.mjs'? mcp as agent-whisker.*, not .*node\.exe/,
  );
  assert.match(
    wrong.byId["mcp-claude"]?.detail ?? "",
    /install does not replace or remove an entry: .*claude mcp remove/,
  );
  assert.equal(machine.mutations.length, before, "nothing was run to change it");
  const rows = await doctorRows(host);
  assert.equal(rows["mcp-claude"]?.status, "warn");
  assert.match(rows["mcp-claude"]?.detail ?? "", /install would write .*node\.exe'? .*agent-whisker\.mjs'? mcp/);

  machine.state.claude = { command: join(machine.sys, "other", "node.exe"), args: [mjs, "mcp"] };
  assert.equal((await installJson(host, ["--apply", "mcp-claude"])).byId["mcp-claude"]?.status, "failed");
  machine.state.claude = { command: entry[0] ?? "", args: [mjs, "mcp"] };
  assert.equal((await installJson(host, ["--dry-run"])).byId["mcp-claude"]?.status, "ok");

  // A program that is not installed is not a client to set up.
  const none = await installJson(host, ["--apply", "mcp-codex"]);
  assert.equal(none.byId["mcp-codex"]?.status, "ok");
  assert.match(none.byId["mcp-codex"]?.detail ?? "", /codex is not installed/);
  assert.equal(machine.state.codex, null);
  assert.equal((await doctorRows(host))["mcp-codex"]?.status, "ok");
});

test("on Windows an argument the .cmd rule refuses reaches the step as its reason and nothing is retried", async (t: TestContext) => {
  // A home whose path holds a percent sign: the launcher's path is an argument, and codex is a .cmd shim.
  const { machine, host } = await ready(t, undefined, "home 100%");
  const refused = await installJson(host, ["--apply", "mcp-codex,mcp-claude"]);
  assert.equal(refused.code, 1);
  assert.equal(refused.byId["mcp-codex"]?.status, "failed");
  assert.match(
    refused.byId["mcp-codex"]?.detail ?? "",
    /codex mcp add .* could not start: argument 6 holds a quote, a percent sign/,
  );
  assert.doesNotMatch(
    refused.byId["mcp-codex"]?.detail ?? "",
    /could not start: .*100/,
    "the reason names the position",
  );
  assert.equal(machine.state.codex, null);
  assert.equal(
    host.calls.filter((call) => /(^|[\\/])codex(\.cmd)?$/.test(call.command) && call.args[1] === "add").length,
    1,
  );
  // Claude Code's file is an .exe: started directly, the percent sign is only text.
  assert.equal(refused.byId["mcp-claude"]?.status, "applied", refused.byId["mcp-claude"]?.detail ?? "");
});

test("on Windows a client served through Magpie and --via magpie are answered not verified, and nothing is run for them", async (t: TestContext) => {
  const { machine, host } = await ready(t);
  machine.state.magpie = { command: "x", args: [], agents: ["claude"], local: true, hub: "direct" };
  const served = await installJson(host, ["--apply", "mcp-claude"]);
  assert.equal(served.code, 1);
  assert.equal(served.byId["mcp-claude"]?.status, "failed");
  assert.match(served.byId["mcp-claude"]?.detail ?? "", new RegExp(`through magpie, which is ${NOT_VERIFIED}`));
  assert.deepEqual(machine.mutations, []);
  const rows = await doctorRows(host);
  assert.equal(rows["mcp-claude"]?.status, "warn");
  assert.match(rows["mcp-claude"]?.detail ?? "", new RegExp(NOT_VERIFIED));

  machine.state.magpie = null;
  const callsBefore = host.calls.length;
  const via = await installJson(host, ["--apply", "mcp-codex", "--via", "magpie"]);
  assert.equal(via.byId["mcp-codex"]?.status, "failed");
  assert.match(via.byId["mcp-codex"]?.detail ?? "", new RegExp(`--via magpie is ${NOT_VERIFIED}`));
  const magpieCalls = host.calls.slice(callsBefore).filter((call) => /magpie/.test(call.command));
  assert.ok(
    magpieCalls.every((call) => call.args.join(" ") === "library mcp show agent-whisker"),
    "only reads",
  );
  assert.deepEqual(machine.mutations, []);
});

// A Node reached through a link folder (a version manager keeps one per shell) is named by its real path everywhere on
// Windows, so the settings file, every entry and doctor, run from another shell, spell one Node one way.
test("on Windows the pinned node is the real path of the node that ran install, and macOS keeps the path as it is", async (t: TestContext) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t);
  const real = join(machine.sys, "real node");
  const link = join(machine.sys, "shell-link");
  mkdirSync(real, { recursive: true });
  writeFileSync(join(real, "node.exe"), "fake node.exe\n");
  symlinkSync(real, link, process.platform === "win32" ? "junction" : "dir");
  const via = join(link, "node.exe");
  const pinned = join(realpathSync.native(real), "node.exe");
  machine.state.nodes.set(pinned, "26.13.1");
  const host = windowsHost(machine, { execPath: via });
  assert.equal(launcherNode(host), pinned);
  assert.equal(launcherNode({ platform: "darwin", execPath: via }), via);
  assert.equal(
    launcherNode({ platform: "win32", execPath: join(machine.sys, "gone", "node.exe") }),
    join(machine.sys, "gone", "node.exe"),
  );
  const mjs = join(host.homeDir, ".local", "bin", "agent-whisker.mjs");
  assert.deepEqual(mcpArgv(host, mjs), [pinned, mjs, "mcp"]);
  const written = await installJson(host, ["--apply", "wrapper,init,mcp-claude"]);
  assert.equal(written.code, 0, JSON.stringify(written.steps.filter((step) => step.status === "failed")));
  assert.equal(readWrapper(mjs)?.node, pinned);
  assert.deepEqual(machine.state.claude, { command: pinned, args: [mjs, "mcp"] });

  // doctor from a checkout, on another node than the launcher pins: the entry runs exactly the launcher's node.
  const other = windowsHost(machine, { execPath: join(machine.sys, "winbin", "node.exe") });
  const rows = await doctorRows(other);
  assert.equal(rows["mcp-claude"]?.status, "ok", rows["mcp-claude"]?.detail ?? "");
});

// A junction needs no rights on Windows and keeps the name it was started through in process.execPath; the junction
// is taken out with a non-recursive rmdir on the link itself, never a recursive remove through it.
test("on real Windows a node started through a junction is named by its real folder", {
  skip: process.platform !== "win32" && "real Windows only",
}, (t: TestContext) => {
  const machine = fakeMachine(t);
  const folder = dirname(realpathSync.native(process.execPath));
  const junction = join(machine.root, "node-junction");
  symlinkSync(folder, junction, "junction");
  try {
    const via = join(junction, basename(process.execPath));
    assert.notEqual(via.toLowerCase(), realpathSync.native(process.execPath).toLowerCase());
    assert.equal(launcherNode({ platform: "win32", execPath: via }), realpathSync.native(process.execPath));
  } finally {
    rmdirSync(junction);
  }
  assert.ok(statSync(process.execPath).isFile(), "the real node folder is intact");
});
