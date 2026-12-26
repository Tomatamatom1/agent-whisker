// Magpie is used for a client only when its entry already lists the client or the person asks with --via magpie.
import { type Host, isPlainObject } from "@agent-whisker/core";
import { runsLauncher } from "./clients.ts";
import {
  ask,
  COLD_CHECK_TIMEOUT_MS,
  exitedText,
  LAUNCHER_NAME,
  type Lookup,
  type OutputCheck,
  runCommands,
  SERVER_NAME,
  StepFailure,
  shellLine,
  stripAnsi,
  unrecognised,
} from "./external.ts";

export const MAGPIE = "magpie";

/** show is called only for this server, never for other servers' configuration. */
const SHOW_ARGV: readonly string[] = [MAGPIE, "library", "mcp", "show", SERVER_NAME];

/** magpie's HubDirect: a direct connection rather than the shared router. */
const HUB_DIRECT = "direct";

export type McpEntry = { command: string; args: string[]; agents: string[]; local: boolean; hub: string };

type McpLook = { kind: "present"; entry: McpEntry } | { kind: "absent" } | { kind: "unknown"; why: string };

export type MagpieView = { kind: "none" } | McpLook;

/**
 * Read at most once until forgotten, so one install or doctor run does not ask magpie twice; forget() is for the check
 * after an action changed Magpie.
 */
export function magpieOnce(host: Host, lookup: (name: string) => Lookup): { get(): MagpieView; forget(): void } {
  let seen: MagpieView | null = null;
  return {
    get() {
      if (seen !== null) return seen;
      const found = lookup(MAGPIE);
      seen =
        found.kind === "missing"
          ? { kind: "none" }
          : found.kind === "unknown"
            ? { kind: "unknown", why: found.why }
            : showEntry(host);
      return seen;
    },
    forget() {
      seen = null;
    },
  };
}

export function listsClient(entry: McpEntry, names: readonly string[]): boolean {
  return names.some((name) => entry.agents.includes(name));
}

/**
 * Only the listed fields are taken; other entry fields are neither read nor reported (env and headers may hold
 * secrets).
 */
function showEntry(host: Host): McpLook {
  const answer = ask(host, SHOW_ARGV, COLD_CHECK_TIMEOUT_MS);
  if (answer.kind === "silent") return { kind: "unknown", why: answer.why };
  if (answer.code !== 0) {
    if (answer.code === 1 && answer.stderr.includes(`no server called ${SERVER_NAME}`)) return { kind: "absent" };
    return { kind: "unknown", why: exitedText(SHOW_ARGV, answer) };
  }
  const entry = parseEntry(answer.stdout);
  return entry === null ? { kind: "unknown", why: unrecognised(SHOW_ARGV) } : { kind: "present", entry };
}

function parseEntry(stdout: string): McpEntry | null {
  let value: unknown;
  try {
    value = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!isPlainObject(value)) return null;
  const { name, command, args, agents, local, hub } = value;
  const strings = (item: unknown): item is string[] =>
    Array.isArray(item) && item.every((part) => typeof part === "string");
  if (name !== SERVER_NAME || typeof command !== "string") return null;
  if (args !== undefined && !strings(args)) return null;
  if (agents !== undefined && agents !== null && !strings(agents)) return null;
  if (local !== undefined && typeof local !== "boolean") return null;
  if (hub !== undefined && typeof hub !== "string") return null;
  return {
    command,
    args: args ?? [],
    agents: agents ?? [],
    local: local ?? false,
    hub: hub ?? "",
  };
}

export function addCommand(wrapper: string, agents: readonly string[]): string[] {
  return [MAGPIE, "library", "mcp", "add", SERVER_NAME, wrapper, "mcp", `agents=${agents.join(",")}`, "--local"];
}

export const ROUTER_DIRECT: readonly string[] = [MAGPIE, "library", "mcp", "router", SERVER_NAME, HUB_DIRECT];

const LOCAL_ON: readonly string[] = [MAGPIE, "library", "mcp", "local", SERVER_NAME, "on"];

/**
 * The agents command gives the sorted union of the existing and requested lists (magpie also stores it sorted), so
 * extra agents already in the list are kept.
 */
export function planFixes(entry: McpEntry, wanted: readonly string[]): string[][] {
  const fixes: string[][] = [];
  if (!entry.local) fixes.push([...LOCAL_ON]);
  if (entry.hub !== HUB_DIRECT) fixes.push([...ROUTER_DIRECT]);
  if (wanted.some((agent) => !entry.agents.includes(agent))) {
    const union = [...new Set([...entry.agents, ...wanted])].sort();
    fixes.push([MAGPIE, "library", "mcp", "agents", SERVER_NAME, union.join(",")]);
  }
  return fixes;
}

