// Commands to catch up the full-text index, query its status read-only, rebuild it, repair every derived file (the
// document vectors of the semantic stage kept when healthy, or made again when it is configured), make those vectors,
// and correct document kinds. The status query never builds an index. Repair and kind correction run through core's
// exclusive maintenance entry points, which this process may enter only while it holds no handle on the store.
import {
  DEFAULT_PASSAGE_TEMPLATE,
  EMBED_ENV,
  type EmbedOn,
  embedSettings,
  type IndexSnapshot,
  type IndexStatus,
  openStore,
  pruneBlobs,
  rebuildDerived,
  reclassifyDocumentKinds,
  type Store,
  StoreError,
  type SyncIndexResult,
  type SyncSessionsResult,
  sessionRoots,
  syncVectors,
  type VectorStatus,
  type VectorSyncResult,
} from "@agent-whisker/core";
import { serviceStatus } from "@agent-whisker/service";
import {
  type Command,
  type CommandContext,
  counted,
  displayField,
  EXIT,
  errorText,
  parseCommandArgs,
  UsageError,
  writeResult,
} from "../command.ts";
import { withStore } from "../store-access.ts";

const OPTIONS = {
  status: { type: "boolean" },
  rebuild: { type: "boolean" },
  retry: { type: "boolean" },
  vectors: { type: "boolean" },
} as const;

/** The `index` entry in the command table. */
export const indexCommand: Command = {
  name: "index",
  summary: "Sync, inspect or repair the index, make document vectors, reclassify documents, or remove unused blobs",
  usage:
    "agent-whisker index\nagent-whisker index status|rebuild|reclassify-kinds|gc\nagent-whisker index repair [--vectors]\nagent-whisker index embed [--retry]\nagent-whisker index [--status|--rebuild]",
  needsStore: true,
  checksIntegrity: false,
  run(ctx) {
    const { values, positionals } = parseCommandArgs(ctx.args, OPTIONS, { min: 0, max: 1 });
    const action = positionals[0];
    if (action !== undefined && !["status", "rebuild", "repair", "reclassify-kinds", "gc", "embed"].includes(action))
      throw new UsageError("index action must be status, rebuild, repair, reclassify-kinds, gc or embed");
    if (values.retry && action !== "embed") throw new UsageError("--retry goes only with index embed");
    if (values.vectors && action !== "repair") throw new UsageError("--vectors goes only with index repair");
    if (action === "embed") {
      if (values.status || values.rebuild) throw new UsageError("embed cannot be combined with status or rebuild");
      return embed(ctx, values.retry === true);
    }
    if (action === "repair" || action === "reclassify-kinds" || action === "gc") {
      if (values.status || values.rebuild) throw new UsageError(`${action} cannot be combined with status or rebuild`);
      // The maintenance operation takes the exclusive lock itself, so withStore must not take the shared lock first.
      if (action === "repair") return repair(ctx, values.vectors === true);
      if (action === "gc") {
        const result = underBarrier(ctx, () => pruneBlobs({ home: ctx.home }));
        writeResult(ctx, result, [
          `blobs: ${result.checked} checked, ${result.removed} removed, ${result.reclaimedBytes} bytes reclaimed`,
        ]);
        return EXIT.ok;
      }
      const result = underBarrier(ctx, () => reclassifyDocumentKinds({ home: ctx.home }));
      writeResult(ctx, result, [`document kinds: ${result.checked} checked, ${result.changed} changed`]);
      return EXIT.ok;
    }
    const statusRequested = values.status === true || action === "status";
    const rebuildRequested = values.rebuild === true || action === "rebuild";
    if (statusRequested && rebuildRequested) {
      throw new UsageError("--status and --rebuild cannot be used together");
    }
    return withStore(ctx, (store) => {
      if (statusRequested) {
        const status = store.indexStatus();
        const vectors = heldVectors(store);
        const present = "present" in vectors && vectors.present;
        writeResult(ctx, present ? { ...status, vectors } : status, [
          ...statusText(status),
          ...("unreadable" in vectors ? [`vectors: ${vectors.unreadable}`] : vectorsText(vectors)),
        ]);
        return EXIT.ok;
      }
      const result = rebuildRequested ? store.syncIndex({ rebuild: true }) : store.syncIndex();
      writeResult(ctx, result, syncText(result));
      return EXIT.ok;
    });
  },
};

