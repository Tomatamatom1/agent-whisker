// `install --remove`: takes away what install put on this machine, one step at a time
// in REMOVE_ORDER, the service first and the launchers last, each through its program's own remove command where it has
// one. Only what install put there goes: a file of a person's is never edited (the step gives the line to delete), and
// an entry, plugin, launcher or plist that is not install's own is named and left. The data directory, the task state
// and what the key store holds are never removed; the notes say where they are and how to delete them.
import { existsSync, lstatSync, readdirSync, rmSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import type { Host } from "@agent-whisker/core";
import { launchAgentState, serviceStatus, stopService, uninstallService } from "@agent-whisker/service";
import rootManifest from "../../../../package.json" with { type: "json" };
import { errorText, listOf } from "../command.ts";
import { fileKeyStoreDir, KEYSTORE_ENV } from "../keystore.ts";
import { readWrapper } from "../launcher.ts";
import { AGY_UNINSTALL, lookAgyPlugin } from "./antigravity-plugin.ts";
import { CLAUDE_PLUGIN_DIR, lookPlugin, MARKETPLACE_REMOVE } from "./claude-plugin.ts";
import { CLIENT, CLIENTS, type CommandRow, inEmptyDir, lookClient, mcpArgv, runsLauncher } from "./clients.ts";
import {
  codexConfig,
  codexElsewhere,
  codexOtherMarket,
  codexRemoves,
  lookCodexPlugin,
  MARKET_REMOVE,
  REMOVE_OURS,
} from "./codex-plugin.ts";
import {
  entryText,
  foreignSkillText,
  homeLayerText,
  lookDsh,
  lookDshPlugin,
  lookDshSkill,
  removeLeftover,
  replaceHomeLayer,
} from "./dsh.ts";
import {
  ACTION_TIMEOUT_MS,
  ask,
  CHECK_TIMEOUT_MS,
  exitedText,
  HERDR_APP,
  HERDR_APP_NAME,
  HERDR_PLUGIN_DIR,
  HERDR_PLUGIN_LIST,
  HERDR_TUI,
  HERDR_TUI_NAME,
  herdrPluginIds,
  LAUNCHER_NAME,
  lookPiPackage,
  PI_EXTENSION_DIR,
  PI_NO_APPROVE,
  PI_PROGRAM,
  REPO_ROOT,
  runCommands,
  SERVER_NAME,
  StepFailure,
  samePath,
  shellLine,
  stripAnsi,
  taskHomeOf,
  taskHomeShown,
  unrecognised,
} from "./external.ts";
import { APP_HOME_ENV, appHomeOf, inspectTarget, MOD_FILES, MOD_NAME, modTemp } from "./herdr-mod.ts";
import { listsClient, MAGPIE, WHOLE_LIBRARY_SYNC, wrongCommandText } from "./mcp.ts";
import { planRemoval, RULE_SPOTS, type RuleSpot } from "./rules.ts";
import {
  CLIENT_STEP_IDS,
  type ClientStepId,
  clientStepId,
  DSH_RESTART,
  joinParts,
  notOnWindows,
  RULE_STEP_IDS,
  type RuleStepId,
  ruleStepId,
  type StepContext,
  type StepId,
  type StepReport,
  type StepStatus,
} from "./steps.ts";
import { foreignLauncher, taskstateContent, taskstatePathOf, taskstateState, windowsLauncherFound } from "./wrapper.ts";

/**
 * The order of removal, which is also the order `--remove` reports in: install's order with its groups reversed
 * (within a group, the table's order), so that what runs a thing goes before it. The service goes first, so launchd
 * never starts again a service whose launcher is gone; the units before the MCP entries, so dsh's plugin row leaves the
 * home layer before its entry (pi's package, pi-package, comes after them); the launchers last, since every unit, entry and the service run them. It holds every
 * step that has an action, once; a step without one (NO_ACTION_STEPS) has nothing to remove and is not in it.
 */
export const REMOVE_ORDER: readonly StepId[] = [
  "service",
  "herdr-mod",
  "herdr-plugin",
  ...RULE_STEP_IDS,
  "claude-plugin",
  "codex-plugin",
  "antigravity-plugin",
  "dsh-plugin",
  "dsh-skill",
  ...CLIENT_STEP_IDS,
  "pi-package",
  "herdr-pi",
  "init",
  "wrapper",
];

/**
 * The steps whose service, units or entries run the launchers, which therefore wait for them all: every step but the
 * rule blocks (text only), Herdr's pi integration (Herdr's own), init (nothing goes) and the launchers themselves.
 */
const LAUNCHER_USERS: readonly StepId[] = REMOVE_ORDER.filter(
  (id) => !RULE_STEP_IDS.some((rule) => rule === id) && id !== "herdr-pi" && id !== "init" && id !== "wrapper",
);

/**
 * What one step's removal finds, read-only:
 * - none: nothing install put there is left; detail says so, or names what is there and why install leaves it.
 *   runsLaunchers: what is left is another copy's agent-whisker unit, which runs the launchers, so they wait for it.
 * - left: something of install's kind that install does not take away (in a file of a person's, a check that did not
 *   finish, an entry Magpie shares with other computers); detail gives what to do.
 * - blocked: something to remove, but a step it waits for still has something left.
 * - remove: what would go (detail, and commands, the program commands that run); rest names what would still be left
 *   for a person; magpie marks the removal of Magpie's entry; run takes it away and returns what it did, throwing on a
 *   failure (StepFailure carries the commands already run).
 */
type Plan =
  | { kind: "none"; detail: string; runsLaunchers?: true }
  | { kind: "left"; detail: string }
  | { kind: "blocked"; detail: string }
  | {
      kind: "remove";
      detail: string;
      commands: string[][];
      rest?: string;
      magpie?: true;
      run: () => { detail: string; commands: string[][] };
    };

/**
 * What a step's plan can ask: the run's context, whether a step goes in this run (gone: its removal ran and left
 * nothing, or, in a dry run, would; a step not named counts as gone when its plan finds nothing), whether every client
 * MCP step is named, and in a dry run the step whose plan takes Magpie's entry out.
 */
type Run = {
  s: StepContext;
  dry: boolean;
  goes: (id: StepId) => boolean;
  allClients: boolean;
  magpieTaken: StepId | null;
};

/**
 * Runs `install --remove` for the steps named (any of REMOVE_ORDER), in REMOVE_ORDER. A dry run only reports. Each
 * step: ok when nothing of install's is there (what is there of someone else's is named), pending in a dry run when
 * something would go or be left, applied when it went, failed when the removal failed or something is left that a
 * person must take out (a line in their file, the reason), blocked when a step it waits for still has something left.
 * After a removal the step looks again, and anything still there makes it failed. A failure stops only the steps that
 * wait for it. notes are the lines on what stays (removalNotes), given when the launchers or the data directory's step
 * are named.
 * Does not throw: a plan or removal that throws becomes the step's failed detail.
 * Side effects: when not dry, what each step's removal changes (the programs' own commands, files install wrote).
 */
export function removeSteps(
  s: StepContext,
  named: ReadonlySet<StepId>,
  dry: boolean,
): { reports: StepReport[]; notes: string[] } {
  const gone = new Map<StepId, boolean>();
  const run: Run = {
    s,
    dry,
    goes(id) {
      const known = gone.get(id);
      if (known !== undefined) return known;
      const plan = safePlan(id, run);
      const result = plan.kind === "none" && plan.runsLaunchers !== true;
      gone.set(id, result);
      return result;
    },
    allClients: CLIENT_STEP_IDS.every((id) => named.has(id)),
    magpieTaken: null,
  };
  const reports: StepReport[] = [];
  for (const id of REMOVE_ORDER) {
    if (!named.has(id)) continue;
    const { report, left } = removeStep(id, run);
    gone.set(id, !left);
    reports.push(report);
  }
  return { reports, notes: named.has("wrapper") || named.has("init") ? removalNotes(s) : [] };
}

/** One step: its plan, then (not dry, something to remove) the removal and a second look. left: something stays. */
function removeStep(id: StepId, run: Run): { report: StepReport; left: boolean } {
  const report = (status: StepStatus, detail: string, commands: string[][] = []) => ({
    id,
    status,
    detail,
    commands,
  });
  const plan = safePlan(id, run);
  if (plan.kind === "none") return { report: report("ok", plan.detail), left: plan.runsLaunchers === true };
  if (plan.kind === "left") return { report: report(run.dry ? "pending" : "failed", plan.detail), left: true };
  if (plan.kind === "blocked") return { report: report(run.dry ? "pending" : "blocked", plan.detail), left: true };
  // Magpie's entry is taken out once, by the first client step to come to it, whether that succeeds or not.
  if (plan.magpie === true) run.magpieTaken = id;
  if (run.dry) return { report: report("pending", plan.detail, plan.commands), left: plan.rest !== undefined };
  let done: { detail: string; commands: string[][] };
  try {
    done = plan.run();
  } catch (error) {
    const detail = error instanceof StepFailure ? error.message : errorText(error);
    return {
      report: report("failed", detail, error instanceof StepFailure ? error.commands : plan.commands),
      left: true,
    };
  }
  const after = safePlan(id, run);
  if (after.kind === "none") {
    return { report: report("applied", done.detail, done.commands), left: after.runsLaunchers === true };
  }
  const still = after.kind === "left" ? after.detail : `still there after the removal: ${after.detail}`;
  return { report: report("failed", joinParts([done.detail, still]), done.commands), left: true };
}

/** A step's plan; one that throws (a file that cannot be read, launchctl not answering) is left with the error. */
function safePlan(id: StepId, run: Run): Plan {
  try {
    return planOf(id, run);
  } catch (error) {
    return { kind: "left", detail: error instanceof StepFailure ? error.message : errorText(error) };
  }
}

/**
 * The plan of one step. Every step id has its own case, or is a client's MCP or rules step (clientStepPlan); one
 * without either is a type error at the default, so a new step cannot pass `--remove` as ok while removing nothing.
 */
function planOf(id: StepId, run: Run): Plan {
  // A step not built for Windows could never have been installed there.
  const gate = notOnWindows(run.s.ctx.host, id);
  if (gate !== null) return { kind: "none", detail: gate.detail };
  switch (id) {
    case "service":
      return servicePlan(run);
    case "herdr-mod":
      return herdrModPlan(run);
    case "herdr-plugin":
      return herdrPluginPlan(run);
    case "dsh-plugin":
      return dshRowPlan(run);
    case "dsh-skill":
      return dshSkillPlan(run);
    case "antigravity-plugin":
      return agyPlan(run);
    case "codex-plugin":
      return codexPlan(run);
    case "claude-plugin":
      return claudePlan(run);
    case "pi-package":
      return piPlan(run);
    case "herdr-pi":
      return absent(run.s, HERDR_TUI, HERDR_TUI_NAME) ?? { kind: "none", detail: HERDR_PI_STAYS };
    case "init":
      return { kind: "none", detail: `install never removes the data directory ${run.s.ctx.home}` };
    case "wrapper":
      return wrapperPlan(run);
    case "node":
    case "frameworks":
    case "sessions":
      // Steps without an action: install puts nothing on the machine for them.
      return { kind: "none", detail: "nothing to remove" };
    default: {
      // Only the client steps are left here; any other id is not assignable, which makes the switch total.
      const client: ClientStepId | RuleStepId = id;
      return clientStepPlan(client, run);
    }
  }
}

/**
 * The plan of a client's MCP step (dsh's entry in its home layer, or the client's own remove command) or of its rules
 * step (the block, or nothing for a client without a rule spot). Throws only for an id that is no client's step, which
 * the parameter's type rules out.
 */
function clientStepPlan(id: ClientStepId | RuleStepId, run: Run): Plan {
  for (const row of CLIENTS) {
    if (clientStepId(row) === id) return row.kind === "patch" ? dshEntryPlan(run) : clientPlan(run, row);
    if (ruleStepId(row) === id) return rulesPlan(run, RULE_SPOTS[row.id]);
  }
  throw new Error(`${id} is no client's step`);
}

/** Why herdr-pi removes nothing: the integration is Herdr's (herdr-agent-state), which serves Herdr alone too. */
const HERDR_PI_STAYS =
  "Herdr's pi integration is Herdr's own and works without agent-whisker, so install does not remove it (herdr integration uninstall pi does)";

/**
 * For a step of one program: none, "<name> is not installed; nothing to remove" (name defaulting to the command's),
 * when the login shell does not find it (what install put there for it is not looked for then); left when the lookup
 * cannot tell; null when it is there.
 */
function absent(s: StepContext, program: string, name = program): Plan | null {
  const found = s.lookup(program);
  if (found.kind === "missing") return { kind: "none", detail: `${name} is not installed; nothing to remove` };
  if (found.kind === "unknown") return { kind: "left", detail: found.why };
  return null;
}

/**
 * The plan of a step whose removal is the program's own commands, run in an empty directory as install's are: would
 * follows the commands in the dry run's detail, done is the detail once they ran, rest what they leave (Plan's rest).
 */
function commandsPlan(
  host: Host,
  plan: readonly (readonly string[])[],
  would: string,
  done: string,
  rest?: string,
): Plan {
  const commands = plan.map((argv) => [...argv]);
  return {
    kind: "remove",
    detail: `would run: ${commands.map(shellLine).join("; ")}${would}`,
    commands,
    ...(rest === undefined ? {} : { rest }),
    run: () => ({ detail: done, commands: inEmptyDir(host, (cwd) => runCommands(host, commands, [], undefined, cwd)) }),
  };
}

/**
 * The service. On Windows nothing is registered for it, so removal stops the one that runs (packages/service's
 * stopService: the stop file, then a bounded wait for the lock); one still finishing its round is still there, and the
 * launchers wait for it. Elsewhere (uninstallService): stopped and its LaunchAgent deleted, when it is install's.
 */
function servicePlan(run: Run): Plan {
  const { host } = run.s.ctx;
  if (host.platform === "win32") {
    if (!serviceStatus(host).running) {
      return { kind: "none", detail: "the service is not running, and nothing is installed for it on Windows" };
    }
    const commands = [[LAUNCHER_NAME, "service", "uninstall"]];
    return {
      kind: "remove",
      detail: "would stop the running service by its stop file, which it finishes its round to read",
      commands,
      run: () => ({
        detail:
          stopService(host) === "stopped"
            ? "stopped the service"
            : "asked the service to stop; it is finishing its round and stops after it",
        commands,
      }),
    };
  }
  const state = launchAgentState(host);
  const plist = state.plistPath;
  if (state.foreign) {
    return {
      kind: "none",
      detail: `${plist} was not written by install, so install leaves it and any service launchd runs from it`,
    };
  }
  if (!state.installed && !state.loaded) {
    return {
      kind: "none",
      detail: `there is no LaunchAgent ${plist}, and launchd has not loaded the service; nothing to remove`,
    };
  }
  return {
    kind: "remove",
    detail: `would stop the service and delete ${plist}`,
    commands: [[LAUNCHER_NAME, "service", "uninstall"]],
    run: () => {
      uninstallService(host);
      return {
        detail: `stopped the service and deleted ${plist}`,
        commands: [[LAUNCHER_NAME, "service", "uninstall"]],
      };
    },
  };
}

/**
 * The Herdr app mod (`<app folder>/mods/agent-whisker`), when its main.js has install's first line: its three files and
 * install's temporary files go, main.js first so that the app stops loading it, then the folder when nothing else is
 * in it (a `.DS_Store` aside); a folder that holds other files keeps them.
 */
function herdrModPlan(run: Run): Plan {
  const gate = absent(run.s, HERDR_APP, HERDR_APP_NAME);
  if (gate !== null) return gate;
  const { host } = run.s.ctx;
  const where = appHomeOf(host.env, host.homeDir);
  if ("relative" in where) {
    return {
      kind: "left",
      detail: `${APP_HOME_ENV} is ${JSON.stringify(where.relative)}, a relative path; set it to an absolute path, or unset it to use ${where.fallback}`,
    };
  }
  const target = join(where.path, "mods", MOD_NAME);
  const state = inspectTarget(target, new Map());
  if (state.kind === "absent") return { kind: "none", detail: `${target} does not exist; nothing to remove` };
  if (state.kind === "foreign") {
    return { kind: "none", detail: `${target} was not written by install (${state.why}), so install leaves it` };
  }
  const names = readdirSync(target);
  const ours = names.filter((name) => (MOD_FILES as readonly string[]).includes(name) || modTemp(name));
  const others = names.filter((name) => !ours.includes(name) && name !== ".DS_Store");
  const files = MOD_FILES.join(", ");
  const kept = `keeping the folder, which also holds ${others.join(", ")}, which install did not write`;
  return {
    kind: "remove",
    detail:
      others.length === 0
        ? `would delete ${target}, the agent-whisker mod install wrote`
        : `would delete ${files} from ${target}, ${kept}`,
    commands: [],
    run: () => {
      // main.js first: without it the app no longer loads the mod.
      for (const name of ["main.js", ...ours.filter((name) => name !== "main.js")]) {
        rmSync(join(target, name), { force: true });
      }
      if (others.length === 0) rmSync(target, { recursive: true, force: true });
      return {
        detail: others.length === 0 ? `deleted ${target}` : `deleted ${files} from ${target}, ${kept}`,
        commands: [],
      };
    },
  };
}

/** The unlink command, the counterpart of the herdr-plugin step's link. */
const HERDR_UNLINK: readonly string[] = [HERDR_TUI, "plugin", "unlink", "agent-whisker"];

/**
 * Herdr's plugin, when `herdr plugin list` shows it linked from this checkout's packages/herdr-plugin: unlinked with
 * HERDR_UNLINK, which keeps the folder and needs Herdr's server running (herdr 0.9.0 in a made-up home: without one it
 * exits 1, `server_not_running` on stderr, and the step says so). One from elsewhere is named and left.
 */
function herdrPluginPlan(run: Run): Plan {
  const gate = absent(run.s, HERDR_TUI, HERDR_TUI_NAME);
  if (gate !== null) return gate;
  const { host } = run.s.ctx;
  const answer = ask(host, HERDR_PLUGIN_LIST, CHECK_TIMEOUT_MS);
  if (answer.kind === "silent") return { kind: "left", detail: answer.why };
  if (answer.code !== 0) return { kind: "left", detail: exitedText(HERDR_PLUGIN_LIST, answer) };
  const ids = herdrPluginIds(answer.stdout);
  if (ids === null) return { kind: "left", detail: unrecognised(HERDR_PLUGIN_LIST) };
  if (!ids.includes("agent-whisker")) {
    return { kind: "none", detail: "herdr does not have the agent-whisker plugin; nothing to remove" };
  }
  const line = stripAnsi(answer.stdout)
    .split("\n")
    .map((part) => part.trim())
    .find((part) => part.startsWith("- agent-whisker ("));
  const root = /\[local:(.+)\]$/.exec(line ?? "")?.[1];
  if (root === undefined || !samePath(root, HERDR_PLUGIN_DIR)) {
    const from = root === undefined ? "that is not linked" : `linked from ${root}, not`;
    const remove = root === undefined ? [HERDR_TUI, "plugin", "uninstall", "agent-whisker"] : HERDR_UNLINK;
    return {
      kind: "none",
      runsLaunchers: true,
      detail: `herdr has an agent-whisker plugin ${from} from ${HERDR_PLUGIN_DIR}, so install leaves it; to take it out: ${shellLine(remove)}`,
    };
  }
  return {
    kind: "remove",
    detail: `would run: ${shellLine(HERDR_UNLINK)}`,
    commands: [[...HERDR_UNLINK]],
    run: () => {
      const done = ask(host, HERDR_UNLINK, ACTION_TIMEOUT_MS);
      const ran = [[...HERDR_UNLINK]];
      if (done.kind === "silent") throw new StepFailure(done.why, ran);
      if (done.code !== 0) {
        const why = done.stderr.includes("server_not_running")
          ? `${shellLine(HERDR_UNLINK)} needs Herdr's server, which is not running: start herdr, then run this again`
          : exitedText(HERDR_UNLINK, done);
        throw new StepFailure(why, ran);
      }
      return { detail: "herdr no longer has the agent-whisker plugin", commands: ran };
    },
  };
}

/** A rules step (rules.ts's planRemoval): the block out of every file the client could read, whatever its server. */
function rulesPlan(run: Run, spot: RuleSpot | null): Plan {
  if (spot === null) return { kind: "none", detail: "nothing to remove" };
  const plan = planRemoval(run.s.ctx.host, spot);
  if (plan.kind === "none") return { kind: "none", detail: `no ${SERVER_NAME} block in ${plan.dir}` };
  if (plan.kind === "unknown") return { kind: "left", detail: plan.why };
  if (plan.kind === "refused") return { kind: "left", detail: joinParts([plan.detail, plan.refusal]) };
  const would = plan.files.map(({ file, deletes }) =>
    deletes ? `would delete ${file}, which holds only the block` : `would remove the ${SERVER_NAME} block from ${file}`,
  );
  return {
    kind: "remove",
    detail: joinParts(would),
    commands: [],
    run: () => ({ detail: joinParts(plan.run()), commands: [] }),
  };
}

/**
 * dsh's plugin row: out of a home layer that is exactly install's text with the row (the server's entry kept, written
 * over atomically); a row in a file of a person's, or in a home layer that is a symbolic link, is named, file and line,
 * for the person to delete.
 */
function dshRowPlan(run: Run): Plan {
  const gate = absent(run.s, CLIENT.dsh.program);
  if (gate !== null) return gate;
  const look = lookDshPlugin(run.s.ctx.host);
  if (look.kind === "unknown") return { kind: "left", detail: look.why };
  const { root, own } = look;
  if (own !== null && own.row !== null) {
    const { argv } = own;
    return {
      kind: "remove",
      detail: `would remove the plugin row from ${root}, keeping the server's entry`,
      commands: [],
      run: () => {
        replaceHomeLayer(root, homeLayerText(argv));
        return {
          detail: `removed the plugin row from ${root}; ${DSH_RESTART.replace("loads", "stops loading")}`,
          commands: [],
        };
      },
    };
  }
  if (look.rows.length === 0) return { kind: "none", detail: `no ${SERVER_NAME} plugin row in a file dsh reads` };
  const rows = look.rows.map((row) => `${row.file} at line ${row.line}`);
  const why = look.link
    ? "install does not write over a symbolic link"
    : "install does not edit a file it did not write";
  return {
    kind: "left",
    detail: `${why}: delete the plugin row in ${rows.join(" and in ")}; dsh stops loading the plugin when it next starts`,
  };
}

/**
 * dsh's entry: the home layer when it is exactly install's text (ownLayer), deleted whole, with the temporary files a
 * cut-off write of it left; once its plugin row is gone, so that the row does not go without dsh-plugin. An entry that
 * runs the launcher in a file of a person's (a home layer they changed or linked, a profile's patch file) is named,
 * file and line; Magpie's and one running something else are named and left.
 */
function dshEntryPlan(run: Run): Plan {
  const gate = absent(run.s, CLIENT.dsh.program);
  if (gate !== null) return gate;
  const { host } = run.s.ctx;
  const layers = lookDsh(host);
  if (layers.kind === "unknown") return { kind: "left", detail: layers.why };
  const plugin = lookDshPlugin(host);
  if (plugin.kind === "unknown") return { kind: "left", detail: plugin.why };
  const { root } = layers;
  const own = plugin.own;
  const launched = shellLine([run.s.wrapper, "mcp"]);
  const lines: string[] = [];
  const named: string[] = [];
  const entries = [
    ...(own === null ? layers.rootEntries : []),
    ...layers.profiles.flatMap((profile) => profile.entries),
  ];
  for (const found of entries) {
    if (found.magpie) {
      named.push(`${found.file} has Magpie's ${SERVER_NAME} entry at line ${found.line}, which Magpie manages`);
    } else if (!runsLauncher(found.entry, mcpArgv(run.s.ctx.host, run.s.wrapper))) {
      named.push(
        `${found.file} has an ${SERVER_NAME} entry at line ${found.line} that runs ${entryText(found)}, not ${launched}, so install leaves it`,
      );
    } else if (found.file === root && plugin.link) {
      lines.push(
        `${root} is a symbolic link, which install does not write over: delete the ${SERVER_NAME} entry in it at line ${found.line}`,
      );
    } else {
      // A home layer install wrote that a person changed since is theirs now, but not one install did not write.
      const which = found.file === root && layers.rootOurs ? "" : ", which it did not write";
      lines.push(
        `install does not edit ${found.file}${which}: delete the ${SERVER_NAME} entry in it at line ${found.line}`,
      );
    }
  }
  const rest = lines.length === 0 ? undefined : joinParts(lines);
  if (own === null) {
    if (rest !== undefined) return { kind: "left", detail: joinParts([rest, ...named]) };
    const nothing = `DeepSeek Harness has no ${SERVER_NAME} entry in a file it reads; nothing to remove`;
    return { kind: "none", detail: named.length === 0 ? nothing : joinParts(named) };
  }
  if (own.row !== null && !run.goes("dsh-plugin")) {
    return { kind: "blocked", detail: `needs dsh-plugin to go first: ${root} holds its plugin row too` };
  }
  const once = own.row === null ? "" : ", once dsh-plugin has taken its row out";
  const { leftover } = layers;
  return {
    kind: "remove",
    detail: joinParts([`would delete ${root}, which install wrote${once}`, rest ?? "", ...named]),
    commands: [],
    ...(rest === undefined ? {} : { rest }),
    run: () => {
      rmSync(root, { force: true });
      removeLeftover(dirname(root), leftover);
      return {
        detail: joinParts([
          `deleted ${root}, which install wrote; dsh stops loading the server when it next starts`,
          ...named,
        ]),
        commands: [],
      };
    },
  };
}

/** dsh's task-state skill folder, when it is install's own (lookDshSkill's current or older): deleted whole. */
function dshSkillPlan(run: Run): Plan {
  const gate = absent(run.s, CLIENT.dsh.program);
  if (gate !== null) return gate;
  const skill = lookDshSkill(run.s.ctx.host);
  if (skill.kind === "unknown") return { kind: "left", detail: skill.why };
  if (skill.kind === "absent") return { kind: "none", detail: `${skill.dir} does not exist; nothing to remove` };
  if (skill.kind === "foreign")
    return { kind: "none", detail: `${foreignSkillText(skill).what}, so install leaves it` };
  const { dir } = skill;
  return {
    kind: "remove",
    detail: `would delete ${dir}, the task-state skill install wrote`,
    commands: [],
    run: () => {
      rmSync(dir, { recursive: true, force: true });
      return { detail: `deleted ${dir}`, commands: [] };
    },
  };
}

/** Antigravity's plugin, this checkout's or an older copy of it: `agy plugin uninstall agent-whisker`. */
function agyPlan(run: Run): Plan {
  const gate = absent(run.s, CLIENT.antigravity.program);
  if (gate !== null) return gate;
  const { host } = run.s.ctx;
  const look = lookAgyPlugin(host);
  if (look.kind === "unknown") return { kind: "left", detail: look.why };
  if (look.kind === "absent") {
    return { kind: "none", detail: `Antigravity does not have the ${SERVER_NAME} plugin; nothing to remove` };
  }
  if (look.kind === "other") {
    return { kind: "none", detail: `${look.why}, so install leaves it; to take it out: ${shellLine(AGY_UNINSTALL)}` };
  }
  return commandsPlan(host, [AGY_UNINSTALL], "", `Antigravity no longer has the ${SERVER_NAME} plugin`);
}

/**
 * Codex's plugin and marketplace from this checkout: `codex plugin remove`, then `codex plugin marketplace remove`
 * (REMOVE_OURS), or the marketplace alone when the plugin is gone. Either from elsewhere is named and left. Done, it
 * names the task home in force (taskHomeShown) as the writable_roots entry a person may have added.
 */
function codexPlan(run: Run): Plan {
  const gate = absent(run.s, CLIENT.codex.program);
  if (gate !== null) return gate;
  const { host } = run.s.ctx;
  const look = lookCodexPlugin(host);
  if (look.kind === "unknown") return { kind: "left", detail: look.why };
  if (look.kind === "elsewhere") {
    return {
      kind: "none",
      runsLaunchers: true,
      detail: `${codexElsewhere(look.installs)}, so install leaves it; to take it out: ${codexRemoves(look.installs)}`,
    };
  }
  if (look.kind === "absent") {
    const { market } = look;
    if (market === "none") {
      return { kind: "none", detail: `Codex does not have the ${SERVER_NAME} plugin; nothing to remove` };
    }
    if (market !== "ours") {
      return {
        kind: "none",
        detail: `${codexOtherMarket(market.source)}, so install leaves it; to take it out: ${MARKET_REMOVE}`,
      };
    }
  }
  const named = JSON.stringify(taskHomeShown(host));
  const done = `Codex no longer has the ${SERVER_NAME} plugin or its marketplace; if you added ${named} to writable_roots in ${codexConfig(host)}, take it out there`;
  return commandsPlan(host, look.kind === "ours" ? REMOVE_OURS : REMOVE_OURS.slice(1), "", done);
}

/** Claude Code's plugin from this checkout: removing its marketplace uninstalls it too (MARKETPLACE_REMOVE). */
function claudePlan(run: Run): Plan {
  const gate = absent(run.s, CLIENT.claude.program);
  if (gate !== null) return gate;
  const { host } = run.s.ctx;
  const look = lookPlugin(host);
  if (look.kind === "unknown") return { kind: "left", detail: look.why };
  if (look.kind === "absent") {
    return { kind: "none", detail: `Claude Code does not have the ${SERVER_NAME} plugin; nothing to remove` };
  }
  if (look.kind === "elsewhere") {
    const from = look.installs.map((install) => `${install.where} (${install.id}, ${install.scope} scope)`);
    const remove = look.installs.map((install) => shellLine(install.remove));
    return {
      kind: "none",
      runsLaunchers: true,
      detail: `Claude Code has the ${SERVER_NAME} plugin from ${from.join(" and ")}, not from ${CLAUDE_PLUGIN_DIR}, so install leaves it; to take it out: ${remove.join("; ")}`,
    };
  }
  return commandsPlan(
    host,
    [MARKETPLACE_REMOVE],
    ", which uninstalls its plugin too",
    `Claude Code no longer has the ${SERVER_NAME} plugin or its marketplace`,
  );
}

/** pi's package from this checkout: `pi remove <path> --no-approve`. A copy from another source is named and left. */
function piPlan(run: Run): Plan {
  const gate = absent(run.s, PI_PROGRAM);
  if (gate !== null) return gate;
  const { host } = run.s.ctx;
  const look = lookPiPackage(host);
  if (look.kind === "unknown") return { kind: "left", detail: look.why };
  if (look.kind === "none")
    return { kind: "none", detail: `pi does not have the package ${PI_EXTENSION_DIR}; nothing to remove` };
  const remove = [PI_PROGRAM, "remove", PI_EXTENSION_DIR, PI_NO_APPROVE];
  const done = `pi no longer has the package ${PI_EXTENSION_DIR}`;
  if (look.kind === "ours") return commandsPlan(host, [remove], "", done);
  if (look.kind === "twice" && look.ours) {
    const others = `pi also has the extension from another source, which install did not add; to take it out: ${look.remove.join("; ")}`;
    return commandsPlan(host, [remove], `; ${others}`, `${done}; ${others}`, others);
  }
  if (look.kind === "twice") {
    return {
      kind: "none",
      runsLaunchers: true,
      detail: `pi has the extension from ${look.sources.join(", ")}, none of them ${PI_EXTENSION_DIR}, so install leaves them`,
    };
  }
  return {
    kind: "none",
    runsLaunchers: true,
    detail: `pi has the extension from ${look.source}, which install did not add, so install leaves it; to take it out: ${shellLine([PI_PROGRAM, "remove", look.source])}`,
  };
}

/** Magpie's command that takes its entry out, which then syncs its whole library into every agent. */
const MAGPIE_RM: readonly string[] = [MAGPIE, "library", "mcp", "rm", SERVER_NAME];

/**
 * A client's MCP entry. Through Magpie, when Magpie's entry lists the client: Magpie's entry goes (MAGPIE_RM) when it
 * is install's kind (it runs the launcher and is kept to this computer, so its removal reaches no other computer) and
 * every client step is named, in the first client step to come to it; then, as without Magpie, the client's own entry
 * that runs the launcher goes through the row's remove command, and one that runs something else is named and left.
 */
function clientPlan(run: Run, row: CommandRow): Plan {
  const gate = absent(run.s, row.program);
  if (gate !== null) return gate;
  // Install never routes a client through Magpie on Windows, so there is no Magpie entry of its to take out.
  if (run.s.ctx.host.platform === "win32") return directPlan(run, row);
  const magpie = run.s.magpie.get();
  if (magpie.kind === "unknown") {
    return { kind: "left", detail: `could not tell whether Magpie serves ${row.name}: ${magpie.why}` };
  }
  if (magpie.kind !== "present" || !listsClient(magpie.entry, row.magpie)) return directPlan(run, row);
  const { entry } = magpie;
  const lead = `${row.name} gets it through Magpie`;
  // Magpie's entry was taken out by an earlier client step: in a dry run it would be gone; after one, it is still there.
  if (run.magpieTaken !== null) {
    return run.dry
      ? { kind: "none", detail: `${lead}, whose ${SERVER_NAME} entry ${run.magpieTaken} takes out` }
      : { kind: "left", detail: `${lead}, whose ${SERVER_NAME} entry is still there after ${run.magpieTaken}` };
  }
  if (!runsLauncher(entry, [run.s.wrapper, "mcp"])) {
    return { kind: "none", detail: `${lead}, but ${wrongCommandText(entry, run.s.wrapper)}, so install leaves it` };
  }
  if (!entry.local) {
    return {
      kind: "left",
      detail: `${lead}, whose ${SERVER_NAME} entry is not kept to this computer, so taking it out would take it from your other computers too; install leaves it: ${shellLine(MAGPIE_RM)} takes it out everywhere`,
    };
  }
  if (!run.allClients) {
    const rest = entry.agents.filter((agent) => !row.magpie.includes(agent));
    const agents = [MAGPIE, "library", "mcp", "agents", SERVER_NAME, rest.length === 0 ? "none" : rest.join(",")];
    return {
      kind: "left",
      detail: `${lead}, whose ${SERVER_NAME} entry serves ${entry.agents.join(", ")}; install takes that entry out only with --remove all; to take ${row.name} alone out of it: ${shellLine(agents)}`,
    };
  }
  const { host } = run.s.ctx;
  return {
    kind: "remove",
    magpie: true,
    detail: `${lead}; would run: ${shellLine(MAGPIE_RM)}; ${WHOLE_LIBRARY_SYNC}`,
    commands: [[...MAGPIE_RM]],
    run: () => {
      const ran = runCommands(host, [MAGPIE_RM]);
      run.s.magpie.forget();
      const said = `${row.name} got it through Magpie: removed Magpie's ${SERVER_NAME} entry, which served ${entry.agents.join(", ")}; ${WHOLE_LIBRARY_SYNC}`;
      // Magpie takes out the entries it wrote into the agents; one still there that runs the launcher goes as without it.
      const own = directPlan(run, row, true);
      if (own.kind !== "remove") return { detail: `${said}; ${own.detail}`, commands: ran };
      const done = own.run();
      return { detail: `${said}; ${done.detail}`, commands: [...ran, ...done.commands] };
    },
  };
}

/**
 * A client's own entry: removed with the row's command when it runs `<launcher> mcp` at user level, else left. afterMagpie
 * words an absent entry as the client's own, beside the Magpie entry just removed.
 */
function directPlan(run: Run, row: CommandRow, afterMagpie = false): Plan {
  const { host } = run.s.ctx;
  const look = lookClient(host, row, run.s.wrapper);
  if (look.kind === "unknown") return { kind: "left", detail: look.why };
  if (look.kind === "absent") {
    const none = `${row.name} has no ${SERVER_NAME} server`;
    return { kind: "none", detail: afterMagpie ? `${none} of its own` : `${none}; nothing to remove` };
  }
  if (look.elsewhere !== undefined || !runsLauncher(look.entry, mcpArgv(host, run.s.wrapper))) {
    const where = look.elsewhere === undefined ? "" : ` (${look.elsewhere})`;
    return {
      kind: "none",
      detail: `${row.name} runs ${shellLine([look.entry.command, ...look.entry.args])} as ${SERVER_NAME}${where}, not ${shellLine([run.s.wrapper, "mcp"])}, so install leaves it; to take it out: ${shellLine(row.remove)}`,
    };
  }
  return commandsPlan(host, [row.remove], "", `${row.name} no longer has the ${SERVER_NAME} server`);
}

/**
 * The two launchers, each when it is install's own (wrapper.ts's foreignLauncher and taskstateState), for any copy of
 * agent-whisker as install rewrites them; one that holds the rerank key in plain text is left, so the key is not lost.
 * On Windows each launcher is three files, each judged alone: the ones install wrote go, any other is named and left.
 * They wait for every step in LAUNCHER_USERS: what those leave runs them.
 */
function wrapperPlan(run: Run): Plan {
  const { host } = run.s.ctx;
  const launcher = run.s.wrapper;
  const taskstate = taskstatePathOf(host);
  const keyHeld = () => (readWrapper(launcher)?.key ?? null) !== null;
  const heldText = `${launcher} holds the rerank key in plain text, so install leaves it and the key is not lost: run ${LAUNCHER_NAME} install --apply wrapper to move the key into the key store, then remove again`;
  const parts: string[] = [];
  const files: string[] = [];
  if (host.platform === "win32") {
    const keep = (path: string) => parts.push(`${path} was not written by install, so install leaves it`);
    for (const main of [launcher, taskstate]) {
      for (const { path, ours } of windowsLauncherFound(main)) {
        if (!ours) keep(path);
        else if (main === launcher && keyHeld()) {
          if (!parts.includes(heldText)) parts.push(heldText);
        } else files.push(path);
      }
    }
  } else {
    if (lstatSync(launcher, { throwIfNoEntry: false }) !== undefined) {
      if (foreignLauncher(launcher)) parts.push(`${launcher} was not written by install, so install leaves it`);
      else if (keyHeld()) parts.push(heldText);
      else files.push(launcher);
    }
    const task = taskstateState(taskstate, taskstateContent(host.execPath));
    if (task === "foreign") parts.push(`${taskstate} was not written by install, so install leaves it`);
    else if (task !== "missing") files.push(taskstate);
  }
  if (files.length === 0) {
    const nothing = `neither ${launcher} nor ${taskstate} exists; nothing to remove`;
    return { kind: "none", detail: parts.length === 0 ? nothing : joinParts(parts) };
  }
  const holding = LAUNCHER_USERS.filter((id) => !run.goes(id));
  if (holding.length > 0) {
    const what = holding.length === 1 ? "what it leaves" : "what they leave";
    return { kind: "blocked", detail: `needs ${listOf(holding)} to go first, since ${what} runs the launchers` };
  }
  const both = listOf(files);
  return {
    kind: "remove",
    detail: joinParts([`would delete ${both}`, ...parts]),
    commands: [],
    run: () => {
      for (const file of files) rmSync(file, { force: true });
      return { detail: joinParts([`deleted ${both}`, ...parts]), commands: [] };
    },
  };
}

/**
 * The lines on what a removal leaves: that running programs keep what they loaded, the
 * data directory and the task state in force (taskHomeOf, an absolute path), each when it exists, with the command that
 * deletes it, a saved rerank key, and
 * how to remove agent-whisker itself: `npm rm -g` for a copy under a node_modules folder, with the package's name from the
 * root manifest, which scripts/package.ts names the package by, the checkout otherwise. Reads
 * only whether the two folders exist.
 */
function removalNotes(s: StepContext): string[] {
  const { host, home } = s.ctx;
  const windows = host.platform === "win32";
  const task = taskHomeOf(host);
  // The command that deletes a folder, as the person's own shell takes it: PowerShell on Windows.
  const delTree = (dir: string) => shellLine(windows ? ["Remove-Item", "-Recurse", "-Force", dir] : ["rm", "-rf", dir]);
  const notes = ["Agent programs already running keep the server and hooks they loaded until they restart."];
  if (existsSync(home)) notes.push(`The data directory ${home} stays; to delete it too: ${delTree(home)}`);
  if (existsSync(task)) notes.push(`The task state ${task} stays; to delete it too: ${delTree(task)}`);
  const keys = fileKeyStoreDir(host.env[KEYSTORE_ENV] ?? "");
  if (!windows) notes.push("A saved rerank key stays in the key store until it is removed there.");
  else if (keys !== null)
    notes.push(`A saved rerank key stays in the key store folder ${keys}; delete the folder to remove it.`);
  else
    notes.push(
      `No rerank key is kept on Windows unless ${KEYSTORE_ENV}=file:<folder> is set; the folder it names stays.`,
    );
  notes.push(
    REPO_ROOT.split(sep).includes("node_modules")
      ? `To remove ${LAUNCHER_NAME} itself: ${shellLine(["npm", "rm", "-g", rootManifest.name])}`
      : `${LAUNCHER_NAME} itself runs from the checkout ${REPO_ROOT}, which can be deleted.`,
  );
  return notes;
}
