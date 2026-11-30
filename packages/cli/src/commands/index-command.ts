// Commands to catch up the full-text index, query its status read-only, rebuild it, repair every derived file, and
// correct document kinds. The status query never builds an index. Repair and kind correction run through core's
// exclusive maintenance entry points, which this process may enter only while it holds no handle on the store.
import {
  type IndexSnapshot,
  type IndexStatus,
  openStore,
  pruneBlobs,
  rebuildDerived,
  reclassifyDocumentKinds,
  StoreError,
  type SyncIndexResult,
  type SyncSessionsResult,
  sessionRoots,
} from "@agent-whisker/core";
import { serviceStatus } from "@agent-whisker/service";
import {
  type Command,
  type CommandContext,
  displayField,
  EXIT,
  parseCommandArgs,
  UsageError,
  writeResult,
} from "../command.ts";
import { withStore } from "../store-access.ts";

const OPTIONS = {
  status: { type: "boolean" },
  rebuild: { type: "boolean" },
} as const;

/** The `index` entry in the command table. */
export const indexCommand: Command = {
  name: "index",
  summary: "Sync, inspect or repair the index, reclassify documents, or remove unused blobs",
  usage:
    "agent-whisker index\nagent-whisker index status|rebuild|repair|reclassify-kinds|gc\nagent-whisker index [--status|--rebuild]",
  needsStore: true,
  checksIntegrity: false,
  run(ctx) {
    const { values, positionals } = parseCommandArgs(ctx.args, OPTIONS, { min: 0, max: 1 });
    const action = positionals[0];
    if (action !== undefined && !["status", "rebuild", "repair", "reclassify-kinds", "gc"].includes(action))
      throw new UsageError("index action must be status, rebuild, repair, reclassify-kinds or gc");
    if (action === "repair" || action === "reclassify-kinds" || action === "gc") {
      if (values.status || values.rebuild) throw new UsageError(`${action} cannot be combined with status or rebuild`);
      // The maintenance operation takes the exclusive lock itself, so withStore must not take the shared lock first.
      if (action === "repair") return repair(ctx);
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
        writeResult(ctx, status, statusText(status));
        return EXIT.ok;
      }
      const result = rebuildRequested ? store.syncIndex({ rebuild: true }) : store.syncIndex();
      writeResult(ctx, result, syncText(result));
      return EXIT.ok;
    });
  },
};

/**
 * `index repair`, for derived files an error or doctor reports damaged: rebuildDerived
 * deletes derived/ under the exclusive maintenance barrier, waiting up to 30 seconds for other processes to give the
 * store up; then, on a handle opened afterwards with the host's clock, syncIndex replays the journal into a new
 * state.db and builds index.db, and syncSessions builds derived/sessions.db from truth/sessions.db, collecting the
 * session files as `sessions sync` does. Without retained sessions it syncs none, so it starts no retention.
 * Prints { index, sessions } (sessions null without retained sessions), or a line for each of the three steps.
 * Throws rebuildDerived's errors (NotAStore → 3; BarrierTimeout saying what holds the store, see underBarrier) and the
 * handle's (Busy, Corrupt of truth/, …); a failure after the deletion leaves derived/ for the next open to rebuild.
 */
function repair(ctx: CommandContext): number {
  underBarrier(ctx, () => rebuildDerived({ home: ctx.home }));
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
    writeResult(ctx, { index, sessions }, [
      "derived/ was removed and rebuilt from truth/",
      ...syncText(index),
      sessionsText(sessions),
    ]);
    return EXIT.ok;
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
