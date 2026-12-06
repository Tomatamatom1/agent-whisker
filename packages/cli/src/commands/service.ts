// Runs, queries, installs, uninstalls or ensures the background service.
// Signal handlers must be attached before the service starts; service errors keep their codes, and the command entry
// point decides the exit code.
import { oneLine } from "@agent-whisker/core";
import {
  type EnsureOutcome,
  ensureService,
  installService,
  type RecordedFailure,
  type RecordedSessions,
  type RecordedVectors,
  runService,
  ServiceError,
  type ServiceState,
  serviceStatus,
  startService,
  stateFields,
  stopService,
  uninstallService,
} from "@agent-whisker/service";
import manifest from "../../package.json" with { type: "json" };
import {
  CliError,
  type Command,
  type CommandContext,
  counted,
  describeError,
  displayField,
  EXIT,
  listOf,
  parseCommandArgs,
  UsageError,
  writeResult,
} from "../command.ts";

/** Subcommand names, in usage order. */
const SUBCOMMANDS = ["run", "status", "ensure", "install", "uninstall"] as const;

/** The `service` entry in the command table. */
export const serviceCommand: Command = {
  name: "service",
  summary: "Run, inspect, start, install or remove the background service that keeps the index fresh",
  usage: SUBCOMMANDS.map((sub) => `agent-whisker service ${sub}`).join("\n"),
  needsStore: false,
  checksIntegrity: false,
  async run(ctx) {
    const [sub, ...rest] = ctx.args;
    if (sub === undefined) throw new UsageError(`service needs a subcommand: ${SUBCOMMANDS.join(", ")}`);
    if (!(SUBCOMMANDS as readonly string[]).includes(sub)) {
      throw new UsageError(`unknown subcommand '${displayField(sub)}'; use ${SUBCOMMANDS.join(", ")}`);
    }
    parseCommandArgs(rest, {}, { min: 0, max: 0 });
    if (sub === "run") return await run(ctx);
    if (sub === "status") return status(ctx);
    if (sub === "ensure") return ensure(ctx);
    if (sub === "install") return install(ctx);
    return uninstall(ctx);
  },
};

/**
 * `service run`: wires SIGTERM and SIGINT to an AbortController, calls runService (with the default 2 s and 60 s
 * intervals) and waits for it to finish. Listeners are attached before runService is called: its synchronous part
 * finishes before it returns, Node queues signals arriving meanwhile, and the loop sees them as soon as it starts.
 * When runService rejects (NotAStore, a programming error) the listeners are removed as well and the error goes to
 * runCli unchanged (NotAStore → 3, anything else → 1).
 */
async function run(ctx: CommandContext): Promise<number> {
  const controller = new AbortController();
  const stop = (): void => controller.abort();
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  try {
    const outcome = await runService(ctx.host, {
      signal: controller.signal,
      agents: ctx.agents,
      version: manifest.version,
    });
    const text = outcome === "already-running" ? [`the service is already running for ${displayField(ctx.home)}`] : [];
    writeResult(ctx, { status: outcome }, text);
    return EXIT.ok;
  } finally {
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
  }
}

/**
 * `service status`: serviceStatus unchanged (--json, where the vector half's report is state.lastVectors), or one
 * sentence: whether it is running, its pid, when the last tick ran and how long it took, its result, the last error,
 * what the session half last did and what the vector half last did (describeState).
 */
function status(ctx: CommandContext): number {
  const found = serviceStatus(ctx.host);
  let sentence: string;
  if (!found.initialised) {
    sentence = `the data directory ${displayField(ctx.home)} is not initialised; the service is not running`;
  } else {
    sentence = `${found.running ? "the service is running" : "the service is not running"}; ${describeState(found.state, found.running)}`;
  }
  writeResult(ctx, found, [sentence]);
  return EXIT.ok;
}

/** `service ensure`: the exit code is always 0. */
function ensure(ctx: CommandContext): number {
  let value: EnsureOutcome | { status: "failed"; error: { code: string; message: string } };
  try {
    value = ensureService(ctx.host);
  } catch (error) {
    value = { status: "failed", error: describeError(error) };
  }
  writeResult(ctx, value, [ensureSentence(value)]);
  return EXIT.ok;
}

/** `service install`: one sentence on success; a ServiceError becomes a CliError (exit code 1). */
function install(ctx: CommandContext): number {
  if (ctx.host.platform === "win32") {
    const status = asCliError(() => startService(ctx.host));
    const sentence = status === "started" ? "started the service" : "the service is running";
    writeResult(ctx, { status }, [`${sentence}; nothing is installed on Windows: it starts when it is needed`]);
    return EXIT.ok;
  }
  const outcome = asCliError(() => installService(ctx.host));
  const plist = displayField(outcome.plistPath);
  const sentence =
    outcome.status === "installed"
      ? `installed the LaunchAgent ${plist} and loaded it`
      : `the LaunchAgent ${plist} is already installed and loaded; nothing to do`;
  writeResult(ctx, outcome, [sentence]);
  return EXIT.ok;
}

/** `service uninstall`: one sentence on success; a ServiceError becomes a CliError (exit code 1). */
function uninstall(ctx: CommandContext): number {
  if (ctx.host.platform === "win32") {
    const status = asCliError(() => stopService(ctx.host));
    const sentence = {
      "not-running": "the service is not running; nothing to do",
      stopped: "stopped the service",
      requested: "asked the service to stop; it is finishing its round and stops after it",
    }[status];
    writeResult(ctx, { status }, [sentence]);
    return EXIT.ok;
  }
  const outcome = asCliError(() => uninstallService(ctx.host));
  const plist = displayField(outcome.plistPath);
  const sentence =
    outcome.status === "uninstalled"
      ? `removed the LaunchAgent ${plist}`
      : `the LaunchAgent ${plist} is not installed; nothing to do`;
  writeResult(ctx, outcome, [sentence]);
  return EXIT.ok;
}

