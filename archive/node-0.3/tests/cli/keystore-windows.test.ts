// Tests for the file key store on Windows: the ACL set when a key is written and checked when it is read, and what
// doctor says about the key there. The made-up machine is a win32 Host whose `icacls` and `whoami` answer from a table
// (on any platform); the key files are real files in a temporary directory. Two tests use the real programs and run
// only on Windows, inside their own temporary directory. Every key here is made up.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { CliError, keyStoreFor } from "../../packages/cli/src/index.ts";
import { fileKeyStore, type KeyStore } from "../../packages/cli/src/keystore.ts";
import { systemHost } from "../../packages/core/src/index.ts";
import { judgeFetch, TEST_RERANK_ENV } from "../helpers/fake-gateway.ts";
import { type FakeCall, type FakeHost, fakeHost } from "../helpers/fake-host.ts";
import { cli, tempRoot } from "./cli-helpers.ts";
import { fakeMachine, guardRealEnvironment } from "./fake-machine.ts";

const KEY = "made-up-key-1";
const SID = "S-1-5-21-1111-2222-3333-1001";
const OTHER_SID = "S-1-5-21-1111-2222-3333-1002";
const GOOD = `D:PAI(A;;FA;;;${SID})`;
/** Text no message may carry: the programs' own output. */
const RAW = "raw-program-output-marker";

/** What a fake `icacls /save` writes for a file: the name and the SDDL, UTF-16 without a byte order mark, as icacls does. */
/** The program a call runs, by its file name: the store gives System32's by absolute path. */
const program = (call: FakeCall) => call.command.replace(/^.*\\/, "").replace(/\.exe$/, "");

const saved = (sddl: string) => Buffer.from(`name.key\r\n${sddl}\r\n`, "utf16le");

type Machine = { host: FakeHost; root: string; dir: string; store: KeyStore; sddl: { now: string }; sizes: number[] };

/** A win32 host over a temporary directory; `sddl.now` is what icacls reports until a limit call makes it GOOD. */
function windows(
  t: TestContext,
  answer: (call: FakeCall) => { code?: number | null; stdout?: string; stderr?: string } | undefined = () => undefined,
  reported = GOOD,
  env: Record<string, string> = {},
): Machine {
  const root = tempRoot(t);
  const dir = join(root, "keys");
  const sddl = { now: reported };
  const sizes: number[] = [];
  const host = fakeHost({
    homeDir: root,
    platform: "win32",
    env: { AGENT_WHISKER_KEYSTORE: `file:${dir}`, ...env },
    fallback(call) {
      const own = answer(call);
      if (own !== undefined) return own;
      if (program(call) === "whoami") return { stdout: `"HOST\\user","${SID}"\r\n` };
      if (program(call) === "icacls" && call.args[1] === "/save") {
        writeFileSync(call.args[2] as string, saved(sddl.now));
        return {};
      }
      if (program(call) === "icacls" && call.args[1] === "/reset") return {};
      if (program(call) === "icacls" && call.args[1] === "/inheritance:r") {
        // A file is limited before the key is written into it: its size when icacls runs.
        if (statSync(call.args[0] as string).isFile()) sizes.push(statSync(call.args[0] as string).size);
        sddl.now = GOOD;
        return {};
      }
      return undefined;
    },
  });
  const store = keyStoreFor(host);
  assert.ok(store !== null);
  return { host, root, dir, store, sddl, sizes };
}

test("System32 is found whatever the case of the variable's name: a Git Bash gives SYSTEMROOT in capitals", (t) => {
  const { host, store } = windows(t, undefined, GOOD, { SYSTEMROOT: "D:\\WinNT" });
  store.set("rerank-key", KEY);
  assert.equal(store.get("rerank-key"), KEY);
  assert.deepEqual([...new Set(host.calls.map((call) => call.command))].sort(), [
    "D:\\WinNT\\System32\\icacls.exe",
    "D:\\WinNT\\System32\\whoami.exe",
  ]);
});

