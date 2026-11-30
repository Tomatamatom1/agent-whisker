// Reports the state of each install step and, with --apply, runs the actions the user names; with --remove, takes away
// what the named steps put on the machine (install/remove.ts), and only that.
// A step whose check passes is not run again; with an unmet dependency or in dry-run it only reports and leaves the
// host configuration unchanged. `--apply all` leaves the rules steps out: they write into files whose content a person
// wrote; `--remove all` takes their blocks out too, since removing a block changes nothing else in the file.
import { type AgentsSetting, agentsSetting, type Host } from "@agent-whisker/core";
import {
  CliError,
  type Command,
  type CommandContext,
  displayField,
  EXIT,
  parseCommandArgs,
  UsageError,
  writeResult,
} from "../command.ts";
import { LAUNCHER_NAME, lookupOnce, runFound, SERVER_NAME, wrapperPathOf } from "../install/external.ts";
import { MAGPIE, magpieOnce } from "../install/mcp.ts";
import { removeSteps } from "../install/remove.ts";
import { RULE_BLOCK, RULES_GROUP } from "../install/rules.ts";
import {
  CLIENT_STEP_IDS,
  NO_ACTION_STEPS,
  notOnWindows,
  PROGRAMS,
  RULE_STEP_IDS,
  runSteps,
  STEP_IDS,
  type StepContext,
  type StepId,
  type StepReport,
} from "../install/steps.ts";
import { readWrapper, type WrapperFacts } from "../launcher.ts";

/** The name in --apply for every client MCP step. */
const MCP_GROUP = "mcp";

/** The `install` entry in the command table. */
export const installCommand: Command = {
  name: "install",
  summary: "Check each step that puts agent-whisker into this user's agent programs, and apply the ones named",
  usage: `${LAUNCHER_NAME} install [--dry-run] [--apply <steps> | --remove <steps>] [--via ${MAGPIE}]`,
  needsStore: false,
  checksIntegrity: false,
  run(ctx) {
    const { values } = parseCommandArgs(
      ctx.args,
      {
        "dry-run": { type: "boolean" },
        apply: { type: "string" },
        remove: { type: "string" },
        via: { type: "string" },
      },
      { min: 0, max: 0 },
    );
    if (values.apply !== undefined && values.remove !== undefined) {
      throw new UsageError("--apply and --remove cannot be given together");
    }
    const named = parseApply(values.apply, ctx.host);
    const removing = values.remove === undefined ? null : parseRemove(values.remove);
    if (values.via !== undefined && values.via !== MAGPIE) {
      throw new UsageError(`--via takes ${MAGPIE}; got '${displayField(values.via)}'`);
    }
    if (ctx.host.platform !== "darwin" && ctx.host.platform !== "win32") {
      throw new CliError(
        "NotAvailable",
        `install is only available on macOS and Windows for now; this host is ${ctx.host.platform}, nothing was checked`,
      );
    }
    if (
      ctx.host.platform !== "win32" &&
      ctx.host.uid === 0 &&
      !values["dry-run"] &&
      (named.size || removing !== null)
    ) {
      throw new CliError(
        "NotAvailable",
        "install changes per-user files; run it as the intended user, not root (without sudo)",
      );
    }
    // On Windows each step that is not built there yet refuses by itself (steps.ts), apply and remove alike.
    // A wrong agent list stops the run before any check: guessing nothing or everything could collect against the
    // person's wish.
    if (!ctx.agents.ok) throw new UsageError(`${ctx.agents.why}; install checks and changes nothing until it is fixed`);
    const launcher = launcherAgents(ctx);
    const lookup = lookupOnce(ctx.host);
    const host = runFound(ctx.host, lookup, PROGRAMS);
    const steps: StepContext = {
      ctx: { ...ctx, host },
      wrapper: wrapperPathOf(ctx.host),
      lookup,
      magpie: magpieOnce(host, lookup),
      viaMagpie: values.via === MAGPIE,
      modSource: ctx.appModDir,
      launcherAgents: launcher.list,
      turnedOn: launcher.turnedOn(ctx.agents),
    };
    const dry = values["dry-run"] === true;
    const removal = removing === null ? null : removeSteps(steps, removing, dry);
    const reports = removal?.reports ?? runSteps(steps, dry ? new Set() : named);
    // The block is printed once, after the step lines, while a rules step still has it to add or refuses to.
    const showRule =
      removal === null &&
      reports.some(
        (report) =>
          RULE_STEP_IDS.some((id) => id === report.id) && (report.status === "pending" || report.status === "failed"),
      );
    const rule = { text: RULE_BLOCK, bytes: Buffer.byteLength(RULE_BLOCK) };
    const width = Math.max(...reports.map((report) => report.id.length));
    const text = reports.map((report) => textLine(report, width));
    if (showRule) {
      text.push("", `The ${SERVER_NAME} rule block (${rule.bytes} bytes):`, ...RULE_BLOCK.trimEnd().split("\n"));
    }
    // What a removal leaves, and how to delete it, after the step lines.
    const notes = removal?.notes ?? [];
    if (notes.length > 0) text.push("", ...notes.map((note) => displayField(note)));
    writeResult(
      ctx,
      showRule ? { steps: reports, rule } : notes.length > 0 ? { steps: reports, notes } : { steps: reports },
      text,
    );
    return reports.some((report) => report.status === "failed" || report.status === "blocked") ? EXIT.failure : EXIT.ok;
  },
};