/**
 * store.vectorStatus() for `index status`, or the error that keeps vectors.db from being read (newer than this code,
 * damaged) as text: an optional file's damage must not hide the index's status. Throws what is not a StoreError.
 */
function heldVectors(store: Store): VectorStatus | { unreadable: string } {
  try {
    return store.vectorStatus();
  } catch (error) {
    if (!(error instanceof StoreError)) throw error;
    return { unreadable: errorText(error) };
  }
}

/**
 * `index embed`: catch the index up, then make the vectors of what it holds that the stage lacks, to completion
 * (syncWithProgress); with retry, the documents recorded as failed and those embedded from shortened text are made
 * again first. Prints the result (the sync's own object with --json) and exits 0 when done. Not configured and refused
 * are usage errors with the reason; failed (the endpoint failed three times in a row) prints what was embedded and what
 * is pending and exits 1; an interrupt (SIGINT or SIGTERM) ends it between two documents, prints the same and exits 130
 * or 143. What was embedded stays whatever happens, so the next run goes on from there. The store is opened first, so
 * an uninitialised data directory is NotAStore before anything else is looked at.
 */
async function embed(ctx: CommandContext, retry: boolean): Promise<number> {
  const settings = embedSettings(ctx.host.env);
  withStore(ctx, (store) => {
    if (settings.state === "on") store.syncIndex();
  });
  if (settings.state === "not-configured") {
    throw new UsageError(`embedding is not configured: set ${EMBED_ENV.url} and ${EMBED_ENV.model}`);
  }
  if (settings.state === "refused") throw new UsageError(settings.reason);
  const { result, interrupted } = await syncWithProgress(ctx, settings, retry);
  writeResult(ctx, result, embedText(result, interrupted));
  return syncExit(result, interrupted);
}

/** Exit codes after the signals that end a sync: 128 and the signal's number, as a shell reports them. */
const SIGNAL_EXIT = { SIGINT: 130, SIGTERM: 143 } as const;

/** The signal that ended a sync early, or null when none did. */
type Interrupt = keyof typeof SIGNAL_EXIT | null;

/**
 * syncVectors to the end for settings that are on, one store step at a time (withStore), so no lock is held while the
 * endpoint works, passing retry on. Progress goes to stderr when the terminal is interactive. A SIGINT or SIGTERM
 * aborts the sync, which ends it between two documents with what it embedded kept (state paused); the handlers go once
 * one has come, so a second signal stops the process at once. interrupted names that signal. Throws what a store step
 * throws.
 */
async function syncWithProgress(
  ctx: CommandContext,
  settings: EmbedOn,
  retry: boolean,
): Promise<{ result: VectorSyncResult; interrupted: Interrupt }> {
  const progress = ctx.host.tty?.isTTY() === true;
  const controller = new AbortController();
  let interrupted: Interrupt = null;
  const handlers: (() => void)[] = [];
  const release = (): void => {
    for (const remove of handlers.splice(0)) remove();
  };
  for (const signal of Object.keys(SIGNAL_EXIT) as (keyof typeof SIGNAL_EXIT)[]) {
    const remove = ctx.host.tty?.onSignal(signal, () => {
      interrupted ??= signal;
      controller.abort();
      release();
    });
    if (remove !== undefined) handlers.push(remove);
  }
  try {
    const result = await syncVectors(ctx.host, settings, (step) => withStore(ctx, step), {
      retry,
      signal: controller.signal,
      onProgress: progress
        ? (pending) =>
            ctx.host.err(
              `\rembedding: ${counted(pending.documents, "document")} left (${pending.chunks} chunks)\u001b[K`,
            )
        : () => {},
    });
    return { result, interrupted: result.state === "paused" ? interrupted : null };
  } finally {
    release();
    if (progress) ctx.host.err("\r\u001b[K");
  }
}

