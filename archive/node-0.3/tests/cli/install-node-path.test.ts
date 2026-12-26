// Tests for the Node path the launchers name:
// a Homebrew keg's Node is named by the formula's opt link, which Homebrew's upgrades keep, when
// that link is the same file; any other Node, and a keg whose opt link points elsewhere, by its own path. Every
// machine, home and Homebrew prefix is made up under the test's directory.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import {
  fakeMachine,
  guardRealEnvironment,
  installJson,
  launcherOf,
  MADE_UP_MACOS,
  machineCli,
  taskstateOf,
} from "./fake-machine.ts";

/** A made-up Homebrew prefix with a keg of node@26 at version, and the formula's opt link to the keg linked. */
function homebrew(root: string, version: string, linked: string): { cellar: string; opt: string } {
  for (const kept of new Set([version, linked])) {
    const node = join(root, "Cellar", "node@26", kept, "bin", "node");
    mkdirSync(dirname(node), { recursive: true });
    writeFileSync(node, `fake node ${kept}\n`);
    chmodSync(node, 0o755);
  }
  mkdirSync(join(root, "opt"), { recursive: true });
  symlinkSync(join("..", "Cellar", "node@26", linked), join(root, "opt", "node@26"));
  return {
    cellar: join(root, "Cellar", "node@26", version, "bin", "node"),
    opt: join(root, "opt", "node@26", "bin", "node"),
  };
}

test("the launchers name a Homebrew Node by the formula's opt link, which the next upgrade keeps", {
  skip: MADE_UP_MACOS,
}, async (t: TestContext) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t);
  const { cellar, opt } = homebrew(join(machine.sys, "homebrew"), "26.13.1", "26.13.1");
  machine.state.nodes.set(cellar, "26.13.1");
  machine.state.nodes.set(opt, "26.13.1");
  const host = machine.host({ execPath: cellar, nodeVersion: "26.13.1" });
  const applied = await installJson(host, ["--apply", "wrapper"]);
  assert.equal(applied.byId.wrapper?.status, "applied", applied.byId.wrapper?.detail ?? "no wrapper step");
  assert.ok(applied.byId.wrapper?.detail.includes(`node 26.13.1 (${opt})`), applied.byId.wrapper?.detail ?? "");
  const launcher = readFileSync(launcherOf(machine.homeDir), "utf8");
  assert.ok(launcher.includes(`exec "${opt}" `), launcher);
  assert.ok(readFileSync(taskstateOf(machine.homeDir), "utf8").includes(`exec "${opt}" `));
  assert.equal((await installJson(host, [])).byId.wrapper?.status, "ok", "a second run finds both launchers current");
  const doctor = await machineCli(host, ["doctor", "--json"]);
  const rows = (JSON.parse(doctor.stdout) as { checks: { id: string; status: string; detail: string }[] }).checks;
  const wrapper = rows.find((row) => row.id === "wrapper");
  assert.equal(wrapper?.status, "ok", wrapper?.detail ?? "no wrapper row");
});

test("any other Node, and a keg whose opt link is another keg, are named by their own path", {
  skip: MADE_UP_MACOS,
}, async (t: TestContext) => {
  guardRealEnvironment(t);
  for (const [name, execPath] of [
    [
      "a version manager's Node",
      (sys: string) => join(sys, "fnm", "node-versions", "v26.13.1", "installation", "bin", "node"),
    ],
    [
      "a keg whose formula links another version",
      (sys: string) => homebrew(join(sys, "homebrew"), "26.13.1", "26.14.0").cellar,
    ],
  ] as const) {
    const machine = fakeMachine(t);
    const node = execPath(machine.sys);
    mkdirSync(dirname(node), { recursive: true });
    writeFileSync(node, "fake node\n", { flag: "a" });
    chmodSync(node, 0o755);
    machine.state.nodes.set(node, "26.13.1");
    const applied = await installJson(machine.host({ execPath: node, nodeVersion: "26.13.1" }), ["--apply", "wrapper"]);
    assert.equal(applied.byId.wrapper?.status, "applied", `${name}: ${applied.byId.wrapper?.detail}`);
    assert.ok(readFileSync(launcherOf(machine.homeDir), "utf8").includes(`exec "${node}" `), name);
  }
});
