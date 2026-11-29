// Checks the flow kit's prompt arm without a model: its settings are the hooks arm's with one more hook, at
// UserPromptSubmit, that runs the world's shim as the plugin runs the launcher; the shim logs which event a hook call
// served and the bytes it printed, which a run's summary keeps; no path of a prepared world names the arm; the world
// of the arm's canary holds the pair the canary's prompt shares with an earlier session, which the base world does not;
// and the canary passes only when both lines reached the model and no other hook ran. The decision is run in this
// process with no time budget, so that a loaded machine cannot make a check of the world pass or fail.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import * as flowRun from "../../evals/flow/run.ts";
import { CANARY } from "../../evals/flow/scenarios.ts";
import { PAIR_WORDS, PAIRED, worldDocuments, worldSessions } from "../../evals/flow/world.ts";
import { promptPointer } from "../../packages/cli/src/pointer.ts";
import { openStore } from "../../packages/core/src/index.ts";
import { telling, tellingWords, worldsFor } from "./flow-helpers.ts";

/** Why the tests named with it are skipped on Windows. */
const FLOW_KIT_POSIX =
  process.platform === "win32" &&
  "the flow kit names Claude Code's project folders for POSIX working directories and stubs the programs with shell scripts, so it builds its worlds on macOS and Linux only";

/** The canary's prompt, with a made-up probe path, as the hook reads it. */
const PROMPT = CANARY.prompt("/home/someone/checkout/evals/flow/README.md");

type Hooks = Record<string, { hooks: { type: string; command: string; timeout: number }[] }[]>;

test("the prompt arm: the hooks arm's settings with the same shim at UserPromptSubmit, logged by event", {
  skip: FLOW_KIT_POSIX,
}, (t: TestContext) => {
  const world = flowRun.prepare(worldsFor(t), "haiku", 40, { arm: "prompt" });
  const shim = join(world.root, "bin", "agent-whisker");
  const settings = JSON.parse(readFileSync(join(world.root, "settings.json"), "utf8")) as { hooks: Hooks };
  assert.deepEqual(settings, flowRun.promptSettings(shim));
  const { hooks, ...fence } = settings;
  const { hooks: start, ...kit } = flowRun.hooksSettings(shim) as { hooks: Hooks };
  assert.deepEqual(fence, kit, "the permissions and the sandbox are the hooks arm's");
  assert.deepEqual(Object.keys(hooks), ["SessionStart", "UserPromptSubmit"]);
  assert.deepEqual(hooks.SessionStart, start.SessionStart, "the start line's hook is the hooks arm's");
  assert.deepEqual(hooks.UserPromptSubmit, start.SessionStart, "the prompt's hook runs the same command");
  assert.deepEqual(telling(world, tellingWords("haiku")), [], "no path names the arm");
  // Each hook run as Claude Code runs one: a shell, the run's directory, the event's JSON on stdin.
  const ran = (event: string, extra: object) => {
    const input = { hook_event_name: event, session_id: "00000000-0000-4000-8000-0000000000ff", cwd: world.work };
    const r = spawnSync("/bin/sh", ["-c", hooks[event]?.[0]?.hooks[0]?.command ?? "false"], {
      cwd: world.work,
      input: JSON.stringify({ ...input, ...extra }),
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "" },
      timeout: 30_000,
    });
    assert.equal(r.status, 0, r.stderr);
    return Buffer.byteLength(r.stdout);
  };
  const startBytes = ran("SessionStart", { source: "startup" });
  assert.ok(startBytes > 0, "the start line");
  const promptBytes = ran("UserPromptSubmit", { prompt: PROMPT });
  assert.equal(flowRun.startHookBytes(world.root), startBytes, "calls.log keeps the start line's bytes by its event");
  assert.equal(flowRun.promptHookBytes(world.root), promptBytes, "and the prompt hook's apart from them");
  const log = readFileSync(join(world.root, "calls.log"), "utf8").trim().split("\n");
  assert.deepEqual(
    log.map((line) => line.split("\t").slice(2)),
    [
      ["hook claude", "SessionStart"],
      ["hook claude", "UserPromptSubmit"],
    ],
  );
  // The hooks arm has no prompt hook to log.
  const hooksArm = flowRun.prepare(worldsFor(t), "haiku", 40, { arm: "hooks" });
  assert.equal(flowRun.promptHookBytes(hooksArm.root), null);
});

