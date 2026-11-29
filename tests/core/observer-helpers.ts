// Per-test observers are injected explicitly at openStore; package module state is unchanged.

import type { TestContext } from "node:test";
import type { StoreObservers } from "../../packages/core/src/context.ts";
import type {
  BlobObserver,
  IndexObserver,
  IngestFileObserver,
  ProjectionObserver,
  SearchObserver,
  SectionObserver,
  SessionObserver,
  StateOpenObserver,
} from "../../packages/core/src/observers.ts";

type Observers = {
  host: {
    storeIO: {
      blobs: BlobObserver;
      stateOpen: StateOpenObserver;
      sessions: SessionObserver;
      onBlobRead: (hash: string) => void;
    };
  };
  ingestFile: IngestFileObserver;
  search: SearchObserver;
  projection: ProjectionObserver;
  section: SectionObserver;
  index: IndexObserver;
};
const byTest = new WeakMap<TestContext, Observers>();
/** Returns this test's injected options, shareable by child handles without affecting other tests. */
export function observersFor(t: TestContext): Observers & StoreObservers {
  let options = byTest.get(t);
  if (!options) {
    options = createObservers();
    byTest.set(t, options);
  }
  return options;
}

/** Creates isolated observers for explicit injection into a child process or individual handle. */
export function createObservers(): Observers {
  return {
    host: {
      storeIO: {
        blobs: { beforeRename: () => {} },
        stateOpen: { betweenSnapshotReads: () => {}, afterIdentityRead: () => {} },
        sessions: { beforeFile: () => {} },
        onBlobRead: () => {},
      },
    },
    ingestFile: {
      afterBlobsStored: () => {},
      beforeCommit: () => {},
    },
    search: {
      afterSync: () => {},
      afterIndexRead: () => {},
      afterStateRead: () => {},
    },
    projection: {
      afterSnapshot: () => {},
      onProjected: () => {},
    },
    section: {
      afterStateRead: () => {},
    },
    index: {
      revs: (revs) => revs,
      afterStateRead: () => {},
      afterRegister: () => {},
      afterDocument: () => {},
      beforeFinish: () => {},
    },
  };
}
