import { type Host, isPlainObject, oneLine, resolveHome } from "@agent-whisker/core";
import { ensureService, nudgeService, serviceRunning } from "@agent-whisker/service";
import {
  type Command,
  type CommandContext,
  describeError,
  displayField,
  EXIT,
  parseCommandArgs,
  writeResult,
} from "../command.ts";

/** The agent states that mean the agent is still busy: Herdr's own `working` and `blocked`, and older spellings. */
const ACTIVE_HERDR_STATUSES = new Set(["working", "blocked", "running", "starting", "thinking"]);

/**
 * Whether a Herdr `pane.agent_status_changed` payload names an active (non-idle) state that needs no nudge yet. Herdr
 * puts the state in `agent_status` (its event schema, events.rs), at the top level or under `data`; `status` is read
 * where `agent_status` is missing.
 */
function isActiveHerdrStatus(raw: string | undefined): boolean {
  if (raw === undefined || raw === "") return false;
  try {
    const event: unknown = JSON.parse(raw);
    if (!isPlainObject(event)) return false;
    const data = isPlainObject(event.data) ? event.data : {};
    const status = [event.agent_status, event.status, data.agent_status, data.status].find((s) => s !== undefined);
    return typeof status === "string" && ACTIVE_HERDR_STATUSES.has(status);
  } catch {
    return false;
  }
}

/**
 * On Windows nothing starts the service at logon: a nudge starts it when it is not running (ensureService, best
 * effort: a failure changes neither the output nor the exit code). Other platforms have a LaunchAgent or none.
 */
function startIfStopped(host: Host): void {
  try {
    ensureService(host);
  } catch {
    // The nudge was written; the next one tries again.
  }
}

export const nudgeCommand = {
  name: "nudge",
  summary: "Tell the background service to bring the index up to date now",
  usage: "agent-whisker nudge [--from-herdr]",
  needsStore: false,
  checksIntegrity: false,
  run(ctx: Pick<CommandContext, "args" | "host" | "json">) {
    const { values } = parseCommandArgs(ctx.args, { "from-herdr": { type: "boolean" } }, { min: 0, max: 0 });
    if (values["from-herdr"] === true && isActiveHerdrStatus(ctx.host.env.HERDR_PLUGIN_EVENT_JSON)) {
      if (ctx.json) writeResult(ctx, { nudged: false }, []);
      return EXIT.ok;
    }
    let value: { nudged: boolean; running?: boolean; error?: { code: string; message: string } };
    let sentence: string;
    let nudged = false;
    try {
      nudged = nudgeService(ctx.host);
      if (nudged && ctx.host.platform === "win32") startIfStopped(ctx.host);
      if (values["from-herdr"]) {
        if (ctx.json) writeResult(ctx, { nudged }, []);
        return EXIT.ok;
      }
      const home = resolveHome(ctx.host.env, ctx.host.homeDir);
      if (nudged) {
        const running = serviceRunning(home);
        value = { nudged, running };
        sentence = running
          ? "queued a nudge for the service's next tick"
          : "queued a nudge; the service is not running (run: agent-whisker service run)";
      } else {
        value = { nudged };
        sentence = `the data directory ${displayField(home)} is not initialised; nothing to nudge`;
      }
    } catch (error) {
      const described = describeError(error);
      value = { nudged, error: described };
      const detail = nudged
        ? "queued a nudge; could not check if the service is running"
        : "could not nudge the service";
      sentence = `${detail}: ${described.code}: ${displayField(oneLine(described.message))}`;
    }
    if (!values["from-herdr"] || ctx.json) writeResult(ctx, value, [sentence]);
    return EXIT.ok;
  },
} satisfies Command;