/** The exit status of a vector sync that ran: 0 when done, 1 when the endpoint failed, a signal's when it stopped it. */
function syncExit(result: VectorSyncResult, interrupted: Interrupt): number {
  if (interrupted !== null) return SIGNAL_EXIT[interrupted];
  return result.state === "failed" ? EXIT.failure : EXIT.ok;
}

/**
 * The lines of a finished or stopped sync: what was embedded (and how much of it from shortened text, with the fix) and
 * failed (with the command that tries again), how long it took, why it stopped when it did not finish, and what is
 * left.
 */
function embedText(result: VectorSyncResult, interrupted: Interrupt): string[] {
  const seconds = (result.ms / 1000).toFixed(1);
  const lines = [
    `embedded ${counted(result.embedded.documents, "document")} (${counted(result.embedded.chunks, "chunk")}) with ${displayField(result.model)} in ${seconds} s`,
  ];
  if (result.shortened > 0) {
    lines.push(
      `${counted(result.shortened, "document")} embedded from shortened text, as the endpoint would not take a whole chunk: give it a larger batch and context, then run agent-whisker index embed --retry`,
    );
  }
  if (result.failed > 0) {
    lines.push(
      `${counted(result.failed, "document")} could not be embedded (recorded as failed; agent-whisker index embed --retry tries again)`,
    );
  }
  if (interrupted !== null) lines.push(`stopped by ${interrupted} before the end`);
  if (result.state === "failed") lines.push(`the embedding endpoint failed: ${displayField(result.reason ?? "")}`);
  lines.push(
    result.pending.documents === 0
      ? "nothing is pending"
      : `pending: ${counted(result.pending.documents, "document")} (${counted(result.pending.chunks, "chunk")}); run agent-whisker index embed again to go on`,
  );
  return lines;
}

/**
 * The vectors lines of --status: none when no vectors exist; else the model, its length, the counts (those embedded
 * from shortened text only when there are any), the passage template when it is not the default one, and a note when
 * stale.
 */
function vectorsText(vectors: VectorStatus): string[] {
  if (!vectors.present) return [];
  const template =
    vectors.passage === DEFAULT_PASSAGE_TEMPLATE
      ? ""
      : `, passage template ${JSON.stringify(displayField(vectors.passage))}`;
  const shortened = vectors.shortened > 0 ? `, ${vectors.shortened} shortened` : "";
  return [
    `vectors: ${displayField(vectors.model)}, ${counted(vectors.dims, "dimension")}, ${counted(vectors.documents, "document")} (${counted(vectors.chunks, "chunk")})${shortened}, ${vectors.failed} failed${template}`,
    ...(vectors.current
      ? []
      : ["vectors: made by other revisions of the code; agent-whisker index embed makes them again"]),
  ];
}

