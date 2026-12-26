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
 * Key order is output order.
 * - initialised: a store from before agent-whisker's first public format has the layout, but its journal.db is refused
 *   with NotAStore, so it is reported as not initialised.
 * - index.failed is failedTotal, not the length of the list capped at 100.
 * - vectors is absent, not null, when the store never embedded, so the line of a store that never used the stage is
 *   what it was.
 * - service.running can be true while lastRunMs is null: the service has just started and not finished a tick.
 */
type StatusReport = {
  home: string;
  initialised: boolean;
  device: string | null;
  project: { id: string; name: string } | null;
  index: { documents: number; failed: number; finished: boolean } | null;
  vectors?: HeldVectors;
  service: { running: boolean; lastRunMs: number | null; lastError: string | null };
  error: string | null;
};

type HeldVectors = Extract<VectorStatus, { present: true }>;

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

/** Every StoreError becomes the error field. Writes no journal events and does not create run/. */
function runStatus(ctx: CommandContext): { report: StatusReport; pending: Pending | null } {
  const home = ctx.home;
  const uninitialised: StatusReport = {
    home,
    initialised: false,
    device: null,
    project: null,
    index: null,
    service: { running: false, lastRunMs: null, lastError: null },
    error: null,
  };
  let error: string | null = null;
  try {
    probeStore({ home });
  } catch (caught) {
    if (!(caught instanceof StoreError)) throw caught;
    if (caught.code === "NotAStore") return { report: uninitialised, pending: null };
    error = caught.code;
  }
  // The three values count only together: if any of them raises a StoreError, all three are null. NotAStore here (a
  // missing truth/ file, or a journal.db from before format 2) means not initialised, as in step 1.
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
  const report: StatusReport = {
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

type Pending = { documents: number; chunks: number };

type StoreReading = Pick<StatusReport, "device" | "project" | "index" | "vectors"> & { pending?: Pending };

/** A vectors.db that cannot be read only leaves the vectors out. */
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
 * An optional file's damage must not blank the device, project and index; doctor's embed row says what is wrong with
 * it.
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

/** Like the vectors, an unreadable count must not blank the device, project and index. */
function heldPending(store: Store, settings: EmbedSettings): Pending | undefined {
  if (settings.state !== "on") return undefined;
  try {
    return store.vectorPending({ model: settings.model, passage: settings.passageTemplate, maxTier: settings.maxTier });
  } catch (error) {
    if (error instanceof StoreError) return undefined;
    throw error;
  }
}

/** Fields are type-checked here, since the service does not validate its state file. */
function serviceOf(ctx: CommandContext): StatusReport["service"] {
  const service = serviceStatus(ctx.host);
  const state = service.state as { lastRunMs?: unknown; lastError?: unknown } | null;
  const lastRunMs = typeof state?.lastRunMs === "number" && Number.isFinite(state.lastRunMs) ? state.lastRunMs : null;
  const code = (state?.lastError as { code?: unknown } | null | undefined)?.code;
  return { running: service.running, lastRunMs, lastError: typeof code === "string" ? code : null };
}

/** doctor's data-directory check calls this, so both use the same rule. */
export function lastSyncFinished(status: Extract<ReturnType<Store["indexStatus"]>, { present: true }>): boolean {
  const { high, done } = status;
  return high !== null && done !== null && high.seq === done.seq;
}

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
 * The documents still to embed are exactly those it would send that vectors.db lacks, so documents of a tier it never
 * embeds are not among them. search ignores vectors made by other code revisions, so those get a note.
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

/** An odd number in the state file prints as is, so toISOString cannot throw RangeError. */
function isoOf(ms: number): string {
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? String(ms) : date.toISOString();
}
