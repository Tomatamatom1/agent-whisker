// The wrapper, not the plist, carries the actual store location.
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { type Host, resolveHome, writeFileAtomic } from "@agent-whisker/core";
import { ServiceError } from "./errors.ts";
import { ensureRunDirectory, hasStoreOrInit, serviceLockHeld, servicePaths } from "./files.ts";
import { ensureOnDemand, startService, stopService } from "./on-demand.ts";
import type { EnsureOutcome, InstallOutcome, UninstallOutcome } from "./types.ts";

const SERVICE_LABEL = "dev.agent-whisker.service";

/** Absolute: do not rely on PATH. */
const LAUNCHCTL = "/bin/launchctl";

const ID = "/usr/bin/id";

/** Per command: time for bootout to wait for the current round to finish. */
const LAUNCHCTL_TIMEOUT_MS = 10_000;

/** Per command: Herdr's startup hook must return quickly. */
const ENSURE_TIMEOUT_MS = 2_000;

type LaunchAgentPaths = {
  wrapper: string;
  plist: string;
  log: string;
};

type LaunchAgentState = {
  plistPath: string;
  installed: boolean;
  current: boolean;
  loaded: boolean;
  foreign: boolean;
};

function launchAgentPaths(host: Host): LaunchAgentPaths {
  const home = resolveHome(host.env, host.homeDir);
  return {
    wrapper: join(host.homeDir, ".local", "bin", "agent-whisker"),
    plist: join(host.homeDir, "Library", "LaunchAgents", `${SERVICE_LABEL}.plist`),
    log: servicePaths(home).log,
  };
}

/** Byte-identical for identical inputs: installService compares content. */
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

/** renderPlist's text for any launcher and log path: a plist that does not match is not one install could have written. */
const PLIST_FORM = new RegExp(
  `^${renderPlist("\u0000", "\u0001")
    .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    .replace("\u0000", "[^<\\n]*")
    .replace("\u0001", "([^<\\n]*)")
    .replace("\u0001", "\\1")}$`,
);

export function foreignPlist(plist: string): { what: string; fix: string } {
  return {
    what: `${plist} was not written by install, so install does not write over it, and any service launchd runs from it is left as it is`,
    fix: "move it away, then run agent-whisker install --apply service",
  };
}

/**
 * The wrapper and store are required first: a missing wrapper causes launchd retries, and an uninitialised store exits
 * 3 over and over under KeepAlive. run/ must exist before bootstrap opens the log (launchd's parent creation is
 * untested). LaunchAgents is created 0755, so that a umask of 000 cannot let another local user add a LaunchAgent
 * beside it. A loaded but outdated service is booted out first so that bootstrap can succeed.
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
 * Reuses installService's probe, so that current and loaded make install a no-op. Off darwin all false rather than
 * NotAvailable, so that doctor can warn on unsupported systems.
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

type LaunchAgentProbe = {
  uid: string;
  loaded: boolean;
  existing: string | null | "foreign";
  wanted: string;
  current: boolean;
};

/** The caller checks darwin first. */
function probeLaunchAgent(host: Host, paths: LaunchAgentPaths): LaunchAgentProbe {
  const wanted = renderPlist(paths.wrapper, paths.log);
  const uid = userId(host, LAUNCHCTL_TIMEOUT_MS);
  const loaded = isLoaded(host, uid, LAUNCHCTL_TIMEOUT_MS);
  const existing = readPlist(paths.plist);
  return { uid, loaded, existing, wanted, current: existing === wanted };
}

function readPlist(path: string): string | null | "foreign" {
  const stats = lstatSync(path, { throwIfNoEntry: false });
  if (stats === undefined) return null;
  if (!stats.isFile()) return "foreign";
  const text = readFileSync(path, "utf8");
  return PLIST_FORM.test(text) ? text : "foreign";
}

/** On bootout failure the plist stays for a retry. run/, logs and state are left alone. */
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
 * For Herdr's startup hook. kickstart omits -k, so that a service that started concurrently is not killed. An
 * unloaded plist gives Launchd with an install hint: bootstrapping it is a person's decision.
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
 * So that the service starts again through the current launcher and takes its settings. On win32, StopPending when
 * the service is still running after the wait: it stops after its round and is not started again.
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

function requireDarwin(host: Host, what: string): void {
  if (host.platform !== "darwin") {
    throw new ServiceError(
      "NotAvailable",
      `${what} is only available on macOS (darwin) for now; this host is ${host.platform}`,
    );
  }
}

function userId(host: Host, timeoutMs: number): string {
  const result = host.run(ID, ["-u"], { timeoutMs });
  const uid = result.stdout.trim();
  if (result.code !== 0 || !/^\d+$/.test(uid)) {
    throw new ServiceError("Launchd", `${ID} -u ${describeExit(result.code)}${firstLine(result.stderr)}`);
  }
  return uid;
}

/**
 * No specific unloaded exit code is assumed: this follows the manual, not a measured code. A timeout or 127 means
 * unknown, which is not unloaded.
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

function launchctl(host: Host, args: string[], timeoutMs: number, hint = ""): void {
  const result = host.run(LAUNCHCTL, args, { timeoutMs });
  if (result.code !== 0) {
    throw new ServiceError(
      "Launchd",
      `${LAUNCHCTL} ${args.join(" ")} ${describeExit(result.code)}${firstLine(result.stderr)}${hint}`,
    );
  }
}

function serviceTarget(uid: string): string {
  return `gui/${uid}/${SERVICE_LABEL}`;
}

function describeExit(code: number | null): string {
  return code === null ? "did not finish in time" : `exited with ${code}`;
}

function firstLine(text: string): string {
  const line = (text.split("\n")[0] ?? "").trim().slice(0, 200);
  return line === "" ? "" : `: ${line}`;
}

function escapeXml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/** Follows symlinks: wrappers may be links. */
function isFile(path: string): boolean {
  const stats = statSync(path, { throwIfNoEntry: false });
  return stats?.isFile() ?? false;
}
