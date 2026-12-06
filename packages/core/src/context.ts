// CallContext, what StoreHandle.run (store.ts) hands every store operation, and StoreObservers, the observers
// OpenStoreOptions gives a handle. Types only.
// Declared apart from store.ts, which imports the module of every operation, so that those modules import nothing
// that imports them back: core's modules form no import cycle.
import type { DatabaseSync } from "node:sqlite";
import type { StorePaths } from "./db.ts";
import type { Host } from "./host.ts";
import type {
  IndexObserver,
  IngestFileObserver,
  ProjectionObserver,
  SearchObserver,
  SectionObserver,
} from "./observers.ts";
import type { AgentsSetting } from "./session-files.ts";

/**
 * Per-handle observers (OpenStoreOptions.observers). Defaults do not observe or affect transaction or lock order.
 * Observer failures follow the operation's error path. Handles share observers only
 * if explicitly given the same instance.
 */
export type StoreObservers = {
  /** Inject filesystem observers through Host. Omission preserves normal I/O. platform, when given, is the store's. */
  host?: Pick<Host, "storeIO"> & Partial<Pick<Host, "platform">>;
  ingestFile?: Partial<IngestFileObserver>;
  search?: Partial<SearchObserver>;
  projection?: Partial<ProjectionObserver>;
  section?: Partial<SectionObserver>;
  index?: Partial<IndexObserver>;
};

/**
 * Resources available only during StoreHandle.run: database connections, paths, clock, lazy
 * index accessors, and optional observers for this handle. Connections are no
 * longer usable after close.
 */
export type CallContext = {
  /** Per-handle observer options, shared only if passed the same instance. */
  readonly observers?: StoreObservers | undefined;
  readonly journal: DatabaseSync;
  readonly state: DatabaseSync;
  readonly paths: StorePaths;
  readonly now: () => number;
  /**
   * Open index.db lazily, creating it if absent or empty. Apply the configured
   * quick_check and sync derived/ if a file was created. Reuse the connection until
   * close or yield. Do not call with journal or state transactions open: lock order
   * is journal, state, then index. Throw Corrupt, StorageFailed or Busy on open
   * failure and leave the slot empty for a retry.
   */
  readonly index: () => DatabaseSync;
  /** Return the handle's open index.db connection, or null without opening or creating it. */
  readonly openedIndex: () => DatabaseSync | null;
  /**
   * Lazily open or initialize sessions.db and reuse its connection until close or
   * yield. Follows the index connection's rules. Throw Corrupt, StorageFailed or Busy.
   */
  readonly sessions: () => DatabaseSync;
  /** Return the handle's open sessions.db connection, or null without opening or creating it. */
  readonly openedSessions: () => DatabaseSync | null;
  /**
   * Lazily open or initialize vectors.db and reuse its connection until close or yield, as index does. Only the
   * writers of vectors (plan and apply) call it: a read goes through openedVectors or a peek, so that no search
   * creates the file. Throw Corrupt, StorageFailed or Busy.
   */
  readonly vectors: () => DatabaseSync;
  /** Return the handle's open vectors.db connection, or null without opening or creating it. */
  readonly openedVectors: () => DatabaseSync | null;
  /** Whether to quick-check databases when opening them lazily or via read-only status paths. */
  readonly check: boolean;
  /** The agent programs session calls work with (OpenStoreOptions.agents). */
  readonly agents: AgentsSetting;
};
