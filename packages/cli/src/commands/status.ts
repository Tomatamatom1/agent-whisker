// Reports the state of the current device, project, service and index, with optional JSON output.
// Read-only; when the data directory cannot be opened it still reports the service state it can get independently.
import {
  initCreatesStore,
  openStore,
  probeStore,
  type Store,
  StoreError,
  type VectorStatus,
} from "@agent-whisker/core";
import { serviceStatus } from "@agent-whisker/service";
import {
  type Command,
  type CommandContext,
  counted,
  displayField,
  EXIT,
  parseCommandArgs,
  writeResult,
} from "../command.ts";
import { VIEW_MAX_TIER } from "../store-access.ts";
import { nameOf } from "./project.ts";

/**
 * `schema` in --json output: fixed at 1. Adding fields keeps it; it is bumped only when an existing field changes
 * meaning.
 */
const STATUS_SCHEMA = 1;

/**
 * The single line of `status --json`. Key order is output order: the object literal is built in this order and
 * JSON.stringify writes keys in insertion order.
 * - home: absolute path of the data directory (resolveHome's result, ctx.home).
 * - initialised: whether it is a data directory: probeStore's layout (home, maintenance/ and store.lock) is there and
 *   openStore does not report NotAStore. A store from before agent-whisker's first public format has the layout, but its
 *   journal.db is refused with NotAStore, so it is reported as not initialised.
 * - device: the device id, or null when unavailable.
 * - project: the working directory's project `{ id, name }`, with an empty name when it has none; null when no project
 *   is found or it is unavailable.
 * - index: `{ documents, failed, finished }`: indexStatus's docs, failedTotal (not the length of the list capped at
 *   100) and lastSyncFinished. null when the index database does not exist yet or is unavailable.
 * - vectors: what the semantic stage's vectors hold, the object `index status --json` gives (vectorStatus's, present
 *   true): model, dims, current, documents, chunks, failed. The field is absent, not null, when the store never embedded
 *   (no vectors.db, or none made yet), so the line of a store that never used the stage is what it was; it follows
 *   index when there.
 * - service: `{ running, lastRunMs, lastError }`. running can be true while lastRunMs is null: the service has just
 *   started and not finished a tick.
 * - error: the error code (StoreError's code) when the data directory exists but cannot be opened or read, else null.
 */
type StatusReport = {
  schema: number;
  home: string;
  initialised: boolean;
  device: string | null;
  project: { id: string; name: string } | null;
  index: { documents: number; failed: number; finished: boolean } | null;
  vectors?: HeldVectors;
  service: { running: boolean; lastRunMs: number | null; lastError: string | null };
  error: string | null;
};

/** vectorStatus's result when the store has embedded: its present variant, which `index status --json` gives too. */
type HeldVectors = Extract<VectorStatus, { present: true }>;

/** The `status` entry in the command table. */
export const statusCommand: Command = {
  name: "status",
  summary: "Report the state of agent-whisker on this device: data directory, project, index and service",
  usage: "agent-whisker status",
  needsStore: false,
  checksIntegrity: false,
  run(ctx) {
    parseCommandArgs(ctx.args, {}, { min: 0, max: 0 });
    const report = runStatus(ctx);
    writeResult(ctx, report, textLines(report));
    return EXIT.ok;
  },
};

/**
 * Collects the data in three steps (check the data directory, read the store, read the service state) and returns the
 * values for the output line. Uses ctx's home, cwd and host.
 * Throws non-StoreError exceptions (rare file-system or SQLite errors) unchanged; runCli turns them into exit code 1.
 * Every StoreError becomes the error field.
 * Side effects: those of openStore and resolveProject (derived databases catch up, old temporary files are cleaned
 * up) and of serviceStatus (opens the store once more). Writes no journal events and does not create run/.
 */
function runStatus(ctx: CommandContext): StatusReport {
  const home = ctx.home;
  const uninitialised: StatusReport = {
    schema: STATUS_SCHEMA,
    home,
    initialised: false,
    device: null,
    project: null,
    index: null,
    service: { running: false, lastRunMs: null, lastError: null },
    error: null,
  };
  // Step 1: is home a data directory, by probeStore's rule?
  let error: string | null = null;
  try {
    probeStore({ home });
  } catch (caught) {
    if (!(caught instanceof StoreError)) throw caught;
    if (caught.code === "NotAStore") return uninitialised;
    error = caught.code;
  }
  // Step 2 runs only when step 1 reported no error. The three values count only together: if any of them raises a
  // StoreError, all three are null. NotAStore here (a missing truth/ file, or a journal.db from before format 2) means
  // the directory is not a store this version can open: not initialised, as in step 1.
  let read: StoreReading = { device: null, project: null, index: null };
  if (error === null) {
    try {
      read = readStore(home, ctx.cwd);
    } catch (caught) {
      if (!(caught instanceof StoreError)) throw caught;
      if (caught.code === "NotAStore") return uninitialised;
      error = caught.code;
    }
  }
  // Step 3: the service state.
  return {
    schema: STATUS_SCHEMA,
    home,
    initialised: true,
    device: read.device,
    project: read.project,
    index: read.index,
    ...(read.vectors === undefined ? {} : { vectors: read.vectors }),
    service: serviceOf(ctx),
    error,
  };
}