test("on Windows a key is written to a file limited to the user and read back after the ACL is checked", (t) => {
  const { host, dir, store, sizes } = windows(t);
  store.set("rerank-key", KEY);
  assert.deepEqual(sizes, [0], "the key file was empty when it was limited");
  const limits = host.calls.filter((call) => program(call) === "icacls" && call.args[1] === "/inheritance:r");
  assert.equal(limits.length, 2, "the directory it created, then the temporary key file");
  assert.deepEqual(
    limits[0]?.args,
    [dir, "/inheritance:r", "/grant:r", `*${SID}:(OI)(CI)F`],
    "the folder's entry is inherited",
  );
  assert.deepEqual(limits[1]?.args.slice(1), ["/inheritance:r", "/grant:r", `*${SID}:F`]);
  const names = host.calls.filter((call) => program(call) === "icacls").map((call) => call.args[1]);
  assert.deepEqual(
    names.slice(0, 4),
    ["/inheritance:r", "/reset", "/inheritance:r", "/save"],
    "folder; file reset, limited, read back",
  );
  assert.equal(store.get("rerank-key"), KEY);
  const save = host.calls.findLast((call) => call.args[1] === "/save");
  assert.equal(save?.args[0], join(dir, "rerank-key.key"));
  assert.deepEqual(readdirSync(dir), ["rerank-key.key"], "no temporary file is left");
  for (const call of host.calls) {
    assert.equal(
      [call.command, ...call.args, call.input ?? ""].join(" ").includes(KEY),
      false,
      "the key is in no argument",
    );
  }
  assert.deepEqual([...new Set(host.calls.map(program))].sort(), ["icacls", "whoami"]);
  assert.ok(
    host.calls.every((call) => call.command.startsWith("C:\\Windows\\System32\\")),
    "by absolute path, not the PATH",
  );
  assert.equal(host.calls.filter((call) => program(call) === "whoami").length, 1, "the SID is asked once");
});

test("on Windows a key whose ACL is not the user's alone is refused, with the icacls line that fixes it", (t) => {
  const forms = {
    inherited: `D:AI(A;ID;FA;;;SY)(A;ID;FA;;;BA)(A;ID;FA;;;${SID})`,
    "a second user": `D:PAI(A;;FA;;;${SID})(A;;FA;;;${OTHER_SID})`,
    Everyone: `D:PAI(A;;FA;;;${SID})(A;;FA;;;WD)`,
    "another user alone": `D:PAI(A;;FA;;;${OTHER_SID})`,
    "less than full control": `D:PAI(A;;FR;;;${SID})`,
    "no entry": "D:PAI",
  };
  for (const [what, sddl] of Object.entries(forms)) {
    const { dir, store, sddl: reported } = windows(t);
    store.set("rerank-key", KEY);
    reported.now = sddl;
    assert.throws(
      () => store.get("rerank-key"),
      (error: unknown) => {
        assert.ok(error instanceof CliError && error.code === "KeyStore", what);
        assert.ok(
          error.message.includes(
            `icacls "${join(dir, "rerank-key.key")}" /reset, then icacls "${join(dir, "rerank-key.key")}" /inheritance:r /grant:r *${SID}:F`,
          ),
          error.message,
        );
        assert.equal(
          error.message.includes(KEY) || error.message.includes(sddl),
          false,
          `${what}: nothing raw in the message`,
        );
        return true;
      },
      what,
    );
  }
});

test("on Windows a missing or failing icacls or whoami is a key store error that carries none of their output", (t) => {
  const failing: [
    string,
    (call: FakeCall) => { code?: number | null; stdout?: string; stderr?: string } | undefined,
  ][] = [
    ["whoami fails", (call) => (program(call) === "whoami" ? { code: 1, stdout: RAW, stderr: RAW } : undefined)],
    ["whoami has no SID", (call) => (program(call) === "whoami" ? { stdout: RAW } : undefined)],
    ["icacls is missing", (call) => (program(call) === "icacls" ? { code: 127 } : undefined)],
    ["icacls fails", (call) => (program(call) === "icacls" ? { code: 5, stdout: RAW, stderr: RAW } : undefined)],
    ["icacls killed", (call) => (program(call) === "icacls" ? { code: null } : undefined)],
  ];
  for (const [what, answer] of failing) {
    const { dir, store } = windows(t, answer);
    assert.throws(
      () => store.set("rerank-key", KEY),
      (error: unknown) => error instanceof CliError && error.code === "KeyStore" && !error.message.includes(RAW),
      `set: ${what}`,
    );
    assert.equal(existsSync(join(dir, "rerank-key.key")), false, `${what}: no key file is kept`);
    assert.deepEqual(existsSync(dir) ? readdirSync(dir) : [], [], `${what}: no temporary file is left`);
  }
  // A key kept earlier is not handed over when the check cannot run, or when icacls writes nothing usable.
  for (const [what, answer] of [
    [
      "icacls fails on read",
      (call: FakeCall) =>
        program(call) === "icacls" && call.args[1] === "/save" ? { code: 5, stderr: RAW } : undefined,
    ],
    [
      "icacls saves nothing",
      (call: FakeCall) => (program(call) === "icacls" && call.args[1] === "/save" ? { stdout: RAW } : undefined),
    ],
  ] as const) {
    const made = windows(t);
    made.store.set("rerank-key", KEY);
    const reading = fakeHost({
      homeDir: made.root,
      platform: "win32",
      fallback: (call) => (program(call) === "whoami" ? { stdout: `"HOST\\user","${SID}"` } : answer(call)),
    });
    assert.throws(
      () => fileKeyStore(made.dir, reading).get("rerank-key"),
      (error: unknown) =>
        error instanceof CliError &&
        error.code === "KeyStore" &&
        !error.message.includes(RAW) &&
        !error.message.includes(KEY),
      what,
    );
    assert.deepEqual(readdirSync(made.dir), ["rerank-key.key"], `${what}: no temporary file is left`);
  }
});

