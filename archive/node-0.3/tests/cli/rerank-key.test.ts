// Tests for where the rerank gateway key is kept: in the key store, never in the launcher, with the address it is for;
// how install moves a key out of a launcher that holds one, when search reads the key store, which address a kept key
// goes to, the warning for a plain-http address, the refusal of a credential in the rerank URL, and what the file
// key store's set clears first.
// Every key here is made up. No test runs /usr/bin/security: the Keychain implementation runs against fakeKeychain's
// command table, and the file implementation writes under the test's temporary directory. Requests go to fake fetches.
import assert from "node:assert/strict";
import { chmodSync, existsSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import * as keystore from "../../packages/cli/src/keystore.ts";
import { ingestScoped, setupSearch } from "../core/search-helpers.ts";
import { judgeFetch, TEST_RERANK_ENV } from "../helpers/fake-gateway.ts";
import { type FakeHost, fakeHost } from "../helpers/fake-host.ts";
import { startServer } from "../mcp/mcp-helpers.ts";
import { cli, fakeKeychain, fileAt, memoryKeyStore, securityTable, tempRoot } from "./cli-helpers.ts";
import { fakeMachine, installJson, launcherOf, MADE_UP_MACOS, MAIN_TS, machineCli } from "./fake-machine.ts";

/** A made-up key with characters base64url does not have, a space and shell syntax among them. */
const KEY = "sk-made.up:Key+with/slash=and~tilde !#%&*()[]{}|;,<>?@^'\"$`\\end";

/** A part of KEY that JSON output would show unescaped if it showed the key. */
const KEY_MARK = "sk-made.up:Key+with/slash";

/** Where the key store keeps the rerank key. */
const ACCOUNT = "rerank-key";

/** The fake gateway's URL and its origin, the address install keeps a key for. */
const JUDGE_URL = TEST_RERANK_ENV.AGENT_WHISKER_RERANK_URL;
const ORIGIN = "https://judge.test";

/** The launcher as install wrote it while it carried the key: the URL line, then the key line, quoted as it did. */
function launcherWithKey(node: string, key: string): string {
  const quoted = `'${key.replaceAll("'", "'\\''")}'`;
  const carried = (name: string, value: string) =>
    `if [ "\${${name}+set}" != set ]; then ${name}=${value}; fi; export ${name}`;
  return `${[
    "#!/bin/sh",
    carried("AGENT_WHISKER_RERANK_URL", `'${TEST_RERANK_ENV.AGENT_WHISKER_RERANK_URL}'`),
    carried("AGENT_WHISKER_RERANK_KEY", quoted),
    `exec "${node}" "${MAIN_TS}" "$@"`,
  ].join("\n")}\n`;
}

/** A store with one open note that `lantern` finds and one personal note that `privateword` finds. */
function library(t: TestContext): { dir: string; home: string } {
  const { dir, home, store } = setupSearch(t);
  ingestScoped(store, dir, "open", "lantern marker\n");
  ingestScoped(store, dir, "private", "privateword marker\n", { tier: "personal" });
  return { dir, home };
}

/** The authorization headers of the requests a host sent, one per request. */
const sentKeys = (host: FakeHost) => host.fetches.map((request) => request.headers.authorization);

/** The command the texts give for keeping a key for the address now configured. */
const GIVE_KEY = 'read -rs key && AGENT_WHISKER_RERANK_KEY="$key" agent-whisker install --apply wrapper; unset key';

/** doctor's rerank row. */
type RerankRow = { id: string; status: string; detail: string; key?: { kept: boolean; origin: string | null } };

async function rerankRow(host: FakeHost, store: keystore.KeyStore): Promise<RerankRow> {
  const doctor = await machineCli(host, ["doctor", "--json"], { keyStore: store });
  const row = (JSON.parse(doctor.stdout).checks as RerankRow[]).find((check) => check.id === "rerank");
  assert.ok(row !== undefined, doctor.stdout);
  assert.equal(doctor.stdout.includes(KEY_MARK), false);
  return row;
}

/** A library search with TEST_RERANK_ENV and env over it: the authorization headers sent, and whether it reranked. */
async function searchWith(
  t: TestContext,
  store: keystore.KeyStore,
  env: Record<string, string>,
): Promise<{ keys: (string | undefined)[]; applied: boolean }> {
  const { dir, home } = library(t);
  const host = fakeHost({
    homeDir: dir,
    env: { AGENT_WHISKER_HOME: home, ...TEST_RERANK_ENV, ...env },
    fetch: judgeFetch(() => 0.9),
  });
  const result = await cli(host, ["search", "lantern", "--json"], { keyStore: store });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout.includes(KEY_MARK), false);
  return { keys: sentKeys(host), applied: JSON.parse(result.stdout).rerank.applied };
}

// The address a key is kept for is the origin of the rerank URL install keeps it with: scheme, host and port. A search
// sends the kept key there and nowhere else, whatever the path; to another origin it sends no key and still reranks
// when the reranker answers without one. A key the environment sets is sent wherever the URL points, as before.
test("a kept key is sent only to the scheme, host and port it was kept for", { skip: MADE_UP_MACOS }, async (t) => {
  const machine = fakeMachine(t);
  const store = memoryKeyStore();
  const installer = machine.host({ env: { ...TEST_RERANK_ENV, AGENT_WHISKER_RERANK_KEY: KEY } });
  const applied = await installJson(installer, ["--apply", "wrapper"], { keyStore: store });
  assert.equal(applied.byId.wrapper?.status, "applied", applied.byId.wrapper?.detail ?? "");

  for (const url of ["https://judge.test/v2/rerank?x=1", "https://JUDGE.test:443/v1/rerank"]) {
    assert.deepEqual(await searchWith(t, store, { AGENT_WHISKER_RERANK_URL: url }), {
      keys: [`Bearer ${KEY}`],
      applied: true,
    });
  }
  for (const url of [
    "https://other-judge.test/v1/rerank",
    "http://judge.test/v1/rerank",
    "https://judge.test:8443/v1/rerank",
    "http://127.0.0.1:9/v1/rerank",
  ]) {
    assert.deepEqual(
      await searchWith(t, store, { AGENT_WHISKER_RERANK_URL: url }),
      { keys: [undefined], applied: true },
      url,
    );
  }
  assert.deepEqual(
    await searchWith(t, store, {
      AGENT_WHISKER_RERANK_URL: "https://other-judge.test/v1/rerank",
      AGENT_WHISKER_RERANK_KEY: "sk-made-up-runtime",
    }),
    { keys: ["Bearer sk-made-up-runtime"], applied: true },
    "the environment's key goes where the URL points",
  );
  assert.match(
    applied.byId.wrapper?.detail ?? "",
    /the rerank key is in the key store, for https:\/\/judge\.test(;|$)/,
  );
});

