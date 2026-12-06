// Reports the state of the current device, project, service and index, with optional JSON output.
// Read-only; when the data directory cannot be opened it still reports the service state it can get independently.
import {
  DEFAULT_PASSAGE_TEMPLATE,
  type EmbedSettings,
  embedSettings,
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
 *   true): model, passage, dims, current, documents, chunks, failed. The field is absent, not null, when the store
 *   never embedded (no vectors.db, or one no plan has touched), so the line of a store that never used the stage is
 *   what it was.
 *   It comes right after index.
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
    const { report, pending } = runStatus(ctx);
    writeResult(ctx, report, textLines(report, pending));
    return EXIT.ok;
  },
};

/**
 * Collects the data in three steps (check the data directory, read the store, read the service state) and returns the
 * values for the output line, and with them what the vectors still lack (pending, which only the text shows: the
 * documents the stage would embed that vectors.db does not hold, when the stage is configured and the store has
 * embedded; null otherwise). Uses ctx's home, cwd and host.
 * Throws non-StoreError exceptions (rare file-system or SQLite errors) unchanged; runCli turns them into exit code 1.
 * Every StoreError becomes the error field.
 * Side effects: those of openStore and resolveProject (derived databases catch up, old temporary files are cleaned
 * up) and of serviceStatus (opens the store once more). Writes no journal events and does not create run/.
 */
function runStatus(ctx: CommandContext): { report: StatusReport; pending: Pending | null } {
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
    if (caught.code === "NotAStore") return { report: uninitialised, pending: null };
    error = caught.code;
  }
  // Step 2 runs only when step 1 reported no error. The three values count only together: if any of them raises a
  // StoreError, all three are null. NotAStore here (a missing truth/ file, or a journal.db from before format 2) means
  // the directory is not a store this version can open: not initialised, as in step 1.
  let read: StoreReading = { device: null, project: null, index: null };
  if (error === null) {
    try {
      read = readStore(home, ctx.cwd, embedSettings(ctx.host.env));
    } catch (caught) {
      if (!(caught instanceof StoreError)) throw caught;
      if (caught.code === "NotAStore") return { report: uninitialised, pending: null };
      error = caught.code;
    }
  }
  // Step 3: the service state.
  const report: StatusReport = {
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
  return { report, pending: read.pending ?? null };
}

/** Documents and chunks. */
type Pending = { documents: number; chunks: number };

/**
 * What step 2 reads: the three values that count only together, the vectors when the store has embedded, and what
 * they still lack (not part of the report).
 */
type StoreReading = Pick<StatusReport, "device" | "project" | "index" | "vectors"> & { pending?: Pending };

/**
 * Step 2: opens the store once (no quick_check, no yield timer), reads the device id, the working directory's project,
 * the index status, the vectors' status and, for a configured stage whose store has embedded, how many documents it
 * still has to embed (heldPending), and closes it.
 * Throws the errors of openStore, identity, resolveProject and indexStatus (the caller turns StoreErrors into the error
 * field); a vectors.db that cannot be read only leaves the vectors out (heldVectors).
 */
function readStore(home: string, cwd: string, settings: EmbedSettings): StoreReading {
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
    const pending = vectors === undefined ? undefined : heldPending(store, settings);
    return {
      device,
      project,
      index,
      ...(vectors === undefined ? {} : { vectors }),
      ...(pending === undefined ? {} : { pending }),
    };
  } finally {
    store.close();
  }
}

/**
 * store.vectorStatus() when the store has vectors; undefined when it has none, and when vectors.db cannot be read: an
 * optional file's damage must not blank the device, project and index (doctor's embed row says what is wrong with it).
 * Throws what is not a StoreError.
 */
function heldVectors(store: Store): HeldVectors | undefined {
  try {
    const vectors = store.vectorStatus();
    return vectors.present ? vectors : undefined;
  } catch (error) {
    if (error instanceof StoreError) return undefined;
    throw error;
  }
}

/**
 * What the stage, as the environment sets it, still has to embed (store.vectorPending); undefined when the stage is not
 * configured here or the count cannot be read: like the vectors, it must not blank the device, project and index.
 * Throws what is not a StoreError.
 */
function heldPending(store: Store, settings: EmbedSettings): Pending | undefined {
  if (settings.state !== "on") return undefined;
  try {
    return store.vectorPending({ model: settings.model, passage: settings.passageTemplate, maxTier: settings.maxTier });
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
function textLines(report: StatusReport, pending: Pending | null): string[] {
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
    ...(report.vectors === undefined ? [] : [row("vectors", vectorsLine(report.vectors, pending))]),
    row(
      "service",
      `${service.running ? "running" : "not running"}, last run ${lastRun}, last error ${service.lastError ?? "none"}`,
    ),
  );
  if (report.error !== null) lines.push(row("error", report.error));
  return lines;
}

/**
 * The vectors row's value: the model, then the documents embedded, the documents still to embed when the stage is
 * configured here and any are (exactly the documents it would send that vectors.db lacks, so documents of a tier it
 * never embeds are not among them), those embedded from shortened text and the failed ones when there are any, the
 * passage template when it is not the default
 * one, and a note when the code's revisions are not those that made them, which search ignores. Control characters in
 * the model and the template become `?`.
 */
function vectorsLine(vectors: HeldVectors, pending: Pending | null): string {
  return [
    displayField(vectors.model),
    `${counted(vectors.documents, "document")} embedded`,
    ...(pending !== null && pending.documents > 0 ? [`${pending.documents} to embed`] : []),
    ...(vectors.shortened > 0 ? [`${vectors.shortened} shortened`] : []),
    ...(vectors.failed > 0 ? [`${vectors.failed} failed`] : []),
    ...(vectors.passage === DEFAULT_PASSAGE_TEMPLATE
      ? []
      : [`passage template ${JSON.stringify(displayField(vectors.passage))}`]),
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
