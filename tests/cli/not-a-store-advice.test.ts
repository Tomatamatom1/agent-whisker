// The remedy printed for NotAStore: `run: agent-whisker init` only where init would work. A data directory that is no
// store gets it; a store of an earlier format (journal.db user_version 2 or 1) does not, because init refuses it and
// the store is converted once, outside the repository. The exit code stays 3 in every case. The service commands and
// doctor's store row follow the same rule (core's initCreatesStore).
import assert from "node:assert/strict";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { writeFormatV1Store, writePreV1Store } from "../core/store-helpers.ts";
import { fakeHost } from "../helpers/fake-host.ts";
import { assertExit, cli, dirAt, fileAt, jsonOf, memoryKeyStore, tempRoot } from "./cli-helpers.ts";

/** A fake host whose home directory is fresh; the data directory is the .agent-whisker beside it, not yet made. */
function setup(t: TestContext): { host: ReturnType<typeof fakeHost>; home: string } {
  const root = tempRoot(t);
  const homeDir = dirAt(root, "home");
  return { host: fakeHost({ homeDir }), home: join(homeDir, ".agent-whisker") };
}

test("a data directory that is no store: the init advice and exit 3", async (t: TestContext) => {
  const { host } = setup(t);
  const result = await cli(host, ["catalog"], { keyStore: memoryKeyStore() });
  assertExit(result, 3, "no store");
  assert.match(result.stderr, /NotAStore/);
  assert.match(result.stderr, /run: agent-whisker init/);
});

for (const [name, write, version] of [
  ["format v1 (journal user_version 2)", writeFormatV1Store, 2],
  ["a store from before format v1 (journal user_version 1)", writePreV1Store, 1],
] as const) {
  test(`${name}: NotAStore without the init advice, exit 3`, async (t: TestContext) => {
    const { host, home } = setup(t);
    write(home);
    const result = await cli(host, ["catalog"], { keyStore: memoryKeyStore() });
    assertExit(result, 3, name);
    assert.match(result.stderr, /NotAStore/, `version ${version}`);
    assert.doesNotMatch(result.stderr, /agent-whisker init/);
  });
}

/** The data directories of the cases below: one init creates a store in, and two it refuses. */
const STATES: [string, (home: string) => void, boolean][] = [
  ["no data directory", () => {}, true],
  ["format v1 (journal user_version 2)", (home) => void writeFormatV1Store(home), false],
  [
    "a directory holding other files and no maintenance/",
    (home) => void fileAt(join(home, "notes.txt"), "someone else's file"),
    false,
  ],
];

// The service commands advise init only where init creates the store: `service install` on macOS and on Windows
// (startService) and `service ensure` on both answer core's NotAStore for a data directory init refuses, and keep
// NotInitialised and not-initialised, which name init, for one it creates a store in.
test("service install and ensure advise init only where init creates the store", async (t: TestContext) => {
  for (const [name, make, advised] of STATES) {
    const { host, home } = setup(t);
    make(home);
    fileAt(join(host.homeDir, ".local", "bin", "agent-whisker"), "#!/bin/sh\n");
    for (const platform of ["darwin", "win32"] as const) {
      const on = fakeHost({ homeDir: host.homeDir, platform });
      const what = `${name}, ${platform}`;
      const install = await cli(on, ["service", "install"], { keyStore: memoryKeyStore() });
      const ensure = await cli(on, ["service", "ensure"], { keyStore: memoryKeyStore() });
      const ensured = jsonOf(await cli(on, ["service", "ensure", "--json"], { keyStore: memoryKeyStore() }));
      assertExit(ensure, 0, `ensure: ${what}`);
      if (advised) {
        assertExit(install, 1, `install: ${what}`);
        assert.match(install.stderr, /^error: NotInitialised: .*agent-whisker init/, what);
        assert.deepEqual(ensured, { status: "not-initialised" }, what);
        assert.match(ensure.stdout, /agent-whisker init/, what);
      } else {
        assertExit(install, 3, `install: ${what}`);
        assert.match(install.stderr, /^error: NotAStore: [^\n]+\n$/, what);
        assert.equal((ensured as { error?: { code?: string } }).error?.code, "NotAStore", what);
        for (const text of [install.stderr, ensure.stdout, JSON.stringify(ensured)]) {
          assert.doesNotMatch(text, /agent-whisker init/, `${what}: ${text}`);
        }
      }
    }
  }
});

// doctor's store row names init only where init creates the store; for a directory init refuses it fails with core's
// message, as it does for a store it cannot open.
test("doctor's store row advises init only where init creates the store", async (t: TestContext) => {
  for (const [name, make, advised] of STATES) {
    const { host, home } = setup(t);
    make(home);
    const doctor = jsonOf(await cli(host, ["doctor", "--json"], { keyStore: memoryKeyStore() })) as {
      checks: { id: string; status: string; detail: string }[];
    };
    const store = doctor.checks.find((check) => check.id === "store");
    if (advised) {
      assert.equal(store?.status, "warn", name);
      assert.match(store?.detail ?? "", /agent-whisker init/, name);
    } else {
      assert.equal(store?.status, "fail", `${name}: ${store?.detail}`);
      assert.match(store?.detail ?? "", /NotAStore: /, name);
      assert.doesNotMatch(store?.detail ?? "", /agent-whisker init/, name);
    }
  }
});