// After the URL moves to another address, install and doctor say in one sentence that the kept key is not sent there
// and how to give one for it, showing the origins only; a key given with the new address replaces the kept one. A key
// moved out of an old launcher is kept for that launcher's own URL, the address it was sent to, not the new one.
test("install and doctor say when the kept key is for another address", { skip: MADE_UP_MACOS }, async (t) => {
  const machine = fakeMachine(t);
  const store = memoryKeyStore();
  const first = machine.host({ env: { ...TEST_RERANK_ENV, AGENT_WHISKER_RERANK_KEY: KEY } });
  assert.equal((await installJson(first, ["--apply", "wrapper"], { keyStore: store })).byId.wrapper?.status, "applied");
  const other = {
    ...TEST_RERANK_ENV,
    AGENT_WHISKER_RERANK_URL: "https://other-judge.test/v1/rerank?tenant=made-up-query",
  };
  const note = `the rerank key in the key store is kept for https://judge.test, so it is not sent to https://other-judge.test; give the key for that address with: ${GIVE_KEY}`;

  const moved = await installJson(machine.host({ env: other }), ["--apply", "wrapper"], { keyStore: store });
  assert.equal(moved.byId.wrapper?.status, "applied", moved.byId.wrapper?.detail ?? "");
  assert.ok(moved.byId.wrapper?.detail.includes(note), moved.byId.wrapper?.detail);
  const again = await installJson(machine.host(), [], { keyStore: store });
  assert.equal(again.byId.wrapper?.status, "ok", again.byId.wrapper?.detail ?? "");
  assert.ok(again.byId.wrapper?.detail.includes(note), again.byId.wrapper?.detail);
  const row = await rerankRow(machine.host({ env: other, fetch: judgeFetch(() => 0.9) }), store);
  assert.equal(row.status, "ok", "the reranker answered without the key");
  assert.ok(row.detail.endsWith(`; ${note}`), row.detail);
  for (const text of [moved.result.stdout, again.result.stdout, row.detail]) {
    assert.equal(text.includes(KEY_MARK) || text.includes("made-up-query") || text.includes("/v1/rerank"), false);
  }

  const given = machine.host({ env: { ...other, AGENT_WHISKER_RERANK_KEY: "sk-made-up-other" } });
  const replaced = await installJson(given, ["--apply", "wrapper"], { keyStore: store });
  assert.equal(replaced.byId.wrapper?.status, "applied", replaced.byId.wrapper?.detail ?? "");
  assert.equal(replaced.byId.wrapper?.detail.includes("is not sent"), false, replaced.byId.wrapper?.detail);
  assert.deepEqual(await searchWith(t, store, other), { keys: ["Bearer sk-made-up-other"], applied: true });
  assert.deepEqual(await searchWith(t, store, {}), { keys: [undefined], applied: true }, "one key is kept");
  assert.match(
    (await rerankRow(machine.host({ env: other, fetch: judgeFetch(() => 0.9) }), store)).detail,
    /^test\/judge \(rerank format\): \d+ ms$/,
  );

  const old = fakeMachine(t);
  fileAt(launcherOf(old.homeDir), launcherWithKey(old.node26, KEY));
  const oldStore = memoryKeyStore();
  const out = await installJson(old.host({ env: other }), ["--apply", "wrapper"], { keyStore: oldStore });
  assert.equal(out.byId.wrapper?.status, "applied", out.byId.wrapper?.detail ?? "");
  assert.deepEqual(keystore.getRerankKey(oldStore), { key: KEY, origin: "https://judge.test" });
  assert.ok(out.byId.wrapper?.detail.includes(note), out.byId.wrapper?.detail);
});

// A key an earlier version kept has no address with it, and the store cannot tell which address it was given for:
// binding it to whatever URL is configured at upgrade would guess, and the guess is wrong exactly when the URL moved
// before the upgrade. So it is sent nowhere, never rebound on its own, and install and doctor say how to give it again.
// A caller learns from the row whether a key is kept and for which origin, so it runs no key store command itself.
test("doctor's rerank row says whether a key is kept and for which origin", { skip: MADE_UP_MACOS }, async (t) => {
  const machine = fakeMachine(t);
  const store = memoryKeyStore();
  const asking = () => machine.host({ env: TEST_RERANK_ENV, fetch: judgeFetch(() => 0.9) });
  assert.deepEqual((await rerankRow(asking(), store)).key, { kept: false, origin: null });
  const giving = machine.host({ env: { ...TEST_RERANK_ENV, AGENT_WHISKER_RERANK_KEY: KEY } });
  assert.equal(
    (await installJson(giving, ["--apply", "wrapper"], { keyStore: store })).byId.wrapper?.status,
    "applied",
  );
  assert.deepEqual((await rerankRow(asking(), store)).key, { kept: true, origin: "https://judge.test" });
  const fromEnvironment = { ...TEST_RERANK_ENV, AGENT_WHISKER_RERANK_KEY: KEY };
  const row = await rerankRow(machine.host({ env: fromEnvironment, fetch: judgeFetch(() => 0.9) }), store);
  assert.equal(row.key, undefined, "the key store is not read when the environment gives the key");
});

