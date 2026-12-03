// `agent-whisker nudge --from-herdr` reads the Herdr event that started it (HERDR_PLUGIN_EVENT_JSON) and skips the
// nudge while the agent is still busy. Herdr's pane.agent_status_changed puts the state in `agent_status`, at the top
// level or under `data`, with `working` and `blocked` as its busy states. Runs the CLI against a made-up data
// directory in a temporary home through the fake host; nothing outside it is read or written.
import assert from "node:assert/strict";
import { existsSync, rmSync } from "node:fs";
import { test } from "node:test";
import { nudgePath } from "../../packages/core/src/index.ts";
import { setup } from "../service/helpers.ts";
import { cli } from "./cli-helpers.ts";

const BUSY: Record<string, unknown>[] = [
  { agent_status: "working" },
  { agent_status: "blocked" },
  { data: { agent_status: "working" } },
  { data: { agent_status: "blocked" } },
  { status: "running" },
  { data: { status: "thinking" } },
  { agent_status: "working", status: "idle" },
];
const NOT_BUSY: Record<string, unknown>[] = [
  { agent_status: "idle" },
  { agent_status: "done" },
  { data: { agent_status: "idle", status: "working" } },
  { agent_status: "idle", status: "working" },
  {},
  { agent_status: 3 },
];

test("nudge --from-herdr skips the nudge while Herdr reports the agent working or blocked", async (t) => {
  const env = setup(t);
  for (const event of [...BUSY, ...NOT_BUSY]) {
    rmSync(nudgePath(env.home), { force: true });
    const host = env.host({ env: { HERDR_PLUGIN_EVENT_JSON: JSON.stringify(event) } });
    const result = await cli(host, ["nudge", "--from-herdr", "--json"]);
    assert.equal(result.code, 0, result.stderr);
    const busy = BUSY.includes(event);
    assert.equal(JSON.parse(result.stdout).nudged, !busy, JSON.stringify(event));
    assert.equal(existsSync(nudgePath(env.home)), !busy, JSON.stringify(event));
  }
});
