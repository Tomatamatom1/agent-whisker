// Reads magpie's entry for this server, compares it field by field and fixes only what differs. Magpie is used for a
// client only when its entry already lists the client or the person asks with --via magpie.
// Every modifying command syncs the whole Library; errors from agents outside the list are not mistaken for a
// distribution failure of this entry.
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

/** Magpie's command, looked up in the login shell. */
export const MAGPIE = "magpie";

/** The command that reads the entry (show is called only for this server, never for other servers' configuration). */
const SHOW_ARGV: readonly string[] = [MAGPIE, "library", "mcp", "show", SERVER_NAME];

/** Use a direct connection rather than the shared router (magpie's HubDirect). */
const HUB_DIRECT = "direct";

/** The entry fields used for reconciliation. agents is the list magpie records (null is treated as empty). */
export type McpEntry = { command: string; args: string[]; agents: string[]; local: boolean; hub: string };

/**
 * showEntry's result: present (the entry), absent (magpie says there is no such entry), or unknown (no answer,
 * another failure, or unrecognised output; why explains).
 */
type McpLook = { kind: "present"; entry: McpEntry } | { kind: "absent" } | { kind: "unknown"; why: string };

/** What install and doctor know of Magpie in one run: none (magpie is not installed), or showEntry's answer. */
export type MagpieView = { kind: "none" } | McpLook;

/**
 * Magpie's entry, read at most once until forgotten: get() looks magpie up (through lookup, which the run shares) and,
 * when it is installed, runs showEntry the first time and hands back that answer after; forget() makes the next get()
 * read again, for the check after an action changed Magpie. A lookup that cannot tell is unknown. Each install and
 * each doctor makes its own.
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

/** Whether Magpie's entry lists any of a client's Magpie agent names (other programs' names in the list are ignored). */
export function listsClient(entry: McpEntry, names: readonly string[]): boolean {
  return names.some((name) => entry.agents.includes(name));
}

/**
 * Runs `magpie library mcp show <SERVER_NAME>` with a COLD_CHECK_TIMEOUT_MS deadline. Read-only.
 * - Exit code 0: stdout must be a JSON object whose name is agent-whisker, command a string, args absent or a string
 *   array, agents absent, null or a string array, local absent or a boolean, hub absent or a string; otherwise
 *   unrecognised.
 * - Exit code 1 with `no server called agent-whisker` on stderr: absent.
 * - Anything else: unknown (the explanation gives the full command, exit code and first stderr line, or says it did not
 *   finish in time or could not start).
 * Only these fields are taken; other entry fields are neither read nor reported (env and headers may hold secrets).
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

/** Parses show's JSON as described in showEntry; null when unrecognised. */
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

/** The exact add command to run when the entry does not exist. */
export function addCommand(wrapper: string, agents: readonly string[]): string[] {
  return [MAGPIE, "library", "mcp", "add", SERVER_NAME, wrapper, "mcp", `agents=${agents.join(",")}`, "--local"];
}

/** The command that turns off the shared router. */
export const ROUTER_DIRECT: readonly string[] = [MAGPIE, "library", "mcp", "router", SERVER_NAME, HUB_DIRECT];

/** The command that keeps the entry local to this machine. */
const LOCAL_ON: readonly string[] = [MAGPIE, "library", "mcp", "local", SERVER_NAME, "on"];

/**
 * For an entry whose command is right, one command per field still wrong, in the order local, router, agents; an empty
 * array when everything matches. The agents command gives the sorted union of the existing and requested lists
 * (magpie also stores it sorted), so extra agents already in the list are kept.
 * Pure.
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

/** Human-readable phrases for the wrong fields, used in the check's explanation. */
export function entryProblems(entry: McpEntry, wanted: readonly string[]): string[] {
  const problems: string[] = [];
  if (!entry.local) problems.push("not kept to this computer");
  if (entry.hub !== HUB_DIRECT) problems.push("shared through the MCP router");
  const missing = wanted.filter((agent) => !entry.agents.includes(agent));
  if (missing.length > 0) problems.push(`not given to ${missing.join(", ")}`);
  return problems;
}

/** The sentence explaining a command that is not the launcher; it spells out the rm command, since install never deletes for the user. */
export function wrongCommandText(entry: McpEntry, wrapper: string): string {
  return `magpie runs ${shellLine([entry.command, ...entry.args])} for ${SERVER_NAME}, not ${shellLine([wrapper, "mcp"])}`;
}

/** What the person must do when the command is wrong. */
export const REMOVE_ADVICE = `install does not remove an entry: run ${MAGPIE} library mcp rm ${SERVER_NAME}, then ${LAUNCHER_NAME} install --apply mcp`;

