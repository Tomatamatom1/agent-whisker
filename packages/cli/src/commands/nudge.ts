// `agent-whisker nudge [--from-herdr]`.
//
// Calls @agent-whisker/service's nudgeService, which sets the modification time of `<home>/run/nudge` to now so the
// background service catches up the index on its next tick. On Windows, where nothing starts the service at logon, a
// nudge that was written also starts the service when it is not running (best effort; the output does not change).
//
// Results and output (all on stdout; one JSON line with --json, otherwise one sentence):
// - { nudged: true }: nudged.
// - { nudged: false }: the data directory is not initialised; nothing was done.
// - { nudged: false, error: { code, message } }: nudging failed (e.g. run is not a directory, AGENT_WHISKER_HOME is relative).
// **The exit code is always 0**, except 2 for a usage error: the command hangs off herdr events and must not disturb
// herdr with its own failures. Arguments are therefore parsed outside the try that catches errors (usage errors still
// exit 2), and every nudgeService error becomes a sentence.

import { type Host, isPlainObject, oneLine } from "@agent-whisker/core";
import { ensureService, nudgeService } from "@agent-whisker/service";
import { type Command, describeError, displayField, EXIT, parseCommandArgs, writeResult } from "../command.ts";

/** Whether a Herdr `pane.agent_status_changed` payload names an active (non-idle) state that needs no nudge yet. */
function isActiveHerdrStatus(raw: string | undefined): boolean {
  if (raw === undefined || raw === "") return false;
  try {
    const event: unknown = JSON.parse(raw);
    if (!isPlainObject(event)) return false;
    const status =
      typeof event.status === "string" ? event.status : isPlainObject(event.data) ? event.data.status : undefined;
    return status === "running" || status === "working" || status === "starting" || status === "thinking";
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

/**
 * The `nudge` entry in the command table.
 *
 * `--from-herdr`: passed when the herdr plugin calls it. It is accepted but does not change behaviour yet
 * (HERDR_PLUGIN_EVENT_JSON is not read). needsStore is false: on an uninitialised data directory it quietly returns 0
 * and creates nothing.
 */
export const nudgeCommand: Command = {
  name: "nudge",
  summary: "Tell the background service to bring the index up to date now",
  usage: "agent-whisker nudge [--from-herdr]",
  needsStore: false,
  checksIntegrity: false,
  run(ctx) {
    const { values } = parseCommandArgs(ctx.args, { "from-herdr": { type: "boolean" } }, { min: 0, max: 0 });
    if (values["from-herdr"] === true && isActiveHerdrStatus(ctx.host.env.HERDR_PLUGIN_EVENT_JSON)) {
      writeResult(ctx, { nudged: false }, ["skipped active herdr status transition"]);
      return EXIT.ok;
    }
    let value: { nudged: boolean; error?: { code: string; message: string } };
    let sentence: string;
    try {
      const nudged = nudgeService(ctx.host);
      if (nudged && ctx.host.platform === "win32") startIfStopped(ctx.host);
      value = { nudged };
      sentence = nudged
        ? "nudged the service; it brings the index up to date at its next tick"
        : `the data directory ${displayField(ctx.home)} is not initialised; nothing to nudge`;
    } catch (error) {
      const described = describeError(error);
      value = { nudged: false, error: described };
      sentence = `could not nudge the service: ${described.code}: ${displayField(oneLine(described.message))}`;
    }
    writeResult(ctx, value, [sentence]);
    return EXIT.ok;
  },
};
