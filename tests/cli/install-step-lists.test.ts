// The install step lists held against the step table, so that a step added to one list and not to the others fails
// here instead of passing `install` or `install --remove` silently. Adding a step now takes:
// - its entry in the step table (steps.ts's STEPS) and its id at the same place in STEP_IDS;
// - its plan in remove.ts's planOf: a case of its own, which the compiler asks for (a client's MCP and rules steps
//   come from its CLIENTS row instead); and, when it has an action, its place in REMOVE_ORDER (a step without one,
//   NO_ACTION_STEPS, has nothing to remove and no place there);
// - a decision for Windows: in steps.ts's ON_WINDOWS, or not on Windows yet; a program's unit step, by its row's
//   unit.windows in clients.ts. A doctor row of the same id says the same in doctor.ts's windowsChecks, which lists
//   every row the other platforms check, in their order, the unit rows from the same rows.
// The machines are fake-machine.ts's, in temporary directories; no installed program runs.
import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { REMOVE_ORDER } from "../../packages/cli/src/install/remove.ts";
import { NO_ACTION_STEPS, notOnWindows, STEP_IDS, type StepId } from "../../packages/cli/src/install/steps.ts";
import type { FakeHost } from "../helpers/fake-host.ts";
import {
  fakeMachine,
  guardRealEnvironment,
  installJson,
  MADE_UP_MACOS,
  machineCli,
  windowsHost,
} from "./fake-machine.ts";

/** The detail of a doctor row that is not checked on Windows (the test's own copy of doctor's sentence). */
const DOCTOR_NOT_YET =
  "not on Windows yet: install sets this up, and doctor finds programs through a login shell, only on macOS and Linux";

/** Whether the step is not built for Windows, as install and `install --remove` decide it there. */
const notBuilt = (id: StepId) => notOnWindows({ platform: "win32" }, id) !== null;

type Row = { id: string; status: string; detail: string };

/** doctor's rows on a host, from `doctor --json`. */
async function doctorRows(host: FakeHost): Promise<Row[]> {
  return (JSON.parse((await machineCli(host, ["doctor", "--json"])).stdout) as { checks: Row[] }).checks;
}

test("the step ids are the step table's, in its order, and on Windows each step is either run or not there yet", async (t: TestContext) => {
  guardRealEnvironment(t);
  assert.equal(new Set(STEP_IDS).size, STEP_IDS.length, "no step id twice");
  // A dry run reports one line per entry of the step table, in its order, on any platform.
  const dry = await installJson(windowsHost(fakeMachine(t)), ["--dry-run"]);
  assert.equal(dry.code, 0, JSON.stringify(dry.steps));
  assert.deepEqual(
    dry.steps.map((step) => step.id),
    [...STEP_IDS],
  );
  for (const step of dry.steps) {
    const gated = step.detail.startsWith(`the ${step.id} step is not on Windows yet; nothing was checked`);
    const id = STEP_IDS.find((candidate) => candidate === step.id);
    assert.ok(id !== undefined, step.id);
    assert.equal(gated, notBuilt(id), `${step.id}: ${step.detail}`);
  }
});

// The order is written out here, not imported, so that moving a step in the source fails a test. What it protects is
// what runs what: the service is removed first, so the system's service manager never starts again a service whose
// launcher is gone; the Herdr pieces and rule blocks next; the plugins and skill before the MCP entries, so a client's
// plugin row leaves its home layer before the entry it relies on; Herdr's pi integration and the pi package after the
// entries; init, which removes nothing, and the launchers (wrapper) last, since every unit, entry and the service run
// the launchers and must be gone before they are.
const REMOVE_ORDER_PINNED: readonly string[] = [
  "service",
  "herdr-mod",
  "herdr-plugin",
  "rules-codex",
  "rules-pi",
  "rules-antigravity",
  "rules-dsh",
  "claude-plugin",
  "codex-plugin",
  "antigravity-plugin",
  "dsh-plugin",
  "dsh-skill",
  "mcp-claude",
  "mcp-codex",
  "mcp-pi",
  "mcp-antigravity",
  "mcp-dsh",
  "pi-package",
  "herdr-pi",
  "init",
  "wrapper",
];

test("the removal order is the pinned one: the service first and the launchers last", () => {
  assert.deepEqual([...REMOVE_ORDER], REMOVE_ORDER_PINNED);
  const at = (id: string) => REMOVE_ORDER_PINNED.indexOf(id);
  // The two constraints the rest hangs on, stated apart so a failure names which one broke.
  assert.equal(at("service"), 0, "the service goes before everything that runs the launchers");
  assert.equal(at("wrapper"), REMOVE_ORDER_PINNED.length - 1, "the launchers go after everything that runs them");
  assert.ok(at("dsh-plugin") < at("mcp-dsh"), "the units go before the MCP entries");
});

test("the removal order and the steps without an action hold every step exactly once", () => {
  assert.equal(new Set(REMOVE_ORDER).size, REMOVE_ORDER.length, "no step removed twice");
  assert.deepEqual(
    REMOVE_ORDER.filter((id) => NO_ACTION_STEPS.includes(id)),
    [],
    "a step without an action has nothing to remove",
  );
  assert.deepEqual([...REMOVE_ORDER, ...NO_ACTION_STEPS].sort(), [...STEP_IDS].sort());
});

test("doctor on Windows has every row the other platforms have, and a row named after a step decides as the step", {
  skip: MADE_UP_MACOS,
}, async (t: TestContext) => {
  guardRealEnvironment(t);
  const elsewhere = await doctorRows(fakeMachine(t).host());
  const windows = await doctorRows(windowsHost(fakeMachine(t)));
  assert.deepEqual(
    windows.map((row) => row.id),
    elsewhere.map((row) => row.id),
  );
  const notYet = (row: Row | undefined) => row?.status === "warn" && row.detail === DOCTOR_NOT_YET;
  for (const row of windows) {
    const step = STEP_IDS.find((id) => id === row.id);
    if (step !== undefined) assert.equal(notYet(row), notBuilt(step), `${row.id}: ${row.detail}`);
  }
  // The rules row reports the rule blocks of every rules step.
  const rules = STEP_IDS.filter((id) => id.startsWith("rules-"));
  assert.equal(notYet(windows.find((row) => row.id === "rules")), rules.every(notBuilt));
});

test("the usage errors of --apply and --remove name the steps with an action in the step table's order", async (t: TestContext) => {
  guardRealEnvironment(t);
  const host = windowsHost(fakeMachine(t));
  const steps =
    "wrapper, init, herdr-pi, pi-package, mcp-claude, mcp-codex, mcp-pi, mcp-antigravity, mcp-dsh, claude-plugin, " +
    "codex-plugin, antigravity-plugin, dsh-plugin, dsh-skill, rules-codex, rules-pi, rules-antigravity, rules-dsh, " +
    "herdr-plugin, herdr-mod, service";
  const firstLine = async (args: string[]) => {
    const result = await machineCli(host, ["install", ...args]);
    assert.equal(result.code, 2, result.stderr);
    return result.stderr.split("\n")[0];
  };
  assert.equal(
    await firstLine(["--apply", "nope"]),
    `error: Usage: --apply: unknown step 'nope'; the steps are ${steps}, mcp (all of mcp-claude, mcp-codex, mcp-pi, mcp-antigravity, mcp-dsh), rules (all of rules-codex, rules-pi, rules-antigravity, rules-dsh) and all (every step but the rules steps)`,
  );
  assert.equal(
    await firstLine(["--remove", "nope"]),
    `error: Usage: --remove takes all, rules or step ids with an action (${steps}), separated by commas; got 'nope'`,
  );
});
