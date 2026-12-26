// Tests for init and the key storage the CLI keeps the rerank key in: the steps of init (which touches no key store),
// the device id format, and KeyStore's implementations. Implemented in packages/cli/src/commands/init.ts and
// packages/cli/src/keystore.ts.
//
// Never touches the real keychain: the keychain implementation is tested through a fakeHost whose every call to
// `/usr/bin/security` is answered by the test's command table, and no real process is started (fakeHost never starts
// processes). The file implementation's directory is in the system temp directory. Every key here is made up.
import assert from "node:assert/strict";
import fs, { chmodSync, existsSync, statSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { mintDeviceId } from "../../packages/cli/src/commands/init.ts";
import { CliError, keyStoreFor } from "../../packages/cli/src/index.ts";
import { openStore, type Store } from "../../packages/core/src/index.ts";
import {
  assertConfined,
  assertExit,
  cli,
  dirAt,
  fakeKeychain,
  hostTracker,
  jsonOf,
  securityTable,
  snapshotTree,
  tempRoot,
} from "./cli-helpers.ts";
import { guardRealEnvironment } from "./fake-machine.ts";

/** Why the tests named with it are skipped on Windows. */
const KEY_STORE_POSIX =
  process.platform === "win32" &&
  "the file key store keeps a key private with POSIX modes, which Windows does not have, and a key store for Windows is not built yet";

/** The account and a made-up key: the rerank key's account name and base64url text, as setRerankKey stores it. */
const ACCOUNT = "rerank-key";
const SECRET = Buffer.from("made-up rerank key", "utf8").toString("base64url");

/** Reads the data directory through the test's own handle and closes it afterwards. */
function withStore<T>(home: string, fn: (store: Store) => T): T {
  const store = openStore({ home, yieldCheck: false });
  try {
    return fn(store);
  } finally {
    store.close();
  }
}

// Guards the steps of init: a new data directory is created and reported; a second init changes nothing
// byte-for-byte; a directory that is neither a data directory nor empty is exit code 1; an empty directory can be
// initialised; the rule for deriving the device id from the hostname; --device-id is format-checked first.
test("init creates the store, and a second init changes nothing", async (t: TestContext) => {
  const root = tempRoot(t);
  const hosts = hostTracker(root);

  // 1. Success, in JSON and in text: device id and data directory.
  const homeDir = dirAt(root, "ok");
  const home = join(homeDir, ".agent-whisker");
  const host = hosts.host({ homeDir, hostname: "Test-Host.local" });
  const first = await cli(host, ["init", "--json"]);
  assertExit(first, 0, "init");
  const identity = withStore(home, (store) => store.identity());
  const deviceId = identity.deviceId;
  assert.match(deviceId, /^test-host-local-[a-z2-7]{6}$/, "the host name and six base32 characters");
  assert.deepEqual(jsonOf(first), { created: true, deviceId, home });
  const textHome = dirAt(root, "text");
  const text = await cli(hosts.host({ homeDir: textHome }), ["init"]);
  assertExit(text, 0, "init (text)");
  const textIdentity = withStore(join(textHome, ".agent-whisker"), (store) => store.identity());
  assert.equal(
    text.stdout,
    `initialised agent-whisker\ndevice  ${textIdentity.deviceId}\nhome    ${join(textHome, ".agent-whisker")}\n`,
  );

  // 2. Second init: exit code 0, the data directory is byte-for-byte unchanged.
  const before = snapshotTree(home);
  const second = await cli(host, ["init"]);
  assertExit(second, 0, "a second init");
  assert.equal(second.stdout, `agent-whisker is already initialised\ndevice  ${deviceId}\nhome    ${home}\n`);
  assert.deepEqual(snapshotTree(home), before, "a second init changes nothing");
  assert.deepEqual(jsonOf(await cli(host, ["init", "--json"])), { created: false, deviceId, home });

  // 3. The data directory exists but is neither a data directory nor empty: exit code 1, nothing changes. An empty
  // directory can be initialised.
  {
    const otherHome = dirAt(root, "occupied");
    const occupied = dirAt(otherHome, ".agent-whisker");
    writeFileSync(join(occupied, "notes.txt"), "someone else's file\n");
    const snapshot = snapshotTree(occupied);
    const result = await cli(hosts.host({ homeDir: otherHome }), ["init"]);
    assertExit(result, 1, "init on a non-empty directory");
    assert.match(result.stderr, /^error: NotEmpty: [^\n]+\n$/);
    assert.deepEqual(snapshotTree(occupied), snapshot);

    const emptyHome = dirAt(root, "empty");
    dirAt(emptyHome, ".agent-whisker");
    const emptyResult = await cli(hosts.host({ homeDir: emptyHome }), ["init"]);
    assertExit(emptyResult, 0, "init on an empty directory");
    assert.match(
      withStore(join(emptyHome, ".agent-whisker"), (store) => store.identity().deviceId),
      /^fake-host-[a-z2-7]{6}$/,
    );
  }
  // 4. The minted device id is <host>-<suffix>. <host> comes from the host name: lowercased, characters outside
  //    [a-z0-9-] become -, leading and trailing - are trimmed, truncated to 63 characters, device when nothing is
  //    left; then cut to 56 characters and stripped of trailing -. <suffix> is six characters of
  //    abcdefghijklmnopqrstuvwxyz234567, one per random byte's low five bits (256 is a multiple of 32, so each is
  //    uniform). The random bytes are injected here; init above shows the real ones in use.
  //    A given --device-id is used as is; a bad format is a usage error and creates no data directory.
  const bytes = (size: number) => {
    assert.equal(size, 6);
    return Uint8Array.of(0, 1, 2, 29, 30, 255);
  };
  const hostnames: [string, string][] = [
    ["MacBook-Pro", "macbook-pro"],
    ["Box.local", "box-local"],
    ["my_host name", "my-host-name"],
    ["--Edge--", "edge"],
    ["***", "device"],
    ["", "device"],
    ["Ünïcode", "n-code"],
    ["a".repeat(100), "a".repeat(56)],
    [`${"a".repeat(55)}.b`, "a".repeat(55)],
  ];
  for (const [hostname, host] of hostnames) {
    const minted = mintDeviceId(hostname, bytes);
    assert.equal(minted, `${host}-abc567`, `the device id of ${JSON.stringify(hostname)}`);
    assert.ok(minted.length <= 63);
  }
  {
    const dir = dirAt(root, "given");
    const given = await cli(hosts.host({ homeDir: dir }), ["init", "--device-id", "laptop-2", "--json"]);
    assertExit(given, 0, "init --device-id");
    assert.equal((jsonOf(given) as { deviceId: string }).deviceId, "laptop-2");
    for (const bad of ["Laptop", "-x", "a_b", "", "x".repeat(64)]) {
      const badDir = dirAt(root, `bad-${bad.length}-${bad.charCodeAt(0) || 0}`);
      const result = await cli(hosts.host({ homeDir: badDir }), ["init", `--device-id=${bad}`]);
      assertExit(result, 2, `init --device-id=${bad}`);
      assert.match(result.stderr, /^error: Usage: [^\n]+\n/);
      assert.equal(existsSync(join(badDir, ".agent-whisker")), false);
    }
  }

  // No command ran, and every data directory is under the temp directory.
  hosts.assertAll();
});

// Guards that init needs no key store: a key store whose every call fails is
// never called, a platform without one (null) initialises too, and a second init says "already initialised" without
// asking it either.
test("init creates the store without the key store, even one that fails on every call", async (t: TestContext) => {
  const root = tempRoot(t);
  const hosts = hostTracker(root);
  const calls: string[] = [];
  const failing = {
    get(account: string): string | null {
      calls.push(`get ${account}`);
      throw new Error("the key store is unavailable");
    },
    set(account: string): void {
      calls.push(`set ${account}`);
      throw new Error("the key store is unavailable");
    },
    delete(account: string): void {
      calls.push(`delete ${account}`);
      throw new Error("the key store is unavailable");
    },
  };
  const homeDir = dirAt(root, "failing");
  const home = join(homeDir, ".agent-whisker");
  const host = hosts.host({ homeDir });
  const first = await cli(host, ["init", "--json"], { keyStore: failing });
  assertExit(first, 0, "init with a key store that fails on every call");
  const identity = withStore(home, (store) => store.identity());
  assert.deepEqual(jsonOf(first), { created: true, deviceId: identity.deviceId, home });
  const second = await cli(host, ["init"], { keyStore: failing });
  assertExit(second, 0, "a second init with a key store that fails on every call");
  assert.match(second.stdout, /^agent-whisker is already initialised\n/);
  assert.deepEqual(calls, [], "init never calls the key store");

  const noneDir = dirAt(root, "none");
  const none = await cli(hosts.host({ homeDir: noneDir, platform: "linux" }), ["init"], { keyStore: null });
  assertExit(none, 0, "init on a platform without a key store");
  assert.match(
    withStore(join(noneDir, ".agent-whisker"), (store) => store.identity().deviceId),
    /^fake-host-[a-z2-7]{6}$/,
  );
  hosts.assertAll();
});

// ---------------------------------------------------------------------------
// The keychain implementation via /usr/bin/security; the file implementation; the three cases of keyStoreFor
// ---------------------------------------------------------------------------

for (const operation of ["open", "fsync"] as const) {
  const name = `the file key store reports a directory it cannot ${operation} after a write`;
  const skip =
    process.platform === "win32" && "Windows skips the directory sync after a key store write, so it has none to fail";
  test(name, { skip }, async (t: TestContext) => {
    const root = tempRoot(t);
    const dir = join(root, "keys");
    const host = hostTracker(root).host({ homeDir: root, env: { AGENT_WHISKER_KEYSTORE: `file:${dir}` } });
    const keyStore = keyStoreFor(host);
    assert.ok(keyStore !== null);
    const failure = Object.assign(new Error(`EIO: cannot ${operation} the key directory`), { code: "EIO" });
    const { openSync, fsyncSync } = fs;
    let keyDirFd: number | undefined;
    const openMock = t.mock.method(fs, "openSync", (...args: Parameters<typeof openSync>) => {
      if (args[0] !== dir) return openSync(...args);
      if (operation === "open") throw failure;
      keyDirFd = openSync(...args);
      return keyDirFd;
    });
    const syncMock = t.mock.method(fs, "fsyncSync", (fd: number) => {
      if (fd === keyDirFd) {
        keyDirFd = undefined;
        throw failure;
      }
      fsyncSync(fd);
    });
    syncBuiltinESMExports();
    try {
      assert.throws(() => keyStore.set(ACCOUNT, SECRET), failure);
    } finally {
      openMock.mock.restore();
      syncMock.mock.restore();
      syncBuiltinESMExports();
    }
  });
}

// Guards the KeyStore table: the keychain implementation stores a key through `security -i` stdin, so the key never
// appears in any call's command or arguments; 44 on get means absent; the file implementation's permissions
// (directory 0700, file 0600, write a temp file and then rename); the three cases of keyStoreFor (a misspelled
// AGENT_WHISKER_KEYSTORE does not fall back to the keychain).
test("the key never appears in a command line", { skip: KEY_STORE_POSIX }, async (t: TestContext) => {
  const root = tempRoot(t);
  const hosts = hostTracker(root);

  // On darwin without AGENT_WHISKER_KEYSTORE the key is stored and read through /usr/bin/security.
  const homeDir = dirAt(root, "darwin");
  const keychain = fakeKeychain();
  const host = hosts.host({ homeDir, platform: "darwin", commands: keychain.table });
  const keyStore = keyStoreFor(host);
  assert.ok(keyStore !== null);
  keyStore.set(ACCOUNT, SECRET);
  assert.equal(keyStore.get(ACCOUNT), SECRET);
  assert.deepEqual([...keychain.items], [[ACCOUNT, SECRET]]);

  // The key appears only in the stdin of a single call, never in any call's command or arguments.
  for (const call of host.calls) {
    assert.equal(call.command, "/usr/bin/security");
    assert.ok(
      call.args.every((arg) => !arg.includes(SECRET)),
      "the key is in no argument",
    );
  }
  const withInput = host.calls.filter((call) => call.input?.includes(SECRET));
  assert.equal(withInput.length, 1, "the key is written to standard input once");
  assert.deepEqual(withInput[0]?.args, ["-i"]);
  assert.deepEqual(host.calls[1]?.args, ["find-generic-password", "-s", "agent-whisker", "-a", ACCOUNT, "-w"]);

  // Not found (44) is null; any other exit code is an error; 44 on delete is not an error. Errors do not include
  // security's output.
  assert.equal(keyStore.get("other-account"), null);
  keyStore.delete(ACCOUNT);
  assert.equal(keyStore.get(ACCOUNT), null);
  keyStore.delete(ACCOUNT);
  const broken = hosts.host({
    homeDir,
    platform: "darwin",
    commands: securityTable(() => ({ code: 51, stdout: "LEAKED-STDOUT" })),
  });
  const brokenStore = keyStoreFor(broken);
  assert.ok(brokenStore !== null);
  for (const action of [
    () => brokenStore.get(ACCOUNT),
    () => brokenStore.set(ACCOUNT, SECRET),
    () => brokenStore.delete(ACCOUNT),
  ]) {
    assert.throws(action, (error: Error) => {
      assert.match(error.message, /51/);
      assert.ok(!error.message.includes("LEAKED") && !error.message.includes(SECRET));
      return true;
    });
  }
  // An account name or key with an invalid format is not spliced into the security command line (a newline or space
  // would start a second command).
  assert.throws(() => keyStore.set("rerank key", SECRET));
  assert.throws(() => keyStore.set(ACCOUNT, "abc\ndelete-keychain login.keychain"));
  assert.throws(() => keyStore.get("../x"));

  // The file implementation: AGENT_WHISKER_KEYSTORE=file:<absolute path>. The directory is 0700 (along with any parents
  // it creates), with one 0600 file per account.
  const keyDir = join(root, "keys", "nested");
  const fileHost = hosts.host({ homeDir: dirAt(root, "file"), env: { AGENT_WHISKER_KEYSTORE: `file:${keyDir}` } });
  const fileStore = keyStoreFor(fileHost);
  assert.ok(fileStore !== null);
  assert.equal(fileStore.get(ACCOUNT), null, "nothing is there before the first set");
  assert.equal(existsSync(keyDir), false, "get creates nothing");
  fileStore.set(ACCOUNT, SECRET);
  assert.equal(statSync(keyDir).mode & 0o777, 0o700);
  const keyFile = join(keyDir, `${ACCOUNT}.key`);
  assert.equal(statSync(keyFile).mode & 0o777, 0o600);
  assert.equal(fileStore.get(ACCOUNT), SECRET);
  const other = Buffer.from("another made-up key", "utf8").toString("base64url");
  fileStore.set(ACCOUNT, other);
  assert.equal(fileStore.get(ACCOUNT), other, "set overwrites");
  assert.equal(statSync(keyFile).mode & 0o777, 0o600);
  assert.deepEqual([...snapshotTree(keyDir).keys()], [`${ACCOUNT}.key`], "no temporary file is left");
  fileStore.delete(ACCOUNT);
  assert.equal(fileStore.get(ACCOUNT), null);
  fileStore.delete(ACCOUNT);
  assert.deepEqual(fileHost.calls, [], "the file key store runs no command");
  // The directory already exists and others can read it: it is not used (permissions are not fixed on the user's behalf).
  const loose = dirAt(root, "loose");
  const looseStore = keyStoreFor(hosts.host({ homeDir: root, env: { AGENT_WHISKER_KEYSTORE: `file:${loose}` } }));
  assert.ok(looseStore !== null);
  assert.throws(() => looseStore.set(ACCOUNT, SECRET), /0?755|permission|mode/i);
  assertConfined(fileHost, root, { extraPaths: [keyDir] });

  // The three cases of keyStoreFor: darwin and unset → keychain (which calls /usr/bin/security when used);
  // file:<absolute path> → file; anything else → null. The probe's command table is empty: fakeHost returns 127,
  // and the keychain implementation throws it as an error (it is not 44, so it cannot mean "absent").
  const probe = hosts.host({ homeDir: root, platform: "darwin" });
  assert.throws(() => keyStoreFor(probe)?.get(ACCOUNT), /127/);
  assert.deepEqual(
    probe.calls.map((call) => call.command),
    ["/usr/bin/security"],
  );
  assert.ok(
    keyStoreFor(hosts.host({ homeDir: root, platform: "darwin", env: { AGENT_WHISKER_KEYSTORE: "" } })) !== null,
  );
  for (const platform of ["linux", "win32"] as const) {
    assert.equal(keyStoreFor(hosts.host({ homeDir: root, platform })), null, `no key store on ${platform}`);
    assert.ok(keyStoreFor(hosts.host({ homeDir: root, platform, env: { AGENT_WHISKER_KEYSTORE: `file:${keyDir}` } })));
  }
  for (const value of ["file:relative/dir", "file:", "keychain", "file:~/keys", `FILE:${keyDir}`]) {
    // Set but misspelled: no fallback to the keychain, a store that refuses every call and names the setting.
    const wrong = hosts.host({ homeDir: dirAt(root, `wrong-${value.length}`), env: { AGENT_WHISKER_KEYSTORE: value } });
    const refusing = keyStoreFor(wrong);
    assert.ok(refusing !== null, `AGENT_WHISKER_KEYSTORE=${value}`);
    for (const call of [
      () => refusing.get(ACCOUNT),
      () => refusing.set(ACCOUNT, "x"),
      () => refusing.delete(ACCOUNT),
    ]) {
      assert.throws(call, (error: unknown) => error instanceof CliError && error.code === "KeyStore");
    }
    assert.deepEqual(wrong.calls, []);
  }

  // Every host called only /usr/bin/security (all answered by the test's command table).
  hosts.assertAll({ allowedCommands: ["/usr/bin/security"], extraPaths: [keyDir, loose] });
});

// Guards that the file implementation also checks permissions on read: the file store keeps a key in plain text, so
// when the directory or key file grants any permission to group or others (mode & 0o077 non-zero), get reports a
// KeyStore error without reading or returning the key and without fixing permissions on the user's behalf; the detail
// gives the path, the current permission bits and the chmod to run. A missing file is still null (as is a missing
// directory, or a loosened directory without the file: there is nothing to hand out). The tests never print the key:
// assertion messages contain only paths and permission bits.
test("the file key store refuses to read a key that others can read", {
  skip: KEY_STORE_POSIX,
}, async (t: TestContext) => {
  guardRealEnvironment(t);
  const root = tempRoot(t);
  const hosts = hostTracker(root);
  const keyDir = join(root, "keys");
  const host = hosts.host({ homeDir: dirAt(root, "home"), env: { AGENT_WHISKER_KEYSTORE: `file:${keyDir}` } });
  const keyStore = keyStoreFor(host);
  assert.ok(keyStore !== null);
  keyStore.set(ACCOUNT, SECRET);
  const keyFile = join(keyDir, `${ACCOUNT}.key`);
  assert.equal(keyStore.get(ACCOUNT), SECRET, "the key reads while only its owner can use it");
  assert.equal(statSync(keyDir).mode & 0o777, 0o700);
  assert.equal(statSync(keyFile).mode & 0o777, 0o600);

  const cases = [
    { what: "the key directory is 0755", path: keyDir, loose: 0o755, tight: 0o700, mode: "755", fix: "chmod 700" },
    { what: "the key directory is 0710", path: keyDir, loose: 0o710, tight: 0o700, mode: "710", fix: "chmod 700" },
    { what: "the key file is 0644", path: keyFile, loose: 0o644, tight: 0o600, mode: "644", fix: "chmod 600" },
    { what: "the key file is 0640", path: keyFile, loose: 0o640, tight: 0o600, mode: "640", fix: "chmod 600" },
  ];
  for (const { what, path, loose, tight, mode, fix } of cases) {
    chmodSync(path, loose);
    const before = snapshotTree(keyDir);
    assert.throws(
      () => keyStore.get(ACCOUNT),
      (error: unknown) => {
        assert.ok(error instanceof CliError, `${what}: a CliError`);
        assert.equal(error.code, "KeyStore", what);
        const message = error.message;
        assert.ok(message.includes(path), `${what}: the message names ${path}`);
        assert.ok(message.includes(mode), `${what}: the message gives the mode ${mode}`);
        assert.ok(message.includes(`${fix} ${path}`), `${what}: the message says ${fix}`);
        assert.ok(!message.includes(SECRET), `${what}: the message does not carry the key`);
        return true;
      },
      `${what}: get refuses`,
    );
    assert.equal(statSync(path).mode & 0o777, loose, `${what}: nothing changed the permissions back`);
    assert.deepEqual(snapshotTree(keyDir), before, `${what}: nothing changed`);
    chmodSync(path, tight);
    assert.equal(keyStore.get(ACCOUNT), SECRET, `${what}: the key reads again once the permissions are fixed`);
  }

  // Missing file: null. Loosened directory without the file: also null (no key to hand out). Missing directory: null,
  // and nothing is created.
  assert.equal(keyStore.get("other-account"), null);
  chmodSync(keyDir, 0o755);
  assert.equal(keyStore.get("other-account"), null, "no file, nothing to hand out");
  chmodSync(keyDir, 0o700);
  const nowhere = join(root, "no-keys");
  const absent = keyStoreFor(hosts.host({ homeDir: root, env: { AGENT_WHISKER_KEYSTORE: `file:${nowhere}` } }));
  assert.equal(absent?.get(ACCOUNT), null);
  assert.equal(existsSync(nowhere), false);
  hosts.assertAll({ extraPaths: [keyDir, nowhere] });
});