export function entryProblems(entry: McpEntry, wanted: readonly string[]): string[] {
  const problems: string[] = [];
  if (!entry.local) problems.push("not kept to this computer");
  if (entry.hub !== HUB_DIRECT) problems.push("shared through the MCP router");
  const missing = wanted.filter((agent) => !entry.agents.includes(agent));
  if (missing.length > 0) problems.push(`not given to ${missing.join(", ")}`);
  return problems;
}

/** It spells out the rm command, since install never deletes for the user. */
export function wrongCommandText(entry: McpEntry, wrapper: string): string {
  return `magpie runs ${shellLine([entry.command, ...entry.args])} for ${SERVER_NAME}, not ${shellLine([wrapper, "mcp"])}`;
}

export const REMOVE_ADVICE = `install does not remove an entry: run ${MAGPIE} library mcp rm ${SERVER_NAME}, then ${LAUNCHER_NAME} install --apply mcp`;

/**
 * After each of `add`, `local`, `router` and `agents`, magpie rewrites the whole Library (other MCP entries,
 * instructions, hooks, environment variables, subagents, skills) into every agent's configuration (changeLocked in
 * Magpie's internal/library/library.go syncs after every save), so entries edited by hand in an agent's configuration
 * but not in the Library are overwritten. install cannot avoid this, so it tells the person before they opt in.
 */
export const WHOLE_LIBRARY_SYNC =
  "after any change magpie writes its whole library into every agent's configuration, not only this entry";

/** Only written into the explanation, never run by install. */
const LIBRARY_SYNC: readonly string[] = [MAGPIE, "library", "sync"];

const PROBLEM_LINE_MAX = 200;

/**
 * `mcp` means the agent's whole MCP configuration is unreadable (bad JSON); `mcp:agent-whisker` means writing our entry
 * failed. Someone else's entry, `skill:…` and `instructions` are not this step's concern.
 */
const DISTRIBUTION_PROBLEM = new RegExp(`^! (\\S+) (mcp|mcp:${SERVER_NAME}): `);

/**
 * Only listed agents count: magpie syncs the whole Library each time, so a broken configuration of another agent is
 * reported here too, and that does not mean this step failed.
 */
export function distributionFailures(stdout: string, agents: readonly string[]): string[] {
  const failures: string[] = [];
  for (const raw of stripAnsi(stdout).split("\n")) {
    const text = raw.trim();
    const match = DISTRIBUTION_PROBLEM.exec(text);
    if (match !== null && agents.includes(match[1] ?? "")) failures.push(text.slice(0, PROBLEM_LINE_MAX));
  }
  return failures;
}

/**
 * Problem lines hold only the agent name, the configuration file path and Go's error message, never configuration
 * content.
 */
function distributionCheck(wanted: readonly string[]): OutputCheck {
  return (argv, stdout) => {
    const failures = distributionFailures(stdout, wanted);
    if (failures.length === 0) return null;
    return `${shellLine(argv)} exited with 0, but magpie could not write ${SERVER_NAME} into every agent's configuration: ${failures.join("; ")}; fix that configuration, then give it out again with: ${shellLine(LIBRARY_SYNC)}`;
  };
}

/**
 * look is neither unknown nor a wrong command: the caller stops those two. add cannot set the router, so after an add
 * at least a router command remains.
 * No rollback on failure: the next install check continues from the state left. A distribution failure stops at once,
 * leaving later fields undone so a rerun still has commands to run and magpie reports again (a failure reported only
 * after the last command would not show on a rerun; a known limit).
 */
export function applyMcp(
  host: Host,
  look: McpLook,
  wrapper: string,
  wanted: readonly string[],
  watched: readonly string[],
): string[][] {
  const check = distributionCheck(watched);
  if (look.kind === "present") return runCommands(host, planFixes(look.entry, wanted), [], check);
  if (look.kind !== "absent") throw new StepFailure(look.why, []);
  const ran = runCommands(host, [addCommand(wrapper, wanted)], [], check);
  const after = showEntry(host);
  if (after.kind === "unknown") throw new StepFailure(after.why, ran);
  if (after.kind === "absent") {
    throw new StepFailure(`magpie added ${SERVER_NAME}, but ${shellLine(SHOW_ARGV)} does not find it`, ran);
  }
  if (!runsLauncher(after.entry, [wrapper, "mcp"])) throw new StepFailure(wrongCommandText(after.entry, wrapper), ran);
  return runCommands(host, planFixes(after.entry, wanted), ran, check);
}
