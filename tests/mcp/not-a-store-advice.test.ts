// MCP's fixed NotAStore text ("... run: agent-whisker init") is used only for a directory that is no store. For a
// store of an earlier format (journal.db user_version 2 or 1) the tool result is `NotAStore: <core's message>`, which
// says the store is converted once and carries no init advice. isError is true in every case.
import assert from "node:assert/strict";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { dirAt, tempRoot } from "../cli/cli-helpers.ts";
import { writeFormatV1Store, writePreV1Store } from "../core/store-helpers.ts";
import { fakeHost } from "../helpers/fake-host.ts";
import { NOT_A_STORE_TEXT, startServer } from "./mcp-helpers.ts";

test("no store: the fixed text, isError", async (t: TestContext) => {
  const homeDir = dirAt(tempRoot(t), "home");
  const client = startServer(t, fakeHost({ homeDir, cwd: homeDir }));
  await client.initialize();
  const outcome = await client.call("library_catalog", {});
  assert.deepEqual({ isError: outcome.isError, text: outcome.text }, { isError: true, text: NOT_A_STORE_TEXT });
  await client.end();
});

for (const [name, write, version] of [
  ["format v1 (journal user_version 2)", writeFormatV1Store, 2],
  ["a store from before format v1 (journal user_version 1)", writePreV1Store, 1],
] as const) {
  test(`${name}: NotAStore with core's message and no init advice`, async (t: TestContext) => {
    const homeDir = dirAt(tempRoot(t), "home");
    write(join(homeDir, ".agent-whisker"));
    const client = startServer(t, fakeHost({ homeDir, cwd: homeDir }));
    await client.initialize();
    for (const [tool, args] of [
      ["library_catalog", {}],
      ["session_search", {}],
    ] as const) {
      const outcome = await client.call(tool, args);
      assert.equal(outcome.isError, true, `${tool}: ${outcome.text}`);
      assert.match(outcome.text, /^NotAStore: /, `version ${version}: ${outcome.text}`);
      assert.match(outcome.text, new RegExp(`journal\\.db has format ${version}`), outcome.text);
      assert.doesNotMatch(outcome.text, /agent-whisker init/);
      assert.notEqual(outcome.text, NOT_A_STORE_TEXT);
    }
    await client.end();
  });
}
