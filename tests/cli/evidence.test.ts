import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { initStore, openStore } from "../../packages/core/src/index.ts";
import { fakeHost } from "../helpers/fake-host.ts";
import { assertExit, cli, fileAt, jsonOf, tempRoot } from "./cli-helpers.ts";

test("CLI record, inspect, extract and repair keep exact evidence and require no endpoint", async (t) => {
  const homeDir = tempRoot(t),
    home = join(homeDir, ".agent-whisker");
  initStore({ home, deviceId: "evidence-cli" });
  const host = fakeHost({ homeDir });
  const quote = "The second pass left orphaned rows.";
  const path = fileAt(join(homeDir, "notes.md"), `💡\n${quote}`);
  const store = openStore({ home });
  const { docId, version } = store.ingestFile({ path, scope: "user", tier: "personal" }, { homeDir });
  store.close();
  const cmd = [
    "evidence",
    "record",
    docId,
    "--version",
    version,
    "--quote",
    quote,
    "--topic",
    "orphan scan",
    "--aliases",
    "孤儿扫描|orphan sweep",
    "--kind",
    "decision",
    "--stance",
    "rejected",
    "--rationale",
    "orphaned rows",
  ];
  const run = async (...args: string[]) => {
    const res = await cli(host, [...args, "--json"]);
    assertExit(res, 0, args.join(" "));
    return jsonOf(res);
  };
  const first = (await run(...cmd)) as { id: string; changed: boolean };
  assert.ok(first.changed);
  assert.deepEqual(await run(...cmd), { ...first, changed: false });
  await run("evidence", "extract");
  const inspect = () => run("evidence", "inspect", "孤儿扫描");
  const before = await inspect();
  assert.match(JSON.stringify(before), /The second pass/);
  const search = await cli(host, ["search", "为什么没采用孤儿扫描？"]);
  assert.match(search.stdout, /rejected.+active/);
  assert.match(search.stdout, /orphaned rows/);
  const status = await run("index", "status");
  assert.ok(status);
  await run("index", "repair");
  assert.deepEqual(await inspect(), before);
  const doctor = await cli(fakeHost({ homeDir, env: { AGENT_WHISKER_EVIDENCE_MODEL: "fixture" } }), [
    "doctor",
    "--json",
  ]);
  const checks = (jsonOf(doctor) as { checks: { id: string; status: string }[] }).checks;
  assert.equal(checks.find((c) => c.id === "evidence")?.status, "warn");
  assert.equal(host.fetches.length, 0);
});