test("a key kept without its address is sent nowhere until it is given again", { skip: MADE_UP_MACOS }, async (t) => {
  const machine = fakeMachine(t);
  const store = memoryKeyStore();
  const earlier = Buffer.from(KEY, "utf8").toString("base64url");
  store.entries.set(ACCOUNT, earlier);
  assert.deepEqual(await searchWith(t, store, {}), { keys: [undefined], applied: true });
  assert.deepEqual(keystore.getRerankKey(store), { key: KEY, origin: null }, "the earlier form is still read");
  const note = `the rerank key in the key store has no address kept with it (an earlier version kept it), so it is not sent; give it again with: ${GIVE_KEY}`;

  const looked = await installJson(machine.host({ env: TEST_RERANK_ENV }), ["--apply", "wrapper"], { keyStore: store });
  assert.equal(looked.byId.wrapper?.status, "applied", looked.byId.wrapper?.detail ?? "");
  assert.ok(looked.byId.wrapper?.detail.includes(note), looked.byId.wrapper?.detail);
  const row = await rerankRow(machine.host({ env: TEST_RERANK_ENV, fetch: judgeFetch(() => 0.9) }), store);
  assert.ok(row.detail.endsWith(`; ${note}`), row.detail);
  assert.equal(store.entries.get(ACCOUNT), earlier, "nothing rebinds it");
  assert.equal(
    store.calls.some((call) => call.op === "set"),
    false,
  );

  const given = machine.host({ env: { ...TEST_RERANK_ENV, AGENT_WHISKER_RERANK_KEY: KEY } });
  assert.equal((await installJson(given, ["--apply", "wrapper"], { keyStore: store })).byId.wrapper?.status, "applied");
  assert.deepEqual(keystore.getRerankKey(store), { key: KEY, origin: "https://judge.test" });
  assert.deepEqual(await searchWith(t, store, {}), { keys: [`Bearer ${KEY}`], applied: true });
});

// A key needs an address to be kept for: without an http or https rerank URL install keeps none and says what to set.
test("install keeps no rerank key without an http or https address for it", async (t) => {
  for (const env of [{}, { AGENT_WHISKER_RERANK_URL: "judge.test/v1/rerank" }, { AGENT_WHISKER_RERANK_URL: "" }]) {
    const machine = fakeMachine(t);
    const store = memoryKeyStore();
    const host = machine.host({ env: { ...env, AGENT_WHISKER_RERANK_KEY: KEY } });
    const result = await installJson(host, ["--apply", "wrapper"], { keyStore: store });
    assert.equal(result.byId.wrapper?.status, "failed", JSON.stringify(env));
    assert.equal(
      result.byId.wrapper?.detail,
      "no http or https AGENT_WHISKER_RERANK_URL says which address the rerank key is for; refused: give the key in AGENT_WHISKER_RERANK_KEY together with AGENT_WHISKER_RERANK_URL, the http or https address install keeps it for",
    );
    assert.equal(result.result.stdout.includes(KEY_MARK), false);
    assert.equal(
      store.calls.some((call) => call.op === "set"),
      false,
    );
    assert.equal(existsSync(launcherOf(machine.homeDir)), false);
  }
});

// Plain http to another machine carries queries, passages and any key unencrypted: doctor's rerank row warns and the
// install step says so, naming only the origin, while still reranking and writing the launcher; loopback and https are
// quiet.
test("doctor and install warn of a plain-http rerank address to another machine", async (t) => {
  const warning = (origin: string) =>
    `the rerank address ${origin} is plain http to another machine, so queries, passages and any key travel unencrypted; an https or loopback address avoids that`;
  for (const [url, origin] of [
    ["http://reranker.lan:8080/v1/rerank?api-version=made-up-query", "http://reranker.lan:8080"],
    ["http://192.168.1.20/v1/rerank", "http://192.168.1.20"],
    ["http://localhost:8080/v1/rerank", null],
    ["http://127.1.2.3/v1/rerank", null],
    ["http://[::1]:8080/v1/rerank", null],
    ["https://reranker.lan/v1/rerank", null],
  ] as const) {
    const machine = fakeMachine(t);
    const env = { ...TEST_RERANK_ENV, AGENT_WHISKER_RERANK_URL: url };
    const row = await rerankRow(machine.host({ env, fetch: judgeFetch(() => 0.9) }), memoryKeyStore());
    const step = (await installJson(machine.host({ env }), [], { keyStore: memoryKeyStore() })).byId.wrapper;
    assert.equal(step?.status, "pending", url);
    if (origin === null) {
      assert.deepEqual([row.status, row.detail.includes("plain http")], ["ok", false], url);
      assert.equal(step?.detail.includes("plain http"), false, url);
    } else {
      assert.deepEqual([row.status, row.detail], ["warn", `test/judge (rerank format): 0 ms; ${warning(origin)}`], url);
      assert.ok(step?.detail.includes(warning(origin)), step?.detail);
      assert.equal(step?.detail.includes("made-up-query") || step?.detail.includes("/v1/rerank"), false);
    }
  }
});

