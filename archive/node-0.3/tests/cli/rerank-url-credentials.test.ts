import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { LAUNCHER_URLS, launcherUrlRefusal } from "../../packages/cli/src/install/wrapper.ts";
import { EXTRACT_ENV } from "../../packages/core/src/index.ts";
import { fakeHost } from "../helpers/fake-host.ts";
import { memoryKeyStore } from "./cli-helpers.ts";
import { fakeMachine, installJson, launcherOf, MADE_UP_MACOS, machineCli } from "./fake-machine.ts";

const NAMES = [
  "key",
  "api_key",
  "apikey",
  "api-key",
  "token",
  "access_token",
  "secret",
  "password",
  "sig",
  "signature",
  "auth",
];
const VALUE = "MADEUPVALUE";

/** The name in lower, upper and mixed case (every other character upper case). */
const cases = (name: string) => [
  name,
  name.toUpperCase(),
  [...name].map((char, i) => (i % 2 === 0 ? char.toLowerCase() : char.toUpperCase())).join(""),
];

test("install refuses a rerank URL whose query holds a credential, in any case, and shows no value", async (t) => {
  for (const name of NAMES) {
    for (const spelled of cases(name)) {
      const machine = fakeMachine(t);
      const url = `https://rerank.example/v1?${spelled}=${VALUE}`;
      const host = machine.host({ env: { AGENT_WHISKER_RERANK_URL: url } });
      const refused = await installJson(host, ["--apply", "wrapper"], { keyStore: memoryKeyStore() });
      const label = `${spelled}: ${refused.byId.wrapper?.detail}`;
      assert.equal(refused.byId.wrapper?.status, "failed", label);
      assert.match(refused.byId.wrapper?.detail ?? "", /AGENT_WHISKER_RERANK_KEY/, label);
      assert.equal(refused.result.stdout.includes(VALUE), false, `${spelled}: the value is shown`);
      assert.equal(existsSync(launcherOf(machine.homeDir)), false, `${spelled}: a launcher was written`);
    }
  }
});

test("a credential named among other parameters, or after another, is refused too", async (t) => {
  for (const query of [`model=x&token=${VALUE}`, `Api_Key=${VALUE}&model=x`, `a=1&b=2&SIG=${VALUE}`]) {
    const machine = fakeMachine(t);
    const host = machine.host({ env: { AGENT_WHISKER_RERANK_URL: `https://rerank.example/v1?${query}` } });
    const refused = await installJson(host, ["--apply", "wrapper"], { keyStore: memoryKeyStore() });
    assert.equal(refused.byId.wrapper?.status, "failed", query);
    assert.equal(refused.result.stdout.includes(VALUE), false);
    assert.equal(existsSync(launcherOf(machine.homeDir)), false);
  }
});

test("a query without a credential passes", { skip: MADE_UP_MACOS }, async (t) => {
  for (const query of ["api-version=2", "model=x", "api-version=2&model=x"]) {
    const machine = fakeMachine(t);
    const url = `https://rerank.example/v1?${query}`;
    const host = machine.host({ env: { AGENT_WHISKER_RERANK_URL: url } });
    const applied = await installJson(host, ["--apply", "wrapper"], { keyStore: memoryKeyStore() });
    assert.equal(applied.byId.wrapper?.status, "applied", `${query}: ${applied.byId.wrapper?.detail}`);
    assert.ok(readFileSync(launcherOf(machine.homeDir), "utf8").includes(url));
  }
});

test("a launcher that already carries such a URL is not rewritten, and doctor warns without the value", {
  skip: MADE_UP_MACOS,
}, async (t) => {
  const machine = fakeMachine(t);
  const path = launcherOf(machine.homeDir);
  const store = memoryKeyStore();
  // A launcher exactly as install writes it, made while the check did not exist: written for a harmless query, then
  // the carried query is changed in place (the text install wrote is otherwise untouched).
  const first = machine.host({ env: { AGENT_WHISKER_RERANK_URL: "https://rerank.example/v1?api-version=2" } });
  assert.equal((await installJson(first, ["--apply", "wrapper"], { keyStore: store })).byId.wrapper?.status, "applied");
  const harmless = readFileSync(path, "utf8");
  const own = harmless.replace("api-version=2", `token=${VALUE}`);
  assert.notEqual(own, harmless);
  writeFileSync(path, own, { mode: 0o755 });

  const planned = await installJson(machine.host(), [], { keyStore: store });
  assert.notEqual(planned.byId.wrapper?.status, "failed", planned.byId.wrapper?.detail ?? "");
  assert.equal(planned.result.stdout.includes(VALUE), false);
  const applied = await installJson(machine.host(), ["--apply", "wrapper"], { keyStore: store });
  assert.notEqual(applied.byId.wrapper?.status, "failed", applied.byId.wrapper?.detail ?? "");
  assert.equal(applied.result.stdout.includes(VALUE), false);
  assert.equal(readFileSync(path, "utf8"), own, "the launcher is kept as it is");

  const json = await machineCli(machine.host(), ["doctor", "--json"], { keyStore: store });
  const checks = JSON.parse(json.stdout).checks as { id: string; status: string; detail: string }[];
  const warned = checks.filter(
    (check) => check.status === "warn" && /token|credential|secret|query/i.test(check.detail),
  );
  assert.ok(warned.length > 0, JSON.stringify(checks.map((check) => [check.id, check.status])));
  assert.equal(json.stdout.includes(VALUE), false, "--json shows the value");
  const text = await machineCli(machine.host(), ["doctor"], { keyStore: store });
  assert.equal(text.stdout.includes(VALUE) || text.stderr.includes(VALUE), false, "text shows the value");
  assert.match(text.stdout, /token|credential|query/i);
  assert.equal(readFileSync(path, "utf8"), own);
});

test("the CLI launcher refuses credentials in AGENT_WHISKER_EXTRACT_URL", () => {
  assert.ok(LAUNCHER_URLS.some((u) => u.name === EXTRACT_ENV.url));
  const host = fakeHost({
    homeDir: "/Users/test",
    env: { [EXTRACT_ENV.url]: "https://extract.example/v1/chat?api_key=sk-secret" },
  });
  const refusal = launcherUrlRefusal(host, {}, "/Users/test/.local/bin/agent-whisker");
  assert.ok(refusal !== null);
  assert.match(refusal.detail, /AGENT_WHISKER_EXTRACT_URL/);
  assert.doesNotMatch(refusal.detail, /sk-secret/);
});