/**
 * The closing sentence of the explanation when the `mcp` step is not done and has commands to run ("changing one entry
 * makes magpie sync the whole Library").
 * Why: after each of `add`, `local`, `router` and `agents`, magpie rewrites the whole Library (other MCP entries,
 * instructions, hooks, environment variables, subagents, skills) into every agent's configuration (changeLocked in
 * Magpie's internal/library/library.go syncs after every save), so entries edited by hand in an agent's
 * configuration but not in the Library are overwritten. install cannot avoid this, so it tells the person before they
 * opt in. steps.ts puts it at the end of the pending explanation; it is omitted when there is nothing to run (already
 * ok, a wrong command the person must remove, or an unreadable entry).
 */
export const WHOLE_LIBRARY_SYNC =
  "after any change magpie writes its whole library into every agent's configuration, not only this entry";

/** The command to redistribute after fixing the configuration that failed; only written into the explanation, never run by install. */
const LIBRARY_SYNC: readonly string[] = [MAGPIE, "library", "sync"];

/** The most characters per problem line in the explanation: lines are cut at 200. */
const PROBLEM_LINE_MAX = 200;

/**
 * A distribution-failure line (after removing colour codes and surrounding whitespace): starts with `! <agent> mcp: `
 * or `! <agent> mcp:agent-whisker: `. `mcp` means the agent's whole MCP configuration is unreadable (bad JSON);
 * `mcp:agent-whisker` means writing our entry failed. `mcp:<other name>` (writing someone else's entry), `skill:…` and
 * `instructions` are not this step's concern and do not count.
 */
const DISTRIBUTION_PROBLEM = new RegExp(`^! (\\S+) (mcp|mcp:${SERVER_NAME}): `);

/**
 * Finds the distribution-failure lines in a magpie command's stdout.
 * stdout is the command's full stdout (colour codes allowed); agents is the client's Magpie agent names.
 * Returns, in order of appearance, the lines that match DISTRIBUTION_PROBLEM after removing colour codes and trimming,
 * and whose agent is in agents, each cut to 200 characters (by UTF-16 code unit; it is only a human-readable message,
 * so cutting inside a surrogate pair is harmless). Empty when there are none.
 * Only listed agents count because magpie syncs the whole Library each time, so a broken configuration of another
 * agent is reported here too, and that does not mean this step failed.
 * Pure; never throws. The output length is bounded, since host.run caps external command output (exceeding it counts
 * as no answer).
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
 * The OutputCheck for runCommands: when a magpie command exits 0 but its output has distribution-failure lines, the
 * step's explanation names the command and those lines and says to redistribute with `magpie library sync` after the
 * fix. null when there are no such lines. Problem lines hold only the agent name, the configuration file path and Go's
 * error message (parse failure, permission denied), never configuration content.
 */
function distributionCheck(wanted: readonly string[]): OutputCheck {
  return (argv, stdout) => {
    const failures = distributionFailures(stdout, wanted);
    if (failures.length === 0) return null;
    return `${shellLine(argv)} exited with 0, but magpie could not write ${SERVER_NAME} into every agent's configuration: ${failures.join("; ")}; fix that configuration, then give it out again with: ${shellLine(LIBRARY_SYNC)}`;
  };
}

/**
 * Runs the action of a client's MCP step through Magpie, reconciling field by field. look is what this run's check
 * saw (neither unknown nor a wrong command: the caller stops those two); wanted is the agent names the entry must list
 * (the client's own under --via magpie, none when Magpie already lists the client); watched is the agent names whose
 * distribution failures count (the client's own).
 * - absent: add (with agents= and --local), show again, then fix whatever is still wrong (add cannot set the router,
 *   so at least a router command remains).
 * - present: runs only the commands planFixes returns.
 * Returns the commands run. Each command has an ACTION_TIMEOUT_MS deadline.
 * Throws StepFailure (its commands are those run up to the failure) when a command fails; when a command exits 0 but
 * its output reports a distribution failure for a watched agent (distributionFailures); or when the show after add
 * gives no answer, is unrecognised, says the entry does not exist, or shows a command that is not the launcher.
 * No rollback on failure: the next install check sees the state as left and continues from there. A distribution
 * failure also stops at once without running later commands, leaving the remaining fields undone so a rerun still has
 * commands to run and magpie distributes and reports again (a failure reported only after the last command would not
 * show on a rerun; this is a known limit).
 * Side effects: changes magpie's Library, after which magpie writes the whole Library into every agent's
 * configuration. This changes the user's environment: called only for a named MCP step with all dependencies met.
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
