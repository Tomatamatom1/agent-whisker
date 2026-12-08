// Computed without opening a database or taking a lock (core's storeStamp lstats five files), so the interface can
// poll it often and read the current page again only when the stamp changed.
import { statSync } from "node:fs";
import { storeStamp } from "@agent-whisker/core";

export const POLL_ACTIVE_MS = 2_000;
export const POLL_IDLE_MS = 10_000;
export const IDLE_AFTER_MS = 5 * 60_000;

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