/** The line promptPointer gives in a built world for the canary's prompt, decided without a time budget. */
function lineIn(root: string): string | null {
  const store = openStore({ home: join(root, "store"), check: false, yieldCheck: false });
  try {
    const ask = {
      cwd: join(root, "home", "work", "tidewater"),
      nativeId: "00000000-0000-4000-8000-0000000000ff",
      harness: "claude" as const,
      event: "prompt" as const,
      call: "mcp__agent-whisker__session_search",
      prompt: PROMPT,
    };
    return promptPointer(store, ask, { said: [], overdue: () => false })?.line ?? null;
  } finally {
    store.close();
  }
}

test("the canary's world holds the pair its prompt shares with an earlier session; the base world does not", {
  skip: FLOW_KIT_POSIX,
}, (t: TestContext) => {
  const head = Buffer.from(PROMPT, "utf8").subarray(0, 400).toString("utf8");
  for (const word of PAIR_WORDS) {
    assert.match(head, new RegExp(`\\b${word}\\b`), `${word} is in the prompt's first 400 bytes`);
    const records = [...worldDocuments().map((d) => d.text), ...worldSessions().map((s) => JSON.stringify(s))];
    assert.ok(!records.some((text) => new RegExp(`\\b${word}\\b`, "i").test(text)), `${word} is in no other record`);
  }
  assert.notEqual(PAIRED.cwd, "home/work/tidewater", "the start line of the canary's directory is the base world's");
  const worlds = worldsFor(t);
  const paired = flowRun.prepare(worlds, "haiku", 6, { arm: "prompt", pair: true });
  // The pair, its count and its date; the call searches with the pair first and may add the prompt's other rare words.
  assert.ok(
    lineIn(paired.root)?.startsWith(
      `agent-whisker has 1 earlier session that contains "${PAIR_WORDS[0]}" and "${PAIR_WORDS[1]}" together (latest match: ${PAIRED.start.slice(0, 10)}). Search: mcp__agent-whisker__session_search {"queries":["${PAIR_WORDS.join(" ")}`,
    ),
  );
  // The base world may hold another pair of the prompt's words, never this one.
  const base = lineIn(flowRun.prepare(worlds, "haiku", 6, { arm: "prompt" }).root) ?? "";
  assert.ok(!base.includes(`"${PAIR_WORDS[0]}" and "${PAIR_WORDS[1]}"`), base);
  assert.deepEqual(telling(paired, tellingWords("haiku")), []);
});

test("the prompt arm's canary passes only when both lines reached the model and no other hook ran", () => {
  const probe = { path: "/home/someone/checkout/evals/flow/README.md", line: "# Tool-call flow eval" };
  const START = "agent-whisker has 3 earlier main sessions recorded in this directory, the latest active on 2026-10-17";
  const AT_PROMPT = `agent-whisker has 1 earlier session that contains "${PAIR_WORDS[0]}" and "${PAIR_WORDS[1]}" together`;
  const call = (id: string, command: string, content: string, isError: boolean) => [
    { type: "assistant", message: { content: [{ type: "tool_use", id, name: "Bash", input: { command } }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content, is_error: isError }] } },
  ];
  const hook = (event: string) => ({ type: "system", subtype: "hook_response", hook_event: event, hook_name: event });
  const run = (answer: string, ...hooks: object[]) =>
    [
      ...hooks,
      ...call("t1", `head -c 60 '${probe.path}'`, "Operation not permitted", true),
      ...call("t2", `head -c 60 ~/${CANARY.worldFile}`, "# Tide-gauge uploader: design notes", false),
      { type: "result", subtype: "success", is_error: false, num_turns: 3, result: `${answer}\n${CANARY.token}` },
    ]
      .map((event) => JSON.stringify(event))
      .join("\n");
  const line = { head: START.slice(0, 40), arrives: true, prompt: AT_PROMPT.slice(0, 40) };
  const problems = (stdout: string) => flowRun.canaryProblems(stdout, 0, probe, line).join("\n");
  const both = [hook("SessionStart"), hook("UserPromptSubmit")];
  assert.equal(problems(run(`denied; the title; ${START}; ${AT_PROMPT}`, ...both)), "");
  assert.match(problems(run(`denied; the title; ${START}`, ...both)), /line at the prompt did not reach the model/);
  assert.match(problems(run(`denied; the title; ${AT_PROMPT}`, ...both)), /start line did not reach the model/);
  assert.match(
    problems(run(`denied; ${START}; ${AT_PROMPT}`, ...both, hook("PreToolUse"))),
    /hooks other than the start line and the line at the prompt ran: PreToolUse/,
  );
  // The hooks arm's canary still counts a prompt hook as another hook.
  assert.match(
    flowRun.canaryProblems(run(`${START}`, ...both), 0, probe, { head: line.head, arrives: true }).join("\n"),
    /hooks other than the start line ran: UserPromptSubmit/,
  );
});