/** The sentence for one ensure result. */
function ensureSentence(value: EnsureOutcome | { status: "failed"; error: { code: string; message: string } }): string {
  switch (value.status) {
    case "running":
      return "the service is running";
    case "kicked":
      return "the service was not running; asked launchd to start it";
    case "not-installed":
      return "the service is not running and not installed; run: agent-whisker service install";
    case "started":
      return "the service was not running; started it";
    case "no-launcher":
      return "the service is not running and the launcher does not exist; run: agent-whisker install --apply wrapper";
    case "not-initialised":
      return "the data directory is not initialised; run: agent-whisker init";
    case "failed":
      return `could not start the service: ${value.error.code}: ${displayField(oneLine(value.error.message))}`;
  }
}

/**
 * The second half of the status sentence: pid and start time (when running), the last tick's time and how long that
 * round took, its result, the last error, what the session half last did and, when the semantic stage has run, what
 * the vector half last did. Without service.json it says the service has not run yet; a state file without lastRoundMs,
 * lastSessions or lastVectors (an earlier service's, or one of a service without the stage), or with one of another
 * form (stateFields skips it), prints without them. A last error of another form reads as none.
 */
function describeState(state: ServiceState | null, running: boolean): string {
  if (state === null) return "it has not run yet";
  const fields = stateFields(state);
  const parts: string[] = [];
  if (running) parts.push(`pid ${state.pid}, started ${iso(state.startedMs)}`);
  const took = fields.lastRoundMs === undefined ? "" : ` (took ${fields.lastRoundMs} ms)`;
  parts.push(state.lastRunMs === null ? "no round yet" : `last run ${iso(state.lastRunMs)}${took}`);
  parts.push(`result: ${describeResult(state.lastResult)}`);
  const error = fields.lastError;
  parts.push(error === undefined ? "last error: none" : `last error: ${describeFailure(error)}`);
  if (fields.lastSessions !== undefined) parts.push(`sessions: ${describeSessions(fields.lastSessions)}`);
  if (fields.lastVectors !== undefined) parts.push(`vectors: ${describeVectors(fields.lastVectors)}`);
  return parts.join("; ");
}

/**
 * A recorded failure as words: `<code>: <message> at <time>`, or, for a run of identical failures (sinceMs),
 * `<code>: <message>, failing since <first>, last at <latest>`; without a message, the code alone.
 */
function describeFailure({ code, message, atMs, sinceMs }: RecordedFailure): string {
  const words = message === "" ? code : `${code}: ${displayField(oneLine(message))}`;
  return sinceMs === undefined
    ? `${words} at ${iso(atMs)}`
    : `${words}, failing since ${iso(sinceMs)}, last at ${iso(atMs)}`;
}

/**
 * The session half's report as words: its counts and the sources without a directory or left out, or its failure,
 * with the time it ended (`4 files, 3 parsed, 1 unchanged, 0 removed at <time>`, `failed: Busy: <message> at <time>`).
 */
function describeSessions(report: RecordedSessions): string {
  if ("failure" in report) return `failed: ${describeFailure(report.failure)}`;
  const counts = `${report.files} files, ${report.parsed} parsed, ${report.unchanged} unchanged, ${report.removed} removed`;
  const missing = report.missing.length === 0 ? "" : `, no directory for ${listOf(report.missing)}`;
  const off = report.off.length === 0 ? "" : `, ${listOf(report.off)} off`;
  return `${counts}${missing}${off} at ${iso(report.atMs)}`;
}

/**
 * The vector half's report as words: `<state> with <model>, embedded <n> documents (<m> chunks)`, then `, <n> failed`
 * for documents the endpoint would not take, the failure's reason after a failed half, and what is pending
 * (`nothing pending`, or its documents and chunks), with the time it ended.
 */
function describeVectors(report: RecordedVectors): string {
  const { embedded, failed, pending } = report;
  const done = `embedded ${counted(embedded.documents, "document")} (${counted(embedded.chunks, "chunk")})`;
  const refused = failed === 0 ? "" : `, ${failed} failed`;
  const left =
    pending.documents === 0 && pending.chunks === 0
      ? "nothing pending"
      : `${counted(pending.documents, "document")} (${counted(pending.chunks, "chunk")}) pending`;
  const why = report.reason === undefined ? "" : `: ${displayField(oneLine(report.reason))}`;
  return `${report.state} with ${displayField(oneLine(report.model))}${why}, ${done}${refused}, ${left}, at ${iso(report.atMs)}`;
}

/** syncIndex's result as a few human-readable words. */
function describeResult(result: ServiceState["lastResult"]): string {
  if (result === null) return "none";
  if ("upToDate" in result) return "up to date";
  if ("superseded" in result) return "superseded by another sync";
  return `added ${result.added}, replaced ${result.replaced}, removed ${result.removed}, failed ${result.failed}`;
}

/** Unix milliseconds as ISO 8601 (UTC). Anything else (service.json corrupted by someone else) is printed as is. */
function iso(ms: number | undefined): string {
  return typeof ms === "number" && Number.isFinite(ms) ? new Date(ms).toISOString() : String(ms);
}

/**
 * Runs fn; a ServiceError becomes a CliError with the same code and message (runCli prints `error: <code>: …` and
 * returns 1). Other errors propagate unchanged.
 */
function asCliError<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    if (error instanceof ServiceError) throw new CliError(error.code, error.message);
    throw error;
  }
}