/**
 * `index repair`, for derived files an error or doctor reports damaged: rebuildDerived deletes derived/ under the
 * exclusive maintenance barrier, waiting up to 30 seconds for other processes to give the store up, and keeps the
 * document vectors when core finds them healthy, unless dropVectors (--vectors) lets them go too; then, on a handle
 * opened afterwards with the host's clock (rebuildLexical), syncIndex replays the journal into a new state.db and
 * builds index.db, and syncSessions builds derived/sessions.db from truth/sessions.db, collecting the session files as
 * `sessions sync` does. Without retained sessions it syncs none, so it starts no retention. Then, when the semantic
 * stage is configured, the vectors are brought up to the rebuilt index (syncWithProgress, as `index embed` does, with
 * no handle open while the endpoint works): kept vectors that still match it cost no request, and only what is missing
 * is embedded, everything when they went with derived/.
 * Prints { index, sessions } (sessions null without retained sessions), or a line for each of the three steps. With the
 * stage on, the lines of the lexical part come at once, before the vectors start, then the sync's lines, and --json
 * adds the sync's own object as vectors; refused, { state: "refused", reason } and one line saying the vectors were not
 * rebuilt; not configured, nothing more, so the command is what it was before the stage, kept vectors staying as they
 * were.
 * The exit status is 0 when the lexical part succeeded and the vectors are whole (a document the endpoint refused for
 * good is recorded as failed, as `index embed` does), or the stage is off or refused. When the vectors are not whole
 * the store is usable but derived/ is not back, so the status is the sync's own (1 when the endpoint failed, 130 or 143
 * after SIGINT or SIGTERM) and the output says so plainly (INCOMPLETE); a script that runs the repair sees that it did
 * not finish, and what was embedded stays for `index embed`. Throws rebuildDerived's errors (NotAStore → 3;
 * BarrierTimeout saying what holds the store, see underBarrier) and the handle's (Busy, Corrupt of truth/, …); a
 * failure after the deletion leaves derived/ for the next open to rebuild.
 */
async function repair(ctx: CommandContext, dropVectors: boolean): Promise<number> {
  underBarrier(ctx, () => rebuildDerived({ home: ctx.home, dropVectors }));
  const rebuilt = rebuildLexical(ctx);
  const lexical = [
    "derived/ was removed and rebuilt from truth/",
    ...syncText(rebuilt.index),
    sessionsText(rebuilt.sessions),
  ];
  const settings = embedSettings(ctx.host.env);
  if (settings.state === "not-configured") {
    writeResult(ctx, rebuilt, lexical);
    return EXIT.ok;
  }
  if (settings.state === "refused") {
    writeResult(ctx, { ...rebuilt, vectors: settings }, [
      ...lexical,
      `the vectors were not rebuilt: ${settings.reason}`,
    ]);
    return EXIT.ok;
  }
  const early = !ctx.json;
  if (early) writeResult(ctx, null, lexical);
  const { result, interrupted } = await syncWithProgress(ctx, settings, false);
  const tail = [...embedText(result, interrupted), ...(result.state === "done" ? [] : [INCOMPLETE])];
  writeResult(ctx, { ...rebuilt, vectors: result }, early ? tail : [...lexical, ...tail]);
  return syncExit(result, interrupted);
}

/** What `index repair` says after a sync that did not finish: the rest of derived/ is whole, the vectors are not. */
const INCOMPLETE =
  "the vectors are incomplete: the rest of derived/ is rebuilt and search works, finding by meaning only among the documents embedded so far";

/**
 * The lexical part of `index repair`, on a handle opened after rebuildDerived and closed before the vectors start:
 * syncIndex, and syncSessions when the store has retained sessions.
 */
function rebuildLexical(ctx: CommandContext): { index: SyncIndexResult; sessions: SyncSessionsResult | null } {
  const store = openStore({
    observers: ctx.observers,
    home: ctx.home,
    check: ctx.checksIntegrity,
    yieldCheck: false,
    now: () => ctx.host.now(),
    agents: ctx.agents,
  });
  try {
    const index = store.syncIndex();
    const sessions = store.sessionStatus().present
      ? store.syncSessions(sessionRoots(ctx.host.env, ctx.host.homeDir))
      : null;
    return { index, sessions };
  } finally {
    store.close();
  }
}

/** The session line of `index repair`: the sync totals, or that there was nothing to index. */
function sessionsText(result: SyncSessionsResult | null): string {
  if (result === null) return "no retained sessions, so there is no session index to rebuild";
  const files = `${result.files} file${result.files === 1 ? "" : "s"}`;
  return `session index rebuilt; synced ${files}: ${result.parsed} parsed, ${result.unchanged} unchanged, ${result.removed} removed`;
}

