// Generate/manage macOS LaunchAgents and inspect installation, content equality and loaded state.
// Run launchctl through Host; XML-escape plist paths. The wrapper carries the actual store location.
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { type Host, resolveHome, writeFileAtomic } from "@agent-whisker/core";
import { ServiceError } from "./errors.ts";
import { ensureRunDirectory, hasStoreOrInit, serviceLockHeld, servicePaths } from "./files.ts";
import { ensureOnDemand, startService, stopService } from "./on-demand.ts";
import type { EnsureOutcome, InstallOutcome, UninstallOutcome } from "./types.ts";

/** LaunchAgent label, plist basename (plus .plist) and launchd service name. */
const SERVICE_LABEL = "dev.agent-whisker.service";

/** Absolute launchctl path; do not rely on PATH. */
const LAUNCHCTL = "/bin/launchctl";

/** Absolute id path; obtain the UID via host.run("/usr/bin/id", ["-u"]). */
const ID = "/usr/bin/id";

/**
 * Per-command install/uninstall timeout: 10 seconds. These human-invoked operations allow time
 * for bootout to wait for the current round to finish. host.run kills timed-out commands (code null),
 * which counts as failure.
 */
const LAUNCHCTL_TIMEOUT_MS = 10_000;

/**
 * Per-command ensure timeout: 2 seconds. Herdr's startup hook must return quickly; worst case is
 * id plus kickstart at 2 seconds each. kickstart omits -k and normally returns much sooner.
 */
const ENSURE_TIMEOUT_MS = 2_000;

/** Three LaunchAgent paths, all absolute. */
type LaunchAgentPaths = {
  /** Launcher wrapper: `<host.homeDir>/.local/bin/agent-whisker`. */
  wrapper: string;
  /** plist: `<host.homeDir>/Library/LaunchAgents/dev.agent-whisker.service.plist`. */
  plist: string;
  /** Service log: `<home>/run/service.log`, with home from resolveHome(host.env, host.homeDir). */
  log: string;
};

/**
 * launchAgentState result; field meanings are documented there. These states belong here,
 * not types.ts, because they describe LaunchAgents rather than cross-platform service state.
 */
type LaunchAgentState = {
  plistPath: string;
  installed: boolean;
  current: boolean;
  loaded: boolean;
  foreign: boolean;
};

/**
 * Compute the host's three LaunchAgent paths without I/O. Only resolveHome may throw InvalidEvent for relative
 * AGENT_WHISKER_HOME.
 */
function launchAgentPaths(host: Host): LaunchAgentPaths {
  const home = resolveHome(host.env, host.homeDir);
  return {
    wrapper: join(host.homeDir, ".local", "bin", "agent-whisker"),
    plist: join(host.homeDir, "Library", "LaunchAgents", `${SERVICE_LABEL}.plist`),
    log: servicePaths(home).log,
  };
}

/**
 * Render deterministic plist text from absolute wrapper/log paths, XML-escaping &, < and >.
 * Identical inputs produce byte-identical output, enabling installService's content comparison. No side effects.
 */