// The key goes into the key store at `install --apply wrapper`, not into the launcher, and comes back byte for byte for
// a search whose environment has none: through the Keychain (on security's stdin, as base64url, so the line security
// reads cannot be split or ended by the key) and through the file implementation.
test("a rerank key with any characters is kept in the key store, not the launcher, and sent as it was", {
  skip: MADE_UP_MACOS,
}, async (t) => {
  for (const kind of ["keychain", "file"] as const) {
    const machine = fakeMachine(t);
    const keychain = fakeKeychain();
    const keychainHost = fakeHost({ homeDir: machine.homeDir, commands: keychain.table });
    const store =
      kind === "keychain" ? keystore.keychainKeyStore(keychainHost) : keystore.fileKeyStore(join(machine.root, "keys"));
    const installer = machine.host({ env: { ...TEST_RERANK_ENV, AGENT_WHISKER_RERANK_KEY: KEY } });
    const applied = await installJson(installer, ["--apply", "wrapper"], { keyStore: store });
    assert.equal(applied.byId.wrapper?.status, "applied", applied.byId.wrapper?.detail ?? "");
    assert.equal(applied.result.stdout.includes(KEY_MARK), false, "install does not print the key");
    const launcher = readFileSync(launcherOf(machine.homeDir), "utf8");
    assert.equal(launcher.includes("AGENT_WHISKER_RERANK_KEY"), false, launcher);
    assert.equal(launcher.includes(KEY_MARK), false);
    assert.ok(launcher.includes("AGENT_WHISKER_RERANK_URL"), "the other rerank settings are still carried");
    assert.equal(statSync(launcherOf(machine.homeDir)).mode & 0o777, 0o755, "the launcher holds no secret");
    const again = await installJson(installer, [], { keyStore: store });
    assert.equal(again.byId.wrapper?.status, "ok", again.byId.wrapper?.detail ?? "");
    assert.match(again.byId.wrapper?.detail ?? "", /the rerank key is in the key store/);

    const { dir, home } = library(t);
    const searcher = fakeHost({
      homeDir: dir,
      env: { AGENT_WHISKER_HOME: home, ...TEST_RERANK_ENV },
      fetch: judgeFetch(() => 0.9),
    });
    const found = await cli(searcher, ["search", "lantern", "--json"], { keyStore: store });
    assert.equal(found.code, 0, found.stderr);
    assert.equal(JSON.parse(found.stdout).rerank.applied, true, kind);
    assert.deepEqual(sentKeys(searcher), [`Bearer ${KEY}`], kind);
    assert.equal(found.stdout.includes(KEY_MARK), false);

    if (kind === "keychain") {
      assert.equal(keychain.items.size, 1);
      for (const call of keychainHost.calls) {
        assert.ok(
          call.args.every((arg) => !arg.includes(KEY_MARK)),
          "the key is in no argument",
        );
        assert.equal(call.input?.includes(KEY_MARK) ?? false, false, "nor, as it is, on standard input");
      }
    }
  }
});

// A launcher written while install carried the key: install and doctor say so without showing it, applying stores the
// key and reads it back before the launcher is rewritten without it, and a failure on the way leaves the launcher as
// it was, so the key is never only in neither place.
test("install moves the key out of a launcher that holds it, the key store first", {
  skip: MADE_UP_MACOS,
}, async (t) => {
  const machine = fakeMachine(t);
  const path = launcherOf(machine.homeDir);
  const old = launcherWithKey(machine.node26, KEY);
  fileAt(path, old);
  chmodSync(path, 0o700);
  const host = machine.host({ env: TEST_RERANK_ENV });

  const looked = await installJson(host, [], { keyStore: memoryKeyStore() });
  assert.equal(looked.byId.wrapper?.status, "pending");
  assert.match(looked.byId.wrapper?.detail ?? "", /holds the rerank key in plain text/);
  assert.equal(looked.result.stdout.includes(KEY_MARK), false);

  const doctor = await machineCli(host, ["doctor", "--json"], { keyStore: memoryKeyStore() });
  const row = (JSON.parse(doctor.stdout).checks as { id: string; status: string; detail: string }[]).find(
    (check) => check.id === "wrapper",
  );
  assert.equal(row?.status, "warn");
  assert.match(row?.detail ?? "", /AGENT_WHISKER_RERANK_KEY in plain text.*agent-whisker install --apply wrapper/);
  assert.equal(doctor.stdout.includes(KEY_MARK), false);

  const refusing = memoryKeyStore({
    onSet: () => {
      throw new Error("made-up key store failure");
    },
  });
  const forgetful = memoryKeyStore({ onGet: () => null });
  for (const [what, store] of [
    ["a key store that refuses the key", refusing],
    ["a key store that does not give it back", forgetful],
  ] as const) {
    const failed = await installJson(host, ["--apply", "wrapper"], { keyStore: store });
    assert.equal(failed.byId.wrapper?.status, "failed", what);
    assert.equal(readFileSync(path, "utf8"), old, `${what}: the launcher still holds the key`);
    assert.equal(failed.result.stdout.includes(KEY_MARK), false);
  }

  const store = memoryKeyStore();
  const applied = await installJson(host, ["--apply", "wrapper"], { keyStore: store });
  assert.equal(applied.byId.wrapper?.status, "applied", applied.byId.wrapper?.detail ?? "");
  assert.deepEqual(
    store.calls.map((call) => call.op),
    ["get", "set", "get", "get"],
    "read, store, read back; the check after the action reads it once more to say whether the launcher's URL gets it",
  );
  assert.deepEqual(keystore.getRerankKey(store), { key: KEY, origin: ORIGIN }, "kept for the launcher's URL");
  const rewritten = readFileSync(path, "utf8");
  assert.equal(rewritten.includes("AGENT_WHISKER_RERANK_KEY"), false, rewritten);
  assert.ok(rewritten.includes("AGENT_WHISKER_RERANK_URL"));
  assert.equal(statSync(path).mode & 0o777, 0o755);
  const after = await installJson(host, [], { keyStore: store });
  assert.equal(after.byId.wrapper?.status, "ok");
});

// A rewrite keeps each carried value the installing environment does not set, so moving
// the key from a shell that sets nothing loses no other setting, and the step says what it keeps.
test("install keeps the launcher's settings a rewrite's environment does not set, and says so", {
  skip: MADE_UP_MACOS,
}, async (t) => {
  const machine = fakeMachine(t);
  fileAt(launcherOf(machine.homeDir), launcherWithKey(machine.node26, KEY));
  const looked = await installJson(machine.host(), [], { keyStore: memoryKeyStore() });
  assert.equal(looked.byId.wrapper?.status, "pending");
  assert.match(looked.byId.wrapper?.detail ?? "", /keeps AGENT_WHISKER_RERANK_URL from the launcher/);
  assert.doesNotMatch(looked.byId.wrapper?.detail ?? "", /leaves out/);
  const applied = await installJson(machine.host(), ["--apply", "wrapper"], { keyStore: memoryKeyStore() });
  assert.equal(applied.byId.wrapper?.status, "applied", applied.byId.wrapper?.detail ?? "");
  const rewritten = readFileSync(launcherOf(machine.homeDir), "utf8");
  assert.ok(rewritten.includes(`AGENT_WHISKER_RERANK_URL='${TEST_RERANK_ENV.AGENT_WHISKER_RERANK_URL}'`), rewritten);
  assert.equal(rewritten.includes("AGENT_WHISKER_RERANK_KEY"), false, "the key moved to the key store");
});

