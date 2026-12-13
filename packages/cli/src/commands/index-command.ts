// Repair and kind correction run through core's exclusive maintenance entry points, which this process may enter only
// while it holds no handle on the store. The status query never builds an index.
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

/** An optional file's damage must not hide the index's status. */
function heldVectors(store: Store): VectorStatus | { unreadable: string } {
  try {
    return store.vectorStatus();
  } catch (error) {
    if (!(error instanceof StoreError)) throw error;
    return { unreadable: errorText(error) };
  }
}

/**
 * What was embedded stays whatever happens, so the next run goes on from there. The store is opened first, so an
 * uninitialised data directory is NotAStore before anything else is looked at.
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

/** 128 and the signal's number, as a shell reports them. */
const SIGNAL_EXIT = { SIGINT: 130, SIGTERM: 143 } as const;

type Interrupt = keyof typeof SIGNAL_EXIT | null;

/**
 * One store step at a time, so no lock is held while the endpoint works. The signal handlers go once one has come, so
 * a second signal stops the process at once.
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

function syncExit(result: VectorSyncResult, interrupted: Interrupt): number {
  if (interrupted !== null) return SIGNAL_EXIT[interrupted];
  return result.state === "failed" ? EXIT.failure : EXIT.ok;
}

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
 * Kept vectors that still match the rebuilt index cost no request. Without the stage configured the command is what it
 * was before the stage, kept vectors staying as they were. When the vectors are not whole the store is usable but
 * derived/ is not back, so the exit status is the sync's own: a script that runs the repair sees that it did not
 * finish. A failure after the deletion leaves derived/ for the next open to rebuild.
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

const INCOMPLETE =
  "the vectors are incomplete: the rest of derived/ is rebuilt and search works, finding by meaning only among the documents embedded so far";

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

function sessionsText(result: SyncSessionsResult | null): string {
  if (result === null) return "no retained sessions, so there is no session index to rebuild";
  const files = `${result.files} file${result.files === 1 ? "" : "s"}`;
  return `session index rebuilt; synced ${files}: ${result.parsed} parsed, ${result.unchanged} unchanged, ${result.removed} removed`;
}

/** A BarrierTimeout gets what keeps the store open, as far as this process can tell; code and details stay. */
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

/** A different Unicode version is information only: core neither refuses nor rebuilds the index for it. */
function statusText(status: IndexStatus): string[] {
  if (!status.present) return ["no index yet: the first search or agent-whisker index builds it"];
  const revs = status.revs;
  const otherUnicode = revs.unicode !== "" && revs.unicode !== status.nodeUnicode;
  const lines = [
    `indexed documents (as of last sync): ${status.docs}`,
    `chunks: ${status.chunks}`,
    ...(status.historyFailed ? [`unreadable historical versions: ${status.historyFailed}`] : []),
    ...(status.units ? [`${status.units} harvested evidence records across document versions`] : []),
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

function snapshotText(snapshot: IndexSnapshot | null): string {
  return snapshot === null ? "none" : `seq ${snapshot.seq}`;
}
