// The service on Windows, with nothing registered at logon, is stopped by a file, `run/stop`, because a signal ends a
// Windows process at once, without the round's cleanup.
import { statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Host, resolveHome } from "@agent-whisker/core";
import { ServiceError } from "./errors.ts";
import { ensureRunDirectory, hasStoreOrInit, serviceLockHeld, servicePaths } from "./files.ts";
import type { EnsureOutcome, StopOutcome } from "./types.ts";

/** A round in progress may be long. */
const STOP_WAIT_MS = 15_000;

const STOP_POLL_MS = 100;

/** The CLI's wrapperPathOf, which the service package cannot import. */
function launcherFile(host: Host): string {
  return join(host.homeDir, ".local", "bin", "agent-whisker.mjs");
}

/**
 * Starts the running command's own Node, which is the launcher's pinned Node whenever the command came through the
 * launcher, so that the launcher does not start a second Node.
 */
export function ensureOnDemand(host: Host): EnsureOutcome {
  const home = resolveHome(host.env, host.homeDir);
  const paths = servicePaths(home);
  if (serviceLockHeld(paths)) return { status: "running" };
  if (!hasStoreOrInit(home)) return { status: "not-initialised" };
  const launcher = launcherFile(host);
  if (!statSync(launcher, { throwIfNoEntry: false })?.isFile()) return { status: "no-launcher" };
  // The home directory is nobody's project, so the service never keeps a folder from being renamed or removed.
  ensureRunDirectory(paths);
  if (!host.startDetached(host.execPath, [launcher, "service", "run"], { cwd: host.homeDir, log: paths.log })) {
    throw new ServiceError("NotStarted", `the operating system did not start ${host.execPath} ${launcher} service run`);
  }
  return { status: "started" };
}

export function startService(host: Host): "running" | "started" {
  requireWindows(host, "service install");
  const outcome = ensureOnDemand(host);
  if (outcome.status === "no-launcher") {
    throw new ServiceError(
      "NoWrapper",
      `the launcher ${launcherFile(host)} does not exist; write it first with agent-whisker install --apply wrapper`,
    );
  }
  if (outcome.status === "not-initialised") {
    throw new ServiceError("NotInitialised", "the data directory is not initialised; run agent-whisker init first");
  }
  return outcome.status === "started" ? "started" : "running";
}

/** A stop file written just as a service ends is removed by the next service that starts. */
export function stopService(host: Host, options: { waitMs?: number; sleep?: (ms: number) => void } = {}): StopOutcome {
  requireWindows(host, "service stop");
  const paths = servicePaths(resolveHome(host.env, host.homeDir));
  if (!serviceLockHeld(paths)) return "not-running";
  writeFileSync(paths.stop, "");
  const sleep = options.sleep ?? ((ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms));
  const looks = Math.ceil((options.waitMs ?? STOP_WAIT_MS) / STOP_POLL_MS);
  for (let look = 0; look < looks; look++) {
    sleep(STOP_POLL_MS);
    if (!serviceLockHeld(paths)) return "stopped";
  }
  return "requested";
}

function requireWindows(host: Host, what: string): void {
  if (host.platform !== "win32") {
    throw new ServiceError("NotAvailable", `${what} by file is only for Windows; this host is ${host.platform}`);
  }
}
