// A session whose user entries are all Claude Code local commands, through `agent-whisker sessions`: neither the text
// nor the --json answer of a read around a hidden entry, nor a listing, carries the hidden entries' text; the title is
// empty. Made-up session files under a fake home in the temporary directory.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import { initStore } from "../../packages/core/src/index.ts";
import { fakeHost } from "../helpers/fake-host.ts";
import { assertExit, cli, dirAt, jsonOf, memoryKeyStore, tempRoot } from "./cli-helpers.ts";

const NATIVE = "7c0e2d3c-0000-4000-8000-000000000007";

/** Text that only the hidden entries hold. */
const SENTINEL = "zebrasentinel";

/** One Claude Code line of role at the given minute, as JSON. */
function claudeLine(minute: number, role: "user" | "assistant", text: string): string {
  const timestamp = new Date(Date.UTC(2026, 2, 3, 10, minute)).toISOString();
  const content = role === "user" ? text : [{ type: "text", text }];
  return JSON.stringify({ type: role, sessionId: NATIVE, cwd: "/tmp/commands", timestamp, message: { role, content } });
}

test("sessions read around a hidden entry of a commands-only session prints none of its text", async (t: TestContext) => {
  const root = tempRoot(t);
  const homeDir = dirAt(root, "home");
  initStore({ home: join(homeDir, ".agent-whisker"), deviceId: "cli-test" });
  const file = join(homeDir, ".claude", "projects", "-tmp-commands", `${NATIVE}.jsonl`);
  mkdirSync(dirname(file), { recursive: true });
  const lines = [
    claudeLine(0, "user", `<command-name>/${SENTINEL}</command-name>\n<command-message>${SENTINEL}</command-message>`),
    claudeLine(1, "assistant", "Model set."),
    claudeLine(2, "user", `<local-command-stdout>${SENTINEL} output</local-command-stdout>`),
    claudeLine(3, "assistant", "Done."),
  ];
  writeFileSync(file, `${lines.join("\n")}\n`);
  const host = fakeHost({ homeDir, cwd: dirAt(root, "elsewhere") });
  const keyStore = memoryKeyStore();
  const run = (argv: string[]) => cli(host, argv, { keyStore });
  assertExit(await run(["sessions", "sync"]), 0, "sessions sync");
  for (const at of ["0", "2"]) {
    for (const json of [false, true]) {
      const read = await run([
        "sessions",
        "read",
        NATIVE,
        "--at",
        at,
        "--before",
        "1",
        "--after",
        "1",
        ...(json ? ["--json"] : []),
      ]);
      assertExit(read, 0, `read --at ${at}`);
      assert.ok(!`${read.stdout}${read.stderr}`.includes(SENTINEL), read.stdout);
      if (json) assert.equal((jsonOf(read) as { title: string }).title, "");
    }
  }
  const listed = await run(["sessions", "search", "--json"]);
  assertExit(listed, 0, "sessions search");
  assert.ok(!listed.stdout.includes(SENTINEL), listed.stdout);
});
