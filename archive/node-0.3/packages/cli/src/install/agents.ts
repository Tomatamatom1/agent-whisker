// Reads only directory existence, the launcher's modification time and the service's state file; writes nothing.
import { statSync } from "node:fs";
import {
  AGENTS_ENV,
  type AgentsSetting,
  agentsSetting,
  type Harness,
  type Host,
  sessionRoots,
} from "@agent-whisker/core";
import { serviceStatus } from "@agent-whisker/service";
import manifest from "../../package.json" with { type: "json" };
import { LAUNCHER_NAME } from "./external.ts";

export function isOff(agents: AgentsSetting, id: Harness): boolean {
  return agents.ok && agents.off.some((off) => off === id);
}

export function offStatement(name: string, agents: AgentsSetting): string {
  return `${name} is off for agent-whisker (${AGENTS_ENV}=${agents.ok ? agents.text : ""})`;
}

export function offDetail(name: string, id: Harness, agents: AgentsSetting): string {
  const now = agents.ok ? (agents.text ?? "") : "";
  const turned = agentsSetting(`${now},${id}`);
  const list = turned.ok ? turned.text : now;
  return `${offStatement(name, agents)}; nothing to do; to turn it on: ${AGENTS_ENV}=${list} ${LAUNCHER_NAME} install --apply all`;
}

/** launcher is null when it carries no list, undefined when there is no launcher yet. */
export function sessionsLine(host: Host, agents: AgentsSetting, launcher: string | null | undefined): string {
  if (!agents.ok) return agents.why;
  const roots = sessionRoots(host.env, host.homeDir);
  const exists = (path: string): boolean => {
    try {
      return statSync(path).isDirectory();
    } catch {
      // Absent or unreadable: reported as no directory; this line only reports.
      return false;
    }
  };
  const collected = agents.on.map((id) =>
    exists(roots[id]) ? `${id} from ${roots[id]}` : `${id}: no directory at ${roots[id]}`,
  );
  if (agents.text === null)
    return `collects every program's sessions (${AGENTS_ENV} is not set): ${collected.join(", ")}`;
  const now = launcher === undefined ? "the launcher does not exist yet" : `the launcher carries ${launcher ?? "none"}`;
  // What the launcher will carry once wrapper has run: the list, or no line for all.
  const after = agents.text === "all" ? null : agents.text;
  const kept = launcher !== undefined && launcher === after;
  const source = kept
    ? after === null
      ? ""
      : " (kept from the launcher)"
    : ` from this environment, once wrapper writes it (${now})`;
  const lead = `${AGENTS_ENV}=${agents.text}${source}`;
  if (agents.text === "all") {
    return `${lead}: collects every program's sessions, including ones a later version adds: ${collected.join(", ")}`;
  }
  const left = agents.off.map((id) => (exists(roots[id]) ? `${id} ${roots[id]}` : `${id} (no directory)`));
  return `${lead}: collects ${collected.join(", ")}; leaves alone, without reading them: ${left.join(", ")}; to collect one, add its id to ${AGENTS_ENV}`;
}

/**
 * An update in place, as npm's, leaves the launcher as it was, so a service can also run another version than this
 * command, or one that recorded none.
 */
export function staleService(host: Host, wrapper: string): string | null {
  let written: number;
  try {
    written = statSync(wrapper).mtimeMs;
  } catch {
    return null;
  }
  const status = serviceStatus(host);
  if (!status.running || status.state === null) return null;
  if (status.state.startedMs < written) {
    return `the service started before ${wrapper} was written, and runs with that launcher's settings`;
  }
  const { version } = status.state;
  if (version === manifest.version) return null;
  const runs = typeof version === "string" ? `version ${version} of ${LAUNCHER_NAME}` : "an earlier version";
  return `the service runs ${runs}, not this command's ${manifest.version}`;
}