test("on Windows set reads the temporary file's list back and the key never reaches the disk when it is not exact", (t) => {
  // icacls says ok to the limit, but the list it saves has a second entry.
  const fake = windows(
    t,
    (call) => (program(call) === "icacls" && call.args[1] === "/inheritance:r" ? { code: 0 } : undefined),
    `D:PAI(A;;FA;;;${SID})(A;;FA;;;BA)`,
  );
  assert.throws(
    () => fake.store.set("rerank-key", KEY),
    (error: unknown) => error instanceof CliError && error.code === "KeyStore" && !error.message.includes(KEY),
  );
  const left = readdirSync(fake.dir);
  assert.deepEqual(left, [], "the temporary file is deleted");
  assert.equal(
    left.some((name) => readFileSync(join(fake.dir, name), "utf8").includes(KEY)),
    false,
  );
});

test("on Windows there is no default key store, and doctor says where the key comes from", async (t) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t);
  const own = (env: Record<string, string>) =>
    machine.host({
      platform: "win32",
      env: { AGENT_WHISKER_KEYSTORE: "", ...TEST_RERANK_ENV, ...env },
      fetch: judgeFetch(() => 0.9),
    });
  const without = own({});
  assert.equal(keyStoreFor(without), null);
  const row = async (host: FakeHost) => {
    const result = await cli(host, ["doctor", "--json"]);
    return (
      (JSON.parse(result.stdout).checks as { id: string; detail: string }[]).find((check) => check.id === "rerank")
        ?.detail ?? ""
    );
  };
  assert.match(await row(without), /no key is kept on Windows; the key comes from AGENT_WHISKER_RERANK_KEY/);
  assert.doesNotMatch(
    await row(own({ AGENT_WHISKER_RERANK_KEY: KEY })),
    /key comes from/,
    "a key in the environment needs no note",
  );
  const kept = own({ AGENT_WHISKER_KEYSTORE: `file:${join(machine.root, "keys")}` });
  assert.doesNotMatch(await row(kept), /key comes from/, "with a file key store a key can be kept");
});

const REAL_WINDOWS = process.platform !== "win32" && "uses the real icacls and whoami, which only Windows has";

test("on real Windows the file store limits a key file to the user and refuses it once it inherits again", {
  skip: REAL_WINDOWS,
}, (t) => {
  const system32 = `${process.env.SystemRoot ?? "C:\\Windows"}\\System32\\`;
  const sid = /S-1-\d+(?:-\d+)+/.exec(
    execFileSync(`${system32}whoami.exe`, ["/user", "/fo", "csv", "/nh"], { encoding: "utf8" }),
  )?.[0];
  assert.ok(sid);
  const icacls = (args: string[]) => execFileSync(`${system32}icacls.exe`, args, { stdio: "ignore" });
  // A folder made earlier whose own entry is not inherited: a new file in it starts with the token's default entries.
  const locked = join(tempRoot(t), "locked");
  mkdirSync(locked);
  icacls([locked, "/inheritance:r", "/grant:r", `*${sid}:F`]);
  for (const dir of [join(tempRoot(t), "keys"), locked]) {
    const store = fileKeyStore(dir, systemHost());
    store.set("rerank-key", KEY);
    assert.equal(store.get("rerank-key"), KEY);
    assert.equal(readFileSync(join(dir, "rerank-key.key"), "utf8"), KEY);
    // The shape of icacls's saved file, which the check reads by position: the file's name, the list, a final newline.
    const out = join(dir, "shape.out");
    icacls([join(dir, "rerank-key.key"), "/save", out]);
    const lines = readFileSync(out).toString("utf16le").split("\r\n");
    rmSync(out);
    const who = /^S-1-5-21-\d+-\d+-\d+-500$/.test(sid) ? `(?:${sid}|LA)` : sid;
    assert.equal(lines[0], "rerank-key.key", "the name without its folder");
    assert.match(lines[1] ?? "", new RegExp(`^D:P(?:AI)?\\(A;;FA;;;${who}\\)$`), "then the user-only list");
    assert.equal(lines[2], "");
    // The test's own key file: let it inherit its folder's entries again.
    icacls([join(dir, "rerank-key.key"), "/inheritance:e"]);
    assert.throws(
      () => store.get("rerank-key"),
      (error: unknown) => error instanceof CliError && !error.message.includes(KEY),
    );
    // delete removes the file and syncs no folder: Windows skips the directory sync, as every write there does.
    store.delete("rerank-key");
    assert.equal(existsSync(join(dir, "rerank-key.key")), false);
  }
});