/**
 * Turns the --apply value into the steps whose actions should run; empty when not given. `all` means every step that
 * has an action except the rules steps (and, on a Windows host, except the steps that are not on Windows yet, which a
 * person can still name by id to be told so), `mcp` every client MCP step and `rules` every rules step with an action;
 * they may be combined with other ids.
 * Throws UsageError for an empty string, an empty item, an unknown id, or a step without an action.
 */
function parseApply(value: string | undefined, host: Pick<Host, "platform">): Set<StepId> {
  const named = new Set<StepId>();
  if (value === undefined) return named;
  const withAction = STEP_IDS.filter((id) => !NO_ACTION_STEPS.includes(id));
  for (const item of value.split(",")) {
    if (item === "all") {
      // A step that is not on Windows yet is left out there: it stays pending, saying so, and does not fail the run.
      for (const id of withAction) {
        if (!RULE_STEP_IDS.some((rule) => rule === id) && notOnWindows(host, id) === null) named.add(id);
      }
      continue;
    }
    if (item === MCP_GROUP) {
      for (const id of CLIENT_STEP_IDS) named.add(id);
      continue;
    }
    if (item === RULES_GROUP) {
      for (const id of RULE_STEP_IDS) named.add(id);
      continue;
    }
    if (item === "") {
      throw new UsageError(`--apply takes step ids separated by commas, ${MCP_GROUP}, ${RULES_GROUP}, or all`);
    }
    const id = STEP_IDS.find((candidate) => candidate === item);
    if (id === undefined) {
      throw new UsageError(
        `--apply: unknown step '${displayField(item)}'; the steps are ${withAction.join(", ")}, ${MCP_GROUP} (all of ${CLIENT_STEP_IDS.join(", ")}), ${RULES_GROUP} (all of ${RULE_STEP_IDS.join(", ")}) and all (every step but the ${RULES_GROUP} steps)`,
      );
    }
    if (NO_ACTION_STEPS.includes(id)) throw new UsageError(`--apply: the ${id} step has no action; it only reports`);
    named.add(id);
  }
  return named;
}

/**
 * Turns the --remove value into the steps whose removal runs: `all` (every step that has an action, the rules steps
 * included), `rules` (every rules step with an action) and step ids that have an action, separated by commas.
 * Throws UsageError for an empty item, an unknown id, or a step without an action.
 */
function parseRemove(value: string): Set<StepId> {
  const named = new Set<StepId>();
  const removable = STEP_IDS.filter((id) => !NO_ACTION_STEPS.includes(id));
  const takes = `--remove takes all, ${RULES_GROUP} or step ids with an action (${removable.join(", ")}), separated by commas`;
  for (const item of value.split(",")) {
    if (item === "all") {
      for (const id of removable) named.add(id);
      continue;
    }
    if (item === RULES_GROUP) {
      for (const id of RULE_STEP_IDS) named.add(id);
      continue;
    }
    const id = removable.find((candidate) => candidate === item);
    if (id === undefined) {
      if (NO_ACTION_STEPS.some((step) => step === item)) {
        throw new UsageError(`--remove: the ${item} step has no action; it only reports`);
      }
      throw new UsageError(`${takes}; got '${displayField(item)}'`);
    }
    named.add(id);
  }
  return named;
}

/**
 * The agent list the launcher carries now, as the install steps compare it with this run's:
 * list is its own line's value, null without one, undefined when there is no launcher (or it cannot be read);
 * turnedOn gives the programs a list turns on that the launcher's leaves off (none without a launcher: no process
 * runs with its settings yet). Reads the launcher only.
 */
function launcherAgents(ctx: CommandContext): {
  list: string | null | undefined;
  turnedOn: (agents: AgentsSetting) => readonly string[];
} {
  let facts: WrapperFacts | null;
  try {
    facts = readWrapper(wrapperPathOf(ctx.host));
  } catch {
    // An unreadable launcher: the wrapper step reports it; for the comparison it is no launcher.
    facts = null;
  }
  if (facts === null) return { list: undefined, turnedOn: () => [] };
  const list = facts.agents === null || facts.agents === "foreign" ? null : facts.agents.value;
  const now = agentsSetting(list ?? undefined);
  const leftOff = now.ok ? now.off : [];
  return { list, turnedOn: (agents) => (agents.ok ? agents.on.filter((id) => leftOff.includes(id)) : []) };
}

/** One line of text output: status, step id padded to width (the longest id printed), description. */
function textLine(report: StepReport, width: number): string {
  return `${report.status.padEnd(7)} ${report.id.padEnd(width)} ${displayField(report.detail)}`;
}
