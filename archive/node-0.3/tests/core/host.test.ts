// Test Host path resolution, environment snapshots, process execution, and deterministic command simulation.
// Run only bounded process.execPath children or a deliberately missing absolute path, without a shell.
// Use temporary files and inspect only an environment variable set by the test.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { constants } from "node:os";
import { isAbsolute, join } from "node:path";
import { test } from "node:test";
import {
  findProgram,
  type Host,
  onProcessSignal,
  resolveHome,
  systemHost,
  windowsInvocation,
} from "../../packages/core/src/host.ts";
import { RERANK_ENV } from "../../packages/core/src/rerank.ts";
import { fakeHost } from "../helpers/fake-host.ts";
import { tempDir, throwsStoreError } from "./store-helpers.ts";

/** Why the tests named with it are skipped on Windows. */
const SHELL_STUB = process.platform === "win32" && "the stub program is a shell script, which Windows cannot start";

/** Pin Host.run's 8 MiB output cap independently of the implementation. */
const OUTPUT_CAP = 8 * 1024 * 1024;

/** Run process.execPath -e script with args through systemHost. The default deadline is 20 seconds; tests usually use less. */
function node(
  host: Host,
  script: string,
  args: readonly string[] = [],
  options: { input?: string; timeoutMs?: number; cwd?: string; maxOutputBytes?: number } = {},
): { code: number | null; stdout: string; stderr: string } {
  return host.run(process.execPath, ["-e", script, ...args], { timeoutMs: 15_000, ...options });
}

test("resolveHome uses an absolute AGENT_WHISKER_HOME and refuses a relative one", () => {
  // Use a nonempty absolute AGENT_WHISKER_HOME, otherwise default to <homeDir>/.agent-whisker. A relative override fails with InvalidEvent.
  assert.equal(resolveHome({ AGENT_WHISKER_HOME: "/srv/store" }, "/Users/me"), "/srv/store");
  assert.equal(resolveHome({}, "/Users/me"), join("/Users/me", ".agent-whisker"));
  // Empty and undefined are both treated as unset.
  assert.equal(resolveHome({ AGENT_WHISKER_HOME: "" }, "/Users/me"), join("/Users/me", ".agent-whisker"));
  assert.equal(resolveHome({ AGENT_WHISKER_HOME: undefined }, "/Users/me"), join("/Users/me", ".agent-whisker"));
  // Other environment variables are not inputs; homeDir comes from the second argument, not HOME.
  assert.equal(resolveHome({ HOME: "/elsewhere" }, "/Users/me"), join("/Users/me", ".agent-whisker"));
  // Reject relative paths because different working directories could resolve them to different stores.
  for (const relative of ["store", "./store", "../store", "~/store", "store/"]) {
    throwsStoreError(() => resolveHome({ AGENT_WHISKER_HOME: relative }, "/Users/me"), "InvalidEvent");
  }
  throwsStoreError(() => resolveHome({ AGENT_WHISKER_HOME: "/srv/a\u0000b" }, "/Users/me"), "InvalidEvent");
  // homeDir must be absolute and env must be an object.
  throwsStoreError(() => resolveHome({}, "relative/home"), "InvalidEvent");
  throwsStoreError(() => resolveHome({}, ""), "InvalidEvent");
  throwsStoreError(() => resolveHome(null as unknown as Record<string, string>, "/Users/me"), "InvalidEvent");
});

