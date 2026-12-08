// Defines the install steps, their dependencies and order, and how check results are described.
// A passing check runs no action; a step not named, a dry run, or a failed dependency only reports, and configuration
// changes happen only through explicitly named actions. Nothing is required: a step for a program that is not
// installed has nothing to do.
import { existsSync } from "node:fs";
import { basename, dirname } from "node:path";
import {
  AGENTS_ENV,
  EMBED_ENV,
  EXTRACT_ENV,
  HARNESS_NAMES,
  type Harness,
  type Host,
  RERANK_ENV,
  resolveHome,
} from "@agent-whisker/core";
import { foreignPlist, installService, launchAgentState, restartService } from "@agent-whisker/service";
import { CliError, type CommandContext, errorText } from "../command.ts";
import { inspectInit, mintDeviceId, noKeyStore, runInit } from "../commands/init.ts";
import { getRerankKey, type KeptRerankKey, keptKeyText, rerankOrigin, setRerankKey } from "../keystore.ts";
import { readWrapper, type WrapperFacts } from "../launcher.ts";
import { isOff, offDetail, sessionsLine, staleService } from "./agents.ts";
import { AGY_OTHER_FIX, agyOlder, agyOurs, agyPlan, installStaged, lookAgyPlugin } from "./antigravity-plugin.ts";
import { CLAUDE_PLUGIN_DIR, gitBashNote, lookPlugin, PLUGIN_ENABLE, PLUGIN_INSTALL } from "./claude-plugin.ts";
import {
  CLIENT,
  CLIENTS,
  type ClientId,
  type ClientRow,
  type CommandRow,
  disabledText,
  inEmptyDir,
  lookClient,
  mcpArgv,
  type PatchRow,
  runsLauncher,
} from "./clients.ts";
import {
  codexDisabled,
  codexElsewhere,
  codexHas,
  codexOtherMarket,
  codexPluginVersion,
  codexRemoves,
  codexTrust,
  lookCodexPlugin,
  MARKET_ADD,
  MARKET_REMOVE,
  PLUGIN_ADD,
} from "./codex-plugin.ts";
import {
  DSH_GIVEN,
  DSH_LOST,
  DSH_PLUGIN_FILE,
  type DshPluginLook,
  dshState,
  entryLine,
  entryPlace,
  entryText,
  foreignSkillText,
  homeLayerText,
  leftoverText,
  lookDsh,
  lookDshPlugin,
  lookDshSkill,
  type PluginRow,
  type PluginState,
  partialAdvice,
  pluginRowLine,
  pluginRowText,
  pluginState,
  removeLeftover,
  replaceHomeLayer,
  twiceText,
  writeDshSkill,
  writeHomeLayer,
} from "./dsh.ts";
import {
  ask,
  CHECK_TIMEOUT_MS,
  exitedText,
  HERDR_APP,
  HERDR_APP_NAME,
  HERDR_INTEGRATION_STATUS,
  HERDR_PLUGIN_DIR,
  HERDR_PLUGIN_LIST,
  HERDR_TUI,
  HERDR_TUI_NAME,
  herdrPluginIds,
  isLauncherPath,
  isWantedNode,
  LAUNCHER_NAME,
  LOGIN_NODE_SCRIPT,
  type Lookup,
  loginNode,
  lookPiPackage,
  PI_EXTENSION_DIR,
  PI_NO_APPROVE,
  PI_PROGRAM,
  piIntegration,
  runCommands,
  SERVER_NAME,
  StepFailure,
  samePath,
  shellArgv,
  shellLine,
  unrecognised,
  WANTED_NODE_TEXT,
} from "./external.ts";
import { APP_HOME_ENV, appHomeText, inspectMod, installMod, MOD_FILES } from "./herdr-mod.ts";
import {
  addCommand,
  applyMcp,
  entryProblems,
  listsClient,
  MAGPIE,
  type MagpieView,
  type McpEntry,
  planFixes,
  REMOVE_ADVICE,
  ROUTER_DIRECT,
  WHOLE_LIBRARY_SYNC,
  wrongCommandText,
} from "./mcp.ts";
import {
  claudeNoRule,
  describeRule,
  lookRule,
  planRemoval,
  RULE_SPOTS,
  RULES_GROUP,
  type RuleSpot,
  ruleWrite,
  unitTexts,
} from "./rules.ts";
import {
  CARRIED,
  launcherNode,
  launcherUrlRefusal,
  notWrittenText,
  plainHttpText,
  taskstateContent,
  taskstatePathOf,
  taskstateState,
  type WrapperState,
  windowsLauncherState,
  wrapperContent,
  wrapperRefusal,
  wrapperState,
  writeWindowsLauncher,
  writeWrapper,
} from "./wrapper.ts";

/** A client's MCP step id: `mcp-<client id>`. */
export type ClientStepId = `mcp-${ClientId}`;

/** The id of a client's MCP step. */
export function clientStepId(row: ClientRow): ClientStepId {
  return `mcp-${row.id}` as ClientStepId;
}

/** The ids of the client MCP steps, in table order; `--apply mcp` names all of them. */
export const CLIENT_STEP_IDS: readonly ClientStepId[] = CLIENTS.map(clientStepId);

/** A client's rules step id: `rules-<client id>`. */
export type RuleStepId = `${typeof RULES_GROUP}-${ClientId}`;

/** The id of a client's rules step. */
export function ruleStepId(row: ClientRow): RuleStepId {
  return `${RULES_GROUP}-${row.id}` as RuleStepId;
}

/** The ids of the rules steps that have an action (every client with a spot), in table order; `rules` names them. */
export const RULE_STEP_IDS: readonly RuleStepId[] = CLIENTS.filter((row) => RULE_SPOTS[row.id] !== null).map(
  ruleStepId,
);

/**
 * The step ids in the order of the step table (STEPS), which install runs and reports them in and the usage errors
 * list them in: the client MCP steps after pi-package, then the units of Claude Code, Codex, Antigravity and dsh (its
 * plugin before its skill), the rules steps (which ask whether a unit passed), herdr-mod after herdr-plugin and before
 * service. tests/cli/install-step-lists.test.ts holds the two orders together.
 */
export const STEP_IDS = [
  "node",
  "frameworks",
  "sessions",
  "wrapper",
  "init",
  "herdr-pi",
  "pi-package",
  ...CLIENT_STEP_IDS,
  "claude-plugin",
  "codex-plugin",
  "antigravity-plugin",
  "dsh-plugin",
  "dsh-skill",
  ...CLIENTS.map(ruleStepId),
  "herdr-plugin",
  "herdr-mod",
  "service",
] as const;
export type StepId = (typeof STEP_IDS)[number];

/** A step's status (one of six). */
export type StepStatus = "ok" | "applied" | "pending" | "manual" | "blocked" | "failed";

/**
 * A step's result, i.e. one item of steps in --json (`{ id, status, detail, commands }`).
 * commands are the commands this step will run (pending) or has run (applied, failed), each an argument array; empty
 * for ok, manual, blocked and refused failed. The init and service actions run in-process (runInit, installService),
 * so commands lists the equivalent commands (`agent-whisker init`, `agent-whisker service install`); wrapper only writes a
 * file and has no command. herdr-mod's commands are empty before it runs (the temporary folder name is random, so
 * listing it is useless) and, once run (applied, failed), the actual `herdr-app check <temporary folder>`.
 */
export type StepReport = { id: StepId; status: StepStatus; detail: string; commands: string[][] };

/**
 * What the steps use:
 * - ctx: the command context (host, data directory, key store). wrapper: the launcher path.
 * - lookup: whether a command exists in the login shell, asked for real only once per name per install
 *   (external.ts's lookupOnce).
 * - magpie: Magpie's entry, read once per run until an action forgets it (mcp.ts's magpieOnce).
 * - viaMagpie: whether `--via magpie` asks for clients that Magpie does not list yet to be given to it.
 * - modSource: source directory of the three Herdr app mod files. Defaults to this repository's
 *   packages/herdr-plugin/app-mod/ (ctx.appModDir); tests pass three made-up files in a temporary directory.
 */
export type StepContext = {
  ctx: CommandContext;
  wrapper: string;
  lookup: (name: string) => Lookup;
  magpie: { get(): MagpieView; forget(): void };
  viaMagpie: boolean;
  modSource: string;
  /**
   * The agent list the launcher carries now: its own line's value, null for none,
   * undefined when there is no launcher; and the programs this run's list (ctx.agents) turns on that it leaves off,
   * whose steps need wrapper first.
   */
  launcherAgents: string | null | undefined;
  turnedOn: readonly string[];
};

/**
 * The result of one check.
 * - ok: the step is already done. detail: one human-readable sentence on the current state (may contain paths, never
 *   a key).
 * - plan: the commands the action will run (written into the message and commands when pending).
 * - refusal: why the action cannot run now (the launcher's Node is wrong, the magpie entry's command is wrong, the
 *   check itself did not complete, …); null means it can run.
 * - run: runs the action and returns the commands actually run; throws on failure (StepFailure carries the commands
 *   already run). Steps without an action have none.
 * - caution: a sentence a person must see before naming the step, when the action touches more than this step; it
 *   goes last in the pending message. Only a client step going through Magpie sets it, when it has commands to run
 *   (magpie syncs the whole Library).
 * - applied: a sentence a person must see once the action has run, after the applied state (codex-plugin's line on
 *   trusting the hooks).
 * - unitOff: the step passed, but the program has its unit switched off, so the unit gives nothing (gives below).
 */
type Checked = {
  ok: boolean;
  detail: string;
  plan: string[][];
  refusal: string | null;
  run?: () => string[][];
  caution?: string;
  applied?: string;
  unitOff?: true;
};

/** A step: id, dependencies, whether it has an action, and its check. */
type Step = {
  id: StepId;
  deps: readonly StepId[];
  hasAction: boolean;
  /** The session-source id of the program the step sets up, if any: off, the step runs nothing (offGate). */
  program?: Harness;
  /**
   * done says whether a step earlier in this run passed (ok or applied); gives, whether it passed with its unit on.
   * Only the rules steps and dsh-skill ask them.
   */
  check(s: StepContext, done: (id: StepId) => boolean, gives: (id: StepId) => boolean): Checked;
};