// A rerank URL with a user name or password in it would stand in the launcher, which every local user can read, so
// install refuses it, from the environment or kept from an earlier launcher, names the variable and the key store the
// key goes to instead, and shows nothing of the URL's credentials.
test("install refuses a rerank URL that carries a user name or password", { skip: MADE_UP_MACOS }, async (t) => {
  const secret = "made-up-url-secret";
  for (const url of [
    `https://someone:${secret}@reranker.test/v1/rerank`,
    `https://${secret}@judge.test/v1/rerank`,
    `http://someone:${secret}@127.0.0.1:9/v1/rerank`,
  ]) {
    const machine = fakeMachine(t);
    const path = launcherOf(machine.homeDir);
    const host = machine.host({ env: { ...TEST_RERANK_ENV, AGENT_WHISKER_RERANK_URL: url } });
    const store = memoryKeyStore();
    const refused = await installJson(host, ["--apply", "wrapper"], { keyStore: store });
    assert.equal(refused.byId.wrapper?.status, "failed", `${url}: ${refused.byId.wrapper?.detail}`);
    assert.match(
      refused.byId.wrapper?.detail ?? "",
      /AGENT_WHISKER_RERANK_URL carries a user name or password.*AGENT_WHISKER_RERANK_KEY.*Keychain/,
    );
    assert.equal(refused.result.stdout.includes(secret), false, "the credentials are not shown");
    assert.equal(existsSync(path), false, "no launcher is written");

    const quoted = `'${url}'`;
    fileAt(
      path,
      `#!/bin/sh\nif [ "\${AGENT_WHISKER_RERANK_URL+set}" != set ]; then AGENT_WHISKER_RERANK_URL=${quoted}; fi; export AGENT_WHISKER_RERANK_URL\nexec "${machine.node26}" "${MAIN_TS}" "$@"\n`,
    );
    const kept = await installJson(machine.host(), [], { keyStore: store });
    assert.equal(kept.byId.wrapper?.status, "pending", `${url}: ${kept.byId.wrapper?.detail}`);
    assert.match(kept.byId.wrapper?.detail ?? "", /carries a rerank URL with a user name or password/);
    assert.equal(kept.result.stdout.includes(secret), false);
    const cleared = await installJson(machine.host({ env: { AGENT_WHISKER_RERANK_URL: "" } }), ["--apply", "wrapper"], {
      keyStore: store,
    });
    assert.equal(cleared.byId.wrapper?.status, "applied", cleared.byId.wrapper?.detail ?? "");
    assert.equal(readFileSync(path, "utf8").includes(secret), false);
  }
});

/** A launcher as install writes it that carries url as its rerank URL. */
function launcherWithUrl(node: string, url: string): string {
  const line = `if [ "\${AGENT_WHISKER_RERANK_URL+set}" != set ]; then AGENT_WHISKER_RERANK_URL='${url}'; fi; export AGENT_WHISKER_RERANK_URL`;
  return `#!/bin/sh\n${line}\nexec "${node}" "${MAIN_TS}" "$@"\n`;
}

/** What install's refusal and doctor's warning give as the fix for a credential in the URL's query. */
const QUERY_FIX =
  "set AGENT_WHISKER_RERANK_URL to the address without that parameter, and give the key in AGENT_WHISKER_RERANK_KEY, which install keeps in the key store (by default the Keychain) and which is sent as a bearer token";

// A credential in the query would stand in the launcher as a user name or password would, so install refuses a URL
// given to it whose query has a parameter named like one, in any case, and names the parameter and the key variable,
// never the value. A parameter that only resembles one passes.
test("install refuses a given rerank URL whose query carries a credential", { skip: MADE_UP_MACOS }, async (t) => {
  const secret = "made-up-query-secret";
  const names = ["key", "API_KEY", "apikey", "Api-Key", "token", "access_token", "Secret", "password", "sig"];
  for (const name of [...names, "SIGNATURE", "auth"]) {
    const machine = fakeMachine(t);
    const url = `https://judge.test/v1/rerank?api-version=2&${name}=${secret}`;
    const host = machine.host({ env: { ...TEST_RERANK_ENV, AGENT_WHISKER_RERANK_URL: url } });
    const refused = await installJson(host, ["--apply", "wrapper"], { keyStore: memoryKeyStore() });
    assert.equal(refused.byId.wrapper?.status, "failed", `${name}: ${refused.byId.wrapper?.detail}`);
    assert.equal(
      refused.byId.wrapper?.detail,
      `AGENT_WHISKER_RERANK_URL carries a credential in its query (the parameter ${name}), which the launcher would let every local user read; refused: ${QUERY_FIX}`,
    );
    assert.equal(refused.result.stdout.includes(secret), false, "the value is not shown");
    assert.equal(existsSync(launcherOf(machine.homeDir)), false, "no launcher is written");
  }
  for (const query of ["api-version=2024-01-01", "keyword=x&tokens=y", "monkey=x", "authority=x", ""]) {
    const machine = fakeMachine(t);
    const url = `https://judge.test/v1/rerank${query === "" ? "" : `?${query}`}`;
    const host = machine.host({ env: { ...TEST_RERANK_ENV, AGENT_WHISKER_RERANK_URL: url } });
    const applied = await installJson(host, ["--apply", "wrapper"], { keyStore: memoryKeyStore() });
    assert.equal(applied.byId.wrapper?.status, "applied", `${query}: ${applied.byId.wrapper?.detail}`);
    assert.ok(readFileSync(launcherOf(machine.homeDir), "utf8").includes(url));
  }
});