/** What step 2 reads: the three values that count only together, and the vectors when the store has embedded. */
type StoreReading = Pick<StatusReport, "device" | "project" | "index" | "vectors">;

/**
 * Step 2: opens the store once (no quick_check, no yield timer), reads the device id, the working directory's project,
 * the index status and the vectors' status, and closes it.
 * Throws the errors of openStore, identity, resolveProject and indexStatus (the caller turns StoreErrors into the error
 * field); a vectors.db that cannot be read only leaves the vectors out (heldVectors).
 */
function readStore(home: string, cwd: string): StoreReading {
  const store = openStore({ home, check: false, yieldCheck: false });
  try {
    const device = store.identity().deviceId;
    const found = store.resolveProject({ cwd, maxTier: VIEW_MAX_TIER });
    const project = found === null ? null : { id: found.projectId, name: nameOf(store, found.projectId) };
    const status = store.indexStatus();
    const index = status.present
      ? { documents: status.docs, failed: status.failedTotal, finished: lastSyncFinished(status) }
      : null;
    const vectors = heldVectors(store);
    return { device, project, index, ...(vectors === undefined ? {} : { vectors }) };
  } finally {
    store.close();
  }
}

/**
 * store.vectorStatus() when the store has embedded; undefined when it never did, and when vectors.db cannot be read: an
 * optional file's damage must not blank the device, project and index (doctor's embed row says what is wrong with it).
 * Throws what is not a StoreError.
 */
function heldVectors(store: Store): HeldVectors | undefined {
  try {
    const vectors = store.vectorStatus();
    return vectors.present && vectors.model !== "" ? vectors : undefined;
  } catch (error) {
    if (error instanceof StoreError) return undefined;
    throw error;
  }
}

/**
 * Step 3: `running` from serviceStatus(host) plus two fields from the state file it read (type-checked here, since
 * the service does not validate its state file's fields).
 * Throws serviceStatus's errors (non-StoreError failures such as an unreadable state file or a lock file that is not
 * SQLite).
 */
function serviceOf(ctx: CommandContext): StatusReport["service"] {
  const service = serviceStatus(ctx.host);
  const state = service.state as { lastRunMs?: unknown; lastError?: unknown } | null;
  const lastRunMs = typeof state?.lastRunMs === "number" && Number.isFinite(state.lastRunMs) ? state.lastRunMs : null;
  const code = (state?.lastError as { code?: unknown } | null | undefined)?.code;
  return { running: service.running, lastRunMs, lastError: typeof code === "string" ? code : null };
}

/**
 * Whether the most recently started sync has finished: high and done are both non-null and equal. doctor's
 * data-directory check calls this, so both use the same rule.
 * Takes a store.indexStatus() result whose `present` is true. Pure.
 */
export function lastSyncFinished(status: Extract<ReturnType<Store["indexStatus"]>, { present: true }>): boolean {
  const { high, done } = status;
  return high !== null && done !== null && high.seq === done.seq;
}

/** Text output. Control characters in human-facing fields (paths, project names) become `?`. */
function textLines(report: StatusReport): string[] {
  const row = (label: string, value: string) => `${label.padEnd(13)}${value}`;
  const lines = [row("home", displayField(report.home)), row("initialised", report.initialised ? "yes" : "no")];
  if (!report.initialised) {
    if (initCreatesStore(report.home)) lines.push("run: agent-whisker init");
    return lines;
  }
  const { project, index, service } = report;
  const projectText =
    project === null ? "none" : project.name === "" ? project.id : `${displayField(project.name)} (${project.id})`;
  const indexText =
    index === null
      ? "none"
      : `${index.documents} indexed documents, ${index.failed} failed, last sync ${index.finished ? "finished" : "not finished"}`;
  const lastRun = service.lastRunMs === null ? "none" : isoOf(service.lastRunMs);
  lines.push(
    row("device", report.device ?? "none"),
    row("project", projectText),
    row("index", indexText),
    ...(report.vectors === undefined ? [] : [row("vectors", vectorsLine(report.vectors, index))]),
    row(
      "service",
      `${service.running ? "running" : "not running"}, last run ${lastRun}, last error ${service.lastError ?? "none"}`,
    ),
  );
  if (report.error !== null) lines.push(row("error", report.error));
  return lines;
}

/**
 * The vectors row's value: the model, then the documents embedded of the documents indexed (the embedded count alone
 * when the index is not there), the failed ones when there are any, and a note when the code's revisions are not those
 * that made them, which search ignores. Control characters in the model become `?`.
 */
function vectorsLine(vectors: HeldVectors, index: StatusReport["index"]): string {
  const embedded =
    index === null
      ? `${counted(vectors.documents, "document")} embedded`
      : `${vectors.documents} of ${counted(index.documents, "document")} embedded`;
  return [
    displayField(vectors.model),
    embedded,
    ...(vectors.failed > 0 ? [`${vectors.failed} failed`] : []),
    ...(vectors.current ? [] : ["made by other revisions, so search ignores them"]),
  ].join(", ");
}

/**
 * A Unix millisecond time in ISO form. Outside Date's range (an odd number in the state file) it prints the number,
 * so toISOString cannot throw RangeError.
 */
function isoOf(ms: number): string {
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? String(ms) : date.toISOString();
}
