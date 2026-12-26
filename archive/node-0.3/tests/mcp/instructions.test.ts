// Tests that buildInstructions logs why the map was left out: any failure but a home that is not a store yet, a
// StoreError included, reaches host.err with its code, while the instructions fall back to the base guidance.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { agentsSetting } from "../../packages/core/src/index.ts";
import { buildInstructions, INSTRUCTIONS_TEXT } from "../../packages/mcp/src/instructions.ts";
import { fakeHost } from "../helpers/fake-host.ts";
import { library } from "./mcp-helpers.ts";

test("a StoreError while building the map is logged with its code and gives base guidance", (t) => {
  const lib = library(t);
  const host = fakeHost({ homeDir: lib.homeDir });
  const text = buildInstructions(lib.home, host, { ok: false, why: "made-up agents setting" });
  assert.equal(text, INSTRUCTIONS_TEXT);
  const logged = host.stderr.join("");
  assert.match(
    logged,
    /^agent-whisker mcp: the map for the instructions failed: InvalidArgument: made-up agents setting/u,
  );
  assert.match(logged, /^[^\n]+\n$/u, "one line");
});

test("a home that is not a store yet gives base guidance without a log line", (t) => {
  const lib = library(t);
  const host = fakeHost({ homeDir: lib.homeDir });
  const text = buildInstructions(join(lib.homeDir, "not-a-store"), host, agentsSetting(undefined));
  assert.equal(text, INSTRUCTIONS_TEXT);
  assert.deepEqual(host.stderr, []);
});

test("a working store builds the map and logs nothing", (t) => {
  const lib = library(t);
  const host = fakeHost({ homeDir: lib.homeDir });
  const text = buildInstructions(lib.home, host, agentsSetting(undefined));
  assert.notEqual(text, INSTRUCTIONS_TEXT);
  assert.deepEqual(host.stderr, []);
});