/**
 * The programs the frameworks step and doctor report: the clients' programs, Magpie, the Herdr TUI and the Herdr app.
 * None is required; each is found or not.
 */
export const PROGRAMS: readonly string[] = [...CLIENTS.map((row) => row.program), MAGPIE, HERDR_TUI, HERDR_APP];

/** The `herdr-pi` action. */
const HERDR_INSTALL_PI = ["herdr", "integration", "install", "pi"];

/** Message for a step whose program is not installed (the Herdr programs by HERDR_TUI_NAME and HERDR_APP_NAME). */
function programAbsent(program: string): string {
  return `${program} is not installed; nothing to do`;
}

/** Refusal when a check did not complete (an external command did not answer, a lookup could not tell whether a command exists, the check threw): the action does not run. */
const CHECK_UNFINISHED = "the check did not finish, so the action is not run";

/** Commands equivalent to the two in-process actions (see StepReport). */
const INIT_EQUIVALENT = [LAUNCHER_NAME, "init"];
const SERVICE_EQUIVALENT = [LAUNCHER_NAME, "service", "install"];
/** The command the service step's restart runs (packages/service's restartService), for the messages. */
const RESTART_EQUIVALENT = ["/bin/launchctl", "kickstart", "-k", "gui/<uid>/dev.agent-whisker.service"];

/** The commands the service step's restart on Windows runs: stop by the stop file, then start again. */
const WINDOWS_RESTART_EQUIVALENT = [
  [LAUNCHER_NAME, "service", "uninstall"],
  [LAUNCHER_NAME, "service", "ensure"],
];

/** "Run nothing" for steps without an action. */
const NO_ACTION = { plan: [] as string[][], refusal: null };

/**
 * The steps that work on Windows so far, a set (its order is nobody's): every client's MCP step and the unit steps
 * whose row says windows. Every other step says it is not on Windows yet (windowsGate). A unit step a row names that
 * is not in STEP_IDS does not compile here.
 */
const ON_WINDOWS: readonly StepId[] = [
  "node",
  "frameworks",
  "sessions",
  "wrapper",
  "init",
  ...CLIENT_STEP_IDS,
  ...CLIENTS.filter((row) => row.unit.windows).map((row) => row.unit.step),
  "service",
];

/** What Windows says of a program or a route nobody has seen work there (Antigravity, Magpie). */
export const NOT_VERIFIED_ON_WINDOWS = "not verified on Windows";

/** What a step not built for Windows yet reports and refuses, whatever the machine holds: nothing is checked. */
function windowsGate(id: StepId): Checked {
  return {
    ok: false,
    detail: `the ${id} step is not on Windows yet; nothing was checked`,
    plan: [],
    refusal: "refused: install does not run it there",
  };
}

/** The gate for a step on a Windows host that is not built there (apply refuses it, remove counts it as nothing to remove); null otherwise. */
export function notOnWindows(host: Pick<Host, "platform">, id: StepId): Checked | null {
  return host.platform === "win32" && !ON_WINDOWS.includes(id) ? windowsGate(id) : null;
}

