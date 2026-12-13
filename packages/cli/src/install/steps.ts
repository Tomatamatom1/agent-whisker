// A passing check runs no action, and configuration changes happen only through explicitly named actions. Nothing is
// required: a step for a program that is not installed has nothing to do.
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

export type ClientStepId = `mcp-${ClientId}`;

export function clientStepId(row: ClientRow): ClientStepId {
  return `mcp-${row.id}` as ClientStepId;
}

/** `--apply mcp` names all of them. */
export const CLIENT_STEP_IDS: readonly ClientStepId[] = CLIENTS.map(clientStepId);

export type RuleStepId = `${typeof RULES_GROUP}-${ClientId}`;

export function ruleStepId(row: ClientRow): RuleStepId {
  return `${RULES_GROUP}-${row.id}` as RuleStepId;
}

export const RULE_STEP_IDS: readonly RuleStepId[] = CLIENTS.filter((row) => RULE_SPOTS[row.id] !== null).map(
  ruleStepId,
);

/** tests/cli/install-step-lists.test.ts holds this order and STEPS' together. */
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

export type StepStatus = "ok" | "applied" | "pending" | "manual" | "blocked" | "failed";

/**
 * The in-process actions (init, service) list the equivalent commands. herdr-mod's commands are empty before it runs:
 * the temporary folder name is random, so listing it is useless.
 */
export type StepReport = { id: StepId; status: StepStatus; detail: string; commands: string[][] };

export type StepContext = {
  ctx: CommandContext;
  wrapper: string;
  lookup: (name: string) => Lookup;
  magpie: { get(): MagpieView; forget(): void };
  viaMagpie: boolean;
  modSource: string;
  launcherAgents: string | null | undefined;
  turnedOn: readonly string[];
};

/**
 * - caution: a sentence a person must see before naming the step, when the action touches more than this step (magpie
 *   syncs the whole Library).
 * - unitOff: the step passed, but the program has its unit switched off, so the unit gives nothing.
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
  unitUncertain?: boolean;
};

type Step = {
  id: StepId;
  deps: readonly StepId[];
  hasAction: boolean;
  program?: Harness;
  check(s: StepContext, done: (id: StepId) => boolean, gives: (id: StepId) => boolean | undefined): Checked;
};

export const PROGRAMS: readonly string[] = [...CLIENTS.map((row) => row.program), MAGPIE, HERDR_TUI, HERDR_APP];

const HERDR_INSTALL_PI = ["herdr", "integration", "install", "pi"];

function programAbsent(program: string): string {
  return `${program} is not installed; nothing to do`;
}

const CHECK_UNFINISHED = "the check did not finish, so the action is not run";

const INIT_EQUIVALENT = [LAUNCHER_NAME, "init"];
const SERVICE_EQUIVALENT = [LAUNCHER_NAME, "service", "install"];
const RESTART_EQUIVALENT = ["/bin/launchctl", "kickstart", "-k", "gui/<uid>/dev.agent-whisker.service"];

const WINDOWS_RESTART_EQUIVALENT = [
  [LAUNCHER_NAME, "service", "uninstall"],
  [LAUNCHER_NAME, "service", "ensure"],
];

const NO_ACTION = { plan: [] as string[][], refusal: null };

/** A unit step a row names that is not in STEP_IDS does not compile here. */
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

export const NOT_VERIFIED_ON_WINDOWS = "not verified on Windows";