// A launcher that already carries such a URL keeps working: install neither refuses nor rewrites it, and doctor's
// wrapper row warns with the same fix, naming the parameter and never its value.
test("a launcher that carries a credential in the rerank URL's query is kept, and doctor warns of it", {
  skip: MADE_UP_MACOS,
}, async (t) => {
  const secret = "made-up-query-secret";
  const machine = fakeMachine(t);
  const path = launcherOf(machine.homeDir);
  const carried = launcherWithUrl(machine.node26, `https://judge.test/v1/rerank?Token=${secret}`);
  fileAt(path, carried);
  chmodSync(path, 0o755);
  const store = memoryKeyStore();
  const env = { AGENT_WHISKER_RERANK_MODEL: TEST_RERANK_ENV.AGENT_WHISKER_RERANK_MODEL };
  const looked = await installJson(machine.host({ env }), ["--apply", "wrapper"], { keyStore: store });
  assert.notEqual(looked.byId.wrapper?.status, "failed", looked.byId.wrapper?.detail ?? "");
  assert.ok(
    readFileSync(path, "utf8").includes(`AGENT_WHISKER_RERANK_URL='https://judge.test/v1/rerank?Token=${secret}'`),
  );
  assert.equal(looked.result.stdout.includes(secret), false);

  const doctor = await machineCli(machine.host(), ["doctor", "--json"], { keyStore: store });
  const row = (JSON.parse(doctor.stdout).checks as { id: string; status: string; detail: string }[]).find(
    (check) => check.id === "wrapper",
  );
  assert.equal(row?.status, "warn", row?.detail ?? "");
  assert.ok(
    row?.detail.includes(
      `${path} carries a rerank URL with a credential in its query (the parameter Token), which every local user can read; ${QUERY_FIX}, when you run agent-whisker install --apply wrapper`,
    ),
    row?.detail,
  );
  assert.equal(doctor.stdout.includes(secret), false, "the value is not shown");

  fileAt(path, launcherWithUrl(machine.node26, "https://judge.test/v1/rerank?api-version=2"));
  const quiet = await machineCli(machine.host(), ["doctor", "--json"], { keyStore: store });
  const clean = (JSON.parse(quiet.stdout).checks as { id: string; detail: string }[]).find((c) => c.id === "wrapper");
  assert.doesNotMatch(clean?.detail ?? "", /credential/);
});

// A launcher install did not write, which sets the key its own way, is not rewritten: the key in it is not lost.
test("a launcher install did not write is left alone when it sets the key", async (t) => {
  const machine = fakeMachine(t);
  const path = launcherOf(machine.homeDir);
  const own = `#!/bin/sh\nexport AGENT_WHISKER_RERANK_KEY=sk-made-up-own\nexec "${machine.node26}" "${MAIN_TS}" "$@"\n`;
  fileAt(path, own);
  const store = memoryKeyStore();
  const result = await installJson(machine.host(), ["--apply", "wrapper"], { keyStore: store });
  assert.equal(result.byId.wrapper?.status, "failed");
  assert.match(result.byId.wrapper?.detail ?? "", /sets AGENT_WHISKER_RERANK_KEY in a line install did not write/);
  assert.equal(result.result.stdout.includes("sk-made-up-own"), false);
  assert.equal(readFileSync(path, "utf8"), own);
  assert.deepEqual(store.calls, []);
  const doctor = await machineCli(machine.host(), ["doctor", "--json"], { keyStore: store });
  const row = (JSON.parse(doctor.stdout).checks as { id: string; status: string }[]).find((c) => c.id === "wrapper");
  assert.equal(row?.status, "warn");
});

// The environment's key wins, an empty one included, and the key store is read only by a search that is about to
// send its first request: not when reranking is off or unconfigured, and not when no open candidate is found.
test("search reads the key store only when it is about to send a request", async (t) => {
  const { dir, home } = library(t);
  const store = memoryKeyStore();
  keystore.setRerankKey(store, KEY, ORIGIN);
  const gets = () => store.calls.filter((call) => call.op === "get" && call.account === ACCOUNT).length;
  const search = async (env: Record<string, string>, args: string[]) => {
    const host = fakeHost({ homeDir: dir, env: { AGENT_WHISKER_HOME: home, ...env }, fetch: judgeFetch(() => 0.9) });
    const before = gets();
    const result = await cli(host, ["search", ...args, "--json"], { keyStore: store });
    assert.equal(result.code, 0, result.stderr);
    return { host, result: JSON.parse(result.stdout), reads: gets() - before };
  };
  for (const [env, keys] of [
    [{ ...TEST_RERANK_ENV, AGENT_WHISKER_RERANK_KEY: "sk-made-up-runtime" }, ["Bearer sk-made-up-runtime"]],
    [{ ...TEST_RERANK_ENV, AGENT_WHISKER_RERANK_KEY: "" }, [undefined]],
  ] as const) {
    const { host, reads } = await search(env, ["lantern"]);
    assert.deepEqual(sentKeys(host), keys);
    assert.equal(reads, 0, "the environment's key wins");
  }
  for (const [what, env, args] of [
    ["switched off", { ...TEST_RERANK_ENV, AGENT_WHISKER_RERANK: "off" }, ["lantern"]],
    ["--no-rerank", TEST_RERANK_ENV, ["lantern", "--no-rerank"]],
    ["not configured", {}, ["lantern"]],
    ["no candidates", TEST_RERANK_ENV, ["absentword"]],
    ["no open candidates", TEST_RERANK_ENV, ["privateword"]],
  ] as const) {
    const { host, reads } = await search(env, [...args]);
    assert.equal(reads, 0, what);
    assert.equal(host.fetches.length, 0, what);
  }
  const { host, reads } = await search(TEST_RERANK_ENV, ["lantern"]);
  assert.equal(reads, 1);
  assert.deepEqual(sentKeys(host), [`Bearer ${KEY}`]);
});

