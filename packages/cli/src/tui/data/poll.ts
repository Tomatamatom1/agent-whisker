// The refresh probe: a stamp of what the store's writers and taskstate last touched, computed without opening a
// database or taking a lock (core's storeStamp lstats five files; taskstate's state.jsonl is statted). The interface
// compares stamps every POLL_ACTIVE_MS while keys arrive and every POLL_IDLE_MS after IDLE_AFTER_MS without one, and
// reads the current page again only when the stamp changed.
import { statSync } from "node:fs";
import { storeStamp } from "@agent-whisker/core";

export const POLL_ACTIVE_MS = 2_000;
export const POLL_IDLE_MS = 10_000;
export const IDLE_AFTER_MS = 5 * 60_000;

/** The stamp of the store at home and taskstate's state file (null when its place is not known yet). */
export function probeStamp(home: string, taskstateState: string | null): { store: string; tasks: string } {
  let tasks = "-";
  if (taskstateState !== null) {
    try {
      const stat = statSync(taskstateState);
      tasks = `${stat.size}:${stat.mtimeMs}`;
    } catch {
      tasks = "-";
    }
  }
  return { store: storeStamp(home), tasks };
}
