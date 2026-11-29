// The shared error description must keep the service error code; each command's own exit-code policy is
// covered by the existing CLI tests. NotAStore's remedy line is held here for the directories the other tests do not
// make (tests/cli/not-a-store-advice.test.ts holds a missing one and the stores of earlier formats).
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { describeError } from "../../packages/cli/src/command.ts";
import { initStore, openStore } from "../../packages/core/src/index.ts";
import { ServiceError } from "../../packages/service/src/index.ts";
import { fakeHost } from "../helpers/fake-host.ts";
import { assertExit, cli, dirAt, memoryKeyStore, tempRoot } from "./cli-helpers.ts";

test("the common CLI error description preserves ServiceError codes", () => {
  assert.deepEqual(describeError(new ServiceError("Launchd", "could not start")), {
    code: "Launchd",
    message: "could not start",
  });
});

// `run: agent-whisker init` follows a NotAStore only where init creates the store: an empty data directory gets it.
// A store missing truth/journal.db, whose store.lock is not a lock file, or a directory holding other files and no
// maintenance/, is a directory init refuses as not empty: NotAStore and exit 3, without the line.
test("NotAStore names init for an empty data directory and not for a store init would refuse", async (t: TestContext) => {
  const cases: [string, (home: string) => void, boolean][] = [
    ["an empty data directory", (home) => mkdirSync(home), true],
    [
      "a directory holding other files and no maintenance/",
      (home) => {
        mkdirSync(home);
        writeFileSync(join(home, "notes.txt"), "someone else's file");
      },
      false,
    ],
    [
      "a store without truth/journal.db",
      (home) => {
        initStore({ home, deviceId: "test-device" });
        rmSync(join(home, "truth", "journal.db"));
      },
      false,
    ],
    [
      "a store whose store.lock is not a database",
      (home) => {
        initStore({ home, deviceId: "test-device" });
        writeFileSync(join(home, "store.lock"), "plain text and no database. ".repeat(200));
      },
      false,
    ],
  ];
  for (const [name, make, advised] of cases) {
    const homeDir = dirAt(tempRoot(t), "home");
    make(join(homeDir, ".agent-whisker"));
    const result = await cli(fakeHost({ homeDir }), ["catalog"], { keyStore: memoryKeyStore() });
    assertExit(result, 3, name);
    assert.match(result.stderr, /^error: NotAStore: /, name);
    if (advised) assert.match(result.stderr, /\nrun: agent-whisker init\n$/, name);
    else assert.doesNotMatch(result.stderr, /agent-whisker init/, name);
  }
});

/** Why the StorageFailed cases are skipped: file modes do not stop Windows or root. */
const NO_MODES =
  process.platform === "win32"
    ? "file modes are not enforced on Windows"
    : process.getuid?.() === 0
      ? "root ignores file modes"
      : false;

// A store the file system refuses is StorageFailed: exit code 1 and `error: StorageFailed: ` with core's message, no
// repair or init advice. Both ways in: the open (a read-only derived/ without its files) and a read of a document
// whose blobs cannot be read, which before reached the CLI as a raw error and was printed as Internal.
test("StorageFailed exits 1 with its code and no advice, at open and for a blob", {
  skip: NO_MODES,
}, async (t: TestContext) => {
  const homeDir = dirAt(tempRoot(t), "home");
  const home = join(homeDir, ".agent-whisker");
  initStore({ home, deviceId: "test-device" });
  const note = join(homeDir, "notes", "kept.md");
  mkdirSync(join(homeDir, "notes"));
  writeFileSync(note, "# Kept\n\nA note whose blobs become unreadable.\n");
  const store = openStore({ home, yieldCheck: false });
  const { docId } = store.ingestFile({ scope: "user", tier: "open", path: note, entry: "test" }, { homeDir });
  store.close();
  const host = fakeHost({ homeDir });

  const blobs = readdirSync(join(home, "truth", "blobs"), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
  for (const file of blobs) chmodSync(file, 0o000);
  let read: Awaited<ReturnType<typeof cli>>;
  try {
    read = await cli(host, ["read", docId], { keyStore: memoryKeyStore() });
  } finally {
    for (const file of blobs) chmodSync(file, 0o600);
  }
  assertExit(read, 1, "read");
  assert.match(read.stderr, /^error: StorageFailed: truth[/\\]blobs[/\\]\S+ cannot be read or written: EACCES/);

  const derived = join(home, "derived");
  for (const name of readdirSync(derived)) rmSync(join(derived, name), { recursive: true, force: true });
  chmodSync(derived, 0o555);
  let catalog: Awaited<ReturnType<typeof cli>>;
  try {
    catalog = await cli(host, ["catalog"], { keyStore: memoryKeyStore() });
  } finally {
    chmodSync(derived, 0o700);
  }
  assertExit(catalog, 1, "catalog");
  assert.match(catalog.stderr, /^error: StorageFailed: /);
  for (const result of [read, catalog]) {
    assert.doesNotMatch(result.stderr, /index repair|agent-whisker init|Internal/);
  }
});