const STEPS: readonly Step[] = [
  {
    // Compare the host's Node with the shell's when pi or Claude Code uses it. Never switch Node for the user.
    id: "node",
    deps: [],
    hasAction: false,
    check(s) {
      if (isOff(s.ctx.agents, "pi") && isOff(s.ctx.agents, "claude")) {
        if (!isWantedNode(s.ctx.host.nodeVersion)) {
          return {
            ok: false,
            detail: `install runs node ${s.ctx.host.nodeVersion}; agent-whisker requires Node ${WANTED_NODE_TEXT}`,
            ...NO_ACTION,
          };
        }
        const detail =
          "pi and Claude Code are off for agent-whisker, so nothing install sets up runs on the login shell's node";
        return { ok: true, detail, ...NO_ACTION };
      }
      const again = `check again with: ${s.ctx.host.platform === "win32" ? "node --version" : shellLine(shellArgv(s.ctx.host, true, LOGIN_NODE_SCRIPT))}`;
      const host = s.ctx.host;
      const where = host.platform === "win32" ? "this process's PATH" : "the login shell";
      const running = `install runs node ${host.nodeVersion} (${host.execPath})`;
      const found = loginNode(host);
      if (found.kind === "unknown") return { ok: false, detail: `${found.why}; ${again}`, ...NO_ACTION };
      if (found.kind === "missing") {
        return {
          ok: false,
          detail: `${where} finds no node; ${running}; make a supported Node available there, then ${again}`,
          ...NO_ACTION,
        };
      }
      const { path, version } = found.node;
      const ok = isWantedNode(version) && isWantedNode(host.nodeVersion);
      const detail = [`${where} runs node ${version} (${path})`];
      if (version !== host.nodeVersion || !samePath(path, host.execPath)) detail.push(running);
      if (!ok) detail.push(`agent-whisker requires Node ${WANTED_NODE_TEXT}`);
      return { ok, detail: detail.join("; "), ...NO_ACTION };
    },
  },
  {
    // Check: `<shell> -lc 'command -v <name>'` once for each of PROGRAMS (through s.lookup; later steps share the
    // answers). Reports each as found (its path) or not installed, and an agent program that is off as off, without
    // looking it up; nothing is required, so it passes unless a lookup cannot tell, which is manual with the command to
    // check again. No action.
    id: "frameworks",
    deps: [],
    hasAction: false,
    check(s) {
      const parts: string[] = [];
      const unknown: string[] = [];
      const on = CLIENTS.filter((row) => !isOff(s.ctx.agents, row.id));
      for (const name of PROGRAMS) {
        if (CLIENTS.some((row) => row.program === name) && !on.some((row) => row.program === name)) {
          parts.push(`${name} off for ${SERVER_NAME}`);
          continue;
        }
        const found = s.lookup(name);
        if (found.kind === "found") parts.push(`${name} ${found.path}`);
        else if (found.kind === "missing") parts.push(`${name} not installed`);
        else {
          unknown.push(name);
          parts.push(`${name}: ${found.why}`);
        }
      }
      if (on.every((row) => s.lookup(row.program).kind === "missing")) {
        const programs = on.map((row) => row.program).join(", ");
        parts.push(`none of ${programs} is installed, so no agent program gets the MCP server`);
      }
      const seen = parts.join(", ");
      if (unknown.length === 0) return { ok: true, detail: seen, ...NO_ACTION };
      const again = shellLine(shellArgv(s.ctx.host, true, `command -v ${unknown[0]}`));
      return {
        ok: false,
        detail: `${seen}; could not tell whether ${unknown.join(", ")} is installed; check again with: ${again}`,
        ...NO_ACTION,
      };
    },
  },
  {
    // Check: which programs' sessions a sync collects and from which directories, which it leaves alone, and where the
    // agent list comes from (agents.ts's sessionsLine); only directory existence is read. No action: it reports, before
    // anything is written.
    id: "sessions",
    deps: [],
    hasAction: false,
    check(s) {
      return { ok: true, detail: sessionsLine(s.ctx.host, s.ctx.agents, s.launcherAgents), ...NO_ACTION };
    },
  },
  {
    // Check: `<home>/.local/bin/agent-whisker` is a regular file whose content equals the expected content byte for byte,
    // and it is executable; the same for the taskstate launcher beside it; and the rerank key, when the installing
    // environment or the launcher has one, is in the key store for the origin of the rerank URL that comes with it
    // (reads files and the key store, runs nothing else). A launcher that names the key in a form install did not write
    // is refused, so the key in it is not lost; so is anything else there that is not a launcher install wrote
    // (wrapperState's foreign: a file, a link, a folder), a taskstate there that install did not write, since every
    // unit's hooks would run it, a rerank or embedding URL with a user name or password, which the launcher would show
    // to every local user (launcherUrlRefusal), and a key with no http or https URL to be kept for. The detail also
    // says when a URL the launcher carries (rerank or embedding) is plain http to another machine (plainHttpText) and
    // when the kept key is not sent to it (keptKeyText).
    // Action: the key into the key store, read back; then each launcher that differs: a temporary file, then rename,
    // 0755. A failure between them leaves the key in both places. Refused when the Node range or path is unacceptable
    // (wrapper.ts). Once both launchers are in place, it also says when the login shell does not find them by name
    // (notFoundText).
    id: "wrapper",
    deps: [],
    hasAction: true,
    check(s) {
      const { host, home, keyStore } = s.ctx;
      const facts = readWrapper(s.wrapper);
      // The agent list in force (from the environment or the launcher's own line); all, or none given, is no line.
      const agents = s.ctx.agents.ok && s.ctx.agents.text !== "all" ? s.ctx.agents.text : null;
      const wanted = wrapperContent(host, home, { kept: facts?.values ?? {}, agents });
      const windows = host.platform === "win32";
      const node = launcherNode(host);
      const state = windows ? windowsLauncherState(s.wrapper, wanted, node) : wrapperState(s.wrapper, wanted);
      const target = `node ${host.nodeVersion} (${launcherNode(host)})${home === defaultHome(host) ? "" : ` and the data directory ${home}`}`;
      if (facts?.agents === "foreign") {
        return {
          ok: false,
          detail: `${s.wrapper} names ${AGENTS_ENV} in a line install did not write, so install does not rewrite it and the list in it is not lost`,
          plan: [],
          refusal: `refused: take ${AGENTS_ENV} out of ${s.wrapper} yourself and give it to install in the environment`,
        };
      }
      const keptLine = keptText(host, facts, agents, s.ctx.agentsFrom);
      if (facts?.key === "foreign") {
        return {
          ok: false,
          detail: `${s.wrapper} sets ${RERANK_ENV.key} in a line install did not write, so install does not rewrite it and the key in it is not lost`,
          plan: [],
          refusal: `refused: take the key out of ${s.wrapper} yourself and give it to install in ${RERANK_ENV.key}`,
        };
      }
      const urlRefusal = launcherUrlRefusal(host, facts?.values ?? {}, s.wrapper);
      if (urlRefusal !== null) return { ok: false, detail: urlRefusal.detail, plan: [], refusal: urlRefusal.refusal };
      const problem = state.ok ? null : state.problem;
      if (problem === "foreign") {
        const { what, fix } = notWrittenText(!state.ok && state.path ? state.path : s.wrapper);
        return { ok: false, detail: what, plan: [], refusal: fix };
      }
      const taskstate = taskstatePathOf(host);
      const taskWanted = taskstateContent(node, windows);
      const taskLook: WrapperState | null = windows ? windowsLauncherState(taskstate, taskWanted, node) : null;
      const task =
        taskLook === null ? taskstateState(taskstate, taskWanted) : taskLook.ok ? "current" : taskLook.problem;
      if (task === "foreign") {
        const { what, fix } = notWrittenText(
          taskLook !== null && !taskLook.ok && taskLook.path ? taskLook.path : taskstate,
        );
        return { ok: false, detail: what, plan: [], refusal: fix };
      }
      const taskLine =
        task === "current"
          ? `${taskstate} runs this checkout's taskstate`
          : `${taskstate} ${task === "missing" ? "does not exist" : "differs from the one install writes now"}; install writes it to run this checkout's taskstate on the same node`;
      // The installing environment's key wins over the launcher's, as a runtime value wins over the launcher's. A key is
      // kept for the origin of the rerank URL that comes with it: for
      // a key given now, the URL the new launcher carries; for the key an old launcher holds, that launcher's own URL,
      // the address the key has been sent to, so moving it never sends it to a URL given only now.
      const given = host.env[RERANK_ENV.key];
      const held = facts?.key?.value;
      const fromEnv = given !== undefined && given !== "";
      const key = fromEnv ? given : held;
      const heldUrl = facts?.values[RERANK_ENV.url];
      const url = host.env[RERANK_ENV.url] ?? heldUrl;
      const origin = rerankOrigin(fromEnv ? url : heldUrl);
      let store: (() => void) | null = null;
      let kept: KeptRerankKey | null = null;
      if (key !== undefined) {
        if (keyStore === null) {
          const error = noKeyStore(s.ctx);
          return { ok: false, detail: error.message, plan: [], refusal: `${error.code}: ${error.message}` };
        }
        if (origin === null) {
          return {
            ok: false,
            detail: `no http or https ${RERANK_ENV.url} says which address the rerank key is for`,
            plan: [],
            refusal: `refused: give the key in ${RERANK_ENV.key} together with ${RERANK_ENV.url}, the http or https address install keeps it for`,
          };
        }
        let found: KeptRerankKey | null;
        try {
          found = getRerankKey(keyStore);
        } catch (error) {
          // A key store that refuses (a malformed AGENT_WHISKER_KEYSTORE, a locked Keychain) refuses the step.
          if (!(error instanceof CliError)) throw error;
          return { ok: false, detail: error.message, plan: [], refusal: `${error.code}: ${error.message}` };
        }
        kept = { key, origin };
        if (found?.key !== key || found.origin !== origin) {
          store = () => {
            setRerankKey(keyStore, key, origin);
            const back = getRerankKey(keyStore);
            if (back?.key !== key || back.origin !== origin) {
              throw new StepFailure(
                `the key store did not give the rerank key back; ${s.wrapper} is left as it was`,
                [],
              );
            }
          };
        }
      } else if (keyStore !== null && rerankOrigin(url) !== null) {
        // Read only to say whether the kept key is sent; a key store that cannot be read is for doctor's rerank row.
        try {
          kept = getRerankKey(keyStore);
        } catch {
          kept = null;
        }
      }
      const extractUrl = host.env[EXTRACT_ENV.url] ?? facts?.values[EXTRACT_ENV.url];
      const embedUrl = host.env[EMBED_ENV.url] ?? facts?.values[EMBED_ENV.url];
      const rerankNotes = joinParts([
        plainHttpText(url),
        plainHttpText(extractUrl, "extraction"),
        plainHttpText(embedUrl, "embedding"),
        keptKeyText(kept, url),
      ]);
      const run = () => {
        store?.();
        if (windows) {
          if (!state.ok) writeWindowsLauncher(s.wrapper, wanted, node);
          if (task !== "current") writeWindowsLauncher(taskstate, taskWanted, node);
        } else {
          if (!state.ok) writeWrapper(s.wrapper, wanted);
          if (task !== "current") writeWrapper(taskstate, taskWanted);
        }
        return [];
      };
      if (state.ok && store === null && task === "current") {
        const inStore = key === undefined ? "" : `the rerank key is in the key store, for ${origin}`;
        return {
          ok: true,
          detail: joinParts([`${s.wrapper} runs ${target}`, keptLine, inStore, rerankNotes, taskLine, notFoundText(s)]),
          plan: [],
          refusal: null,
          run,
        };
      }
      // A change of the list reaches a process only when it starts again: the service step restarts the service.
      const changes =
        facts !== null && (facts.agents === null ? null : (facts.agents.value ?? null)) !== agents
          ? "running MCP servers keep the earlier agent list until their client restarts"
          : "";
      const left = state.ok ? [] : leftOut(host, home, facts);
      const keeps = key === held ? "it" : `the one in ${RERANK_ENV.key}`;
      const keyText =
        held !== undefined
          ? `it holds the rerank key in plain text; install keeps ${keeps} in the key store for ${origin}, then writes the launcher without it`
          : store === null
            ? ""
            : `the rerank key in ${RERANK_ENV.key} is not in the key store for ${origin}; install keeps it there`;
      return {
        ok: false,
        detail: joinParts([
          problem === null ? "" : `${s.wrapper} ${WRAPPER_PROBLEMS[problem]}; install writes it to run ${target}`,
          keptLine,
          keyText,
          rerankNotes,
          left.length === 0
            ? ""
            : `the new launcher leaves out ${left.join(", ")}, which the old one sets and this environment does not`,
          changes,
          task === "current" ? "" : taskLine,
        ]),
        plan: [],
        refusal: wrapperRefusal(host, home),
        run,
      };
    },
  },
  {
    // Check and action are the init command's two halves: commands/init.ts's inspectInit and runInit.
    // Check: the data directory is initialised. Action: create it, with a device id minted from the hostname (as init
    // without --device-id). Neither touches a key store.
    id: "init",
    deps: [],
    hasAction: true,
    check(s) {
      const { ctx } = s;
      const plan = [INIT_EQUIVALENT];
      const run = () => {
        runInit(ctx.home, mintDeviceId(ctx.host.hostname));
        return plan;
      };
      const state = inspectInit(ctx.home);
      if (state.status === "ready") {
        const { deviceId } = state.identity;
        return {
          ok: true,
          detail: `${ctx.home}: device ${deviceId}`,
          plan: [],
          refusal: null,
          run,
        };
      }
      // Same message as the init command's error (commands/init.ts's runInit).
      const detail =
        state.status === "absent"
          ? `the data directory ${ctx.home} is not initialised`
          : `${ctx.home} exists and is neither an agent-whisker data directory nor empty`;
      return { ok: false, detail, plan, refusal: null, run };
    },
  },
  {
    // Check: pi's row in `herdr integration status` reads `current (…)`. Action: `herdr integration install pi`.
    // A Herdr TUI step: without the TUI it passes and runs no external command; when presence is unknown it fails and
    // the action does not run (programGate).
    id: "herdr-pi",
    deps: [],
    hasAction: true,
    program: "pi",
    check(s) {
      const gate = programGate(s, HERDR_TUI, programAbsent(HERDR_TUI_NAME));
      if (gate !== null) return gate;
      const host = s.ctx.host;
      const run = () => runCommands(host, [HERDR_INSTALL_PI]);
      const answer = ask(host, HERDR_INTEGRATION_STATUS, CHECK_TIMEOUT_MS);
      const plan = [HERDR_INSTALL_PI];
      if (answer.kind === "silent") return { ok: false, detail: answer.why, plan, refusal: null, run };
      if (answer.code !== 0) {
        return { ok: false, detail: exitedText(HERDR_INTEGRATION_STATUS, answer), plan, refusal: null, run };
      }
      const pi = piIntegration(answer.stdout);
      if (pi === null) return { ok: false, detail: unrecognised(HERDR_INTEGRATION_STATUS), plan, refusal: null, run };
      return { ok: pi.installed, detail: `herdr's pi integration is ${pi.state}`, plan, refusal: null, run };
    },
  },
  {
    // Check: the user-level packages of `pi list --no-approve` hold the extension once: this repository's
    // packages/pi-extension, or a copy from another source (piExtensionCopy), which counts as done, since pi loads
    // each source as its own copy and two rename /agent-whisker;
    // a copy of an older layout (a Git copy from before the package named its skills) is refused with pi's own update
    // command, which install does not run (it fetches from the copy's source). Two or more: refused, naming the pi
    // remove commands; install removes no package. Without pi it passes and runs nothing (programGate).
    // Action: `pi install <that path> --no-approve`. Both pass --no-approve to skip pi's project trust (see
    // external.ts's PI_NO_APPROVE); the option goes after the source, as in the step table (pi's parser does not care
    // about order).
    id: "pi-package",
    deps: [],
    hasAction: true,
    program: "pi",
    check(s) {
      const gate = programGate(s, PI_PROGRAM, programAbsent(PI_PROGRAM));
      if (gate !== null) return gate;
      const host = s.ctx.host;
      const install = [PI_PROGRAM, "install", PI_EXTENSION_DIR, PI_NO_APPROVE];
      const plan = [install];
      const run = () => runCommands(host, plan);
      const look = lookPiPackage(host);
      if (look.kind === "unknown") return { ok: false, detail: look.why, plan, refusal: null, run };
      if (look.kind === "none") {
        return { ok: false, detail: `pi does not have the package ${PI_EXTENSION_DIR}`, plan, refusal: null, run };
      }
      if (look.kind === "ours") return { ok: true, detail: `pi has the package ${PI_EXTENSION_DIR}`, ...NO_ACTION };
      const none = `install adds no second copy from ${PI_EXTENSION_DIR}`;
      if (look.kind === "copy")
        return { ok: true, detail: `pi has the extension from ${look.source}; ${none}`, ...NO_ACTION };
      if (look.kind === "older") {
        return {
          ok: false,
          detail: `pi has an older copy of the extension from ${look.source}; ${none}`,
          plan: [],
          refusal: `update it with: ${shellLine([PI_PROGRAM, "update", look.source])}`,
        };
      }
      return {
        ok: false,
        detail: piTwiceText(look.sources),
        plan: [],
        refusal: `install removes no pi package; keep one copy, for example: ${look.remove.join("; ")}`,
      };
    },
  },
  // One step per client (clients.ts): direct through the client's own command, or through Magpie (clientCheck).
  // Depends on wrapper and init: the entry runs the launcher, and the server opens the data directory.
  ...CLIENTS.map(
    (row): Step => ({
      id: clientStepId(row),
      deps: ["wrapper", "init"],
      hasAction: true,
      program: row.id,
      check: (s) => clientCheck(s, row),
    }),
  ),
  {
    // Check: `claude plugin list --json` (claude-plugin.ts's lookPlugin) has agent-whisker@agent-whisker at user scope, read
    // in place from this checkout's packages/claude-plugin. Action: `claude plugin install agent-whisker --marketplace
    // <checkout> --scope user`. Both run in an empty directory, as the client checks do, so no project's plugin
    // settings count. rules-claude, after it, says the plugin gives the start line only when this step passed with the
    // plugin enabled (a disabled one passes as unitOff).
    // Without claude it passes and runs nothing (programGate). A plugin of that name from anywhere else is refused,
    // never replaced; a disabled one is left disabled. Depends on wrapper: the plugin's hooks call `agent-whisker`.
    id: "claude-plugin",
    deps: ["wrapper"],
    hasAction: true,
    program: "claude",
    check(s) {
      const gate = programGate(s, CLIENT.claude.program, programAbsent(CLIENT.claude.program));
      if (gate !== null) return gate;
      const host = s.ctx.host;
      const plan = [[...PLUGIN_INSTALL]];
      const run = () => inEmptyDir(host, (cwd) => runCommands(host, plan, [], undefined, cwd));
      const look = lookPlugin(host);
      if (look.kind === "unknown") return { ok: false, detail: look.why, plan: [], refusal: CHECK_UNFINISHED };
      const bash = gitBashNote(host);
      if (look.kind === "absent") {
        return {
          ok: false,
          detail: `Claude Code does not have the ${SERVER_NAME} plugin${bash}`,
          plan,
          refusal: null,
          run,
        };
      }
      const has = `Claude Code has the ${SERVER_NAME} plugin`;
      if (look.kind === "ours") {
        const off = look.enabled ? "" : `, but has it disabled; turn it on with: ${shellLine(PLUGIN_ENABLE)}`;
        const unit = look.enabled ? {} : { unitOff: true as const };
        return {
          ok: true,
          detail: `${has} from ${CLAUDE_PLUGIN_DIR}, at user scope${off}${bash}`,
          ...NO_ACTION,
          ...unit,
        };
      }
      const from = look.installs.map((install) => `${install.where} (${install.id}, ${install.scope} scope)`);
      const remove = look.installs.map((install) => shellLine(install.remove));
      return {
        ok: false,
        detail: `${has} from ${from.join(" and ")}, not from ${CLAUDE_PLUGIN_DIR}`,
        plan: [],
        refusal: `install does not replace or remove a plugin: for this checkout's, run ${remove.join("; ")}, then ${LAUNCHER_NAME} install --apply claude-plugin`,
      };
    },
  },
  {
    // Check: codex-plugin.ts's lookCodexPlugin (`codex plugin list --json`, and `codex plugin marketplace list --json`
    // when it lists no agent-whisker plugin), against this checkout's Codex manifest's version. Action:
    // `codex plugin marketplace add <checkout>` when that marketplace is not added, then
    // `codex plugin add agent-whisker@agent-whisker`, which also replaces a copy of another version; then the line on
    // trusting the hooks (codexTrust). A marketplace or a plugin of that name from anywhere else is refused, never
    // replaced; a disabled one is left disabled, since `codex plugin add` turns it on. Without codex it passes and runs
    // nothing (programGate). Depends on wrapper: the plugin's hooks run agent-whisker and taskstate.
    id: "codex-plugin",
    deps: ["wrapper"],
    hasAction: true,
    program: "codex",
    check(s) {
      const gate = programGate(s, CLIENT.codex.program, programAbsent(CLIENT.codex.program));
      if (gate !== null) return gate;
      const host = s.ctx.host;
      const look = lookCodexPlugin(host);
      if (look.kind === "unknown") return { ok: false, detail: look.why, plan: [], refusal: CHECK_UNFINISHED };
      const wanted = codexPluginVersion();
      const again = `${LAUNCHER_NAME} install --apply codex-plugin`;
      const action = (detail: string, plan: string[][]): Checked => ({
        ok: false,
        detail,
        plan,
        refusal: null,
        run: () => inEmptyDir(host, (cwd) => runCommands(host, plan, [], undefined, cwd)),
        applied: codexTrust(host),
      });
      if (look.kind === "absent") {
        if (look.market === "none") {
          return action(`Codex does not have the ${SERVER_NAME} plugin`, [[...MARKET_ADD], [...PLUGIN_ADD]]);
        }
        if (look.market === "ours") return action(`Codex does not have the ${SERVER_NAME} plugin`, [[...PLUGIN_ADD]]);
        return {
          ok: false,
          detail: codexOtherMarket(look.market.source),
          plan: [],
          refusal: `install does not replace or remove a marketplace: for this checkout's, run ${MARKET_REMOVE}, then ${again}`,
        };
      }
      if (look.kind === "elsewhere") {
        return {
          ok: false,
          detail: codexElsewhere(look.installs),
          plan: [],
          refusal: `install does not replace or remove a plugin: for this checkout's, run ${codexRemoves(look.installs)}, then ${again}`,
        };
      }
      if (!look.enabled) return { ok: true, detail: codexDisabled(look.version, wanted), ...NO_ACTION, unitOff: true };
      if (look.version === wanted) return { ok: true, detail: codexHas(look.version), ...NO_ACTION };
      return action(`${codexHas(look.version)}, and this checkout's is ${wanted}`, [[...PLUGIN_ADD]]);
    },
  },
  {
    // Check: antigravity-plugin.ts's lookAgyPlugin (`agy plugin list --json`, and the files of the copy it lists).
    // Action: `agy plugin install <this checkout's packages/antigravity-plugin>`, which also replaces an older copy and
    // keeps a disabled one disabled. A plugin of that name from anywhere else is refused, never replaced; a disabled
    // one of this checkout is left disabled. Without agy it passes and runs nothing (programGate). Depends on wrapper:
    // the plugin's hooks run agent-whisker and taskstate.
    id: "antigravity-plugin",
    deps: ["wrapper"],
    hasAction: true,
    program: "antigravity",
    check(s) {
      const gate = programGate(s, CLIENT.antigravity.program, programAbsent(CLIENT.antigravity.program));
      if (gate !== null) return gate;
      const host = s.ctx.host;
      const plan = agyPlan(host);
      const windows = host.platform === "win32";
      const run = () =>
        inEmptyDir(host, (cwd) => (windows ? installStaged(host, cwd) : runCommands(host, plan, [], undefined, cwd)));
      const look = lookAgyPlugin(host);
      if (look.kind === "unknown") return { ok: false, detail: look.why, plan: [], refusal: CHECK_UNFINISHED };
      if (look.kind === "absent") {
        return { ok: false, detail: `Antigravity does not have the ${SERVER_NAME} plugin`, plan, refusal: null, run };
      }
      if (look.kind === "ours") {
        const off = look.enabled ? {} : { unitOff: true as const };
        return { ok: true, detail: agyOurs(look.version, look.enabled, windows), ...NO_ACTION, ...off };
      }
      if (look.kind === "older") {
        const kept = look.enabled ? "" : "; it stays disabled";
        return { ok: false, detail: `${agyOlder(look.version)}${kept}`, plan, refusal: null, run };
      }
      return {
        ok: false,
        detail: look.why,
        plan: [],
        refusal: AGY_OTHER_FIX,
      };
    },
  },
  {
    // Check: dsh.ts's lookDshPlugin and pluginState, the plugin row of the home layer dsh reads against the row install
    // writes: this checkout's packages/dsh-plugin/index.js, with the launcher and taskstate the wrapper step wrote as
    // its config (read files, runs nothing). Action: writes the home layer with the server's entry and the row when it
    // does not exist and no layer holds an entry, or writes the new text over it when it is exactly a text install
    // wrote; a file of a person's or a symbolic link is never edited, and the
    // step gives the line.
    // Depends on wrapper, whose launchers the row names. Without dsh it passes.
    id: "dsh-plugin",
    deps: ["wrapper"],
    hasAction: true,
    program: "dsh",
    check: dshPluginCheck,
  },
  {
    // Check: dsh.ts's lookDshSkill, the folder `$DSH_HOME/skills/task-state` against this checkout's skill and review
    // files (reads files, runs nothing). Action: writes them there (writeDshSkill), when the folder is absent or holds
    // install's own skill of another text, clearing the temporary files of an interrupted write; a folder with anything
    // else, or whose SKILL.md is not install's, is refused. dsh has no command for a skill and reads the folder itself,
    // so this is the one unit install writes into a program's home. After dsh-plugin, so that it says what the plugin
    // gives when that step passed in this run with the plugin on, and what dsh lacks otherwise. Without dsh it passes.
    id: "dsh-skill",
    deps: [],
    hasAction: true,
    program: "dsh",
    check(s, _done, gives) {
      const gate = programGate(s, CLIENT.dsh.program, programAbsent(CLIENT.dsh.program));
      if (gate !== null) return gate;
      const plugin = gives("dsh-plugin") ? DSH_GIVEN : DSH_LOST;
      const skill = lookDshSkill(s.ctx.host);
      if (skill.kind === "unknown") return { ok: false, detail: skill.why, plan: [], refusal: CHECK_UNFINISHED };
      const { dir } = skill;
      if (skill.kind === "current") {
        return {
          ok: true,
          detail: `DeepSeek Harness has the task-state skill of this checkout in ${dir}; ${plugin}`,
          ...NO_ACTION,
        };
      }
      if (skill.kind === "foreign") {
        const { what, fix } = foreignSkillText(skill);
        return { ok: false, detail: what, plan: [], refusal: fix };
      }
      if (skill.kind === "absent") {
        const said = `${dir} does not exist; install writes the task-state skill and the review files there`;
        return {
          ok: false,
          detail: `${said}; ${plugin}`,
          plan: [],
          refusal: null,
          run: () => writeDshSkill(dir, []),
        };
      }
      const { differing, leftover } = skill;
      const temps =
        leftover.length === 0
          ? ""
          : ` and ${leftover.join(", ")}, the temporary ${leftover.length === 1 ? "file" : "files"} of an interrupted write`;
      const said =
        differing.length === 0
          ? `${dir} holds the task-state skill of this checkout${temps}; install removes ${leftover.length === 1 ? "it" : "them"}`
          : `${dir} holds an older task-state skill (${differing.join(", ")} differ)${temps}; install replaces it with this checkout's`;
      return {
        ok: false,
        detail: `${said}; ${plugin}`,
        plan: [],
        refusal: null,
        run: () => writeDshSkill(dir, leftover),
      };
    },
  },
  // One rules step per client (rules.ts): the block in the client's global instruction file, written only when named,
  // never by `all`; Claude Code's reports only. No dependency: each asks itself whether the client has the server
  // (rulesCheck), since dsh's comes from the layers dsh reads, not from its step's status.
  ...CLIENTS.map(
    (row): Step => ({
      id: ruleStepId(row),
      program: row.id,
      deps: [],
      hasAction: RULE_SPOTS[row.id] !== null,
      check: (s, done, gives) => rulesCheck(s, row, RULE_SPOTS[row.id], done, gives),
    }),
  ),
  {
    // Check: `herdr plugin list` includes agent-whisker. Action: `herdr plugin link <packages/herdr-plugin path>`.
    // Depends on wrapper: the plugin manifest calls `agent-whisker` (through the launcher). Like herdr-pi, a Herdr TUI
    // step (programGate).
    id: "herdr-plugin",
    deps: ["wrapper"],
    hasAction: true,
    check(s) {
      const gate = programGate(s, HERDR_TUI, programAbsent(HERDR_TUI_NAME));
      if (gate !== null) return gate;
      const host = s.ctx.host;
      const plan = [["herdr", "plugin", "link", HERDR_PLUGIN_DIR]];
      const run = () => runCommands(host, plan);
      const answer = ask(host, HERDR_PLUGIN_LIST, CHECK_TIMEOUT_MS);
      if (answer.kind === "silent") return { ok: false, detail: answer.why, plan, refusal: null, run };
      if (answer.code !== 0)
        return { ok: false, detail: exitedText(HERDR_PLUGIN_LIST, answer), plan, refusal: null, run };
      const ids = herdrPluginIds(answer.stdout);
      if (ids === null) return { ok: false, detail: unrecognised(HERDR_PLUGIN_LIST), plan, refusal: null, run };
      const has = ids.includes("agent-whisker");
      const detail = has ? "herdr has the agent-whisker plugin" : "herdr does not have the agent-whisker plugin";
      return { ok: has, detail, plan, refusal: null, run };
    },
  },
  {
    // The Herdr app mod. The order of decisions and the action are herdr-mod.ts's inspectMod and installMod.
    // Depends on wrapper: the mod calls agent-whisker through the launcher. The check only reads files and never runs
    // herdr-app; herdr-app check runs only in the action.
    id: "herdr-mod",
    deps: ["wrapper"],
    hasAction: true,
    check(s) {
      return herdrModCheck(s);
    },
  },
  {
    // Check: packages/service's launchAgentState (plist present, content right, loaded; runs `/usr/bin/id -u` and
    // `/bin/launchctl print …`). A plist there that install could not have written is refused (foreignPlist), so the
    // action, which would boot out the service and write over it, does not run.
    // Action: installService (writes the plist, `launchctl bootstrap`). Depends on wrapper and init: the plist calls the
    // launcher and logs go into the data directory.
    id: "service",
    deps: ["wrapper", "init"],
    hasAction: true,
    check(s) {
      const host = s.ctx.host;
      if (host.platform === "win32") return windowsServiceCheck(s);
      const plan = [SERVICE_EQUIVALENT];
      const run = () => {
        installService(host);
        return plan;
      };
      const state = launchAgentState(host);
      if (state.foreign) {
        const { what, fix } = foreignPlist(state.plistPath);
        return { ok: false, detail: what, plan: [], refusal: fix };
      }
      const stale = state.installed && state.current && state.loaded ? staleService(host, s.wrapper) : null;
      if (stale !== null) {
        const restart = () => {
          restartService(host);
          return [RESTART_EQUIVALENT];
        };
        return { ok: false, detail: stale, plan: [RESTART_EQUIVALENT], refusal: null, run: restart };
      }
      if (state.installed && state.current && state.loaded) {
        return {
          ok: true,
          detail: `the LaunchAgent ${state.plistPath} is installed and loaded`,
          plan: [],
          refusal: null,
          run,
        };
      }
      const problems: string[] = [];
      if (!state.installed) problems.push(`${state.plistPath} does not exist`);
      else if (!state.current) problems.push(`${state.plistPath} is not what install writes now`);
      if (!state.loaded) problems.push("launchd has not loaded dev.agent-whisker.service");
      return { ok: false, detail: problems.join("; "), plan, refusal: null, run };
    },
  },
];

