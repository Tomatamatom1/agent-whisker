// Declared apart from store.ts, which imports the module of every operation, so that core's modules form no import
// cycle.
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

/** Observer failures follow the operation's error path. */
export type StoreObservers = {
  /** platform, when given, is the store's. */
  host?: Pick<Host, "storeIO"> & Partial<Pick<Host, "platform">>;
  ingestFile?: Partial<IngestFileObserver>;
  search?: Partial<SearchObserver>;
  projection?: Partial<ProjectionObserver>;
  section?: Partial<SectionObserver>;
  index?: Partial<IndexObserver>;
};

/** Valid only during StoreHandle.run. */
export type CallContext = {
  readonly observers?: StoreObservers | undefined;
  readonly journal: DatabaseSync;
  readonly state: DatabaseSync;
  readonly paths: StorePaths;
  readonly now: () => number;
  /**
   * Opens index.db lazily, creating it when absent or empty, and reuses it until close or yield. Never call with a
   * journal or state transaction open: lock order is journal, state, then index. A failed open leaves the slot empty
   * for a retry.
   */
  readonly index: () => DatabaseSync;
  /** null without opening or creating it. */
  readonly openedIndex: () => DatabaseSync | null;
  /** As index. */
  readonly sessions: () => DatabaseSync;
  readonly openedSessions: () => DatabaseSync | null;
  /**
   * As index, but only the writers of vectors call it: a read goes through openedVectors or a peek, so that no search
   * creates the file.
   */
  readonly vectors: () => DatabaseSync;
  readonly openedVectors: () => DatabaseSync | null;
  /** Quick-check truth/sessions.db when opening it. */
  readonly check: boolean;
  readonly agents: AgentsSetting;
};