test("systemHost runs a command without a shell, feeds its input, and kills it at the deadline or the output cap", (t) => {
  // Host.run passes stdin directly, preserves exit status, and never uses a shell. Timeout or output overflow kills the process and returns null code.
  // Missing commands return 127. Unknown platforms default to linux and env is an immutable snapshot.
  const dir = tempDir(t);
  const marker = "AGENT_WHISKER_HOST_TEST_MARK";
  process.env[marker] = "before";
  let host: Host;
  try {
    host = systemHost();
  } finally {
    delete process.env[marker];
  }

  // Process metadata comes from the current process. Later environment changes do not affect the immutable snapshot.
  assert.equal(host.execPath, process.execPath);
  assert.equal(host.nodeVersion, process.versions.node);
  assert.ok(["darwin", "linux", "win32"].includes(host.platform));
  assert.equal(host.platform, ["darwin", "linux", "win32"].includes(process.platform) ? process.platform : "linux");
  assert.equal(host.env[marker], "before");
  assert.ok(Object.isFrozen(host.env));
  assert.throws(() => {
    (host.env as Record<string, string>)[marker] = "after";
  }, TypeError);
  assert.equal(host.env[marker], "before");
  assert.ok(isAbsolute(host.homeDir) && isAbsolute(host.cwd));
  assert.equal(typeof host.now(), "number");

  // Shell metacharacters and spaces reach the child unchanged. A shell would expand variables or split these arguments.
  const tricky = ["$HOME", "a; echo injected", "two words", "'quoted'", "`date`", "*"];
  const echoed = node(host, "process.stdout.write(JSON.stringify(process.argv.slice(1)))", tricky);
  assert.equal(echoed.code, 0, echoed.stderr);
  assert.deepEqual(JSON.parse(echoed.stdout), tricky);

  // input goes to stdin. Without it the child immediately sees EOF rather than waiting for input.
  const fed = node(host, "process.stdout.write(require('fs').readFileSync(0, 'utf8').toUpperCase())", [], {
    input: "hello 世界\n",
  });
  assert.deepEqual(fed, { code: 0, stdout: "HELLO 世界\n", stderr: "" });
  const empty = node(host, "process.stdout.write(String(require('fs').readFileSync(0).length))", [], {
    timeoutMs: 5_000,
  });
  assert.deepEqual(empty, { code: 0, stdout: "0", stderr: "" });

  // Preserve exit code and stderr, and honor the requested working directory.
  const failed = node(host, "process.stderr.write('oops'); process.stdout.write(process.cwd()); process.exit(7)", [], {
    cwd: dir,
  });
  assert.deepEqual(failed, { code: 7, stdout: realpathSync(dir), stderr: "oops" });

  // Kill a child that never exits after a 300 ms deadline (3 s on Windows, where Node takes longer to start than that).
  // The code is null and the call returns well before the child would finish.
  const started = Date.now();
  const hung = node(host, "process.stdout.write('started'); setInterval(() => {}, 1000)", [], {
    timeoutMs: process.platform === "win32" ? 3_000 : 300,
  });
  const elapsed = Date.now() - started;
  assert.equal(hung.code, null);
  assert.equal(hung.stdout, "started");
  assert.ok(elapsed < 10_000, `the hung child took ${elapsed} ms to be killed`);

  // A child that writes 9 MiB then waits must hit the output cap instead of waiting for the 15-second deadline.
  const capStarted = Date.now();
  const flood = node(
    host,
    `process.stdout.write('x'.repeat(${OUTPUT_CAP + 1024 * 1024})); setInterval(() => {}, 1000)`,
  );
  assert.equal(flood.code, null);
  assert.ok(flood.stdout.length <= OUTPUT_CAP, `kept ${flood.stdout.length} characters of stdout`);
  const errFlood = node(
    host,
    `process.stderr.write('y'.repeat(${OUTPUT_CAP + 1024 * 1024})); setInterval(() => {}, 1000)`,
  );
  assert.equal(errFlood.code, null);
  assert.ok(errFlood.stderr.length <= OUTPUT_CAP, `kept ${errFlood.stderr.length} characters of stderr`);
  // Node's spawnSync counts both streams together. Two streams at 5 MiB each exceed the cap even though neither does alone.
  const split = node(
    host,
    `process.stdout.write('x'.repeat(${5 * 1024 * 1024}), () => process.stderr.write('y'.repeat(${5 * 1024 * 1024}), () => setInterval(() => {}, 1000)))`,
  );
  assert.equal(split.code, null);
  assert.ok(split.stdout.length <= OUTPUT_CAP && split.stderr.length <= OUTPUT_CAP);
  assert.ok(Date.now() - capStarted < 14_000, "the output cap did not kill the children before their deadline");
  // Two 3 MiB streams fit under the combined cap and are returned in full, with the original exit code.
  const within = node(
    host,
    `process.stdout.write('x'.repeat(${3 * 1024 * 1024}), () => process.stderr.write('y'.repeat(${3 * 1024 * 1024}), () => process.exit(5)))`,
  );
  assert.equal(within.code, 5);
  assert.equal(within.stdout.length, 3 * 1024 * 1024);
  assert.equal(within.stderr.length, 3 * 1024 * 1024);
  // Exactly 8 MiB is allowed and returns code 0.
  const atCap = node(host, `process.stdout.write('z'.repeat(${OUTPUT_CAP}))`);
  assert.equal(atCap.code, 0);
  assert.equal(atCap.stdout.length, OUTPUT_CAP);
  // A caller's own cap replaces the default, at its exact byte count too.
  const ownCap = { maxOutputBytes: 100 };
  assert.equal(node(host, "process.stdout.write('z'.repeat(100))", [], ownCap).code, 0);
  const overOwn = node(host, "process.stdout.write('z'.repeat(101)); setInterval(() => {}, 1000)", [], ownCap);
  assert.equal(overOwn.code, null);
  assert.equal(overOwn.stdout.length, 100);

  // A missing absolute path in a temporary directory returns 127 without a PATH lookup or running any program.
  const missing = host.run(join(dir, "no-such-command"), ["--version"], { timeoutMs: 5_000 });
  assert.deepEqual(missing, { code: 127, stdout: "", stderr: "" });

  // Invalid commands, non-string arguments, and invalid deadlines report InvalidEvent without spawning.
  throwsStoreError(() => host.run("", []), "InvalidEvent");
  throwsStoreError(() => host.run(process.execPath, [1 as unknown as string]), "InvalidEvent");
  throwsStoreError(() => host.run(process.execPath, ["-e", ""], { timeoutMs: 0 }), "InvalidEvent");
  throwsStoreError(() => host.run(process.execPath, ["-e", ""], { timeoutMs: 1.5 }), "InvalidEvent");
  throwsStoreError(() => host.run(process.execPath, ["-e", ""], { maxOutputBytes: 0 }), "InvalidEvent");
});