/**
 * The service step on Windows, where nothing is installed for the service (it starts when needed): passes when the
 * launcher exists and the running service, if any, is not stale; a stale one is restarted (stop file, then start), which
 * the plan says. Without a launcher it fails, saying so; the wrapper step comes first.
 */
function windowsServiceCheck(s: StepContext): Checked {
  const host = s.ctx.host;
  if (!existsSync(s.wrapper)) {
    return {
      ok: false,
      detail: `the launcher ${s.wrapper} does not exist, so the service cannot be started`,
      plan: [],
      refusal: `refused: write it first with ${LAUNCHER_NAME} install --apply wrapper`,
    };
  }
  const stale = staleService(host, s.wrapper);
  if (stale === null) {
    const detail = "nothing is installed for the service on Windows; it starts when it is needed and is not stale";
    return { ok: true, detail, plan: [], refusal: null };
  }
  const run = () => {
    restartService(host);
    return WINDOWS_RESTART_EQUIVALENT;
  };
  return { ok: false, detail: stale, plan: WINDOWS_RESTART_EQUIVALENT, refusal: null, run };
}

/** What two or more copies of the pi extension do, as the pi-package step and doctor say it. */
export function piTwiceText(sources: readonly string[]): string {
  const command = `/${LAUNCHER_NAME}`;
  return `pi loads this extension ${sources.length} times, from ${sources.join(", ")}: ${command} becomes ${command}:1 and ${command}:2, and a plain ${command} goes to the model as a prompt`;
}

