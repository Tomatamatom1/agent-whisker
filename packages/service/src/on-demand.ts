// The service on Windows: no LaunchAgent, nothing registered at logon. It is started when something needs it (ensure) and
// stopped by a file, `run/stop`, because a signal ends a Windows process at once, without the round's cleanup.
// ensure starts one process, `<the running Node> <launcher>.mjs service run`, through Host.startDetached (detached,
// windowless, no pipes) and returns at once; the service lock, not a pid, says whether one runs.
import { statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Host, resolveHome } from "@agent-whisker/core";
import { ServiceError } from "./errors.ts";
import { ensureRunDirectory, hasStoreOrInit, serviceLockHeld, servicePaths } from "./files.ts";
import type { EnsureOutcome, StopOutcome } from "./types.ts";

/** How long stopService waits for the lock to be freed: a round in progress may be long. */
const STOP_WAIT_MS = 15_000;

/** The pause between two looks at the lock. */
const STOP_POLL_MS = 100;

/** The launcher's settings file: `<homeDir>/.local/bin/agent-whisker.mjs` (the CLI's wrapperPathOf; the service package cannot import it). */
function launcherFile(host: Host): string {
  return join(host.homeDir, ".local", "bin", "agent-whisker.mjs");
}

/**
 * Windows `service ensure`: lock held, running (nothing started, store not opened); no store where init would create
 * one, not-initialised, and any other NotAStore thrown with core's message (hasStoreOrInit); no launcher file,
 * no-launcher; otherwise start host.execPath with the launcher and `service run` and return started. The
 * Node is the running command's own, which is the launcher's pinned Node whenever the command came through the
 * launcher, so the launcher does not start a second Node. It runs in host.homeDir with its output appended to
 * run/service.log. Throws NotStarted when the process could not be started.
 */
export function ensureOnDemand(host: Host): EnsureOutcome {
  const home = resolveHome(host.env, host.homeDir);
  const paths = servicePaths(home);
  if (serviceLockHeld(paths)) return { status: "running" };
  if (!hasStoreOrInit(home)) return { status: "not-initialised" };
  const launcher = launcherFile(host);
  if (!statSync(launcher, { throwIfNoEntry: false })?.isFile()) return { status: "no-launcher" };
  // The home directory is nobody's project, so the service never keeps a folder from being renamed or removed; its
  // output goes to run/service.log as under launchd (run/ is made here, as the start needs it to open the log).
  ensureRunDirectory(paths);
  if (!host.startDetached(host.execPath, [launcher, "service", "run"], { cwd: host.homeDir, log: paths.log })) {
    throw new ServiceError("NotStarted", `the operating system did not start ${host.execPath} ${launcher} service run`);
  }
  return { status: "started" };
}

/**
 * `service install` and the install step's start on Windows: ensureOnDemand, with what stops it as errors (NoWrapper,
 * NotInitialised, as installService's, and ensureOnDemand's NotAStore). Returns running or started. Requires win32
 * (NotAvailable).
 */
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

/**
 * Asks the running service to stop, on Windows: writes `run/stop` only while the lock is held (no service, not-running,
 * nothing written), then looks at the lock every 100 ms, at most waitMs / 100 times, calling sleep (default: a real
 * wait) between looks. The service finishes its round, removes the file and releases the lock: stopped. Still held
 * when the wait ends: requested, and the file stays for the service to remove. A file written just as a service ends
 * is removed by the next service that starts. Requires win32 (NotAvailable); file errors propagate.
 */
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

/** Throw NotAvailable off Windows, where the service is stopped by a signal and started by a LaunchAgent. */
function requireWindows(host: Host, what: string): void {
  if (host.platform !== "win32") {
    throw new ServiceError("NotAvailable", `${what} by file is only for Windows; this host is ${host.platform}`);
  }
}