function windowsGate(id: StepId): Checked {
  return {
    ok: false,
    detail: `the ${id} step is not on Windows yet; nothing was checked`,
    plan: [],
    refusal: "refused: install does not run it there",
  };
}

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
    id: "sessions",
    deps: [],
    hasAction: false,
    check(s) {
      return { ok: true, detail: sessionsLine(s.ctx.host, s.ctx.agents, s.launcherAgents), ...NO_ACTION };
    },
  },
  {
    // A launcher that names the key in a form install did not write is refused, so the key in it is not lost; so is a
    // taskstate there that install did not write, since every unit's hooks would run it, and a URL with a user name or
    // password, which the launcher would show to every local user. A failure between the key store write and the
    // launcher write leaves the key in both places.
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
      // The installing environment's key wins over the launcher's, as a runtime value wins over the launcher's. The key
      // an old launcher holds is kept for that launcher's own URL, the address it has been sent to, so moving it never
      // sends it to a URL given only now.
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
      const detail =
        state.status === "absent"
          ? `the data directory ${ctx.home} is not initialised`
          : `${ctx.home} exists and is neither an agent-whisker data directory nor empty`;
      return { ok: false, detail, plan, refusal: null, run };
    },
  },
  {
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
    // A copy from another source counts as done, since pi loads each source as its own copy and two rename
    // /agent-whisker. An older layout's copy is refused with pi's own update command, which install does not run (it
    // fetches from the copy's source). install removes no package.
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
      if (look.kind === "unknown") return { ok: false, detail: look.why, plan: [], refusal: CHECK_UNFINISHED };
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
          unitUncertain: true,
          detail: `pi has an older copy of the extension from ${look.source}; ${none}`,
          plan: [],
          refusal: `update it with: ${shellLine([PI_PROGRAM, "update", look.source])}`,
        };
      }
      return {
        ok: false,
        unitUncertain: true,
        detail: piTwiceText(look.sources),
        plan: [],
        refusal: `install removes no pi package; keep one copy, for example: ${look.remove.join("; ")}`,
      };
    },
  },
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
    // Runs in an empty directory, as the client checks do, so no project's plugin settings count. A plugin of that name
    // from anywhere else is refused, never replaced; a disabled one is left disabled.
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
    // A marketplace or a plugin of that name from anywhere else is refused, never replaced; a disabled one is left
    // disabled, since `codex plugin add` would turn it on.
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
          unitUncertain: true,
          detail: codexElsewhere(look.installs),
          plan: [],
          refusal: `install does not replace or remove a plugin: for this checkout's, run ${codexRemoves(look.installs)}, then ${again}`,
        };
      }
      if (!look.enabled) return { ok: true, detail: codexDisabled(look.version, wanted), ...NO_ACTION, unitOff: true };
      if (look.version === wanted) return { ok: true, detail: codexHas(look.version), ...NO_ACTION };
      return {
        ...action(`${codexHas(look.version)}, and this checkout's is ${wanted}`, [[...PLUGIN_ADD]]),
        unitUncertain: true,
      };
    },
  },
  {
    // A plugin of that name from anywhere else is refused, never replaced.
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
        return {
          ok: false,
          detail: `${agyOlder(look.version)}${kept}`,
          plan,
          refusal: null,
          run,
          unitUncertain: look.enabled,
        };
      }
      return {
        ok: false,
        detail: look.why,
        plan: [],
        unitUncertain: true,
        refusal: AGY_OTHER_FIX,
      };
    },
  },
  {
    // A file of a person's or a symbolic link is never edited.
    id: "dsh-plugin",
    deps: ["wrapper"],
    hasAction: true,
    program: "dsh",
    check: dshPluginCheck,
  },
  {
    // dsh has no command for a skill and reads the folder itself, so this is the one unit install writes into a
    // program's home. A folder with anything else, or whose SKILL.md is not install's, is refused.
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
  // Written only when named, never by `all`. No dependency: each asks itself whether the client has the server, since
  // dsh's comes from the layers dsh reads, not from its step's status.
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
    // The check only reads files and never runs herdr-app; herdr-app check runs only in the action.
    id: "herdr-mod",
    deps: ["wrapper"],
    hasAction: true,
    check(s) {
      return herdrModCheck(s);
    },
  },
  {
    // A plist there that install could not have written is refused, so the action, which would boot out the service and
    // write over it, does not run.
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

/** Nothing is installed for the service on Windows: it starts when needed. */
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

export function piTwiceText(sources: readonly string[]): string {
  const command = `/${LAUNCHER_NAME}`;
  return `pi loads this extension ${sources.length} times, from ${sources.join(", ")}: ${command} becomes ${command}:1 and ${command}:2, and a plain ${command} goes to the model as a prompt`;
}

function defaultHome(host: Host): string {
  return resolveHome({}, host.homeDir);
}

const WRAPPER_PROBLEMS = {
  missing: "does not exist",
  differs: "differs from the wrapper install writes now",
  "not-executable": "is not executable",
} as const;

/** The new launcher carries only the installing environment's settings. */
function leftOut(host: Host, home: string, facts: WrapperFacts | null): string[] {
  if (facts === null) return [];
  const written = new Set<string>([...CARRIED, RERANK_ENV.key, AGENTS_ENV, "AGENT_WHISKER_HOME"]);
  return [
    ...(facts.home !== null && home === defaultHome(host) ? ["AGENT_WHISKER_HOME"] : []),
    ...facts.carried.filter((name) => !written.has(name) && host.env[name] === undefined),
  ];
}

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
 * A new macOS account has no ~/.local/bin on its PATH. Asked only once the launcher is in place, since `command -v`
 * finds no file that is not there and s.lookup keeps its first answer for the run.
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

/** Absent passes with no external command, so a second run has no action. Unknown fails with no action. */
function programGate(s: StepContext, program: string, absent: string): Checked | null {
  const found = s.lookup(program);
  if (found.kind === "missing") return { ok: true, detail: absent, ...NO_ACTION };
  if (found.kind === "unknown") return { ok: false, detail: found.why, plan: [], refusal: CHECK_UNFINISHED };
  return null;
}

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

function notOnWindowsMagpie(what: string): Checked {
  return {
    ok: false,
    detail: `${what} ${NOT_VERIFIED_ON_WINDOWS}; nothing was run`,
    plan: [],
    refusal: `refused: leave ${MAGPIE} out on Windows; register the client directly (${LAUNCHER_NAME} install --apply mcp)`,
  };
}

/** The client's own configuration is Magpie's to write. The action forgets the entry read, so the check reads again. */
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

/** Refused when the client has its own entry: Magpie would write over it. */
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

/** Something else is neither replaced nor removed. */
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

/** install edits no file it did not write and replaces no entry. */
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

export const DSH_RESTART = "dsh loads the plugin when it next starts: restart it";

function wantedRow(s: StepContext): PluginRow {
  return { file: DSH_PLUGIN_FILE, launcher: s.wrapper, taskstate: taskstatePathOf(s.ctx.host) };
}

function profileRows(state: PluginState): string {
  if (state.profiles.length === 0) return "";
  return `the patch ${state.profiles.length === 1 ? "file" : "files"} of ${state.profiles.length === 1 ? "profile" : "profiles"} ${state.profiles.join(", ")} ${state.profiles.length === 1 ? "has" : "have"} a plugin row, which serves only ${state.profiles.length === 1 ? "that profile" : "those profiles"}`;
}

/**
 * A home layer that is a symbolic link is refused: written over, the link would become a plain file. So is an absent
 * home layer while a profile has its own entry, which a home layer with the entry would load twice.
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
      unitUncertain: own.row !== null,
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
    unitUncertain: row !== null && !row.disabled,
    refusal: `${why}: ${fix}`,
  };
}

/**
 * A block in any file a program with its unit on could read is a second copy, refused with the remove command. For dsh
 * the server counts when a layer dsh reads holds its entry, not Magpie's list.
 */
function rulesCheck(
  s: StepContext,
  row: (typeof CLIENTS)[number],
  spot: RuleSpot | null,
  done: (id: StepId) => boolean,
  gives: (id: StepId) => boolean | undefined,
): Checked {
  const gate = programGate(s, row.program, programAbsent(row.program));
  if (gate !== null) return gate;
  const supplied = gives(row.unit.step);
  if (supplied === undefined)
    return { ok: false, detail: unitTexts.uncertain(row.name, row.unit), plan: [], refusal: CHECK_UNFINISHED };
  if (spot === null) {
    const plugin = supplied ? "on" : done("claude-plugin") ? "off" : "none";
    return { ok: true, detail: claudeNoRule(plugin), ...NO_ACTION };
  }
  const host = s.ctx.host;
  if (supplied) {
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

/** The three source files are each read into memory once per check, and run installs that same copy. */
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

/** Does not throw: errors from checks and actions become the step's message. */
export function runSteps(s: StepContext, named: ReadonlySet<StepId>): StepReport[] {
  const final = new Map<StepId, StepStatus>();
  const on = new Map<StepId, boolean>();
  const reports: StepReport[] = [];
  for (const step of STEPS) {
    const { report, supplies } = runStep(step, s, named, final, on);
    final.set(step.id, report.status);
    if (supplies !== undefined) on.set(step.id, supplies);
    reports.push(report);
  }
  return reports;
}

export const NO_ACTION_STEPS: readonly StepId[] = STEPS.filter((step) => !step.hasAction).map((step) => step.id);

function runStep(
  step: Step,
  s: StepContext,
  named: ReadonlySet<StepId>,
  final: Map<StepId, StepStatus>,
  on: ReadonlyMap<StepId, boolean>,
): { report: StepReport; supplies: boolean | undefined } {
  let uncertain = false;
  const report = (made: StepReport, unitOff = false) => ({
    report: made,
    supplies: uncertain ? undefined : passed(made.status) && !unitOff,
  });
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
  const gives = (other: StepId) => on.get(other);
  const first = notOnWindows(s.ctx.host, id) ?? safeCheck(step, s, done, gives);
  if (first.ok) return report({ id, status: "ok", detail: first.detail, commands: [] }, first.unitOff === true);
  uncertain = first.refusal === CHECK_UNFINISHED || first.unitUncertain === true;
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
  uncertain = true;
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
    uncertain = false;
    const detail = joinParts([second.detail, first.applied ?? ""]);
    return report({ id, status: "applied", detail, commands: ran }, second.unitOff === true);
  }
  return report({ id, status: "failed", detail: `still not done after the action: ${second.detail}`, commands: ran });
}

function passed(status: StepStatus | undefined): boolean {
  return status === "ok" || status === "applied";
}

/** caution goes last, so after reading what will run the reader sees what else it touches. */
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

function safeCheck(
  step: Step,
  s: StepContext,
  done: (id: StepId) => boolean,
  gives: (id: StepId) => boolean | undefined,
): Checked {
  try {
    return step.check(s, done, gives);
  } catch (error) {
    const detail = error instanceof StepFailure ? error.message : errorText(error);
    return { ok: false, detail, plan: [], refusal: CHECK_UNFINISHED };
  }
}

export function joinParts(parts: readonly string[]): string {
  return parts.filter((part) => part !== "").join("; ");
}