/** The default data directory (resolveHome's result without AGENT_WHISKER_HOME). */
function defaultHome(host: Host): string {
  return resolveHome({}, host.homeDir);
}

/** How an existing launcher differs from the one install would write now (wrapperState's problem), as words. */
const WRAPPER_PROBLEMS = {
  missing: "does not exist",
  differs: "differs from the wrapper install writes now",
  "not-executable": "is not executable",
} as const;

/**
 * What a rewrite of an existing launcher (facts) leaves out, since the new one carries only the installing
 * environment's settings: its data directory when home is now the default (the carried values are kept, keptText),
 * and each variable it carries that install no longer writes (a setting no longer read, such as the rerank second
 * stage's) and the environment does not set. Pure.
 */
function leftOut(host: Host, home: string, facts: WrapperFacts | null): string[] {
  if (facts === null) return [];
  const written = new Set<string>([...CARRIED, RERANK_ENV.key, AGENTS_ENV, "AGENT_WHISKER_HOME"]);
  return [
    ...(facts.home !== null && home === defaultHome(host) ? ["AGENT_WHISKER_HOME"] : []),
    ...facts.carried.filter((name) => !written.has(name) && host.env[name] === undefined),
  ];
}

/**
 * What the new launcher keeps from the old one (wrapperContent's keep rule): each carried
 * value the installing environment does not set, and the agent list when this process took it from the launcher's line
 * (from); a list the launcher carries that came in the environment is said as carried. "" when there is nothing to say.
 * Pure.
 */
function keptText(
  host: Host,
  facts: WrapperFacts | null,
  agents: string | null,
  from: "environment" | "launcher" | null,
): string {
  if (facts === null) return "";
  const names: string[] = CARRIED.filter((name) => host.env[name] === undefined && facts.values[name] !== undefined);
  const carries =
    agents !== null && facts.agents !== null && facts.agents !== "foreign" && facts.agents.value === agents;
  if (carries && from === "launcher") names.push(`${AGENTS_ENV}=${agents}`);
  const listed = names.length <= 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
  return joinParts([
    names.length === 0 ? "" : `keeps ${listed} from the launcher`,
    carries && from !== "launcher" ? `carries ${AGENTS_ENV}=${agents}` : "",
  ]);
}

/**
 * The wrapper step's sentence for launchers that are in place but that the login shell does not find by name (a new
 * macOS account has no ~/.local/bin on its PATH): that folder is not on the PATH, with the line that adds it for zsh,
 * the default login shell there; on Windows, the PowerShell line that adds it to the user's PATH, for a person to run. "" when the shell finds the launcher, or cannot tell. Asked only once the launcher is
 * in place, since `command -v` finds no file that is not there and s.lookup keeps its first answer for the run.
 */
