import assert from "node:assert/strict";
import { test } from "node:test";
import { cli, jsonOf } from "../cli/cli-helpers.ts";
import { assertNoHandleHeld } from "../helpers/fake-embed.ts";
import { ingest, setup, state, until, withStore } from "./helpers.ts";

test("the service harvests locally and only runs the model in bounded, explicitly enabled rounds", async (t) => {
  const env = setup(t);
  for (const file of ["one", "two", "three"]) ingest(env.home, file);
  const config = {
    AGENT_WHISKER_EVIDENCE_URL: "https://example.invalid/chat/completions",
    AGENT_WHISKER_EVIDENCE_MODEL: "test",
  };
  const plain = env.host({ env: config });
  const first = env.start(plain);
  await until(() => state(env.home).lastResult !== null, "local round");
  await first.stop();
  assert.equal(plain.fetches.length, 0);
  const host = env.host({
    env: { ...config, AGENT_WHISKER_EVIDENCE_BACKGROUND: "1" },
    fetch: async () => {
      assertNoHandleHeld(env.home);
      const records = [{ quote: "Service index fixture.", topic: "fixture", kind: "finding", stance: "observed" }];
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ records }) } }] }));
    },
  });
  const running = env.start(host);
  await until(() => state(env.home).lastEvidence?.state === "done", "all proposals");
  await running.stop();
  assert.equal(host.fetches.length, 3);
  assert.equal(state(env.home).lastEvidence?.scanned, 1);
  const status = await cli(host, ["service", "status"]);
  assert.match(status.stdout, /evidence done, 1 passage scanned, 1 new proposal/);
  const json = jsonOf(await cli(host, ["service", "status", "--json"])) as { state: { lastEvidence: unknown } };
  assert.deepEqual(json.state.lastEvidence, state(env.home).lastEvidence);
  const results = withStore(env.home, (s) => s.inspectEvidence({ scopes: ["user"], maxTier: "personal" }));
  assert.equal(results.length, 3);
  assert.ok(results.every((r) => r.validity === "proposed"));
});