// A key store that cannot be read (the Keychain refused to a session started by ssh or a terminal server, security
// failing, a stored text of another form) gives the search its lexical order with a reason, never an error. doctor's
// row says the same and adds the key store's own message: for the Keychain's 36, what macOS refused and, ending the
// row, the command that keeps the key in a file key store; for any other exit code of security, that code alone. An
// error the key store did not word adds nothing, and nothing shows security's output or the stored text.
test("a key store that cannot be read gives the lexical order and a reason", async (t) => {
  const { dir, home } = library(t);
  const reason = "the gateway key could not be read from the key store";
  const locked = keystore.keychainKeyStore(
    fakeHost({ homeDir: dir, commands: securityTable(() => ({ code: 36, stdout: "LEAKED-STDOUT" })) }),
  );
  const failed = keystore.keychainKeyStore(
    fakeHost({ homeDir: dir, commands: securityTable(() => ({ code: 1, stdout: "LEAKED-STDOUT" })) }),
  );
  const broken = memoryKeyStore({
    onGet: () => {
      throw new Error("made-up key store failure");
    },
  });
  const foreign = memoryKeyStore();
  foreign.entries.set(ACCOUNT, "LEAKED-STORED-TEXT!");
  const rows: [keystore.KeyStore, (detail: string) => void][] = [
    [
      locked,
      (detail) => {
        assert.ok(detail.startsWith(`${reason}; `), detail);
        assert.ok(detail.includes("find-generic-password exited with 36"), detail);
        assert.ok(detail.includes("AGENT_WHISKER_KEYSTORE="), detail);
      },
    ],
    [failed, (detail) => assert.equal(detail, `${reason}; /usr/bin/security find-generic-password exited with 1`)],
    [broken, (detail) => assert.equal(detail, reason)],
    [
      foreign,
      (detail) => assert.equal(detail, `${reason}; the kept rerank key is not in the form agent-whisker writes`),
    ],
  ];
  for (const [store, rowIs] of rows) {
    const host = fakeHost({
      homeDir: dir,
      env: { AGENT_WHISKER_HOME: home, ...TEST_RERANK_ENV },
      fetch: judgeFetch(() => 0.9),
    });
    const json = await cli(host, ["search", "lantern", "--json"], { keyStore: store });
    assert.equal(json.code, 0, json.stderr);
    assert.deepEqual(JSON.parse(json.stdout).rerank, { applied: false, reason });
    const text = await cli(host, ["search", "lantern"], { keyStore: store });
    assert.equal(text.code, 0, text.stderr);
    assert.match(text.stdout, new RegExp(`^note: rerank not applied: ${reason}$`, "m"));
    assert.equal(host.fetches.length, 0, "nothing is sent without the key");
    const doctor = await cli(host, ["doctor", "--json"], { keyStore: store });
    const row = (JSON.parse(doctor.stdout).checks as { id: string; status: string; detail: string }[]).find(
      (check) => check.id === "rerank",
    );
    assert.equal(row?.status, "warn");
    rowIs(row?.detail ?? "");
    for (const output of [json.stdout, json.stderr, text.stdout, text.stderr, doctor.stdout, doctor.stderr]) {
      assert.equal(output.includes("LEAKED") || output.includes("made-up key store failure"), false);
    }
  }
});

// A malformed AGENT_WHISKER_KEYSTORE is a key store that refuses, not none: the search sends nothing rather than a
// request without its key, and says why; doctor's row and install's wrapper step name the setting.
test("a malformed AGENT_WHISKER_KEYSTORE fails closed and says so", async (t) => {
  const { dir, home } = library(t);
  const env = { AGENT_WHISKER_HOME: home, AGENT_WHISKER_KEYSTORE: "file:relative/keys", ...TEST_RERANK_ENV };
  const host = fakeHost({ homeDir: dir, env, fetch: judgeFetch(() => 0.9) });
  const json = await cli(host, ["search", "lantern", "--json"]);
  assert.equal(json.code, 0, json.stderr);
  assert.deepEqual(JSON.parse(json.stdout).rerank, {
    applied: false,
    reason: "the gateway key could not be read from the key store",
  });
  assert.equal(host.fetches.length, 0, "no request goes out without its key");
  const doctor = await cli(host, ["doctor", "--json"]);
  const row = (JSON.parse(doctor.stdout).checks as { id: string; status: string; detail: string }[]).find(
    (check) => check.id === "rerank",
  );
  assert.equal(row?.status, "warn");
  assert.ok(row?.detail.includes("AGENT_WHISKER_KEYSTORE"), row?.detail);
  assert.equal(
    host.calls.some((call) => call.command === "/usr/bin/security"),
    false,
    "the Keychain is never asked instead",
  );
});

test("install keeps no key through a malformed AGENT_WHISKER_KEYSTORE and names it", {
  skip: MADE_UP_MACOS,
}, async (t) => {
  const machine = fakeMachine(t);
  const env = { ...TEST_RERANK_ENV, AGENT_WHISKER_RERANK_KEY: KEY, AGENT_WHISKER_KEYSTORE: "keychain" };
  const applied = await installJson(machine.host({ env }), ["--apply", "wrapper"]);
  assert.notEqual(applied.byId.wrapper?.status, "applied");
  assert.ok(applied.byId.wrapper?.detail.includes("AGENT_WHISKER_KEYSTORE"), applied.byId.wrapper?.detail ?? "");
  assert.equal(applied.result.stdout.includes(KEY), false);
});