function notFoundText(s: StepContext): string {
  const found = s.lookup(LAUNCHER_NAME);
  const windows = s.ctx.host.platform === "win32";
  if (found.kind === "unknown" || (found.kind === "found" && isLauncherPath(found.path, s.wrapper, windows))) return "";
  const reason =
    found.kind === "found"
      ? `${found.path} takes precedence over ${s.wrapper}`
      : `${dirname(s.wrapper)} is not on ${windows ? "this process's PATH" : "the login shell's PATH, so agent-whisker and taskstate are not found by name until it is"}`;

  if (windows) {
    const dir = dirname(s.wrapper).replaceAll("'", "''");
    const line = `[Environment]::SetEnvironmentVariable('Path', '${dir};' + [Environment]::GetEnvironmentVariable('Path', 'User'), 'User')`;
    return `${reason}; put the launcher directory first on your user PATH (install never changes PATH); in PowerShell: ${line}, then open a new terminal`;
  }
  const shell = basename(s.ctx.host.env.SHELL || "zsh");
  if (!["fish", "bash", "sh", "zsh"].includes(shell))
    return `${reason}; put ${dirname(s.wrapper)} first on your shell's PATH`;
  const profile = shell === "bash" ? "~/.bash_profile" : shell === "sh" ? "~/.profile" : "~/.zprofile";
  const line =
    shell === "fish"
      ? `echo 'fish_add_path --prepend --move "$HOME/.local/bin"' >> ~/.config/fish/config.fish`
      : `echo 'export PATH="$HOME/.local/bin:$PATH"' >> ${profile}`;
  return `${reason}; for ${shell}: ${line}, then open a new terminal`;
}

/**
 * A step for one program (the Herdr TUI steps, pi-package, each client step) first checks for that program:
 * - Absent: the check passes, ok, with message absent, running no external command. This keeps the rule that a
 *   passing check is ok and a second run has no action.
 * - Unknown: the check fails and the action does not run (the check did not complete); the message gives the command
 *   that failed.
 * - Present: returns null and the step checks as usual.
 */
function programGate(s: StepContext, program: string, absent: string): Checked | null {
  const found = s.lookup(program);
  if (found.kind === "missing") return { ok: true, detail: absent, ...NO_ACTION };
  if (found.kind === "unknown") return { ok: false, detail: found.why, plan: [], refusal: CHECK_UNFINISHED };
  return null;
}

/**
 * A client step's check, the first of these that applies:
 * 1. the client's program is not installed: nothing to do (programGate);
 * 2. a patch row (dsh): decided by the layers dsh reads alone (dshCheck);
 * 3. Magpie is installed and its entry cannot be read: not finished, no action;
 * 4. Magpie's entry lists the client: through Magpie, Magpie's entry checked field by field (throughMagpie);
 * 5. --via magpie: given to Magpie, unless the client has its own entry (askedForMagpie);
 * 6. otherwise direct, through the client's own command (direct).
 */
function clientCheck(s: StepContext, row: ClientRow): Checked {
  const checked = clientCheckOn(s, row);
  // A row whose entry nobody has seen the program run on Windows (windowsUnverified) says so there.
  if (s.ctx.host.platform !== "win32" || row.windowsUnverified !== true) return checked;
  return { ...checked, detail: joinParts([checked.detail, NOT_VERIFIED_ON_WINDOWS]) };
}

function clientCheckOn(s: StepContext, row: ClientRow): Checked {
  const gate = programGate(s, row.program, programAbsent(row.program));
  if (gate !== null) return gate;
  if (row.kind === "patch") return dshCheck(s, row);
  const windows = s.ctx.host.platform === "win32";
  // Magpie's behaviour on Windows was not studied: --via magpie asks nothing of it there, and a client it serves is left.
  if (windows && s.viaMagpie) return notOnWindowsMagpie(`--via ${MAGPIE} is`);
  const magpie = s.magpie.get();
  if (magpie.kind === "unknown") {
    return {
      ok: false,
      detail: `could not tell whether Magpie serves ${row.name}: ${magpie.why}`,
      plan: [],
      refusal: CHECK_UNFINISHED,
    };
  }
  if (magpie.kind === "present" && listsClient(magpie.entry, row.magpie)) {
    return windows
      ? notOnWindowsMagpie(`${row.name} gets it through ${MAGPIE}, which is`)
      : throughMagpie(s, row, magpie.entry, []);
  }
  if (s.viaMagpie) return askedForMagpie(s, row, magpie);
  return direct(s, row);
}

/** What a Magpie route answers on Windows: nothing is checked beyond reading Magpie's entry, and nothing is run. */
function notOnWindowsMagpie(what: string): Checked {
  return {
    ok: false,
    detail: `${what} ${NOT_VERIFIED_ON_WINDOWS}; nothing was run`,
    plan: [],
    refusal: `refused: leave ${MAGPIE} out on Windows; register the client directly (${LAUNCHER_NAME} install --apply mcp)`,
  };
}

/**
 * A client Magpie serves (or is to serve: wanted holds the names it must list then). Only the entry's command and the
 * wrong fields matter; the client's own configuration is Magpie's to write. The action reconciles Magpie's entry
 * (mcp.ts's applyMcp) and forgets the entry read, so the check after it reads again.
 */
function throughMagpie(s: StepContext, row: CommandRow, entry: McpEntry, wanted: readonly string[]): Checked {
  const host = s.ctx.host;
  const run = () => {
    try {
      return applyMcp(host, { kind: "present", entry }, s.wrapper, wanted, row.magpie);
    } finally {
      s.magpie.forget();
    }
  };
  const lead = `${row.name} gets it through Magpie`;
  if (!runsLauncher(entry, [s.wrapper, "mcp"])) {
    return {
      ok: false,
      detail: `${lead}, but ${wrongCommandText(entry, s.wrapper)}`,
      plan: [],
      refusal: REMOVE_ADVICE,
      run,
    };
  }
  const problems = entryProblems(entry, wanted);
  if (problems.length === 0) {
    const launched = shellLine([s.wrapper, "mcp"]);
    return {
      ok: true,
      detail: `${lead}: ${MAGPIE} runs ${launched} for ${SERVER_NAME}, kept to this computer, direct, for ${entry.agents.join(", ")}`,
      plan: [],
      refusal: null,
      run,
    };
  }
  return {
    ok: false,
    detail: `${lead}, but ${SERVER_NAME} in ${MAGPIE} is ${problems.join("; ")}`,
    plan: planFixes(entry, wanted),
    refusal: null,
    run,
    caution: WHOLE_LIBRARY_SYNC,
  };
}

/**
 * --via magpie for a client Magpie does not list yet: refused without Magpie, or when the client has its own entry
 * (Magpie would write over it); otherwise Magpie's entry is added, or given the client's names.
 */
function askedForMagpie(s: StepContext, row: CommandRow, magpie: MagpieView): Checked {
  const host = s.ctx.host;
  if (magpie.kind === "none") {
    return {
      ok: false,
      detail: `--via ${MAGPIE} was given, but ${MAGPIE} is not installed`,
      plan: [],
      refusal: `refused: leave out --via ${MAGPIE} to register ${row.name} directly`,
    };
  }
  const own = lookClient(host, row, s.wrapper);
  if (own.kind === "unknown") return { ok: false, detail: own.why, plan: [], refusal: CHECK_UNFINISHED };
  if (own.kind === "present") {
    return {
      ok: false,
      detail: `${row.name} has its own ${SERVER_NAME} entry, ${shellLine([own.entry.command, ...own.entry.args])}`,
      plan: [],
      refusal: `refused: ${MAGPIE} would write over it; remove it first with ${shellLine(row.remove)}, or leave out --via ${MAGPIE}`,
    };
  }
  if (magpie.kind === "present") return throughMagpie(s, row, magpie.entry, row.magpie);
  return {
    ok: false,
    detail: `${row.name} is to get it through Magpie (--via ${MAGPIE}), and ${MAGPIE} has no ${SERVER_NAME} entry yet`,
    plan: [addCommand(s.wrapper, row.magpie), [...ROUTER_DIRECT]],
    refusal: null,
    run: () => {
      try {
        return applyMcp(host, { kind: "absent" }, s.wrapper, row.magpie, row.magpie);
      } finally {
        s.magpie.forget();
      }
    },
    caution: WHOLE_LIBRARY_SYNC,
  };
}

/**
 * Direct registration: the client's own entry (clients.ts's lookClient) runs the launcher with `mcp`, or there is none
 * and the action is the row's add command (run in an empty directory, as the check is), or it runs something else and
 * install neither replaces nor removes it, naming the row's remove command.
 */
function direct(s: StepContext, row: CommandRow): Checked {
  const host = s.ctx.host;
  const wanted = mcpArgv(host, s.wrapper);
  const add = row.add(wanted);
  const run = () => inEmptyDir(host, (cwd) => runCommands(host, [add], [], undefined, cwd));
  const launched = shellLine(wanted);
  const look = lookClient(host, row, s.wrapper);
  if (look.kind === "unknown") return { ok: false, detail: look.why, plan: [], refusal: CHECK_UNFINISHED };
  if (look.kind === "absent") {
    return { ok: false, detail: `${row.name} has no ${SERVER_NAME} server`, plan: [add], refusal: null, run };
  }
  if (look.elsewhere === undefined && runsLauncher(look.entry, wanted)) {
    // A disabled entry is registered: a person switched it off, so install says so and leaves it.
    const off = look.disabled ? `, but has it ${disabledText(row)}` : "";
    return {
      ok: true,
      detail: `${row.name} runs ${launched} as ${SERVER_NAME}, registered directly${off}`,
      ...NO_ACTION,
    };
  }
  const where = look.elsewhere === undefined ? "" : ` (${look.elsewhere})`;
  return {
    ok: false,
    detail: `${row.name} runs ${shellLine([look.entry.command, ...look.entry.args])} as ${SERVER_NAME}${where}, not ${launched}`,
    plan: [],
    refusal: `install does not replace or remove an entry: for the installer's, run ${shellLine(row.remove)}, then ${LAUNCHER_NAME} install --apply ${clientStepId(row)}`,
  };
}