// Every program Host.run starts is another's (the login shell, the agent programs, converters, security, launchctl),
// and none needs the rerank key, so a key exported in the shell that started agent-whisker stops at agent-whisker. A stub
// named like an agent program, run at its absolute path as install and doctor run the one the login shell found,
// prints what it received.
test("systemHost keeps the rerank key out of the programs it runs and keeps it for itself", {
  skip: SHELL_STUB,
}, async (t) => {
  const dir = tempDir(t);
  const stub = join(dir, "claude");
  writeFileSync(
    stub,
    `#!/bin/sh\nprintf "key=%s url=%s" "\${AGENT_WHISKER_RERANK_KEY-unset}" "\${AGENT_WHISKER_RERANK_URL-unset}"\n`,
  );
  chmodSync(stub, 0o755);
  const given = { [RERANK_ENV.key]: "made-up-rerank-key", [RERANK_ENV.url]: "http://127.0.0.1:9/v1/rerank" };
  const before = Object.fromEntries(Object.keys(given).map((name) => [name, process.env[name]]));
  Object.assign(process.env, given);
  let host: Host;
  try {
    host = systemHost();
  } finally {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
  assert.equal(host.env[RERANK_ENV.key], "made-up-rerank-key", "reranking in this process still reads it");
  const received = host.run(stub, ["plugin", "list"], { timeoutMs: 5_000 });
  assert.ok(host.probe);
  assert.deepEqual(await host.probe(stub, ["plugin", "list"], { cwd: dir, timeoutMs: 5_000 }), received);
  assert.equal((await host.probe(join(dir, "missing"), [], { cwd: dir, timeoutMs: 5_000 })).code, 127);
  assert.equal(
    (await host.probe(host.execPath, ["-e", "setInterval(() => {}, 1000)"], { cwd: dir, timeoutMs: 100 })).code,
    null,
  );
  assert.equal(received.code, 0, received.stderr);
  assert.equal(received.stdout, "key=unset url=http://127.0.0.1:9/v1/rerank");
});

test("systemHost keeps the extraction key out of the programs it runs too", { skip: SHELL_STUB }, (t) => {
  const dir = tempDir(t);
  const stub = join(dir, "qpdf");
  writeFileSync(stub, `#!/bin/sh\nprintf "key=%s" "\${AGENT_WHISKER_EXTRACT_KEY-unset}"\n`);
  chmodSync(stub, 0o755);
  const name = "AGENT_WHISKER_EXTRACT_KEY";
  const before = process.env[name];
  process.env[name] = "made-up-extract-key";
  let host: Host;
  try {
    host = systemHost();
  } finally {
    if (before === undefined) delete process.env[name];
    else process.env[name] = before;
  }
  assert.equal(host.env[name], "made-up-extract-key", "extraction in this process still reads it");
  const received = host.run(stub, [], { timeoutMs: 5_000 });
  assert.equal(received.code, 0, received.stderr);
  assert.equal(received.stdout, "key=unset");
});

test("fakeHost answers from its table, records its calls and returns 127 for an unknown command", (t) => {
  // fakeHost keys command responses by the joined command and arguments. Entries may be fixed or computed per call.
  // Missing fields default to code 0 and empty streams; unknown commands return 127.
  // Record calls and out/err writes without spawning or reading real environment or home values.
  const home = tempDir(t);
  const host = fakeHost({
    homeDir: home,
    commands: {
      "git --version": { stdout: "git version 9.9.9\n" },
      "pi list": (call) => ({ code: 3, stdout: `got ${call.input ?? "nothing"} in ${call.cwd ?? "?"}` }),
      "launchctl print": { code: null, stderr: "killed" },
    },
  });

  // The fake host defaults to homeDir as cwd, an empty environment, darwin, and Node 26.13.1.
  assert.equal(host.homeDir, home);
  assert.equal(host.cwd, home);
  assert.deepEqual({ ...host.env }, {});
  assert.equal(host.env.HOME, undefined);
  assert.equal(host.env.PATH, undefined);
  assert.equal(host.platform, "darwin");
  assert.equal(host.nodeVersion, "26.13.1");
  assert.ok(Object.isFrozen(host.env));
  assert.equal(host.now(), host.now(), "the default clock is fixed");
  assert.equal(resolveHome(host.env, host.homeDir), join(home, ".agent-whisker"));

  assert.deepEqual(host.run("git", ["--version"]), { code: 0, stdout: "git version 9.9.9\n", stderr: "" });
  assert.deepEqual(host.run("pi", ["list"], { input: "abc", cwd: "/somewhere", timeoutMs: 5 }), {
    code: 3,
    stdout: "got abc in /somewhere",
    stderr: "",
  });
  assert.deepEqual(host.run("launchctl", ["print"]), { code: null, stdout: "", stderr: "killed" });
  assert.deepEqual(host.run("git", ["status"]), { code: 127, stdout: "", stderr: "" });
  assert.deepEqual(host.run(process.execPath, ["-e", "process.exit(0)"]), { code: 127, stdout: "", stderr: "" });

  // Record calls in order and omit unspecified options.
  assert.deepEqual(host.calls, [
    { command: "git", args: ["--version"] },
    { command: "pi", args: ["list"], input: "abc", cwd: "/somewhere", timeoutMs: 5 },
    { command: "launchctl", args: ["print"] },
    { command: "git", args: ["status"] },
    { command: process.execPath, args: ["-e", "process.exit(0)"] },
  ]);

  host.out("line 1\n");
  host.err("problem\n");
  host.out("line 2\n");
  assert.deepEqual(host.stdout, ["line 1\n", "line 2\n"]);
  assert.deepEqual(host.stderr, ["problem\n"]);

  // Honor supplied fields and snapshot env so later mutations to the source object do not affect it.
  const env: Record<string, string | undefined> = { AGENT_WHISKER_HOME: "/srv/custom" };
  const custom = fakeHost({
    homeDir: home,
    cwd: "/work/app",
    env,
    platform: "linux",
    hostname: "box",
    execPath: "/opt/node/bin/node",
    nodeVersion: "24.0.0",
    now: () => 42,
  });
  env.AGENT_WHISKER_HOME = "/changed";
  assert.equal(custom.cwd, "/work/app");
  assert.equal(custom.env.AGENT_WHISKER_HOME, "/srv/custom");
  assert.equal(custom.platform, "linux");
  assert.equal(custom.hostname, "box");
  assert.equal(custom.execPath, "/opt/node/bin/node");
  assert.equal(custom.nodeVersion, "24.0.0");
  assert.equal(custom.now(), 42);
  assert.equal(resolveHome(custom.env, custom.homeDir), "/srv/custom");
  assert.deepEqual(custom.calls, []);

  // Only unknown commands reach fallback. Use its response if present, or return 127 if it returns undefined.
  // This supports commands whose arguments are generated at runtime, such as a keychain account derived during init.
  const seen: string[] = [];
  const loose = fakeHost({
    homeDir: home,
    commands: { "pi list": { stdout: "from the table" } },
    fallback: (call) => {
      seen.push(call.command);
      return call.command === "/usr/bin/security" ? { code: 44, stderr: `no ${call.args.at(-1) ?? ""}` } : undefined;
    },
  });
  assert.deepEqual(loose.run("pi", ["list"]), { code: 0, stdout: "from the table", stderr: "" });
  assert.deepEqual(loose.run("/usr/bin/security", ["find-generic-password", "-a", "signing:x"]), {
    code: 44,
    stdout: "",
    stderr: "no signing:x",
  });
  assert.deepEqual(loose.run("herdr", ["plugin", "list"]), { code: 127, stdout: "", stderr: "" });
  assert.deepEqual(seen, ["/usr/bin/security", "herdr"], "a command in the table does not reach the fallback");
  assert.equal(loose.calls.length, 3, "calls answered by the fallback are recorded too");

  // Require an absolute homeDir.
  assert.throws(() => fakeHost({ homeDir: "relative" }));
});

// The Windows rules are a function of the platform, PATH, PATHEXT and a directory listing, so every platform tests them
// with a made-up host and made-up folders; only the last test starts anything, and only on Windows.
type WindowsCase = { name: string; program: string; args: string[]; line?: string; refusedArgument?: number };
const WINDOWS_CASES: WindowsCase[] = JSON.parse(
  readFileSync(new URL("../fixtures/windows-commands.json", import.meta.url), "utf8"),
);
const FOLDERS: Record<string, string[]> = {
  "C:\\npm": ["Pi.CMD", "pi", "pi.ps1", "tool.exe", "tool.cmd", "run.bat", "notes.txt"],
  "C:\\sys": ["git.exe", "Tool.COM"],
};
const listFolder = (dir: string) => FOLDERS[dir] ?? null;

function windowsHost(env: Record<string, string>) {
  const host = fakeHost({ homeDir: "/home/made-up", platform: "win32", env });
  return { platform: host.platform, env: host.env, listDir: listFolder };
}

test("findProgram looks a name up in PATH and PATHEXT as cmd.exe does, on win32 only", () => {
  // The names of PATH and PATHEXT match without regard to case (process.env on Windows keeps the spelling `Path`).
  const search = windowsHost({ Path: 'C:\\gone;;"C:\\npm";C:\\sys', PathExt: ".EXE;.CMD" });
  assert.equal(findProgram("pi", search), "C:\\npm\\Pi.CMD", "a shim is found by its extension, whatever its case");
  assert.equal(findProgram("PI", search), "C:\\npm\\Pi.CMD");
  assert.equal(
    findProgram("tool", search),
    "C:\\npm\\tool.exe",
    "extensions are tried in PATHEXT order inside one folder",
  );
  assert.equal(
    findProgram("tool.cmd", search),
    "C:\\npm\\tool.cmd",
    "a name that ends in a PATHEXT extension is tried as given",
  );
  assert.equal(
    findProgram("git", search),
    "C:\\sys\\git.exe",
    "later folders are searched, unreadable and empty ones skipped",
  );
  assert.equal(findProgram("run", search), null, "an extension outside PATHEXT is not tried");
  assert.equal(findProgram("notes.txt", search), null);
  assert.equal(findProgram("missing", search), null);
  // The default PATHEXT, and a PATH that is absent.
  assert.equal(findProgram("run", windowsHost({ PATH: "C:\\npm" })), "C:\\npm\\run.bat");
  assert.equal(findProgram("pi", windowsHost({})), null);
  // A name with a separator is returned as given; the working directory is not searched.
  assert.equal(findProgram("C:\\x\\pi.cmd", search), "C:\\x\\pi.cmd");
  assert.equal(findProgram("sub/pi", search), "sub/pi");
  // Other platforms leave the lookup to spawn.
  const mac = fakeHost({ homeDir: "/home/made-up", platform: "darwin", env: { PATH: "C:\\npm" } });
  assert.equal(findProgram("pi", { platform: mac.platform, env: mac.env, listDir: listFolder }), null);
});

test("windowsInvocation runs a .cmd through cmd.exe with every argument quoted, and refuses what cmd.exe would expand", () => {
  // The cases are shared (tests/fixtures/windows-commands.json) with every other copy of the rule.
  const search = windowsHost({ PATH: "C:\\npm", PATHEXT: ".CMD" });
  for (const item of WINDOWS_CASES) {
    const plan = windowsInvocation(item.program, item.args, search);
    if (item.refusedArgument === undefined) {
      assert.deepEqual(
        plan,
        { file: "cmd.exe", args: ["/d", "/v:off", "/s", "/c", `"${item.line}"`], verbatim: true },
        item.name,
      );
    } else {
      assert.ok(plan !== null && "refused" in plan, item.name);
      assert.match(
        plan.refused,
        item.refusedArgument === 0 ? /program path/ : new RegExp(`argument ${item.refusedArgument}\\b`),
      );
      const value = item.refusedArgument === 0 ? item.program : item.args[item.refusedArgument - 1];
      assert.ok(!plan.refused.includes(value ?? ""), "the reason never carries the value");
    }
  }
  // The program is looked up first; an .exe goes straight to spawn with its arguments as given, even `%x`.
  assert.deepEqual(windowsInvocation("pi", ["a b"], search), windowsInvocation("C:\\npm\\Pi.CMD", ["a b"], search));
  const exe = windowsHost({ PATH: "C:\\sys" });
  assert.deepEqual(windowsInvocation("git", ["%x", 'a"b'], exe), {
    file: "C:\\sys\\git.exe",
    args: ["%x", 'a"b'],
    verbatim: false,
  });
  assert.equal(windowsInvocation("missing", [], exe), null);
  assert.equal(windowsInvocation("pi", [], { ...exe, platform: "linux" }), null);
});

test("on Windows, systemHost runs a .cmd found by its bare name with the arguments intact", {
  skip: process.platform !== "win32" && "Windows only",
}, (t) => {
  const dir = tempDir(t);
  writeFileSync(join(dir, "echo.js"), "process.stdout.write(JSON.stringify(process.argv.slice(2)));");
  writeFileSync(join(dir, "mkshim.cmd"), `@"${process.execPath}" "%~dp0echo.js" %*\r\n`);
  const saved = process.env.PATH ?? process.env.Path ?? "";
  process.env.PATH = `${dir};${saved}`;
  let host: Host;
  try {
    host = systemHost();
  } finally {
    process.env.PATH = saved;
  }
  for (const item of WINDOWS_CASES.filter((candidate) => candidate.line !== undefined)) {
    const result = host.run("mkshim", item.args, { timeoutMs: 15_000 });
    assert.deepEqual(result, { code: 0, stdout: JSON.stringify(item.args), stderr: "" }, item.name);
  }
  const refused = host.run("mkshim", ["%PATH%"], { timeoutMs: 15_000 });
  assert.equal(refused.code, 127);
  assert.match(refused.stderr, /argument 1/);
});

test("startDetached starts a program and returns at once; a program that cannot start gives false", async (t) => {
  const dir = tempDir(t);
  const marker = join(dir, "marker.txt");
  // The child writes the marker after 300 ms and ends itself.
  const script = `setTimeout(() => require("node:fs").writeFileSync(process.argv[1], "ran"), 300)`;
  const host = systemHost();
  const began = performance.now();
  assert.equal(host.startDetached(process.execPath, ["-e", script, marker]), true);
  assert.ok(performance.now() - began < 250, "the call did not wait for the child");
  assert.equal(existsSync(marker), false, "the child was still running when the call returned");
  for (let look = 0; look < 100 && !existsSync(marker); look++)
    await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(existsSync(marker), true, "the child outlived the call and ran");
  assert.equal(host.startDetached(join(dir, "no-such-program"), []), false);

  // cwd and log: the child runs in that folder and its standard output and error are appended to the log file; a log
  // that cannot be opened does not stop the start.
  const work = join(dir, "work");
  mkdirSync(work);
  const log = join(dir, "child.log");
  writeFileSync(log, "earlier\n");
  const talk = `console.log("out " + process.cwd()); console.error("err")`;
  assert.equal(host.startDetached(process.execPath, ["-e", talk], { cwd: work, log }), true);
  for (let look = 0; look < 100 && !readFileSync(log, "utf8").includes("err"); look++)
    await new Promise((resolve) => setTimeout(resolve, 100));
  const text = readFileSync(log, "utf8");
  assert.ok(
    text.startsWith("earlier\nout ") && text.includes(realpathSync(work).slice(-4)) && text.includes("err"),
    text,
  );
  const ran = join(dir, "ran.txt");
  assert.equal(
    host.startDetached(process.execPath, ["-e", `require("node:fs").writeFileSync(process.argv[1], "ok")`, ran], {
      log: join(dir, "no-such-folder", "x.log"),
    }),
    true,
  );
  for (let look = 0; look < 100 && !existsSync(ran); look++) await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(existsSync(ran), true, "an unopenable log starts the child with its streams ignored");
  assert.equal(host.startDetached("", []), false);
});

test("onSignal listens only for a signal this system has: SIGCONT on Windows gives a no-op unsubscribe", () => {
  // Windows' os.constants.signals: no SIGCONT, no SIGTSTP.
  const windows = { SIGHUP: 1, SIGINT: 2, SIGTERM: 15, SIGBREAK: 21, SIGWINCH: 28 };
  const target = new EventEmitter();
  const off = onProcessSignal("SIGCONT", () => {}, windows, target);
  assert.equal(target.listenerCount("SIGCONT"), 0, "nothing listens for a signal that cannot come");
  off();
  const offTerm = onProcessSignal("SIGTERM", () => {}, windows, target);
  assert.equal(target.listenerCount("SIGTERM"), 1);
  offTerm();
  assert.equal(target.listenerCount("SIGTERM"), 0);
  // The real terminal: subscribing to every signal the TUI asks for neither throws nor leaves a listener behind.
  const { tty } = systemHost();
  assert.ok(tty);
  for (const signal of ["SIGTERM", "SIGHUP", "SIGINT", "SIGCONT"] as const) {
    const before = process.listenerCount(signal);
    const unsubscribe = tty.onSignal(signal, () => {});
    assert.equal(process.listenerCount(signal), before + (signal in constants.signals ? 1 : 0), signal);
    unsubscribe();
    assert.equal(process.listenerCount(signal), before, signal);
  }
});