function renderPlist(wrapper: string, log: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${SERVICE_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${escapeXml(wrapper)}</string>
    <string>service</string>
    <string>run</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${escapeXml(log)}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(log)}</string>
</dict>
</plist>
`;
}

/**
 * renderPlist's text for any launcher and log path, as a pattern: the launcher's string and the log's two strings hold
 * no `<` (escapeXml) and no newline, and both log strings are the same. A plist at the label that does not match it is
 * not one install could have written (readPlist's foreign).
 */
const PLIST_FORM = new RegExp(
  `^${renderPlist("\u0000", "\u0001")
    .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    .replace("\u0000", "[^<\\n]*")
    .replace("\u0001", "([^<\\n]*)")
    .replace("\u0001", "\\1")}$`,
);

/**
 * What install, `service install` and doctor say of a plist at the label that install did not write (launchAgentState's
 * foreign): what is the case, and the fix, which the callers join with `; `. Pure.
 */
export function foreignPlist(plist: string): { what: string; fix: string } {
  return {
    what: `${plist} was not written by install, so install does not write over it, and any service launchd runs from it is left as it is`,
    fix: "move it away, then run agent-whisker install --apply service",
  };
}

/**
 * Install a LaunchAgent by writing its plist and running `launchctl bootstrap gui/<uid> <plist>`.
 * Idempotent. Before any commands/writes, require darwin (NotAvailable), a regular wrapper
 * (NoWrapper), an initialized store (NotInitialised where init would create one; any other NotAStore propagates with
 * core's message, hasStoreOrInit), and no plist at the label but one install could have written
 * (Foreign: foreignPlist's sentence; nothing is booted out or written). A missing wrapper causes launchd retries;
 * uninitialized stores repeatedly exit 3 under KeepAlive. run/ must exist before bootstrap opens
 * logs (launchd's parent-creation behavior is untested); only init may create a store.
 * Probe UID, loaded state and existing plist. If current and loaded, return already-installed.
 * If loaded but outdated/missing, bootout first so bootstrap can succeed. Create run/ (0700),
 * write changed plist through writeFileAtomic (exactly 0644, synced), creating LaunchAgents and its parents if needed (0755, so a umask of 000
 * cannot let another local user add a LaunchAgent beside it; an existing folder keeps its mode), then bootstrap;
 * return installed.
 * Throws ServiceError codes above or Launchd for failed id/bootout/bootstrap or unstartable print.
 * Failures are retryable: bootout failure leaves files unchanged; bootstrap failure leaves a complete
 * plist for the next attempt. Side effects: files/directories and Host commands, each bounded by
 * LAUNCHCTL_TIMEOUT_MS. No store lock is held.
 */
export function installService(host: Host): InstallOutcome {
  requireDarwin(host, "service install");
  const paths = launchAgentPaths(host);
  if (!isFile(paths.wrapper)) {
    throw new ServiceError(
      "NoWrapper",
      `the launch wrapper ${paths.wrapper} does not exist; write it first with agent-whisker install --apply wrapper`,
    );
  }
  const home = resolveHome(host.env, host.homeDir);
  if (!hasStoreOrInit(home)) {
    throw new ServiceError(
      "NotInitialised",
      `the data directory ${home} is not initialised; run agent-whisker init first`,
    );
  }
  if (readPlist(paths.plist) === "foreign") {
    const { what, fix } = foreignPlist(paths.plist);
    throw new ServiceError("Foreign", `${what}; ${fix}`);
  }
  const probe = probeLaunchAgent(host, paths);
  if (probe.current && probe.loaded) return { status: "already-installed", plistPath: paths.plist };
  if (probe.loaded) launchctl(host, ["bootout", serviceTarget(probe.uid)], LAUNCHCTL_TIMEOUT_MS);
  ensureRunDirectory(servicePaths(home));
  if (!probe.current) {
    mkdirSync(dirname(paths.plist), { recursive: true, mode: 0o755 });
    writeFileAtomic(paths.plist, probe.wanted, { mode: 0o644 });
  }
  launchctl(host, ["bootstrap", `gui/${probe.uid}`, paths.plist], LAUNCHCTL_TIMEOUT_MS);
  return { status: "installed", plistPath: paths.plist };
}

/**
 * Inspect LaunchAgent state without writes: { plistPath, installed, current, loaded, foreign }.
 * plistPath is `<homeDir>/Library/LaunchAgents/dev.agent-whisker.service.plist` on all platforms.
 * installed means something is at that path; current means a regular file byte-identical to renderPlist for today's
 * wrapper/log paths; loaded means launchctl print exited 0; foreign means what is there is not one install could have
 * written (readPlist), which install and uninstall refuse. Reuses installService's probe, so installed, current and
 * loaded true makes install a no-op. Non-darwin returns false booleans without commands or reads, not NotAvailable,
 * so doctor can warn on unsupported systems. Neither a store nor wrapper is required.
 * Throws ServiceError Launchd if id fails or print cannot run/ times out (unknown is not unloaded),
 * resolveHome's InvalidEvent for relative AGENT_WHISKER_HOME, and other plist-read errors unchanged.
 * Runs id -u and launchctl print via Host, each with the 10-second LAUNCHCTL_TIMEOUT_MS; creates nothing.
 */
export function launchAgentState(host: Host): LaunchAgentState {
  const paths = launchAgentPaths(host);
  if (host.platform !== "darwin") {
    return { plistPath: paths.plist, installed: false, current: false, loaded: false, foreign: false };
  }
  const probe = probeLaunchAgent(host, paths);
  return {
    plistPath: paths.plist,
    installed: probe.existing !== null,
    current: probe.current,
    loaded: probe.loaded,
    foreign: probe.existing === "foreign",
  };
}

/** Probe result: UID, loaded flag, existing plist (readPlist's answer), expected text and byte-equality flag. */
type LaunchAgentProbe = {
  uid: string;
  loaded: boolean;
  existing: string | null | "foreign";
  wanted: string;
  current: boolean;
};

/**
 * Shared install/state probe: read UID, launchctl print state and existing plist; compare with
 * renderPlist byte-for-byte. Caller must check darwin first. Throws Launchd for id failure or
 * unavailable print, and plist-read errors except ENOENT. No writes.
 */
function probeLaunchAgent(host: Host, paths: LaunchAgentPaths): LaunchAgentProbe {
  const wanted = renderPlist(paths.wrapper, paths.log);
  const uid = userId(host, LAUNCHCTL_TIMEOUT_MS);
  const loaded = isLoaded(host, uid, LAUNCHCTL_TIMEOUT_MS);
  const existing = readPlist(paths.plist);
  return { uid, loaded, existing, wanted, current: existing === wanted };
}

/**
 * What is at the plist's path: null for nothing; its text when it is a regular file of renderPlist's form (PLIST_FORM)
 * for any launcher and log path; "foreign" for anything else (another text, a link, a folder). Throws read errors other
 * than ENOENT.
 */
function readPlist(path: string): string | null | "foreign" {
  const stats = lstatSync(path, { throwIfNoEntry: false });
  if (stats === undefined) return null;
  if (!stats.isFile()) return "foreign";
  const text = readFileSync(path, "utf8");
  return PLIST_FORM.test(text) ? text : "foreign";
}

/**
 * Idempotently uninstall: bootout the loaded service, then delete its plist. Require darwin
 * (NotAvailable); a plist install could not have written (readPlist's foreign) is refused before any command (Foreign:
 * nothing is booted out or deleted, and the message says how to remove it by hand). Obtain UID and probe loaded state.
 * On bootout failure, preserve the plist for retry.
 * No store initialization is required; leave run/, logs and state untouched. Return uninstalled
 * if unloaded or deleted, otherwise not-installed. Throws Launchd for failed id/bootout or unavailable
 * print, and filesystem deletion errors unchanged. Host commands use LAUNCHCTL_TIMEOUT_MS; bootout sends SIGTERM.
 */
export function uninstallService(host: Host): UninstallOutcome {
  requireDarwin(host, "service uninstall");
  const paths = launchAgentPaths(host);
  if (readPlist(paths.plist) === "foreign") {
    throw new ServiceError(
      "Foreign",
      `${paths.plist} was not written by install, so service uninstall neither stops any service launchd runs from it nor deletes it; stop it with launchctl bootout gui/$(id -u)/${SERVICE_LABEL}, then delete it yourself`,
    );
  }
  const uid = userId(host, LAUNCHCTL_TIMEOUT_MS);
  const loaded = isLoaded(host, uid, LAUNCHCTL_TIMEOUT_MS);
  if (loaded) launchctl(host, ["bootout", serviceTarget(uid)], LAUNCHCTL_TIMEOUT_MS);
  const existed = existsSync(paths.plist);
  if (existed) rmSync(paths.plist, { force: true });
  return { status: loaded || existed ? "uninstalled" : "not-installed", plistPath: paths.plist };
}

/**
 * Herdr startup hook: ask launchd to start a stopped service, returning promptly without child processes.
 * Check in order: non-darwin throws NotAvailable; no store where init would create one returns not-initialised, and
 * any other NotAStore propagates with core's message (hasStoreOrInit); held service lock
 * returns running without commands; missing plist returns not-installed without commands; otherwise
 * id -u then kickstart returns kicked. Omit -k to avoid killing a service that started concurrently.
 * An unloaded plist causes Launchd with an install hint; do not bootstrap without a human's decision.
 * Throws Launchd for id/kickstart failures/timeouts. CLI ensure catches all errors and exits 0.
 * Filesystem reads only (no run/ or lock creation); each Host command uses ENSURE_TIMEOUT_MS.
 * On win32 there is no LaunchAgent: ensureOnDemand starts the service itself (on-demand.ts). Other platforms: NotAvailable.
 */
export function ensureService(host: Host): EnsureOutcome {
  if (host.platform === "win32") return ensureOnDemand(host);
  requireDarwin(host, "service ensure");
  const home = resolveHome(host.env, host.homeDir);
  if (!hasStoreOrInit(home)) return { status: "not-initialised" };
  if (serviceLockHeld(servicePaths(home))) return { status: "running" };
  const paths = launchAgentPaths(host);
  if (!existsSync(paths.plist)) return { status: "not-installed" };
  const uid = userId(host, ENSURE_TIMEOUT_MS);
  launchctl(
    host,
    ["kickstart", serviceTarget(uid)],
    ENSURE_TIMEOUT_MS,
    "; if the service is not loaded, run agent-whisker service install",
  );
  return { status: "kicked" };
}

/**
 * Restart the loaded service so that it starts again through the current launcher and takes its settings:
 * `launchctl kickstart -k gui/<uid>/<label>` (kill the running instance, start a new one). The install `service` step
 * runs it when the running service started before the launcher was last written. Requires
 * darwin (NotAvailable). Throws Launchd for a failed or timed-out id or kickstart.
 * On win32: stopService (wait: its options, for tests), then startService; StopPending when the service is still running after the wait (it stops
 * after its round and is not started again).
 */
export function restartService(host: Host, wait?: Parameters<typeof stopService>[1]): void {
  if (host.platform === "win32") {
    if (stopService(host, wait) === "requested") {
      throw new ServiceError(
        "StopPending",
        "the service was asked to stop and is finishing its round; it stops after it, and the next nudge starts it again",
      );
    }
    startService(host);
    return;
  }
  requireDarwin(host, "service restart");
  const uid = userId(host, LAUNCHCTL_TIMEOUT_MS);
  launchctl(host, ["kickstart", "-k", serviceTarget(uid)], LAUNCHCTL_TIMEOUT_MS);
}

/** Require macOS for LaunchAgent support; otherwise throw NotAvailable without touching the environment. */
function requireDarwin(host: Host, what: string): void {
  if (host.platform !== "darwin") {
    throw new ServiceError(
      "NotAvailable",
      `${what} is only available on macOS (darwin) for now; this host is ${host.platform}`,
    );
  }
}

/** Read decimal UID from id -u. Throw Launchd on nonzero exit or output that is not a nonnegative integer. */
function userId(host: Host, timeoutMs: number): string {
  const result = host.run(ID, ["-u"], { timeoutMs });
  const uid = result.stdout.trim();
  if (result.code !== 0 || !/^\d+$/.test(uid)) {
    throw new ServiceError("Launchd", `${ID} -u ${describeExit(result.code)}${firstLine(result.stderr)}`);
  }
  return uid;
}

/**
 * Probe loaded state with launchctl print: exit 0 means loaded, other nonzero codes mean unloaded.
 * No specific unloaded code is assumed; this follows the manual, not a measured exit code.
 * Null (timeout/output cap) or 127 (cannot start) means unknown and throws Launchd, not false.
 */
function isLoaded(host: Host, uid: string, timeoutMs: number): boolean {
  const args = ["print", serviceTarget(uid)];
  const result = host.run(LAUNCHCTL, args, { timeoutMs });
  if (result.code === 0) return true;
  if (result.code === null || result.code === 127) {
    throw new ServiceError("Launchd", `${LAUNCHCTL} ${args.join(" ")} ${describeExit(result.code)}`);
  }
  return false;
}

/** Run launchctl; nonzero exit throws Launchd with command, exit code, first stderr line and optional trailing hint. */
function launchctl(host: Host, args: string[], timeoutMs: number, hint = ""): void {
  const result = host.run(LAUNCHCTL, args, { timeoutMs });
  if (result.code !== 0) {
    throw new ServiceError(
      "Launchd",
      `${LAUNCHCTL} ${args.join(" ")} ${describeExit(result.code)}${firstLine(result.stderr)}${hint}`,
    );
  }
}

/** launchd service target: `gui/<uid>/dev.agent-whisker.service`. */
function serviceTarget(uid: string): string {
  return `gui/${uid}/${SERVICE_LABEL}`;
}

/** Describe an exit code or timeout for error messages. */
function describeExit(code: number | null): string {
  return code === null ? "did not finish in time" : `exited with ${code}`;
}

/** First stderr line, trimmed and capped at 200 characters, prefixed with `: `; empty if absent. */
function firstLine(text: string): string {
  const line = (text.split("\n")[0] ?? "").trim().slice(0, 200);
  return line === "" ? "" : `: ${line}`;
}

/** Escape &, < and > in XML text; replace & first to avoid escaping the generated entities again. */
function escapeXml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/**
 * Whether path is a regular file, following symlinks (wrappers may be links). Missing/non-file means false; other
 * errors propagate.
 */
function isFile(path: string): boolean {
  const stats = statSync(path, { throwIfNoEntry: false });
  return stats?.isFile() ?? false;
}