/**
 * The dsh step: the layers dsh reads hold the entry (ok, a disabled
 * one said so), or the home layer is written when it does not exist; anything else is refused with what to do, since
 * install edits no file it did not write and replaces no entry. Magpie's list only adds a note. --via magpie does not
 * apply. The action writes the home layer (dsh.ts's writeHomeLayer), the check after it reads the layers again. The
 * temporary files a cut-off write of the home layer left (lookDsh's leftover) are removed by that action, or, where the
 * layers already serve dsh, by an action of their own.
 */
function dshCheck(s: StepContext, row: PatchRow): Checked {
  const host = s.ctx.host;
  const magpie = s.magpie.get();
  const listed = magpie.kind === "present" && listsClient(magpie.entry, row.magpie);
  const look = lookDsh(host);
  const wanted = mcpArgv(host, s.wrapper);
  const state = dshState(look, listed, wanted);
  const leftover = look.kind === "read" ? look.leftover : [];
  const held = leftover.length === 0 || look.kind !== "read" ? "" : leftoverText(dirname(look.root), leftover);
  const launched = shellLine(wanted);
  const step = `${LAUNCHER_NAME} install --apply ${clientStepId(row)}`;
  if (state.kind === "unknown") return { ok: false, detail: state.why, plan: [], refusal: CHECK_UNFINISHED };
  if (state.kind === "twice") {
    const { what, keep } = twiceText(state, row.name);
    return { ok: false, detail: what, plan: [], refusal: keep };
  }
  if (state.kind === "none") {
    const lead = joinParts([`${row.name} has no ${SERVER_NAME} entry in a file it reads`, ...state.notes]);
    if (!state.rootExists) {
      return {
        ok: false,
        detail: joinParts([`${lead}; would write ${state.root} with ${SERVER_NAME}'s entry`, held]),
        plan: [],
        refusal: null,
        run: () => writeHomeLayer(state.root, wanted, leftover),
      };
    }
    const which = state.rootOurs ? "" : ", which it did not write";
    return {
      ok: false,
      detail: lead,
      plan: [],
      refusal: `install does not edit ${state.root}${which}: add this line to it: ${entryLine(wanted)}`,
    };
  }
  const found = state.entry;
  if (!runsLauncher(found.entry, wanted)) {
    return {
      ok: false,
      detail: `${row.name} runs ${entryText(found)} as ${SERVER_NAME}, from ${found.file}, not ${launched}`,
      plan: [],
      refusal: `install does not replace or remove an entry: remove the ${SERVER_NAME} entry from ${found.file}, then ${step}`,
    };
  }
  const detail = `${row.name} runs ${launched} as ${SERVER_NAME}, ${entryPlace(state)}`;
  if (state.kind === "profiles" && state.without.length > 0) {
    return {
      ok: false,
      detail,
      plan: [],
      refusal: `install does not write ${state.root} while a profile has its own entry, since dsh would then load it twice there: ${partialAdvice(state)}`,
    };
  }
  const off = found.disabled ? `, but has it disabled in ${found.file}` : "";
  if (held === "") return { ok: true, detail: `${detail}${off}`, ...NO_ACTION };
  const dir = dirname(state.root);
  return {
    ok: false,
    detail: `${detail}${off}; ${held}`,
    plan: [],
    refusal: null,
    run: () => removeLeftover(dir, leftover),
  };
}

/** What dsh needs once the home layer changed: its plugins are read at start. */
export const DSH_RESTART = "dsh loads the plugin when it next starts: restart it";

/** The row install writes for this machine: this checkout's plugin, the launcher and taskstate of the wrapper step. */
function wantedRow(s: StepContext): PluginRow {
  return { file: DSH_PLUGIN_FILE, launcher: s.wrapper, taskstate: taskstatePathOf(s.ctx.host) };
}

/** The clause on profiles whose own file has a plugin row, which serves only them; "" for none. */
function profileRows(state: PluginState): string {
  if (state.profiles.length === 0) return "";
  return `the patch ${state.profiles.length === 1 ? "file" : "files"} of ${state.profiles.length === 1 ? "profile" : "profiles"} ${state.profiles.join(", ")} ${state.profiles.length === 1 ? "has" : "have"} a plugin row, which serves only ${state.profiles.length === 1 ? "that profile" : "those profiles"}`;
}

/**
 * The dsh-plugin step's check: ok for the row install writes, enabled (its unit
 * on) or disabled by a person (unitOff); an action for a home layer that is absent while no layer holds the server's
 * entry (the whole text, the entry with the row) or that is exactly install's text (the row written in, the entry's
 * command kept); refused with the line to add or the line to replace for a file of a person's or a home layer that is
 * a symbolic link (written over, the link would become a plain file), and for an absent home layer while a profile has
 * its own entry, which a home layer with the entry would load twice.
 */
function dshPluginCheck(s: StepContext): Checked {
  const gate = programGate(s, CLIENT.dsh.program, programAbsent(CLIENT.dsh.program));
  if (gate !== null) return gate;
  const host = s.ctx.host;
  const look: DshPluginLook = lookDshPlugin(host);
  if (look.kind === "unknown") return { ok: false, detail: look.why, plan: [], refusal: CHECK_UNFINISHED };
  const want = wantedRow(s);
  const state = pluginState(look, want);
  const { root } = state;
  const extra = profileRows(state);
  const line = pluginRowLine(want);
  if (state.kind === "current" || state.kind === "disabled") {
    const loads = `DeepSeek Harness loads the ${SERVER_NAME} plugin ${pluginRowText(state.row)}, from ${root}, for every profile`;
    if (state.kind === "disabled") {
      const detail = joinParts([
        `${loads}, but has it disabled in ${root}: a person switched it off, so install leaves it`,
        extra,
      ]);
      return { ok: true, detail, ...NO_ACTION, unitOff: true };
    }
    return { ok: true, detail: joinParts([loads, extra]), ...NO_ACTION };
  }
  if (state.kind === "absent") {
    const layers = lookDsh(host);
    const served = dshState(layers, false, mcpArgv(host, s.wrapper));
    if (served.kind === "unknown") return { ok: false, detail: served.why, plan: [], refusal: CHECK_UNFINISHED };
    if (served.kind !== "none") {
      return {
        ok: false,
        detail: joinParts([`${root} does not exist, so dsh loads no ${SERVER_NAME} plugin`, extra]),
        plan: [],
        refusal: `install writes ${root} only with the server's entry beside the row, and a profile here has its own entry, which dsh would then load twice: create ${root} with this line: ${line}`,
      };
    }
    const leftover = layers.kind === "read" ? layers.leftover : [];
    return {
      ok: false,
      detail: joinParts([
        `${root} does not exist; install writes it with ${SERVER_NAME}'s entry and the plugin row ${pluginRowText({ name: want.file, ...want })}`,
        extra,
      ]),
      plan: [],
      refusal: null,
      run: () => writeHomeLayer(root, mcpArgv(host, s.wrapper), leftover, want),
      applied: DSH_RESTART,
    };
  }
  if (state.kind === "own") {
    const { own } = state;
    const had =
      own.row === null
        ? "has no plugin row"
        : `has the plugin row ${pluginRowText({ name: own.row.file, ...own.row })}`;
    return {
      ok: false,
      detail: joinParts([
        `${root}, which ${LAUNCHER_NAME} install wrote, ${had}; install writes the row ${pluginRowText({ name: want.file, ...want })} into it, keeping the server's entry`,
        extra,
      ]),
      plan: [],
      refusal: null,
      run: () => replaceHomeLayer(root, homeLayerText(own.argv, want)),
      applied: DSH_RESTART,
    };
  }
  const { row } = state;
  const what =
    row === null
      ? `${root} has no ${SERVER_NAME} plugin row`
      : `${root} has the plugin row ${pluginRowText(row)}${row.disabled ? ", disabled" : ""} at line ${row.line}`;
  const fix =
    row === null ? `add this line to it: ${line}` : `replace the row at line ${row.line} with this line: ${line}`;
  const why = look.link
    ? `install does not write over ${root}, a symbolic link`
    : `install does not edit ${root}, which it did not write`;
  return {
    ok: false,
    detail: joinParts([what, extra]),
    plan: [],
    refusal: `${why}: ${fix}`,
  };
}

/**
 * A rules step's check: nothing for a client that is not installed, only
 * the reason for Claude Code (naming the plugin's start line as given only when claude-plugin passed in this run with
 * the plugin on), and for a program whose unit (its row's) passed in this run with the unit on (gives), no block: a
 * block in any file it could read is a second copy, refused with the remove command. Otherwise nothing written for a
 * client without the server, which for a command row is its MCP step having passed in this run (done) and for dsh an
 * entry in a layer dsh reads (the every or profiles state, not Magpie's list); then rules.ts's lookRule decides, the
 * action is its write, and the step says why the block is offered (the unit is not on).
 */
function rulesCheck(
  s: StepContext,
  row: (typeof CLIENTS)[number],
  spot: RuleSpot | null,
  done: (id: StepId) => boolean,
  gives: (id: StepId) => boolean,
): Checked {
  const gate = programGate(s, row.program, programAbsent(row.program));
  if (gate !== null) return gate;
  if (spot === null) {
    const plugin = gives("claude-plugin") ? "on" : done("claude-plugin") ? "off" : "none";
    return { ok: true, detail: claudeNoRule(plugin), ...NO_ACTION };
  }
  const host = s.ctx.host;
  if (gives(row.unit.step)) {
    const lead = unitTexts.gives(row.name, row.unit);
    const found = planRemoval(host, spot);
    if (found.kind === "none") return { ok: true, detail: lead, ...NO_ACTION };
    if (found.kind === "unknown")
      return { ok: false, detail: `${lead}; ${found.why}`, plan: [], refusal: CHECK_UNFINISHED };
    if (found.kind === "refused")
      return { ok: false, detail: `${lead}; ${found.detail}`, plan: [], refusal: found.refusal };
    const second = unitTexts.secondCopy(
      found.files.map(({ file }) => file),
      ruleStepId(row),
    );
    return { ok: false, detail: `${lead}; ${second.detail}`, plan: [], refusal: second.refusal };
  }
  const served =
    row.kind === "patch"
      ? ["every", "profiles"].includes(dshState(lookDsh(host), false, mcpArgv(host, s.wrapper)).kind)
      : done(clientStepId(row));
  if (!served) {
    const what = row.kind === "patch" ? "entry in a file it reads" : "server yet";
    return {
      ok: false,
      detail: `${row.name} has no ${SERVER_NAME} ${what}`,
      plan: [],
      refusal: `needs ${clientStepId(row)} first`,
    };
  }
  const state = lookRule(host, spot);
  const said = describeRule(state, spot, row.name, ruleStepId(row));
  if (state.kind === "current") return { ok: true, detail: said.detail, ...NO_ACTION };
  const { refusal } = said;
  const detail = joinParts([said.detail, unitTexts.offered(row.name, row.unit)]);
  const write = ruleWrite(state, spot);
  if (write === null) return { ok: false, detail, plan: [], refusal: refusal ?? CHECK_UNFINISHED };
  return {
    ok: false,
    detail,
    plan: [],
    refusal: null,
    run: () => {
      write();
      return [];
    },
  };
}