// An MCP server is one process that answers many searches: it reads the key store for the first search that sends a
// request and keeps a key, or that none is kept; a failed read (the Keychain locked, security failing) is answered
// from memory for a minute and then asked again, so a key store unlocked later is used without a restart.
test("a process keeps a key or none, and asks again a minute after a failed read", async (t) => {
  let clock = 0;
  const now = () => clock;
  const store = memoryKeyStore();
  keystore.setRerankKey(store, KEY, ORIGIN);
  const before = store.calls.length;
  const kept = keystore.rerankKeyReader(store, now);
  assert.equal(store.calls.length, before, "nothing is read before the first call");
  assert.equal(kept(JUDGE_URL), KEY);
  clock += 3_600_000;
  assert.equal(kept(JUDGE_URL), KEY);
  assert.equal(kept("https://other-judge.test/v1/rerank"), null, "another address gets none");
  assert.equal(store.calls.length - before, 1, "a key is read once");
  const empty = memoryKeyStore();
  const none = keystore.rerankKeyReader(empty, now);
  assert.equal(none(JUDGE_URL), null);
  clock += 3_600_000;
  assert.equal(none(JUDGE_URL), null);
  assert.equal(empty.calls.length, 1, "that none is kept is read once");
  assert.equal(keystore.rerankKeyReader(null, now)(JUDGE_URL), null, "no key store: no key");

  let failing = true;
  let reads = 0;
  const locked = memoryKeyStore({
    onGet: () => {
      reads++;
      if (failing) throw new Error("made-up key store failure");
      return undefined;
    },
  });
  keystore.setRerankKey(locked, KEY, ORIGIN);
  const retried = () => keystore.rerankKeyReader(locked, now);
  const reader = retried();
  const start = clock;
  assert.throws(() => reader(JUDGE_URL));
  clock = start + 59_999;
  assert.throws(() => reader(JUDGE_URL));
  assert.equal(reads, 1, "a failed read is answered from memory for a minute");
  clock = start + 60_000;
  assert.throws(() => reader(JUDGE_URL));
  assert.equal(reads, 2, "and asked again after it");
  failing = false;
  clock = start + 119_999;
  assert.throws(() => reader(JUDGE_URL));
  clock = start + 120_000;
  assert.equal(reader(JUDGE_URL), KEY);
  assert.equal(reads, 3);

  // The same through an MCP server: its first search is not reranked and says why, a search a minute later is.
  const { dir, home } = library(t);
  const plain = fakeHost({
    homeDir: dir,
    env: { AGENT_WHISKER_HOME: home, ...TEST_RERANK_ENV },
    fetch: judgeFetch(() => 0.9),
  });
  failing = true;
  const server = startServer(t, { ...plain, rerankKey: retried() });
  await server.initialize();
  const first = await server.call("library_search", { queries: ["lantern"] });
  assert.equal(first.isError, false, first.text);
  assert.match(first.text, /the gateway key could not be read from the key store/);
  failing = false;
  const again = await server.call("library_search", { queries: ["lantern"] });
  assert.match(again.text, /the gateway key could not be read from the key store/, "within the minute");
  clock += 60_000;
  const later = await server.call("library_search", { queries: ["lantern"] });
  assert.equal(later.isError, false, later.text);
  assert.doesNotMatch(later.text, /could not be read/);
  assert.deepEqual(sentKeys(plain), [`Bearer ${KEY}`]);
});

// Storing refuses what cannot come back whole, without running anything or showing the key. The kept text is the
// base64url of the byte 0xFF, the origin, a newline and the key: 0xFF is never in UTF-8, so a version that kept the key
// alone reads this form as one it did not write and sends nothing, while its own form is still read, with no address.
test("the key store keeps a rerank key with its origin and refuses what cannot come back whole", () => {
  const store = memoryKeyStore();
  const most = 384 - 2 - ORIGIN.length;
  for (const key of ["", "k".repeat(most + 1)]) {
    assert.throws(
      () => keystore.setRerankKey(store, key, ORIGIN),
      (error: Error) => !error.message.includes("kkkk") && error.message.includes(`is 1 to ${most} bytes`),
    );
  }
  keystore.setRerankKey(store, "k".repeat(most), ORIGIN);
  assert.deepEqual(keystore.getRerankKey(store), { key: "k".repeat(most), origin: ORIGIN });
  keystore.setRerankKey(store, KEY, ORIGIN);
  const kept = Buffer.from(store.entries.get(ACCOUNT) ?? "", "base64url");
  assert.deepEqual([kept[0], kept.subarray(1).toString("utf8")], [0xff, `${ORIGIN}\n${KEY}`]);
  assert.equal(Buffer.from(kept.toString("utf8"), "utf8").equals(kept), false, "not UTF-8 text, so not the old form");
  assert.deepEqual(keystore.getRerankKey(store), { key: KEY, origin: ORIGIN });
  const marked = (text: string) => Buffer.concat([Buffer.of(0xff), Buffer.from(text, "utf8")]).toString("base64url");
  for (const stored of [
    "not base64url!",
    marked(ORIGIN),
    marked(`${ORIGIN}\n`),
    marked(`${ORIGIN}/v1\nkey`),
    marked("judge.test\nkey"),
  ]) {
    store.entries.set(ACCOUNT, stored);
    assert.throws(() => keystore.getRerankKey(store), /not in the form/, stored);
  }
});

// A set killed between writing its temporary file and renaming it leaves a 0600 copy of the key. The next set of that
// account removes such copies older than a minute: the shared writer's name for the key file, and the name the file key
// store wrote before it, `.<account with : as %3A>.tmp-<16 hex characters>`; another account's set removes its own. A
// younger one (a set in progress elsewhere) and every other name stay.
test("the file key store's set removes the temporary files an interrupted set left, in both names", (t) => {
  const dir = join(tempRoot(t), "keys");
  const store = keystore.fileKeyStore(dir);
  store.set("rerank-key", "first-made-up-key");
  const hour = Date.now() / 1000 - 3600;
  const files: [string, number][] = [
    [".rerank-key.tmp-0123456789abcdef", hour],
    [".rerank-key.key.agent-whisker-0123456789ab.tmp", hour],
    [".rerank-key.tmp-fedcba9876543210", Date.now() / 1000 - 5],
    [".other%3Aname.tmp-0123456789abcdef", hour],
    [".rerank-key.tmp-0123", hour],
    ["rerank-key.tmp-0123456789abcdef", hour],
  ];
  for (const [name, mtime] of files) {
    writeFileSync(join(dir, name), "made-up-left-key", { mode: 0o600 });
    utimesSync(join(dir, name), mtime, mtime);
  }
  const colon = keystore.fileKeyStore(dir);
  colon.set("other:name", "made-up-other-key");
  store.set("rerank-key", "second-made-up-key");
  assert.deepEqual(readdirSync(dir).sort(), [
    ".rerank-key.tmp-0123",
    ".rerank-key.tmp-fedcba9876543210",
    "other%3Aname.key",
    "rerank-key.key",
    "rerank-key.tmp-0123456789abcdef",
  ]);
  assert.equal(store.get("rerank-key"), "second-made-up-key");
});