/**
 * Runs a maintenance operation (rebuildDerived, reclassifyDocumentKinds) and returns its result. Its BarrierTimeout,
 * thrown when another process kept the store open for the whole 30-second wait, gets what keeps a store open, as far
 * as this process can tell: the background service when its lock says it is running (serviceStatus; when that cannot
 * be told, the service is left out), then the holders no lock shows. Code and details stay; other errors propagate
 * unchanged.
 */
function underBarrier<T>(ctx: CommandContext, operation: () => T): T {
  try {
    return operation();
  } catch (error) {
    if (!(error instanceof StoreError) || error.code !== "BarrierTimeout") throw error;
    let service = "";
    try {
      const found = serviceStatus(ctx.host);
      if (found.running) {
        const pid = found.state === null ? "" : ` (pid ${found.state.pid})`;
        service = `the background service is running${pid} and holds the store during each round; `;
      }
    } catch {
      // Deliberately ignored: the text then names only the holders no lock shows.
    }
    const others =
      "an MCP server holds it while it answers a call, and another agent-whisker command (ingest, sessions sync, index) while it runs: let them finish or stop them, then run this again";
    throw new StoreError("BarrierTimeout", `${error.message}; ${service}${others}`, {
      cause: error,
      ...(error.details === undefined ? {} : { details: error.details }),
    });
  }
}

/** Text output of catch-up and rebuild. */
function syncText(result: SyncIndexResult): string[] {
  if ("upToDate" in result) return ["the index is up to date"];
  if ("superseded" in result) {
    return ["another process is syncing or rebuilding the index; this run stopped and left the rest to it"];
  }
  const lines = [
    `index synced: ${result.added} added, ${result.replaced} replaced, ${result.removed} removed, ${result.failed} failed`,
  ];
  if (result.failed > 0) lines.push("run agent-whisker index --status to see which documents failed");
  return lines;
}

/**
 * Text output of --status. A line after the revisions says when the index was built on another Unicode version than
 * this Node's: information only, since core neither refuses nor rebuilds the index for it.
 */
function statusText(status: IndexStatus): string[] {
  if (!status.present) return ["no index yet: the first search or agent-whisker index builds it"];
  const revs = status.revs;
  const otherUnicode = revs.unicode !== "" && revs.unicode !== status.nodeUnicode;
  const lines = [
    `indexed documents (as of last sync): ${status.docs}`,
    `chunks: ${status.chunks}`,
    `build: ${status.buildId === "" ? "(none)" : displayField(status.buildId)}`,
    `done: ${snapshotText(status.done)}`,
    `high: ${snapshotText(status.high)}`,
    `revisions: tokenizer ${displayField(revs.tokenizerRev)}, chunker ${displayField(revs.chunkerRev)}, ` +
      `unicode ${displayField(revs.unicode)}, reducers ${displayField(revs.reducers)}, view ${displayField(revs.viewRev)}`,
    ...(otherUnicode
      ? [
          `unicode: built on ${displayField(revs.unicode)}, this Node has ${displayField(status.nodeUnicode)} ` +
            "(characters new in the later version may be tokenized differently)",
        ]
      : []),
    `failed: ${status.failedTotal}`,
    ...status.failed.map((f) => `  ${displayField(f.scope)}  ${displayField(f.docId)}  ${displayField(f.note)}`),
  ];
  const more = status.failedTotal - status.failed.length;
  if (more > 0) lines.push(`  … and ${more} more`);
  return lines;
}

/** Describes a snapshot { seq }; null (stored as -1, none yet) reads as `none`. */
function snapshotText(snapshot: IndexSnapshot | null): string {
  return snapshot === null ? "none" : `seq ${snapshot.seq}`;
}