/**
 * The herdr-mod step's check: turns herdr-mod.ts's inspectMod into Checked.
 * - No app: ok, with programAbsent(HERDR_APP_NAME). Unknown: fails, no action.
 * - HERDR_APP_HOME is relative, the app directory is missing or not a folder, the source cannot be read, or the target
 *   was not written by this step: fails with a refusal. When not named the refusal goes into the pending message; when
 *   named it is failed (runStep).
 * - Not installed or outdated: fails with an action (installMod); plan is empty and the message says in one sentence
 *   what will be done (the temporary folder name is random).
 * - All three files byte-identical: ok.
 * With an app present, the message always names the app directory used. Read-only: the three source files are each
 * read into memory once per check, and run installs that same copy.
 */
function herdrModCheck(s: StepContext): Checked {
  const host = s.ctx.host;
  const seen = inspectMod(s.lookup(HERDR_APP), host.env, host.homeDir, s.modSource);
  if (seen.kind === "no-app") return { ok: true, detail: programAbsent(HERDR_APP_NAME), ...NO_ACTION };
  if (seen.kind === "unknown") return { ok: false, detail: seen.why, plan: [], refusal: CHECK_UNFINISHED };
  if (seen.kind === "relative") {
    return {
      ok: false,
      detail: `${APP_HOME_ENV} is ${JSON.stringify(seen.value)}, a relative path; set it to an absolute path, or unset it to use ${seen.fallback}`,
      plan: [],
      refusal: `refused: install does not guess what a relative ${APP_HOME_ENV} means`,
    };
  }
  const where = appHomeText(seen.home);
  if (seen.kind === "no-home") {
    return {
      ok: false,
      detail: `${seen.home.path} ${seen.notFolder ? "is not a folder" : "does not exist"}; ${where}`,
      plan: [],
      refusal:
        "refused: open the Herdr app once so that it makes its folder (install does not), then run install again",
    };
  }
  if (seen.kind === "no-source") {
    return {
      ok: false,
      detail: `this checkout has no mod files: ${seen.why}; ${where}`,
      plan: [],
      refusal: `refused: install copies the mod only from a checkout that has ${MOD_FILES.join(", ")}`,
    };
  }
  const { target, files, state } = seen;
  const home = seen.home.path;
  if (state.kind === "current") {
    return { ok: true, detail: `the agent-whisker mod in ${target} is current; ${where}`, ...NO_ACTION };
  }
  if (state.kind === "foreign") {
    return {
      ok: false,
      detail: `${target} was not written by install (${state.why}); ${where}`,
      plan: [],
      refusal: "refused: install neither removes nor overwrites it; move it away, then run install again",
    };
  }
  const update = state.kind === "stale";
  const what = update
    ? `the agent-whisker mod in ${target} differs from this checkout (${state.differing.join(", ")}); install checks the three files with herdr-app check in a temporary folder, then puts each back in place, main.js last`
    : `the agent-whisker mod is not installed at ${target}; install checks the three files with herdr-app check in a temporary folder, then moves them into place in one rename`;
  return {
    ok: false,
    detail: `${what}; ${where}`,
    plan: [],
    refusal: null,
    run: () => installMod(host, home, target, files, update),
  };
}

/**
 * Runs every step in the step table's order (STEP_IDS) under the dependency and authorisation rules and returns each
 * step's result.
 * Parameters: s, see StepContext; named is the set of steps whose actions run this time (named by --apply; empty for
 * --dry-run).
 * Does not throw: errors from checks and actions become the step's message (a check error: not passed, action not
 * run; an action error: failed).
 * Side effects: only the actions of steps that are named, have passing dependencies and failed their check.
 */
export function runSteps(s: StepContext, named: ReadonlySet<StepId>): StepReport[] {
  const final = new Map<StepId, StepStatus>();
  const on = new Set<StepId>();
  const reports: StepReport[] = [];
  for (const step of STEPS) {
    const { report, unitOff } = runStep(step, s, named, final, on);
    final.set(step.id, report.status);
    if (passed(report.status) && !unitOff) on.add(step.id);
    reports.push(report);
  }
  return reports;
}

/** The steps that have no action: naming one in `--apply` or `--remove` is a usage error. */
export const NO_ACTION_STEPS: readonly StepId[] = STEPS.filter((step) => !step.hasAction).map((step) => step.id);

/**
 * One step: check → (not passed, named, dependencies passed, not refused) run the action → check again. Returns the
 * report and whether the step passed with its unit switched off (Checked's unitOff); on holds the steps that passed
 * with their unit on.
 */
function runStep(
  step: Step,
  s: StepContext,
  named: ReadonlySet<StepId>,
  final: Map<StepId, StepStatus>,
  on: ReadonlySet<StepId>,
): { report: StepReport; unitOff: boolean } {
  const report = (made: StepReport, unitOff = false) => ({ report: made, unitOff });
  const { id } = step;
  // A program that is off: its steps run nothing, checked before anything else.
  if (step.program !== undefined && isOff(s.ctx.agents, step.program)) {
    return report({
      id,
      status: "ok",
      detail: offDetail(HARNESS_NAMES[step.program], step.program, s.ctx.agents),
      commands: [],
    });
  }
  const done = (other: StepId) => passed(final.get(other));
  const gives = (other: StepId) => on.has(other);
  const first = notOnWindows(s.ctx.host, id) ?? safeCheck(step, s, done, gives);
  if (first.ok) return report({ id, status: "ok", detail: first.detail, commands: [] }, first.unitOff === true);
  if (!step.hasAction) return report({ id, status: "manual", detail: first.detail, commands: [] });
  if (!named.has(id)) return report({ id, status: "pending", detail: pendingDetail(id, first), commands: first.plan });
  // A program this run's list turns on, which the launcher still leaves off, is set up once wrapper has written it.
  const turnsOn = step.program !== undefined && s.turnedOn.includes(step.program);
  const deps: readonly StepId[] = turnsOn && !step.deps.includes("wrapper") ? [...step.deps, "wrapper"] : step.deps;
  const blockers = deps.filter((dep) => !passed(final.get(dep)));
  if (blockers.length > 0) {
    const why = blockers.map((dep) => `${dep} is ${final.get(dep) ?? "not checked"}`);
    if (turnsOn && blockers.includes("wrapper")) {
      why.push(`this environment turns ${step.program} on, and the launcher carries ${s.launcherAgents ?? "none"}`);
    }
    return report({
      id,
      status: "blocked",
      detail: `needs ${blockers.join(" and ")} first (${why.join("; ")})`,
      commands: [],
    });
  }
  if (first.refusal !== null || first.run === undefined) {
    return report({
      id,
      status: "failed",
      detail: joinParts([first.detail, first.refusal ?? "no action"]),
      commands: [],
    });
  }
  let ran: string[][];
  try {
    ran = first.run();
  } catch (error) {
    return report({
      id,
      status: "failed",
      detail: error instanceof StepFailure ? error.message : errorText(error),
      commands: error instanceof StepFailure ? error.commands : first.plan,
    });
  }
  const second = safeCheck(step, s, done, gives);
  if (second.ok) {
    const detail = joinParts([second.detail, first.applied ?? ""]);
    return report({ id, status: "applied", detail, commands: ran }, second.unitOff === true);
  }
  return report({ id, status: "failed", detail: `still not done after the action: ${second.detail}`, commands: ran });
}

/** Only ok and applied count as passed (dependencies see earlier steps' state after this run). */
function passed(status: StepStatus | undefined): boolean {
  return status === "ok" || status === "applied";
}

/**
 * The pending message (which lists the commands to run): the current state; the reason when the action would be
 * refused; otherwise the commands to run and how to name the step, `agent-whisker install --apply <id>`, with caution
 * last, so after reading what will run and how to name it the reader sees what else it touches.
 */
function pendingDetail(id: StepId, checked: Checked): string {
  if (checked.refusal !== null) return joinParts([checked.detail, checked.refusal]);
  const would = checked.plan.length === 0 ? [] : [`would run: ${checked.plan.map(shellLine).join("; ")}`];
  return joinParts([
    checked.detail,
    ...would,
    `to do it: ${LAUNCHER_NAME} install --apply ${id}`,
    checked.caution ?? "",
  ]);
}

/** Runs a step's check; if the check throws (unreadable file, data directory in maintenance, launchctl not answering, …) it counts as not passed, the action does not run, and the message is that error. */
function safeCheck(step: Step, s: StepContext, done: (id: StepId) => boolean, gives: (id: StepId) => boolean): Checked {
  try {
    return step.check(s, done, gives);
  } catch (error) {
    const detail = error instanceof StepFailure ? error.message : errorText(error);
    return { ok: false, detail, plan: [], refusal: CHECK_UNFINISHED };
  }
}

/** Joins message parts with `; `, dropping empty ones. */
export function joinParts(parts: readonly string[]): string {
  return parts.filter((part) => part !== "").join("; ");
}
