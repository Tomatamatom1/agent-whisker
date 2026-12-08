// Tests for `agent-whisker install`.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { type TestContext, test } from "node:test";
import {
  isWantedNode,
  loginNode,
  lookupCommand,
  lookupOnce,
  shellArgv,
  WANTED_NODE_TEXT,
} from "../../packages/cli/src/install/external.ts";
import type { ModOperation } from "../../packages/cli/src/install/herdr-mod.ts";
import { distributionFailures } from "../../packages/cli/src/install/mcp.ts";
import { CARRIED, wrapperContent, wrapperRefusal } from "../../packages/cli/src/install/wrapper.ts";
import { setRerankKey } from "../../packages/cli/src/keystore.ts";
import { readWrapper } from "../../packages/cli/src/launcher.ts";
import type { Host } from "../../packages/core/src/host.ts";
import { fakeHost } from "../helpers/fake-host.ts";
import { assertExit, fileAt, memoryKeyStore, tempRoot } from "./cli-helpers.ts";
import {
  ANTIGRAVITY_PLUGIN_DIR,
  agyMcpFile,
  assertChangesWithin,
  assertKnownCommandsOnly,
  clientAdds,
  FAKE_CHECK_REJECTS,
  FAKE_MOD,
  type FakeMachine,
  fakeMachine,
  guardRealEnvironment,
  HERDR_PLUGIN_DIR,
  installJson,
  MADE_UP_MACOS,
  MAIN_TS,
  MCP_STEPS,
  MOD_FILES,
  MOD_MARKER,
  machineCli,
  manifestTopLines,
  mcpFileEntry,
  onlyPrograms,
  PI_EXTENSION_DIR,
  piMcpFile,
  REPO_DIR,
  STEP_IDS,
  statuses,
  treeState,
  UID,
  windowsHost,
} from "./fake-machine.ts";

// install and doctor accept the range the root package.json's engines states and reject every other version,
// prerelease or incomplete version number; the wrapper step's refusal of each names the range.
test("install and doctor accept Node 24.22.1 or later below 25 and 26.13.0 or later below 27", {
  skip: MADE_UP_MACOS,
}, () => {
  const versions: readonly (readonly [string, boolean])[] = [
    ["24.22.1", true],
    ["24.22.3", true],
    ["24.23.0", true],
    ["26.13.0", true],
    ["26.13.1", true],
    ["26.20.3", true],
    ["22.23.5", false],
    ["24.0.0", false],
    ["24.18.0", false],
    ["24.21.9", false],
    ["24.22.0", false],
    ["25.0.0", false],
    ["25.9.1", false],
    ["26.0.0", false],
    ["26.12.9", false],
    ["27.0.0", false],
    ["28.1.0", false],
    ["", false],
    ["26.20", false],
    ["26.20.3-rc.1", false],
    ["24.22.1-rc.1", false],
    ["26.020.3", false],
    ["v26.13.1", false],
  ];
  for (const [version, wanted] of versions) assert.equal(isWantedNode(version), wanted, version);
  assert.equal(WANTED_NODE_TEXT, "24.22.1 or later below 25, or 26.13.0 or later below 27");
  const root = JSON.parse(readFileSync(join(REPO_DIR, "package.json"), "utf8"));
  assert.equal(root.engines.node, ">=24.22.1 <25 || >=26.13.0 <27");
  for (const [version, wanted] of versions) {
    const refusal = wrapperRefusal(
      fakeHost({ homeDir: "/fake/home", nodeVersion: version }),
      "/fake/home/.agent-whisker",
    );
    if (wanted) assert.equal(refusal, null, version);
    else assert.ok(refusal?.includes(`the wrapper must call node ${WANTED_NODE_TEXT}`), `${version}: ${refusal}`);
  }
});

// A shell override wins, then a supported user shell; the login and SSH checks share the same choice.
test("shell probes honor overrides and supported user shells", () => {
  for (const [env, shell] of [
    [{}, "/bin/zsh"],
    [{ SHELL: "/bin/bash" }, "/bin/bash"],
    [{ SHELL: "/bin/sh" }, "/bin/sh"],
    [{ SHELL: "/bin/zsh" }, "/bin/zsh"],
    [{ SHELL: "/bin/fish" }, "/bin/zsh"],
    [{ SHELL: "" }, "/bin/zsh"],
    [{ SHELL: "/bin/bash", AGENT_WHISKER_SHELL: "/custom/zsh" }, "/custom/zsh"],
  ] as const) {
    const host = fakeHost({
      homeDir: "/unused",
      env,
      fallback: (call) => {
        assert.equal(call.command, shell);
        return {
          stdout: `Welcome back\nagent-whisker:lookup\n${call.args[1]?.includes("&&") ? "/node\nv26.20.3\n" : "/tool\n"}`,
        };
      },
    });
    assert.equal(loginNode(host).kind, "found");
    assert.equal(lookupCommand(host, "pi", true).kind, "found");
    assert.equal(lookupCommand(host, "agent-whisker", false).kind, "found");
    assert.deepEqual(
      host.calls.map((call) => call.args[0]),
      ["-lc", "-lc", "-c"],
    );
  }
  const broken = fakeHost({ homeDir: "/unused", env: { AGENT_WHISKER_SHELL: "/missing/bash" } });
  const result = loginNode(broken);
  assert.equal(result.kind, "unknown");
  assert.ok(result.kind === "unknown" && result.why.includes("/missing/bash"));
});

test("a failed command lookup is distinct from a missing shell; macOS also checks the invoking PATH", {
  skip: MADE_UP_MACOS,
}, (t) => {
  const homeDir = tempRoot(t);
  const binary = fileAt(join(homeDir, "bin", "pi"), "");
  chmodSync(binary, 0o755);
  const fallback = ({ args }: { args: readonly string[] }) => {
    const script = args[1] ?? assert.fail("missing shell command");
    const result = spawnSync("/bin/sh", ["-c", script.replace("command -v pi", "(exit 127)")], {
      env: { PATH: "" },
      encoding: "utf8",
    });
    return { code: result.status, stdout: result.stdout, stderr: result.stderr };
  };
  const mac = fakeHost({ homeDir, env: { PATH: dirname(binary) }, fallback });
  assert.deepEqual(lookupCommand(mac, "pi", true), { kind: "missing" });
  assert.deepEqual(lookupOnce(mac)("pi"), { kind: "found", path: binary });
  chmodSync(binary, 0o644);
  assert.deepEqual(lookupOnce(mac)("pi"), { kind: "missing" });
  const linux = fakeHost({ homeDir, platform: "linux", fallback });
  assert.deepEqual(lookupCommand(linux, "pi", true), { kind: "missing" });
  assert.equal(lookupCommand(fakeHost({ homeDir }), "pi", true).kind, "unknown");
});

test("install refuses a root apply before probing or writing; dry-run remains available", {
  skip: MADE_UP_MACOS,
}, async (t) => {
  const machine = fakeMachine(t);
  const host = { ...machine.host(), uid: 0 };
  const before = treeState(machine.root);
  for (const args of [
    ["--apply", "all"],
    ["--remove", "wrapper"],
  ]) {
    const result = await machineCli(host, ["install", ...args]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /intended user, not root/);
  }
  assert.deepEqual(host.calls, []);
  assert.deepEqual(treeState(machine.root), before);
  assert.equal((await machineCli(host, ["install", "--dry-run"])).code, 0);
});

test("the macOS launcher carries custom program homes when the service has no shell environment", {
  skip: MADE_UP_MACOS,
}, (t) => {
  const homeDir = tempRoot(t);
  const names = ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "PI_CODING_AGENT_DIR", "PI_CODING_AGENT_SESSION_DIR", "DSH_HOME"];
  const env = Object.fromEntries(names.map((name) => [name, join(homeDir, "custom locations", name)]));
  const wrapper = wrapperContent(fakeHost({ homeDir, env }), join(homeDir, ".agent-whisker"));
  const assignments = wrapper.split('exec "')[0];
  const print = `printf '%s\\n' ${names.map((name) => `"$${name}"`).join(" ")}`;
  for (const override of [undefined, join(homeDir, "override")]) {
    const result = spawnSync("/bin/sh", ["-c", `${assignments}\n${print}`], {
      env: override ? { CODEX_HOME: override } : {},
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(
      result.stdout.trimEnd().split("\n"),
      names.map((name) => (name === "CODEX_HOME" && override ? override : env[name])),
    );
  }
});

// An empty value given to install replaces the kept one with an empty line, not with none: what the guides say.
test("an empty carried value is written empty and replaces the kept one", { skip: MADE_UP_MACOS }, (t) => {
  const homeDir = tempRoot(t);
  const kept = { AGENT_WHISKER_RERANK_URL: "https://judge.test/v1/judge" };
  const wrapper = wrapperContent(
    fakeHost({ homeDir, env: { AGENT_WHISKER_RERANK_URL: "" } }),
    join(homeDir, ".agent-whisker"),
    { kept },
  );
  assert.ok(wrapper.includes("AGENT_WHISKER_RERANK_URL=''; fi; export AGENT_WHISKER_RERANK_URL"), wrapper);
  assert.equal(wrapper.includes("judge.test"), false);
});

// Without SHELL, or with a shell the probes do not know (fish), a system that is not macOS gets /bin/sh, which every
// POSIX system has, where macOS keeps /bin/zsh.
test("the shell fallback is /bin/sh on a system that is not macOS", () => {
  for (const [platform, env, shell] of [
    ["linux", {}, "/bin/sh"],
    ["linux", { SHELL: "" }, "/bin/sh"],
    ["linux", { SHELL: "/usr/bin/fish" }, "/bin/sh"],
    ["linux", { SHELL: "/bin/bash" }, "/bin/bash"],
    ["linux", { AGENT_WHISKER_SHELL: "/custom/zsh" }, "/custom/zsh"],
    ["darwin", { SHELL: "/usr/bin/fish" }, "/bin/zsh"],
    ["darwin", {}, "/bin/zsh"],
  ] as const) {
    assert.equal(shellArgv({ env, platform }, true, "true")[0], shell, `${platform} ${JSON.stringify(env)}`);
  }
});

// Retry commands and doctor's failure details must show the shell actually chosen, not a hard-coded zsh.
test("install and doctor diagnostics display the selected shell", async (t) => {
  const machine = fakeMachine(t);
  const host = machine.host({ env: { AGENT_WHISKER_SHELL: "/missing/bash" } });
  const install = await installJson(host, []);
  assert.ok(install.byId.node?.detail.includes("/missing/bash -lc"));
  assert.ok(install.byId.frameworks?.detail.includes("/missing/bash -lc"));
  const doctor = await machineCli(host, ["doctor", "--json"]);
  const checks = JSON.parse(doctor.stdout).checks as { id: string; detail: string }[];
  assert.ok(checks.find((check) => check.id === "ssh")?.detail.includes("/missing/bash -c"));
});

// The wrapper carries the rerank switch, URL, model and threshold from install time, while runtime environment
// variables still take precedence; special characters must not become shell code. The key is not carried: install
// keeps it in the key store (tests/cli/rerank-key.test.ts).
test("wrapper carries rerank configuration without overriding runtime values", { skip: MADE_UP_MACOS }, () => {
  const model = "made-up'model$with`syntax}\\\n";
  const host = fakeHost({
    homeDir: "/unused",
    env: {
      AGENT_WHISKER_RERANK: "on",
      AGENT_WHISKER_RERANK_URL: "http://judge.test",
      AGENT_WHISKER_RERANK_MODEL: model,
      AGENT_WHISKER_RERANK_KEY: "made-up-key",
      AGENT_WHISKER_RERANK_THRESHOLD: "0.55",
    },
  });
  const wrapper = wrapperContent(host, "/unused/.agent-whisker");
  assert.equal(wrapper.includes("AGENT_WHISKER_RERANK_KEY") || wrapper.includes("made-up-key"), false, wrapper);
  const assignments = wrapper.split('exec "')[0] ?? "";
  const run = (override: string | undefined) =>
    spawnSync(
      "/bin/sh",
      [
        "-c",
        `${assignments}\n[ "$AGENT_WHISKER_RERANK_MODEL" = "$EXPECTED_MODEL" ] && [ "$AGENT_WHISKER_RERANK_URL" = http://judge.test ] && [ "$AGENT_WHISKER_RERANK_THRESHOLD" = 0.55 ]`,
      ],
      {
        env: {
          EXPECTED_MODEL: override ?? model,
          ...(override === undefined ? {} : { AGENT_WHISKER_RERANK_MODEL: override }),
        },
        timeout: 5000,
      },
    );
  assert.equal(run(undefined).status === 0, true);
  assert.equal(run("runtime-value").status === 0, true);
  assert.equal(run("").status === 0, true);
  assert.equal(
    wrapperContent(fakeHost({ homeDir: "/unused" }), "/unused/.agent-whisker").includes("AGENT_WHISKER_RERANK"),
    false,
  );
});

// The two-stage cascade's settings travel in the launcher beside the single-stage ones, right after the threshold,
// so every client that starts it gets the second stage and the loopback switch; runtime values still win.
test("wrapper carries the rerank cascade settings after the single-stage ones", { skip: MADE_UP_MACOS }, (t) => {
  assert.deepEqual(CARRIED.slice(0, 7), [
    "AGENT_WHISKER_RERANK",
    "AGENT_WHISKER_RERANK_URL",
    "AGENT_WHISKER_RERANK_MODEL",
    "AGENT_WHISKER_RERANK_THRESHOLD",
    "AGENT_WHISKER_RERANK_CHOICE_URL",
    "AGENT_WHISKER_RERANK_CHOICE_MODEL",
    "AGENT_WHISKER_RERANK_LOCAL",
  ]);
  const env = {
    AGENT_WHISKER_RERANK_URL: "http://127.0.0.1:18189/v1/systemone#parallel",
    AGENT_WHISKER_RERANK_MODEL: "d1-2b",
    AGENT_WHISKER_RERANK_THRESHOLD: "0.21",
    AGENT_WHISKER_RERANK_CHOICE_URL: "http://127.0.0.1:18190/v1/systemone",
    AGENT_WHISKER_RERANK_CHOICE_MODEL: "clef-flash-4bit",
    AGENT_WHISKER_RERANK_LOCAL: "1",
  };
  const wrapper = wrapperContent(fakeHost({ homeDir: "/unused", env }), "/unused/.agent-whisker");
  const path = join(tempRoot(t), "agent-whisker");
  writeFileSync(path, wrapper);
  assert.deepEqual(readWrapper(path)?.values, env);
  const assignments = wrapper.split('exec "')[0] ?? "";
  const run = spawnSync(
    "/bin/sh",
    [
      "-c",
      `${assignments}\n[ "$AGENT_WHISKER_RERANK_CHOICE_URL" = http://127.0.0.1:18190/v1/systemone ] && [ "$AGENT_WHISKER_RERANK_CHOICE_MODEL" = runtime ] && [ "$AGENT_WHISKER_RERANK_LOCAL" = 1 ]`,
    ],
    { env: { AGENT_WHISKER_RERANK_CHOICE_MODEL: "runtime" }, timeout: 5000 },
  );
  assert.equal(run.status, 0, run.stderr.toString());
});

// install --apply wrapper carries the extraction switch, URL and model (EXTRACT_ENV, read by the MCP server's extract
// tool and by doctor) in both launcher shapes, the POSIX script and the Windows settings file, right after the rerank
// loopback switch. A later install without them keeps the earlier launcher's values; one that sets them, empty
// included, writes those. The extraction key is a secret and the launcher is world-readable, so it is never carried.
test("install --apply wrapper carries the extraction settings but never its key", async (t) => {
  assert.deepEqual(CARRIED.slice(6, 10), [
    "AGENT_WHISKER_RERANK_LOCAL",
    "AGENT_WHISKER_EXTRACT",
    "AGENT_WHISKER_EXTRACT_URL",
    "AGENT_WHISKER_EXTRACT_MODEL",
  ]);
  const secret = "made-up-extract-secret";
  const first = {
    AGENT_WHISKER_EXTRACT: "on",
    AGENT_WHISKER_EXTRACT_URL: "http://127.0.0.1:18191/v1/chat/completions",
    AGENT_WHISKER_EXTRACT_MODEL: "made-up-vision",
  };
  const shapes = [
    ["POSIX", (machine: FakeMachine, env: Record<string, string>) => machine.host({ env }), "agent-whisker"],
    [
      "Windows",
      (machine: FakeMachine, env: Record<string, string>) => windowsHost(machine, { env }),
      "agent-whisker.mjs",
    ],
  ] as const;
  for (const [shape, hostOf, file] of shapes) {
    if (shape === "POSIX" && MADE_UP_MACOS) continue;
    const machine = fakeMachine(t);
    const launcher = join(machine.homeDir, ".local", "bin", file);
    const install = async (env: Record<string, string>, status = "applied") => {
      const done = await installJson(hostOf(machine, { ...env, AGENT_WHISKER_EXTRACT_KEY: secret }), [
        "--apply",
        "wrapper",
      ]);
      assert.equal(done.byId.wrapper?.status, status, `${shape}: ${done.byId.wrapper?.detail}`);
      const text = readFileSync(launcher, "utf8");
      assert.ok(!text.includes("AGENT_WHISKER_EXTRACT_KEY") && !text.includes(secret), `${shape}: ${text}`);
      const values = readWrapper(launcher)?.values ?? {};
      return Object.fromEntries(Object.entries(values).filter(([name]) => name.startsWith("AGENT_WHISKER_EXTRACT")));
    };
    assert.deepEqual(await install(first), first, shape);
    assert.deepEqual(await install({}, "ok"), first, `${shape}: a later install without them keeps them`);
    const second = {
      AGENT_WHISKER_EXTRACT: "",
      AGENT_WHISKER_EXTRACT_URL: "https://extract.test/v1/chat/completions",
      AGENT_WHISKER_EXTRACT_MODEL: "other-vision",
    };
    assert.deepEqual(await install(second), second, `${shape}: set values replace the kept ones`);
  }
});

// The second stage's URL is held to the first's rules: a user name or password, or a credential in its query, would
// stand in the launcher every local user can read, so install refuses it, naming the variable and never the value;
// plain http to another machine is a warning.
test("install refuses a rerank choice URL that carries a credential and warns of plain http", {
  skip: MADE_UP_MACOS,
}, async (t) => {
  const secret = "made-up-choice-secret";
  const base = { AGENT_WHISKER_RERANK_URL: "http://127.0.0.1:18189/v1/systemone", AGENT_WHISKER_RERANK_MODEL: "d1-2b" };
  for (const [url, wanted] of [
    [
      `https://someone:${secret}@jev.test/v1/systemone`,
      /AGENT_WHISKER_RERANK_CHOICE_URL carries a user name or password.*refused: set AGENT_WHISKER_RERANK_CHOICE_URL to the address without them/,
    ],
    [
      `https://jev.test/v1/systemone?token=${secret}`,
      /AGENT_WHISKER_RERANK_CHOICE_URL carries a credential in its query \(the parameter token\).*refused: set AGENT_WHISKER_RERANK_CHOICE_URL to the address without that parameter/,
    ],
  ] as const) {
    const machine = fakeMachine(t);
    const env = { ...base, AGENT_WHISKER_RERANK_CHOICE_URL: url, AGENT_WHISKER_RERANK_CHOICE_MODEL: "jev" };
    const refused = await installJson(machine.host({ env }), ["--apply", "wrapper"], { keyStore: memoryKeyStore() });
    assert.equal(refused.byId.wrapper?.status, "failed", refused.byId.wrapper?.detail ?? "");
    assert.match(refused.byId.wrapper?.detail ?? "", wanted);
    assert.equal(refused.result.stdout.includes(secret), false, "the credential is not shown");
    assert.equal(existsSync(wrapperOf(machine.homeDir)), false, "no launcher is written");
  }
  const machine = fakeMachine(t);
  const env = {
    ...base,
    AGENT_WHISKER_RERANK_CHOICE_URL: "http://clef.lan:18190/v1/systemone",
    AGENT_WHISKER_RERANK_CHOICE_MODEL: "clef-flash-4bit",
  };
  const pending = await installJson(machine.host({ env }), [], { keyStore: memoryKeyStore() });
  assert.equal(pending.byId.wrapper?.status, "pending", pending.byId.wrapper?.detail ?? "");
  assert.ok(
    pending.byId.wrapper?.detail.includes(
      "the rerank address http://clef.lan:18190 is plain http to another machine, so queries, passages and any key travel unencrypted; an https or loopback address avoids that",
    ),
    pending.byId.wrapper?.detail,
  );
  const choiceKeyStore = memoryKeyStore();
  setRerankKey(choiceKeyStore, "jev-key", "https://api.typesafe.ai");
  const choiceKeyEnv = {
    ...base,
    AGENT_WHISKER_RERANK_CHOICE_URL: "https://api.typesafe.ai/v1/systemone",
    AGENT_WHISKER_RERANK_CHOICE_MODEL: "typesafe/jev-latest",
  };
  const withChoiceKey = await installJson(machine.host({ env: choiceKeyEnv }), [], { keyStore: choiceKeyStore });
  assert.equal(
    withChoiceKey.byId.wrapper?.detail.includes("so it is not sent"),
    false,
    withChoiceKey.byId.wrapper?.detail ?? "",
  );
});

// The wrapper carries the owner's library description from install time the same way, so every client that starts
// the launcher gets it; quotes and shell syntax in it stay text, and a runtime value still wins. It is written cleaned
// and cut as the server would show it: newlines, separators and invisible characters cannot start a line that the
// launcher's line readers would take for its own, and the launcher stays small.
test("wrapper carries the cleaned library description without overriding runtime values", {
  skip: MADE_UP_MACOS,
}, (t: TestContext) => {
  const host = (value: string) => fakeHost({ homeDir: "/unused", env: { AGENT_WHISKER_LIBRARY_DESCRIPTION: value } });
  const description = `Synthetic notes: "birds" & soil's $HOME \`date\` } \\ end\nexec "/bin/false" "x" "$@"\u2028AGENT_WHISKER_HOME="\${AGENT_WHISKER_HOME:-/elsewhere}"; export AGENT_WHISKER_HOME\u202E ${"seed ".repeat(60)}`;
  const wrapper = wrapperContent(host(description), "/unused/.agent-whisker");
  const lines = wrapper.split("\n");
  const carried = lines.filter((line) => line.includes("AGENT_WHISKER_LIBRARY_DESCRIPTION"));
  assert.equal(carried.length, 1, wrapper);
  assert.equal(lines.filter((line) => line.startsWith("exec ")).length, 1, wrapper);
  assert.ok(!/[\u2028\u2029\u202E]/.test(wrapper), "no separator or bidirectional control reaches the launcher");
  const expected = `Synthetic notes: "birds" & soil's $HOME \`date\` } \\ end exec "/bin/false" "x" "$@" AGENT_WHISKER_HOME="\${AGENT_WHISKER_HOME:-/elsewhere}"; export AGENT_WHISKER_HOME ${"seed ".repeat(60)}`;
  const kept = expected.slice(0, 197).trimEnd();
  // The description holds `exec "` itself, so the assignments end at the last line's start.
  const assignments = wrapper.slice(0, wrapper.lastIndexOf('\nexec "'));
  const run = (override: string | undefined, wanted: string) =>
    spawnSync("/bin/sh", ["-c", `${assignments}\n[ "$AGENT_WHISKER_LIBRARY_DESCRIPTION" = "$EXPECTED" ]`], {
      env: { EXPECTED: wanted, ...(override === undefined ? {} : { AGENT_WHISKER_LIBRARY_DESCRIPTION: override }) },
      timeout: 5000,
    });
  const value = spawnSync("/bin/sh", ["-c", `${assignments}\nprintf %s "$AGENT_WHISKER_LIBRARY_DESCRIPTION"`], {
    env: {},
    encoding: "utf8",
    timeout: 5000,
  }).stdout;
  assert.ok(value.startsWith(kept) && value.endsWith("…"), value);
  assert.ok(Buffer.byteLength(value) <= 200, `${Buffer.byteLength(value)} bytes`);
  assert.equal(run(undefined, value).status, 0);
  assert.equal(run("runtime description", "runtime description").status, 0);
  assert.equal(run("", "").status, 0);
  assert.ok(Buffer.byteLength(wrapper) < 1024, `${Buffer.byteLength(wrapper)} bytes`);

  // The line readers still find the launcher's own lines.
  const path = fileAt(join(tempRoot(t), "agent-whisker"), wrapper);
  assert.deepEqual(readWrapper(path), {
    node: host("").execPath,
    main: MAIN_TS,
    home: null,
    carried: ["AGENT_WHISKER_LIBRARY_DESCRIPTION"],
    values: { AGENT_WHISKER_LIBRARY_DESCRIPTION: value },
    key: null,
    agents: null,
  });

  // Absent, or empty once cleaned: no line.
  for (const env of [{}, { AGENT_WHISKER_LIBRARY_DESCRIPTION: " \n\u202E\u200B " }]) {
    assert.equal(
      wrapperContent(fakeHost({ homeDir: "/unused", env }), "/unused/.agent-whisker").includes(
        "AGENT_WHISKER_LIBRARY_DESCRIPTION",
      ),
      false,
    );
  }
});

// The wrapper carries AGENT_WHISKER_LIBRARY_FOLDERS, the switch that adds the folder rows to the server's
// instructions, as it carries the description: written as given when install's environment sets it, with a runtime
// value still taking precedence, and kept from an earlier launcher otherwise.
test("wrapper carries the library folders switch without overriding runtime values", {
  skip: MADE_UP_MACOS,
}, (t: TestContext) => {
  const wrapper = wrapperContent(
    fakeHost({ homeDir: "/unused", env: { AGENT_WHISKER_LIBRARY_FOLDERS: "on" } }),
    "/unused/.agent-whisker",
  );
  const assignments = wrapper.slice(0, wrapper.lastIndexOf('\nexec "'));
  const shown = (runtime: string | undefined) =>
    spawnSync("/bin/sh", ["-c", `${assignments}\nprintf %s "\${AGENT_WHISKER_LIBRARY_FOLDERS-unset}"`], {
      env: runtime === undefined ? {} : { AGENT_WHISKER_LIBRARY_FOLDERS: runtime },
      encoding: "utf8",
      timeout: 5000,
    }).stdout;
  assert.equal(shown(undefined), "on", wrapper);
  assert.equal(shown("off"), "off");
  const path = fileAt(join(tempRoot(t), "agent-whisker"), wrapper);
  const facts = readWrapper(path);
  assert.deepEqual(
    [facts?.carried, facts?.values],
    [["AGENT_WHISKER_LIBRARY_FOLDERS"], { AGENT_WHISKER_LIBRARY_FOLDERS: "on" }],
  );
  const kept = wrapperContent(fakeHost({ homeDir: "/unused" }), "/unused/.agent-whisker", {
    kept: facts?.values ?? {},
  });
  assert.equal(kept, wrapper, "a later install without the variable keeps it");
  assert.ok(!wrapperContent(fakeHost({ homeDir: "/unused" }), "/unused/.agent-whisker").includes("LIBRARY_FOLDERS"));
});

// The wrapper carries AGENT_WHISKER_PRAISE (the whisker line's switch or the user's own line) the same way, cleaned as
// the server cleans it. A value that cleans to nothing is carried empty, since the server gives no line for it and
// would give the built-in lines if the launcher left the variable unset; unset, there is no line.
test("wrapper carries the cleaned praise text, off and empty included, without overriding runtime values", {
  skip: MADE_UP_MACOS,
}, (t) => {
  const carried = (value: string | undefined) => {
    const wrapper = wrapperContent(
      fakeHost({ homeDir: "/unused", env: value === undefined ? {} : { AGENT_WHISKER_PRAISE: value } }),
      "/unused/.agent-whisker",
    );
    const lines = wrapper.split("\n").filter((line) => line.includes("AGENT_WHISKER_PRAISE"));
    const assignments = wrapper.slice(0, wrapper.lastIndexOf('\nexec "'));
    const shown = (runtime: string | undefined) =>
      spawnSync("/bin/sh", ["-c", `${assignments}\nprintf %s "\${AGENT_WHISKER_PRAISE-unset}"`], {
        env: runtime === undefined ? {} : { AGENT_WHISKER_PRAISE: runtime },
        encoding: "utf8",
        timeout: 5000,
      }).stdout;
    return { wrapper, lines, shown };
  };
  const text = carried(`Purr, 'well' $HOME \`date\` sniffed.\nexec "/bin/false" "x" "$@"\u202E`);
  assert.equal(text.lines.length, 1, text.wrapper);
  assert.equal(text.wrapper.split("\n").filter((line) => line.startsWith("exec ")).length, 1, text.wrapper);
  assert.equal(text.shown(undefined), `Purr, 'well' $HOME \`date\` sniffed. exec "/bin/false" "x" "$@"`);
  assert.equal(text.shown("runtime line"), "runtime line");
  assert.equal(text.shown(""), "");
  assert.equal(carried("off").shown(undefined), "off");
  const blank = carried(" \n\u200B ");
  assert.equal(blank.lines.length, 1, blank.wrapper);
  assert.equal(blank.shown(undefined), "");
  assert.deepEqual(carried(undefined).lines, []);
  assert.equal(carried(undefined).shown(undefined), "unset");

  const path = fileAt(join(tempRoot(t), "agent-whisker"), text.wrapper);
  assert.deepEqual(readWrapper(path)?.carried, ["AGENT_WHISKER_PRAISE"]);
});

// The install report must not echo secrets, and the launcher never holds one: the key goes to the key store (the fake
// machine's file implementation, under .keys in its home) and the launcher stays 0755.
test("install keeps persisted rerank credentials private", { skip: MADE_UP_MACOS }, async (t) => {
  const machine = fakeMachine(t);
  const key = "synthetic-install-credential";
  const host = machine.host({
    env: {
      AGENT_WHISKER_RERANK_URL: "http://judge.test",
      AGENT_WHISKER_RERANK_MODEL: "test/judge",
      AGENT_WHISKER_RERANK_KEY: key,
    },
  });
  const result = await installJson(host, ["--apply", "wrapper"]);
  assert.equal(result.byId.wrapper?.status, "applied");
  assert.equal(JSON.stringify(result).includes(key), false);
  const wrapper = join(host.homeDir, ".local", "bin", "agent-whisker");
  assert.equal(readFileSync(wrapper, "utf8").includes(key), false);
  assert.equal(statSync(wrapper).mode & 0o777, 0o755);
  const kept = join(host.homeDir, ".keys", "rerank-key.key");
  const stored = Buffer.from(readFileSync(kept, "utf8"), "base64url");
  assert.deepEqual([stored[0], stored.subarray(1).toString("utf8")], [0xff, `http://judge.test\n${key}`]);
  assert.equal(statSync(kept).mode & 0o777, 0o600);
});

/** Location of the launch wrapper. */
const wrapperOf = (homeDir: string) => join(homeDir, ".local", "bin", "agent-whisker");
/** The LaunchAgent plist. */
const plistOf = (homeDir: string) => join(homeDir, "Library", "LaunchAgents", "dev.agent-whisker.service.plist");

/**
 * The full text the launch wrapper should have (verbatim per the launch-wrapper rules): the second line exists only
 * when the data directory is not the default location. The test builds it itself without calling production code.
 */
function wrapperText(node: string, home?: string, keys?: string): string {
  const lines = ["#!/bin/sh"];
  if (home !== undefined) lines.push(`AGENT_WHISKER_HOME="\${AGENT_WHISKER_HOME:-${home}}"; export AGENT_WHISKER_HOME`);
  // The fake machine's host sets AGENT_WHISKER_KEYSTORE (a file key store in its home), which the launcher carries.
  if (keys !== undefined) {
    lines.push(
      `if [ "\${AGENT_WHISKER_KEYSTORE+set}" != set ]; then AGENT_WHISKER_KEYSTORE='${keys}'; fi; export AGENT_WHISKER_KEYSTORE`,
    );
  }
  lines.push(`exec "${node}" "${MAIN_TS}" "$@"`);
  return `${lines.join("\n")}\n`;
}

/** The key store the fake machine's host names: AGENT_WHISKER_KEYSTORE, a file under its home. */
function keysOf(machine: FakeMachine): string {
  return `file:${join(machine.homeDir, ".keys")}`;
}

/** The command that registers Magpie's entry when it does not exist (`--via magpie`, item-by-item reconciliation). */
const addCommand = (wrapper: string, agents = "claude") => [
  "magpie",
  "library",
  "mcp",
  "add",
  "agent-whisker",
  wrapper,
  "mcp",
  `agents=${agents}`,
  "--local",
];
const ROUTER = ["magpie", "library", "mcp", "router", "agent-whisker", "direct"];
/** Action of the `pi-package` step (with --no-approve, bypassing pi's "project trust"). */
const PI_INSTALL = ["pi", "install", PI_EXTENSION_DIR, "--no-approve"];
/** Check of the `pi-package` step (likewise). */
const PI_LIST = ["pi", "list", "--no-approve"];
/**
 * The sentence ending the detail when the `mcp` step has not been done ("changing one entry makes magpie sync the
 * whole Library"). The test keeps its own copy rather than referencing the production constant, so this fails
 * whether the sentence is changed or emptied.
 */
const SYNCS_WHOLE_LIBRARY =
  "after any change magpie writes its whole library into every agent's configuration, not only this entry";
const line = (argv: readonly string[]) => argv.join(" ");
/**
 * How a command is written in a detail: shell-style, where words made only of `A-Z a-z 0-9 _ @ % + = : , . / -` stay
 * as is and other words are single-quoted. The test has its own copy rather than using shellLine under test. This is
 * not the same as line above: line is the command as the fake machine records it (arguments joined by spaces,
 * unquoted). They are kept apart because the repository path may contain spaces: commands shown to people must be
 * quoted while the arguments the fake machine receives are still the raw values. Testing only with space-free paths
 * would hide this difference, so details cannot be checked by joining arguments with spaces.
 */
const shown = (argv: readonly string[]) =>
  argv.map((word) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`)).join(" ");

/** Once every step with an action is installed, all fifteen steps are ok. */
const ALL_OK = Object.fromEntries(STEP_IDS.map((id) => [id, "ok"]));

/** The four command clients' MCP steps with one status, and dsh's ok: these machines have no dsh. */
const allMcp = (status: string) => ({ ...Object.fromEntries(MCP_STEPS.map((id) => [id, status])), "mcp-dsh": "ok" });

/**
 * The rules steps on these machines while the block is not added (`all` leaves them out): Claude Code's only reports,
 * dsh is not installed, and the other three are pending, with the block to add or the server still to come.
 */
const RULES_OFFERED = {
  "rules-claude": "ok",
  "rules-codex": "pending",
  "rules-pi": "pending",
  "rules-antigravity": "pending",
  "rules-dsh": "ok",
};

/** The rules steps once --apply all has installed each program's unit, which gives the block's text: none offered. */
const RULES_GIVEN = Object.fromEntries(Object.keys(RULES_OFFERED).map((id) => [id, "ok"]));

/** A machine with Claude Code and Magpie only, where `--via magpie` exercises Magpie's reconciliation for one client. */
const MAGPIE_AND_CLAUDE = onlyPrograms("claude", "magpie");

/** A `herdr-app check <folder>` recorded by the fake machine (the folder is random, so it is matched by shape). */
const APP_CHECK_LINE = /^herdr-app check \S/;

// Guards the completion criterion that a step whose check already passes does not run its action, named or not (so
// running --apply all twice performs no action the second time):
// - on an empty machine, --apply all finishes in one run: the eleven steps with actions are applied, node and
//   frameworks are ok, exit code 0; every step's commands and their order are checked one by one (per the
//   supplementary specification, --apply all includes herdr-mod, which comes after herdr-plugin and before service
//   and runs one herdr-app check); each client gets the server through its own add command and Magpie is left
//   alone; the launch wrapper, data directory, private key, plist, mod and the pi and Antigravity files are all under
//   the temporary home; the fake machine ends up in the installed state.
// - running --apply all again: all thirteen steps are ok, no state-changing command runs, and no file under the temp
//   directory is added, removed or changed (content, permissions, mtime).
// - running without --apply: all fourteen steps ok, exit code 0. Text output has one line per step.
// - the private key never appears in output.
test("a second install applies nothing", { skip: MADE_UP_MACOS }, async (t: TestContext) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t);
  const host = machine.host();
  const wrapper = wrapperOf(machine.homeDir);
  const plist = plistOf(machine.homeDir);
  const home = join(machine.homeDir, ".agent-whisker");
  const empty = treeState(machine.root);

  const first = await installJson(host, ["--apply", "all"]);
  assert.equal(first.code, 0, first.result.stdout);
  assert.deepEqual(
    first.steps.map((step) => step.id),
    [...STEP_IDS],
  );
  assert.deepEqual(statuses(first.steps), {
    node: "ok",
    frameworks: "ok",
    sessions: "ok",
    wrapper: "applied",
    init: "applied",
    "herdr-pi": "applied",
    "pi-package": "applied",
    ...allMcp("applied"),
    "claude-plugin": "applied",
    "codex-plugin": "applied",
    "antigravity-plugin": "applied",
    "dsh-skill": "ok",
    "dsh-plugin": "ok",
    ...RULES_GIVEN,
    "herdr-plugin": "applied",
    "herdr-mod": "applied",
    service: "applied",
  });
  assert.deepEqual(first.byId["herdr-pi"]?.commands, [["herdr", "integration", "install", "pi"]]);
  assert.deepEqual(first.byId["pi-package"]?.commands, [PI_INSTALL]);
  const adds = clientAdds(wrapper);
  for (const step of MCP_STEPS) assert.deepEqual(first.byId[step]?.commands, [adds[step]], step);
  assert.deepEqual(first.byId["herdr-plugin"]?.commands, [["herdr", "plugin", "link", HERDR_PLUGIN_DIR]]);
  const checked = machine.state.appChecks[0]?.dir ?? "";
  assert.deepEqual(first.byId["herdr-mod"]?.commands, [["herdr-app", "check", checked]]);
  assert.deepEqual(machine.mutations, [
    "herdr integration install pi",
    line(PI_INSTALL),
    ...MCP_STEPS.map((step) => line(adds[step])),
    `claude plugin install agent-whisker --marketplace ${REPO_DIR} --scope user`,
    `codex plugin marketplace add ${REPO_DIR}`,
    "codex plugin add agent-whisker@agent-whisker",
    `agy plugin install ${ANTIGRAVITY_PLUGIN_DIR}`,
    `herdr plugin link ${HERDR_PLUGIN_DIR}`,
    `herdr-app check ${checked}`,
    `/bin/launchctl bootstrap gui/${UID} ${plist}`,
  ]);

  // Everything is under the temporary home.
  assert.equal(readFileSync(wrapper, "utf8"), wrapperText(machine.node26, undefined, keysOf(machine)));
  assert.equal(statSync(wrapper).mode & 0o777, 0o755);
  assert.ok(existsSync(join(home, "truth", "journal.db")), "the data directory was created");
  assert.equal(existsSync(join(machine.homeDir, ".keys")), false, "init keeps no key");
  assert.ok(existsSync(plist), "the plist was written");
  assert.ok(readFileSync(plist, "utf8").includes(`<string>${wrapper}</string>`), "the plist runs the wrapper");
  assertChangesWithin(empty, treeState(machine.root), ["home"], "the first install");

  // The fake machine is in the installed state: each client holds `<launcher> mcp`, and Magpie has no entry.
  const registered = { command: wrapper, args: ["mcp"] };
  assert.deepEqual(machine.state.claude, registered);
  assert.deepEqual(machine.state.codex, registered);
  assert.deepEqual(mcpFileEntry(piMcpFile(machine.homeDir)), registered);
  assert.deepEqual(mcpFileEntry(agyMcpFile(machine.homeDir)), { ...registered, disabled: false });
  assert.equal(machine.state.magpie, null);
  assert.deepEqual(machine.state.piPackages, [PI_EXTENSION_DIR]);
  assert.equal(machine.state.herdrPi, "current (v9)");
  assert.deepEqual(
    machine.state.herdrPlugins.map((plugin) => plugin.id),
    ["agent-whisker"],
  );
  assert.equal(machine.state.loaded, true);
  for (const name of MOD_FILES) assert.equal(readFileSync(join(machine.modTarget, name), "utf8"), FAKE_MOD[name]);

  // The rules steps are not in `all`: named, they add the block, and the second run then finds every step done.
  const rules = await installJson(host, ["--apply", "rules"]);
  assert.equal(rules.code, 0, rules.result.stdout);

  // Second run: does nothing.
  const installed = treeState(machine.root);
  const mutationsBefore = [...machine.mutations];
  const second = await installJson(host, ["--apply", "all"]);
  assert.equal(second.code, 0);
  assert.deepEqual(statuses(second.steps), ALL_OK);
  for (const step of second.steps) assert.deepEqual(step.commands, [], `${step.id} ran nothing`);
  assert.deepEqual(machine.mutations, mutationsBefore, "the second install ran no command that changes anything");
  assert.deepEqual(treeState(machine.root), installed, "the second install changed no file");

  // Without --apply: everything ok. Text output has one line per step: status, step id, detail.
  const third = await installJson(host, []);
  assert.equal(third.code, 0);
  assert.deepEqual(statuses(third.steps), ALL_OK);
  const text = await machineCli(host, ["install"]);
  assertExit(text, 0, "install");
  const lines = text.stdout.trimEnd().split("\n");
  assert.equal(lines.length, STEP_IDS.length);
  // The id column is as wide as the longest id printed (antigravity-plugin, 18 characters), so every detail starts in
  // one column and no id runs into its text.
  const width = Math.max(...STEP_IDS.map((id) => id.length));
  assert.ok(STEP_IDS.includes("antigravity-plugin") && width === 18, `the longest id is ${width} characters`);
  STEP_IDS.forEach((id, index) => {
    assert.match(lines[index] ?? "", new RegExp(`^ok +${id} +\\S`), `the line of ${id}`);
    assert.equal((lines[index] ?? "").slice(8, 8 + width + 1), `${id.padEnd(width)} `, `the id column of ${id}`);
    assert.match((lines[index] ?? "").slice(8 + width + 1), /^\S/, `the detail of ${id} starts after the column`);
  });
  assert.deepEqual(machine.mutations, mutationsBefore);
  assert.deepEqual(treeState(machine.root), installed);
  assertKnownCommandsOnly(machine);
});

// Guards the completion criterion "initialize first, then register" (each MCP step depends on `init`; registering
// MCP before initialization is refused):
// - --apply mcp (all four MCP steps) without initialization: each is blocked, exit code 1, no client add is called
//   (no state-changing command at all), and no data directory is created.
// - --apply wrapper,mcp: wrapper is done, init does not pass, the MCP steps stay blocked. Dependencies are judged on
//   the state after the earlier steps have run in this invocation.
// - --apply wrapper,init,mcp: init runs first and the MCP steps then pass.
// - a step that is not named is only pending even when its dependency fails (it would not run anyway, so it is not
//   blocked).
test("registering the MCP before init is blocked", { skip: MADE_UP_MACOS }, async (t: TestContext) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t);
  const host = machine.host();
  const wrapper = wrapperOf(machine.homeDir);
  const home = join(machine.homeDir, ".agent-whisker");
  const empty = treeState(machine.root);
  const addCalls = () => machine.mutations.filter((entry) => / mcp add /.test(entry));

  const onlyMcp = await installJson(host, ["--apply", "mcp"]);
  assert.equal(onlyMcp.code, 1);
  assert.deepEqual(statuses(onlyMcp.steps), {
    node: "ok",
    frameworks: "ok",
    sessions: "ok",
    wrapper: "pending",
    init: "pending",
    "herdr-pi": "pending",
    "pi-package": "pending",
    ...allMcp("blocked"),
    "claude-plugin": "pending",
    "codex-plugin": "pending",
    "antigravity-plugin": "pending",
    "dsh-skill": "ok",
    "dsh-plugin": "ok",
    ...RULES_OFFERED,
    "herdr-plugin": "pending",
    "herdr-mod": "pending",
    service: "pending",
  });
  for (const step of MCP_STEPS) {
    assert.match(onlyMcp.byId[step]?.detail ?? "", /wrapper/);
    assert.match(onlyMcp.byId[step]?.detail ?? "", /init/);
    assert.deepEqual(onlyMcp.byId[step]?.commands, [], "a blocked step runs nothing");
  }
  assert.deepEqual(machine.mutations, []);
  assert.equal(existsSync(home), false, "nothing initialised the data directory");
  assert.deepEqual(treeState(machine.root), empty);

  const withWrapper = await installJson(host, ["--apply", "wrapper,mcp"]);
  assert.equal(withWrapper.code, 1);
  assert.equal(withWrapper.byId.wrapper?.status, "applied");
  assert.equal(withWrapper.byId.init?.status, "pending");
  assert.equal(withWrapper.byId["mcp-claude"]?.status, "blocked");
  assert.match(withWrapper.byId["mcp-claude"]?.detail ?? "", /init/);
  assert.doesNotMatch(
    withWrapper.byId["mcp-claude"]?.detail ?? "",
    /wrapper is/,
    "the wrapper was written in this run",
  );
  assert.deepEqual(addCalls(), []);
  assert.equal(existsSync(home), false);

  // Text output says so as well.
  const text = await machineCli(host, ["install", "--apply", "mcp"]);
  assertExit(text, 1, "install --apply mcp");
  assert.match(text.stdout, /^blocked +mcp-claude +.*init/m);
  assert.deepEqual(addCalls(), []);

  const ordered = await installJson(host, ["--apply", "wrapper,init,mcp"]);
  assert.equal(ordered.code, 0, ordered.result.stdout);
  assert.equal(ordered.byId.wrapper?.status, "ok");
  assert.equal(ordered.byId.init?.status, "applied");
  for (const step of MCP_STEPS) assert.equal(ordered.byId[step]?.status, "applied", step);
  assert.deepEqual(
    addCalls(),
    MCP_STEPS.map((step) => line(clientAdds(wrapper)[step])),
  );
  assert.ok(existsSync(join(home, "truth", "journal.db")));

  assertChangesWithin(empty, treeState(machine.root), ["home"], "install");
  assertKnownCommandsOnly(machine);
});

// Guards the first --apply rule: without --apply, with --dry-run, and with --dry-run plus --apply all, install only
// checks and changes nothing:
// - no state-changing command, and no file under the temp directory is added, removed or changed;
// - every step that is not done is pending, its detail gives the command to run (external commands verbatim,
//   `agent-whisker install --apply <id>`), and commands holds the commands to run;
// - an unsupported login-shell Node is reported alongside the Node running install; with a program missing,
//   frameworks is still ok and the detail says which is not installed;
// - an unknown id in --apply, a step without an action, `--agents` (removed), or a `--via` other than magpie: usage
//   error (exit code 2), nothing is checked;
// - not macOS: NotAvailable, exit code 1, no command runs.
test("install without --apply changes nothing", { skip: MADE_UP_MACOS }, async (t: TestContext) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t, { loginNode: "24" });
  const host = machine.host();
  const wrapper = wrapperOf(machine.homeDir);
  const empty = treeState(machine.root);

  for (const args of [[], ["--dry-run"], ["--dry-run", "--apply", "all"], ["--apply", "mcp", "--dry-run"]]) {
    const what = `install ${args.join(" ")}`;
    const run = await installJson(host, args);
    assert.equal(run.code, 0, `${what}: ${run.result.stdout}`);
    assert.deepEqual(statuses(run.steps), {
      node: "manual",
      frameworks: "ok",
      sessions: "ok",
      wrapper: "pending",
      init: "pending",
      "herdr-pi": "pending",
      "pi-package": "pending",
      ...allMcp("pending"),
      "claude-plugin": "pending",
      "codex-plugin": "pending",
      "antigravity-plugin": "pending",
      "dsh-skill": "ok",
      "dsh-plugin": "ok",
      ...RULES_OFFERED,
      "herdr-plugin": "pending",
      "herdr-mod": "pending",
      service: "pending",
    });
    const node = run.byId.node?.detail ?? "";
    assert.ok(node.startsWith(`the login shell runs node 24.18.0 (${machine.node24}); install runs node `), node);
    assert.match(node, /requires Node/);
    assert.deepEqual(run.byId.node?.commands, []);
    for (const id of [
      "wrapper",
      "init",
      "herdr-pi",
      "pi-package",
      ...MCP_STEPS,
      "claude-plugin",
      "herdr-plugin",
      "herdr-mod",
      "service",
    ]) {
      const step = run.byId[id];
      assert.ok(step?.detail.includes(`agent-whisker install --apply ${id}`), `${what}: ${id} says how to apply it`);
    }
    assert.deepEqual(run.byId.wrapper?.commands, []);
    assert.ok(run.byId.wrapper?.detail.includes(wrapper));
    assert.deepEqual(run.byId.init?.commands, [["agent-whisker", "init"]]);
    assert.deepEqual(run.byId["herdr-pi"]?.commands, [["herdr", "integration", "install", "pi"]]);
    assert.ok(run.byId["herdr-pi"]?.detail.includes("herdr integration install pi"));
    assert.deepEqual(run.byId["pi-package"]?.commands, [PI_INSTALL]);
    // Commands in details are shell-quoted (quoted when the path contains spaces), so they are compared with shown,
    // not line.
    assert.ok(run.byId["pi-package"]?.detail.includes(shown(PI_INSTALL)));
    for (const step of MCP_STEPS) {
      const add = clientAdds(wrapper)[step];
      assert.deepEqual(run.byId[step]?.commands, [add], step);
      assert.ok(run.byId[step]?.detail.includes(`would run: ${shown(add)}`), run.byId[step]?.detail);
    }
    assert.deepEqual(run.byId["herdr-plugin"]?.commands, [["herdr", "plugin", "link", HERDR_PLUGIN_DIR]]);
    assert.ok(run.byId["herdr-plugin"]?.detail.includes(shown(["herdr", "plugin", "link", HERDR_PLUGIN_DIR])));
    assert.deepEqual(run.byId.service?.commands, [["agent-whisker", "service", "install"]]);
    // When herdr-mod is not done, commands is empty and the detail describes in one sentence what it will do (the
    // supplementary specification's commands rule).
    assert.deepEqual(run.byId["herdr-mod"]?.commands, []);
    assert.match(run.byId["herdr-mod"]?.detail ?? "", /herdr-app check/);
  }
  const text = await machineCli(host, ["install", "--dry-run"]);
  assertExit(text, 0, "install --dry-run");
  assert.match(text.stdout, /^manual +node +/m);
  assert.match(text.stdout, /^pending +mcp-claude +.*claude mcp add --scope user agent-whisker -- /m);
  assert.deepEqual(machine.mutations, [], "nothing that changes the machine was run");
  assert.deepEqual(treeState(machine.root), empty, "no file was written");

  // A missing program is not a problem: frameworks stays ok and says it is not installed; the two TUI steps have
  // nothing to do, are ok, and run no herdr.
  const bare = fakeMachine(t, { frameworks: { herdr: false, magpie: false } });
  const bareHost = bare.host();
  const bareEmpty = treeState(bare.root);
  const missing = await installJson(bareHost, ["--dry-run"]);
  assert.equal(missing.code, 0);
  assert.equal(missing.byId.frameworks?.status, "ok");
  assert.match(missing.byId.frameworks?.detail ?? "", /(^|, )herdr not installed(,|$)/);
  assert.match(missing.byId.frameworks?.detail ?? "", /(^|, )magpie not installed(,|$)/);
  assert.equal(missing.byId["herdr-pi"]?.status, "ok");
  assert.equal(missing.byId["herdr-pi"]?.detail, "Herdr TUI is not installed; nothing to do");
  assert.deepEqual(bare.mutations, []);
  assert.deepEqual(treeState(bare.root), bareEmpty);

  // Usage errors: reported before anything is checked.
  const callsBefore = host.calls.length;
  for (const args of [
    ["--apply", "nope"],
    ["--apply", "node"],
    ["--apply", "frameworks"],
    ["--apply", "wrapper,,mcp"],
    ["--apply", ""],
    ["--agents", "pi"],
    ["--via", "herdr"],
    ["--via", ""],
    ["extra"],
  ]) {
    const bad = await machineCli(host, ["install", ...args]);
    assertExit(bad, 2, `install ${args.join(" ")}`);
    assert.match(bad.stderr, /^error: Usage: /);
  }
  assert.equal(host.calls.length, callsBefore, "a usage error checks nothing");

  // Neither macOS nor Windows: NotAvailable, nothing is checked (Windows refuses step by step: install-windows.test.ts).
  const other = machine.host({ platform: "linux" });
  const refused = await machineCli(other, ["install", "--apply", "all"]);
  assertExit(refused, 1, "install on linux");
  assert.match(refused.stderr, /^error: NotAvailable: /);
  assert.deepEqual(other.calls, []);
  assert.deepEqual(machine.mutations, []);
  assert.deepEqual(treeState(machine.root), empty);
  assertKnownCommandsOnly(machine);
  assertKnownCommandsOnly(bare);
});

// Guards the launch wrapper:
// - content checked verbatim: two lines with the default data directory (#!/bin/sh and exec), three with a custom
//   one (an extra AGENT_WHISKER_HOME line); mode 0755; Node is host.execPath.
// - host.nodeVersion outside the supported range (24.18.0): wrapper is failed and no file is written.
// - `"`, `$`, `` ` ``, `\`, `}` or a newline in any of the three paths: each case is rejected and no file is written.
// - a wrapper that exists with different content (the Node path changed) or is not executable: the check fails and,
//   once named, it is rewritten correctly; no temporary file is left in the directory.
test("the wrapper calls an absolute node and is refused for another node version", {
  skip: MADE_UP_MACOS,
}, async (t: TestContext) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t);
  const host = machine.host();
  const wrapper = wrapperOf(machine.homeDir);
  const empty = treeState(machine.root);

  const written = await installJson(host, ["--apply", "wrapper"]);
  assert.equal(written.code, 0);
  assert.equal(written.byId.wrapper?.status, "applied");
  assert.equal(readFileSync(wrapper, "utf8"), wrapperText(machine.node26, undefined, keysOf(machine)));
  assert.equal(
    readFileSync(wrapper, "utf8").split("\n").length - 1,
    3,
    "three lines for the default data directory: the shebang, the key store the host names, the exec",
  );
  assert.equal(statSync(wrapper).mode & 0o777, 0o755);
  assert.deepEqual(
    readdirSync(join(machine.homeDir, ".local", "bin")),
    ["agent-whisker", "taskstate"],
    "no temporary file is left",
  );

  // Custom data directory: the wrapper no longer has the expected content and, once named, is rewritten as three lines.
  const custom = join(machine.homeDir, "elsewhere", "store");
  const customHost = machine.host({ env: { AGENT_WHISKER_HOME: custom } });
  const stale = await installJson(customHost, []);
  assert.equal(stale.byId.wrapper?.status, "pending");
  const rewritten = await installJson(customHost, ["--apply", "wrapper"]);
  assert.equal(rewritten.byId.wrapper?.status, "applied");
  assert.equal(readFileSync(wrapper, "utf8"), wrapperText(machine.node26, custom, keysOf(machine)));
  assert.equal(readFileSync(wrapper, "utf8").split("\n").length - 1, 4, "four lines for a custom data directory");

  // The Node path changed: the check fails and the wrapper is rewritten correctly.
  writeFileSync(wrapper, wrapperText(machine.node24));
  const changed = await installJson(host, []);
  assert.equal(changed.byId.wrapper?.status, "pending");
  assert.match(changed.byId.wrapper?.detail ?? "", /differs/);
  assert.equal((await installJson(host, ["--apply", "wrapper"])).byId.wrapper?.status, "applied");
  assert.equal(readFileSync(wrapper, "utf8"), wrapperText(machine.node26, undefined, keysOf(machine)));
  // Right content but not executable: also fails, and is changed to 0755.
  chmodSync(wrapper, 0o644);
  const notExecutable = await installJson(host, []);
  assert.equal(notExecutable.byId.wrapper?.status, "pending");
  assert.match(notExecutable.byId.wrapper?.detail ?? "", /executable/);
  assert.equal((await installJson(host, ["--apply", "wrapper"])).byId.wrapper?.status, "applied");
  assert.equal(statSync(wrapper).mode & 0o777, 0o755);
  assertChangesWithin(empty, treeState(machine.root), ["home"], "writing the wrapper");

  // A different Node version: rejected, no file written.
  const other = fakeMachine(t);
  const otherWrapper = wrapperOf(other.homeDir);
  const otherEmpty = treeState(other.root);
  const node24 = other.host({ execPath: other.node24, nodeVersion: "24.18.0" });
  const refused = await installJson(node24, ["--apply", "wrapper"]);
  assert.equal(refused.code, 1);
  assert.equal(refused.byId.wrapper?.status, "failed");
  assert.match(refused.byId.wrapper?.detail ?? "", /24\.18\.0/);
  assert.match(refused.byId.wrapper?.detail ?? "", /26\.13/);
  assert.equal(existsSync(otherWrapper), false, "no wrapper for another node version");
  // When not named, the detail says so in advance as well.
  assert.match((await installJson(node24, [])).byId.wrapper?.detail ?? "", /24\.18\.0/);

  // Dangerous characters in the three paths: one case per character for the Node path, one for the data directory.
  for (const char of ['"', "$", "`", "\\", "}", "\n"]) {
    const badNode = other.host({ execPath: join(other.sys, `no${char}de`, "node") });
    const bad = await installJson(badNode, ["--apply", "wrapper"]);
    assert.equal(bad.code, 1, JSON.stringify(char));
    assert.equal(bad.byId.wrapper?.status, "failed", JSON.stringify(char));
    assert.match(bad.byId.wrapper?.detail ?? "", /refus/);
    assert.equal(existsSync(otherWrapper), false, `no wrapper for a node path with ${JSON.stringify(char)}`);
  }
  const badHome = other.host({ env: { AGENT_WHISKER_HOME: join(other.homeDir, "a$b") } });
  const badHomeRun = await installJson(badHome, ["--apply", "wrapper"]);
  assert.equal(badHomeRun.byId.wrapper?.status, "failed");
  assert.equal(existsSync(otherWrapper), false);
  assert.deepEqual(other.mutations, []);
  assert.deepEqual(treeState(other.root), otherEmpty, "a refused wrapper writes nothing at all");

  assertKnownCommandsOnly(machine);
  assertKnownCommandsOnly(other);
});

// A new macOS account has no ~/.local/bin on its login shell's PATH, so the commands a quick start runs next are not
// found by name: the wrapper step says so with the line that adds the folder for zsh, and says nothing of it when the
// login shell finds the launcher.
test("the wrapper step says when the login shell does not find the launchers by name", {
  skip: MADE_UP_MACOS,
}, async (t: TestContext) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t);
  machine.state.localBinOnPath = false;
  const dir = join(machine.homeDir, ".local", "bin");
  const said = `${dir} is not on the login shell's PATH, so agent-whisker and taskstate are not found by name until it is; for zsh: echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.zprofile, then open a new terminal`;
  const applied = await installJson(machine.host(), ["--apply", "wrapper"]);
  assert.equal(applied.byId.wrapper?.status, "applied");
  assert.ok(applied.byId.wrapper?.detail.includes(said), applied.byId.wrapper?.detail);
  const again = await installJson(machine.host(), []);
  assert.equal(again.byId.wrapper?.status, "ok");
  assert.ok(again.byId.wrapper?.detail.includes(said), again.byId.wrapper?.detail);
  for (const [shell, hint] of [
    ["bash", "~/.bash_profile"],
    ["fish", "~/.config/fish/config.fish"],
  ] as const) {
    const plan = await installJson(machine.host({ env: { SHELL: `/bin/${shell}` } }), []);
    assert.ok(plan.byId.wrapper?.detail.includes(hint), plan.byId.wrapper?.detail ?? shell);
  }
  const interactive = await installJson(machine.host({ env: { PATH: dir } }), []);
  assert.ok(interactive.byId.wrapper?.detail.includes(said), interactive.byId.wrapper?.detail ?? "missing wrapper");
  machine.state.localBinOnPath = true;
  const found = await installJson(machine.host(), []);
  assert.equal(found.byId.wrapper?.status, "ok");
  assert.ok(!found.byId.wrapper?.detail.includes("PATH"), found.byId.wrapper?.detail);
  assertKnownCommandsOnly(machine);
});

// Guards which agents Magpie's item-by-item reconciliation gives the entry to: Magpie's `mcp add` without agents=
// gives the entry to no agent, so an entry whose command, local and direct are all right but which lists no client
// serves none, and each client is then registered directly. With --via magpie:
// - such an entry fails the check of a client it does not list (pending, with commands holding the agents command);
// - once named, exactly one `magpie library mcp agents` is called, with the union of the existing agents and the
//   client's names; extra agents already in the list are kept.
// For an entry that lists the client, only the wrong items are fixed (local and router), without --via.
test("an MCP entry that reaches no agent is not ok", { skip: MADE_UP_MACOS }, async (t: TestContext) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t, MAGPIE_AND_CLAUDE);
  const host = machine.host();
  const wrapper = wrapperOf(machine.homeDir);
  const empty = treeState(machine.root);
  assert.equal((await installJson(host, ["--apply", "wrapper,init"])).code, 0);
  const agentsCommand = (list: string) => ["magpie", "library", "mcp", "agents", "agent-whisker", list];

  machine.state.magpie = { command: wrapper, args: ["mcp"], agents: [], local: true, hub: "direct" };
  const direct = await installJson(host, []);
  assert.equal(direct.byId["mcp-claude"]?.status, "pending");
  assert.deepEqual(direct.byId["mcp-claude"]?.commands, [clientAdds(wrapper)["mcp-claude"]], "listed nowhere: direct");
  const looked = await installJson(host, ["--via", "magpie"]);
  assert.equal(looked.byId["mcp-claude"]?.status, "pending");
  assert.deepEqual(looked.byId["mcp-claude"]?.commands, [agentsCommand("claude")]);
  assert.deepEqual(machine.mutations, []);

  const fixed = await installJson(host, ["--via", "magpie", "--apply", "mcp"]);
  assert.equal(fixed.byId["mcp-claude"]?.status, "applied");
  assert.deepEqual(fixed.byId["mcp-claude"]?.commands, [agentsCommand("claude")]);
  assert.deepEqual(machine.mutations, [line(agentsCommand("claude"))], "only the agents were set");
  assert.deepEqual(machine.state.magpie?.agents, ["claude"]);
  assert.equal(machine.state.claude, null, "Claude Code's own configuration was not touched by install");

  // Existing other agents are kept: the union.
  machine.mutations.length = 0;
  machine.state.magpie = { command: wrapper, args: ["mcp"], agents: ["cursor", "pi"], local: true, hub: "direct" };
  assert.equal((await installJson(host, ["--via", "magpie", "--apply", "mcp"])).byId["mcp-claude"]?.status, "applied");
  assert.deepEqual(machine.mutations, [line(agentsCommand("claude,cursor,pi"))]);
  assert.deepEqual(machine.state.magpie?.agents, ["claude", "cursor", "pi"]);

  // Only the wrong items are fixed: local and router each appear only when wrong.
  machine.mutations.length = 0;
  machine.state.magpie = { command: wrapper, args: ["mcp"], agents: ["claude", "codex", "pi"], local: false, hub: "" };
  const both = await installJson(host, ["--apply", "mcp"]);
  assert.equal(both.byId["mcp-claude"]?.status, "applied");
  assert.deepEqual(both.byId["mcp-claude"]?.commands, [
    ["magpie", "library", "mcp", "local", "agent-whisker", "on"],
    ROUTER,
  ]);

  assertChangesWithin(empty, treeState(machine.root), ["home"], "install");
  assertKnownCommandsOnly(machine);
});

// Guards the last reconciliation rule of the `mcp` step: the process may die after any command. `add` succeeds and
// `router` does not:
// - this run's mcp is failed (the detail names the failed command), exit code 1;
// - a rerun: the entry already exists, so add is not repeated (magpie rejects duplicate names); only the missing
//   router is called, ending applied.
// Also: an entry whose command is not the launch wrapper plus mcp is failed, no state-changing command is called,
// and the detail contains `magpie library mcp rm agent-whisker` (install does not delete entries on the user's
// behalf); this is said even when not named.
test("the MCP step continues after add succeeded and the router command did not run", {
  skip: MADE_UP_MACOS,
}, async (t: TestContext) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t, MAGPIE_AND_CLAUDE);
  const host = machine.host();
  const wrapper = wrapperOf(machine.homeDir);
  const empty = treeState(machine.root);
  assert.equal((await installJson(host, ["--apply", "wrapper,init"])).code, 0);

  machine.failNext((entry) => entry === line(ROUTER), {
    code: 1,
    stderr: "magpie: the library is being written by another magpie\n",
  });
  const first = await installJson(host, ["--via", "magpie", "--apply", "mcp"]);
  assert.equal(first.code, 1);
  assert.equal(first.byId["mcp-claude"]?.status, "failed");
  assert.match(first.byId["mcp-claude"]?.detail ?? "", /router agent-whisker direct/);
  assert.match(first.byId["mcp-claude"]?.detail ?? "", /exited with 1/);
  assert.deepEqual(first.byId["mcp-claude"]?.commands, [addCommand(wrapper), ROUTER]);
  assert.deepEqual(machine.mutations, [line(addCommand(wrapper)), line(ROUTER)]);
  assert.equal(machine.state.magpie?.hub, "", "the router command did not take effect");

  // Magpie now lists Claude Code, so the rerun goes through Magpie without --via.
  machine.mutations.length = 0;
  const second = await installJson(host, ["--apply", "mcp"]);
  assert.equal(second.code, 0);
  assert.equal(second.byId["mcp-claude"]?.status, "applied");
  assert.deepEqual(second.byId["mcp-claude"]?.commands, [ROUTER]);
  assert.deepEqual(machine.mutations, [line(ROUTER)], "no second add, only the missing router command");
  assert.equal(machine.state.magpie?.hub, "direct");

  // Command is not the launch wrapper: not deleted on the user's behalf.
  const elsewhere = "/opt/elsewhere/bin/agent-whisker";
  machine.state.magpie = { command: elsewhere, args: ["mcp"], agents: ["claude"], local: true, hub: "direct" };
  machine.mutations.length = 0;
  const wrong = await installJson(host, ["--apply", "mcp"]);
  assert.equal(wrong.code, 1);
  assert.equal(wrong.byId["mcp-claude"]?.status, "failed");
  assert.ok(
    wrong.byId["mcp-claude"]?.detail.includes("magpie library mcp rm agent-whisker"),
    wrong.byId["mcp-claude"]?.detail,
  );
  assert.ok(wrong.byId["mcp-claude"]?.detail.includes(elsewhere));
  assert.deepEqual(wrong.byId["mcp-claude"]?.commands, []);
  assert.deepEqual(machine.mutations, [], "install never removes an entry");
  const told = await installJson(host, []);
  assert.equal(told.byId["mcp-claude"]?.status, "pending");
  assert.ok(told.byId["mcp-claude"]?.detail.includes("magpie library mcp rm agent-whisker"));
  // Wrong arguments (not `mcp`) also count as a wrong command.
  machine.state.magpie = { command: wrapper, args: ["mcp", "--debug"], agents: ["claude"], local: true, hub: "direct" };
  assert.equal((await installJson(host, ["--apply", "mcp"])).byId["mcp-claude"]?.status, "failed");
  assert.deepEqual(machine.mutations, []);

  // Unrecognisable show output: the check fails and the detail names the command; even when named it does not guess
  // (no add, no change).
  machine.failNext((entry) => entry === "magpie library mcp show agent-whisker", {
    code: 0,
    stdout: "agent-whisker: ok\n",
  });
  const garbled = await installJson(host, ["--apply", "mcp"]);
  assert.equal(garbled.byId["mcp-claude"]?.status, "failed");
  assert.match(
    garbled.byId["mcp-claude"]?.detail ?? "",
    /unrecognised output from magpie library mcp show agent-whisker/,
  );
  assert.deepEqual(machine.mutations, []);
  // show times out: likewise, the detail names the command.
  machine.failNext((entry) => entry === "magpie library mcp show agent-whisker", { code: null });
  const silent = await installJson(host, []);
  assert.equal(silent.byId["mcp-claude"]?.status, "pending");
  assert.match(silent.byId["mcp-claude"]?.detail ?? "", /magpie library mcp show agent-whisker did not finish/);

  assertChangesWithin(empty, treeState(machine.root), ["home"], "install");
  assertKnownCommandsOnly(machine);
});

// Guards that the data directory follows the launch wrapper: AGENT_WHISKER_HOME is set at install time and absent
// from later environments:
// - the wrapper contains that line; the data directory is created at the custom location and nothing exists at
//   the default location;
// - the command each client registers is the wrapper plus mcp, without environment variables; the plist's log path
//   is under the custom data directory;
// - actually running the wrapper (without AGENT_WHISKER_HOME, HOME pointing at the temp directory): `version` and
//   `catalog` exit with 0 using the custom data directory, and no data directory appears at the default location; an
//   AGENT_WHISKER_HOME set in the environment takes precedence.
// This is the only test in the file that starts real processes: the wrapper execs the Node running this test
// (in the supported range) and the repository's main.ts, and each process is killed after 30 seconds.
test("a custom home is carried by the wrapper to every entry point", {
  skip: MADE_UP_MACOS,
  timeout: 120_000,
}, async (t: TestContext) => {
  guardRealEnvironment(t);
  assert.ok(isWantedNode(process.versions.node), `the test needs Node ${WANTED_NODE_TEXT}`);
  const machine = fakeMachine(t);
  machine.state.nodes.set(process.execPath, process.versions.node);
  const custom = join(machine.root, "custom", "store");
  const host = machine.host({
    env: { AGENT_WHISKER_HOME: custom },
    execPath: process.execPath,
    nodeVersion: process.versions.node,
  });
  const wrapper = wrapperOf(machine.homeDir);
  const plist = plistOf(machine.homeDir);
  const empty = treeState(machine.root);

  const run = await installJson(host, ["--apply", "all"]);
  assert.equal(run.code, 0, run.result.stdout);
  assert.equal(readFileSync(wrapper, "utf8"), wrapperText(process.execPath, custom, keysOf(machine)));
  assert.ok(existsSync(join(custom, "truth", "journal.db")), "the data directory is the custom one");
  assert.equal(existsSync(join(machine.homeDir, ".agent-whisker")), false, "nothing at the default location");
  assert.deepEqual(machine.state.claude, { command: wrapper, args: ["mcp"] });
  const adds = machine.mutations.filter((entry) => / mcp add /.test(entry));
  assert.deepEqual(
    adds,
    MCP_STEPS.map((step) => line(clientAdds(wrapper)[step])),
  );
  for (const add of adds) {
    assert.ok(!add.includes("--env") && !add.includes("AGENT_WHISKER_HOME"), `${add} carries no environment`);
  }
  const plistText = readFileSync(plist, "utf8");
  assert.equal(plistText.split(`<string>${custom}/run/service.log</string>`).length - 1, 2, "both logs");
  assertChangesWithin(empty, treeState(machine.root), ["home", "custom"], "install");

  // Actually run the wrapper. No AGENT_WHISKER_HOME in the environment; HOME points at the temporary home; private-key
  // storage points at the temp directory (neither command touches it; an extra safeguard).
  const env = {
    HOME: machine.homeDir,
    PATH: "/usr/bin:/bin",
    AGENT_WHISKER_KEYSTORE: `file:${join(machine.root, "child-keys")}`,
  };
  const exec = (args: string[], extra: Record<string, string> = {}) =>
    spawnSync(wrapper, args, {
      cwd: machine.root,
      env: { ...env, ...extra },
      encoding: "utf8",
      timeout: 30_000,
      killSignal: "SIGKILL",
    });
  const version = exec(["version"]);
  assert.equal(version.status, 0, `${version.stdout}${version.stderr}${String(version.error ?? "")}`);
  const manifest = JSON.parse(readFileSync(join(import.meta.dirname, "../../packages/cli/package.json"), "utf8"));
  assert.equal(version.stdout, `agent-whisker ${manifest.version} (node ${process.versions.node})\n`);
  const catalog = exec(["catalog", "--json"]);
  assert.equal(catalog.status, 0, `catalog found no store: ${catalog.stderr}`);
  assert.equal(
    existsSync(join(machine.homeDir, ".agent-whisker")),
    false,
    "the wrapper did not use the default location",
  );
  // An AGENT_WHISKER_HOME set in the environment takes precedence: pointing it at a nonexistent directory means
  // uninitialized (exit code 3).
  const overridden = exec(["catalog"], { AGENT_WHISKER_HOME: join(machine.root, "nowhere") });
  assert.equal(overridden.status, 3, overridden.stderr);
  assert.equal(existsSync(join(machine.root, "nowhere")), false);
  assert.equal(existsSync(join(machine.root, "child-keys")), false);

  assertKnownCommandsOnly(machine);
});

// Guards the `pi-package` row of the step table and the rule on whether checks change anything: both `pi list` and
// `pi install` carry `--no-approve`. Without it, when the current directory has `.pi/`, pi first takes the
// "project trust" path: it loads and runs installed extensions, installs missing packages and may persist the trust
// decision (createCommandSettingsManager in pi's package-manager-cli.ts). Therefore:
// - a check-only run asks `pi list --no-approve`; pending's commands and detail give `pi install <path> --no-approve`;
// - once named, that is what runs, and the follow-up list check carries it too; the last argument of every pi command
//   the code under test calls is `--no-approve`;
// - the fake machine does not recognise the old forms: bare `pi list` and `pi install <path>` are unknown commands
//   (127, recorded in unknown), so if the code under test uses an old form, assertKnownCommandsOnly and the
//   assertions above fail.
test("pi is asked with --no-approve, for the list and for the install", async (t: TestContext) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t);
  const host = machine.host();
  const empty = treeState(machine.root);
  const piCalls = () =>
    host.calls.filter((call) => basename(call.command) === "pi").map((call) => ["pi", ...call.args]);

  const looked = await installJson(host, []);
  assert.equal(looked.byId["pi-package"]?.status, "pending");
  assert.deepEqual(looked.byId["pi-package"]?.commands, [PI_INSTALL]);
  const detail = looked.byId["pi-package"]?.detail ?? "";
  assert.ok(
    detail.includes(`would run: ${shown(PI_INSTALL)}`),
    `the pending step names the install it would run: ${detail}`,
  );
  assert.deepEqual(piCalls(), [PI_LIST], "the check asks pi list --no-approve");
  assert.deepEqual(machine.mutations, []);

  const applied = await installJson(host, ["--apply", "pi-package"]);
  assert.equal(applied.code, 0, applied.result.stdout);
  assert.equal(applied.byId["pi-package"]?.status, "applied");
  assert.deepEqual(applied.byId["pi-package"]?.commands, [PI_INSTALL]);
  assert.deepEqual(machine.mutations, [line(PI_INSTALL)]);
  assert.deepEqual(piCalls().slice(1), [PI_LIST, PI_INSTALL, PI_LIST], "check, install, check again");
  assert.deepEqual(machine.state.piPackages, [PI_EXTENSION_DIR]);
  assert.equal((await installJson(host, [])).byId["pi-package"]?.status, "ok");
  for (const call of host.calls.filter((entry) => basename(entry.command) === "pi")) {
    assert.equal(call.args.at(-1), "--no-approve", `pi ${call.args.join(" ")} carries --no-approve`);
  }
  assertKnownCommandsOnly(machine);

  // The fake machine does not recognise the old forms (asked directly, not through the code under test).
  const probe = machine.host();
  assert.equal(probe.run("pi", ["list"]).code, 127, "a bare pi list is not a command the fake machine knows");
  assert.equal(probe.run("pi", ["install", PI_EXTENSION_DIR]).code, 127, "nor a bare pi install");
  assert.deepEqual(machine.unknown, ["pi list", `pi install ${PI_EXTENSION_DIR}`]);
  machine.unknown.length = 0;
  assertChangesWithin(empty, treeState(machine.root), ["home"], "install");
});

// A program the login shell finds runs at the path it found, also where this process's PATH does not find it by its
// name: a step neither reports a program found and then fails to start it, nor runs another copy.
test("install runs each program at the path the login shell found", { skip: MADE_UP_MACOS }, async (t: TestContext) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t);
  machine.state.onPath = false;
  const host = machine.host();
  const run = await installJson(host, ["--apply", "herdr-pi,pi-package,wrapper,init,mcp-claude"]);
  for (const id of ["herdr-pi", "pi-package", "mcp-claude"]) {
    assert.equal(run.byId[id]?.status, "applied", `${id}: ${run.byId[id]?.detail}`);
  }
  const { herdr, pi, claude } = machine.state.frameworks;
  const found = [herdr?.path, pi?.path, claude?.path];
  const ran = host.calls.filter((call) => ["herdr", "pi", "claude"].includes(basename(call.command)));
  assert.ok(ran.length >= 9, "check, action and check again for each");
  for (const call of ran) assert.ok(found.includes(call.command), `${call.command} is a path the login shell found`);
  assertKnownCommandsOnly(machine);
});

// Guards the pi-package step against a second copy of the extension:
// pi loads each source as its own copy, and with two /agent-whisker becomes /agent-whisker:1 and /agent-whisker:2 while a
// plain /agent-whisker goes to the model. A user-level package is the extension when the package.json at the path pi
// lists for it is the extension's package, or this repository's root with the same pi field (names read from this
// checkout's manifests):
// - one copy from Git or npm: ok, with no pi install, named or not;
// - a package of another name, or of the root's name without that pi field: not a copy, so this checkout's goes in;
// - this checkout's path beside another copy: not ok; named, the step fails, names the pi remove command and runs
//   nothing.
test("pi-package adds no second copy of the extension, and names the one to remove when pi has two", async (t: TestContext) => {
  guardRealEnvironment(t);
  const extension = JSON.parse(readFileSync(join(PI_EXTENSION_DIR, "package.json"), "utf8"));
  const root = JSON.parse(readFileSync(join(REPO_DIR, "package.json"), "utf8"));
  const copy = (machine: FakeMachine, name: string, manifest: Record<string, unknown>): string => {
    const dir = join(machine.root, "pi-copies", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify(manifest));
    return dir;
  };
  const piInstalls = (machine: FakeMachine) => machine.mutations.filter((entry) => entry.startsWith("pi install"));

  for (const [kind, source, manifest] of [
    ["git", "git:github.com/example/agent-whisker", { name: root.name, pi: root.pi }],
    ["npm", `npm:${extension.name}`, { name: extension.name, pi: extension.pi }],
  ] as const) {
    const machine = fakeMachine(t);
    const host = machine.host();
    machine.state.piPackages = [{ source, path: copy(machine, kind, manifest) }];
    const looked = await installJson(host, []);
    assert.equal(looked.byId["pi-package"]?.status, "ok", `${kind}: ${looked.byId["pi-package"]?.detail}`);
    assert.match(looked.byId["pi-package"]?.detail ?? "", new RegExp(`from ${source}; install adds no second copy`));
    const named = await installJson(host, ["--apply", "pi-package"]);
    assert.equal(named.byId["pi-package"]?.status, "ok", kind);
    assert.deepEqual(piInstalls(machine), [], `${kind}: no second copy is installed`);
  }

  for (const [kind, manifest] of [
    ["another package", { name: "another-pi-package", pi: extension.pi }],
    ["the root's name without its pi field", { name: root.name }],
  ] as const) {
    const machine = fakeMachine(t);
    const host = machine.host();
    machine.state.piPackages = [{ source: "npm:another-pi-package", path: copy(machine, "other", manifest) }];
    const looked = await installJson(host, []);
    assert.equal(looked.byId["pi-package"]?.status, "pending", kind);
    assert.deepEqual(looked.byId["pi-package"]?.commands, [PI_INSTALL], kind);
  }

  const machine = fakeMachine(t);
  const host = machine.host();
  const source = "git:github.com/example/agent-whisker";
  machine.state.piPackages = [
    PI_EXTENSION_DIR,
    { source, path: copy(machine, "git", { name: root.name, pi: root.pi }) },
  ];
  const looked = await installJson(host, []);
  const detail = looked.byId["pi-package"]?.detail ?? "";
  assert.equal(looked.byId["pi-package"]?.status, "pending", detail);
  assert.deepEqual(looked.byId["pi-package"]?.commands, []);
  assert.match(detail, /pi loads this extension 2 times/);
  assert.ok(detail.includes("/agent-whisker:1 and /agent-whisker:2"), detail);
  assert.ok(detail.includes(`pi remove ${source}`), `the detail names the copy to remove: ${detail}`);
  const named = await installJson(host, ["--apply", "pi-package"]);
  assert.equal(named.byId["pi-package"]?.status, "failed");
  assert.equal(named.code, 1);
  assert.ok((named.byId["pi-package"]?.detail ?? "").includes(`pi remove ${source}`));
  assert.deepEqual(piInstalls(machine), []);
  assertKnownCommandsOnly(machine);
});

// Guards distribution failures in the `mcp` step's reconciliation: when magpie saves the entry to the Library but
// fails to write some agent's configuration, it only prints a `! <agent> <what>: <reason>` line on stdout (with
// colour codes) and still exits with 0 (printLibraryResult in Magpie's source). Therefore:
// - the pure function distributionFailures: after stripping colour codes and trimming each line, only lines starting
//   with `! <agent> mcp: ` or `! <agent> mcp:agent-whisker: ` whose agent is in the required list count, each truncated
//   to 200 characters; other agents and other things (skill:…, instructions, another entry mcp:other) do not count;
// - through install: add exits with 0 but the output contains `! pi mcp: …`, so the step is failed (not applied),
//   the detail contains that line without colour codes plus `magpie library sync`, and router does not run next; a
//   rerun that adds router hits the same problem and is also failed;
// - a rerun cannot tell that the previous distribution failed: once the problem line stops appearing, the check looks
//   at the entry in the Library and is ok when all four items are right (a limitation stated in the specification);
// - with problem lines only for other agents, skills or instructions, the step is applied as usual.
test("a magpie command that exits 0 but could not write an agent's MCP file fails the step", {
  skip: MADE_UP_MACOS,
}, async (t: TestContext) => {
  guardRealEnvironment(t);
  // Coloured the way magpie does it: `!` in amber, `<what>:` in grey (lipgloss's 24-bit colour form).
  const amber = (text: string) => `\u001b[38;2;245;166;35m${text}\u001b[0m`;
  const muted = (text: string) => `\u001b[38;2;124;130;144m${text}\u001b[0m`;
  const problem = (agent: string, what: string, why: string) => `${amber("!")} ${agent} ${muted(`${what}:`)} ${why}`;
  const brokenJson = "invalid character '}' looking for beginning of object key string";

  // The pure function.
  const long = `! pi mcp: ${"x".repeat(300)}`;
  const stdout = [
    "\u001b[38;2;126;226;168m✓\u001b[0m written into claude, codex",
    problem("pi", "mcp", brokenJson),
    `   ${problem("claude", "mcp:agent-whisker", "open /Users/fixture/.claude.json: permission denied")}  `,
    problem("cursor", "mcp", "not in the list"),
    problem("pi", "skill:notes", "a skill problem"),
    problem("pi", "instructions", "an instructions problem"),
    problem("pi", "mcp:other", "another entry"),
    long,
  ].join("\n");
  assert.deepEqual(distributionFailures(stdout, ["pi", "claude", "codex"]), [
    `! pi mcp: ${brokenJson}`,
    "! claude mcp:agent-whisker: open /Users/fixture/.claude.json: permission denied",
    long.slice(0, 200),
  ]);
  assert.deepEqual(distributionFailures(stdout, ["codex"]), [], "agents outside the list do not count");
  assert.deepEqual(distributionFailures("\u001b[32m✓\u001b[0m written into pi\n", ["pi"]), []);
  assert.deepEqual(distributionFailures("", ["pi"]), []);

  // Through install (--via magpie, Claude Code the one client): add exits with 0, but Claude Code's MCP configuration
  // is broken JSON.
  const machine = fakeMachine(t, MAGPIE_AND_CLAUDE);
  const host = machine.host();
  const wrapper = wrapperOf(machine.homeDir);
  const empty = treeState(machine.root);
  assert.equal((await installJson(host, ["--apply", "wrapper,init"])).code, 0);
  machine.state.magpieProblems = [problem("claude", "mcp", brokenJson)];
  const first = await installJson(host, ["--via", "magpie", "--apply", "mcp"]);
  assert.equal(first.code, 1, first.result.stdout);
  assert.equal(first.byId["mcp-claude"]?.status, "failed");
  const detail = first.byId["mcp-claude"]?.detail ?? "";
  assert.ok(detail.includes(`! claude mcp: ${brokenJson}`), `the detail carries the problem line: ${detail}`);
  assert.ok(detail.includes("magpie library sync"), `the detail says how to give it out again: ${detail}`);
  assert.ok(!detail.includes("\u001b"), "no colour codes in the detail");
  assert.deepEqual(
    first.byId["mcp-claude"]?.commands,
    [addCommand(wrapper)],
    "it stops after the add that reported the problem",
  );
  assert.deepEqual(machine.mutations, [line(addCommand(wrapper))]);
  assert.deepEqual(
    machine.state.magpie,
    { command: wrapper, args: ["mcp"], agents: ["claude"], local: true, hub: "" },
    "magpie kept the entry in its library all the same",
  );

  // Rerun (Magpie lists Claude Code now): the entry exists, router is added, magpie reports the same problem again:
  // still failed.
  machine.mutations.length = 0;
  const again = await installJson(host, ["--apply", "mcp"]);
  assert.equal(again.byId["mcp-claude"]?.status, "failed");
  assert.deepEqual(again.byId["mcp-claude"]?.commands, [ROUTER]);
  assert.ok(again.byId["mcp-claude"]?.detail.includes("magpie library sync"));
  assert.deepEqual(machine.mutations, [line(ROUTER)]);
  // Text output says so as well (router has already taken effect, so it is deliberately reverted to leave work for
  // this run).
  assert.ok(machine.state.magpie !== null);
  machine.state.magpie.hub = "";
  const text = await machineCli(host, ["install", "--apply", "mcp"]);
  assertExit(text, 1, "install --apply mcp");
  assert.match(text.stdout, /^failed +mcp-claude +.*! claude mcp: .*magpie library sync/m);

  // The problem line no longer appears: the check only looks at the entry in the Library and is ok when all four items
  // are right (per the specification, a rerun cannot tell that the previous distribution failed).
  machine.state.magpieProblems = [];
  machine.mutations.length = 0;
  const later = await installJson(host, ["--apply", "mcp"]);
  assert.equal(later.byId["mcp-claude"]?.status, "ok");
  assert.deepEqual(machine.mutations, []);

  // Problem lines for other agents, skills, instructions or other entries are not attributed to this step.
  machine.state.magpie = null;
  machine.state.magpieProblems = [
    problem("cursor", "mcp", brokenJson),
    problem("pi", "skill:notes", "the agent has its own notes"),
    problem("claude", "instructions", "permission denied"),
    problem("claude", "mcp:other", "permission denied"),
  ];
  const others = await installJson(host, ["--via", "magpie", "--apply", "mcp"]);
  assert.equal(others.code, 0, others.result.stdout);
  assert.equal(others.byId["mcp-claude"]?.status, "applied");
  assert.deepEqual(others.byId["mcp-claude"]?.commands, [addCommand(wrapper), ROUTER]);

  assertChangesWithin(empty, treeState(machine.root), ["home"], "install");
  assertKnownCommandsOnly(machine);
});

// Guards the rule that changing one entry makes magpie sync the whole Library: after each of `add`, `local`,
// `router` and `agents`, magpie rewrites the whole Library into every agent's configuration and install cannot avoid
// it, so when the `mcp` step is not done its detail says so and the user decides whether to name it:
// - the entry does not exist (needs add), or exists with items to fix (needs local, router or agents): pending's
//   detail ends with that sentence, in text output too; likewise for --dry-run plus --apply mcp (check only);
// - not said when there is no command to run: already ok, or the command is not the launch wrapper (install does
//   not delete it on the user's behalf and runs nothing). Other steps' details never contain the sentence.
test("the pending mcp step says that magpie syncs its whole library", {
  skip: MADE_UP_MACOS,
}, async (t: TestContext) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t, MAGPIE_AND_CLAUDE);
  const host = machine.host();
  const wrapper = wrapperOf(machine.homeDir);
  const empty = treeState(machine.root);
  assert.equal((await installJson(host, ["--apply", "wrapper,init"])).code, 0);
  machine.mutations.length = 0;

  for (const args of [
    ["--via", "magpie"],
    ["--dry-run", "--apply", "mcp", "--via", "magpie"],
  ]) {
    const absent = await installJson(host, args);
    assert.equal(absent.byId["mcp-claude"]?.status, "pending");
    const detail = absent.byId["mcp-claude"]?.detail ?? "";
    assert.ok(detail.endsWith(`; ${SYNCS_WHOLE_LIBRARY}`), `install ${args.join(" ")}: ${detail}`);
    assert.ok(detail.includes(shown(addCommand(wrapper))), detail);
    for (const step of absent.steps.filter((entry) => entry.id !== "mcp-claude")) {
      assert.ok(!step.detail.includes(SYNCS_WHOLE_LIBRARY), `${step.id} does not say it`);
    }
  }
  const text = await machineCli(host, ["install", "--via", "magpie"]);
  assertExit(text, 0, "install");
  const mcpLine = text.stdout.split("\n").find((entry) => /^pending +mcp-claude /.test(entry)) ?? "";
  assert.ok(mcpLine.endsWith(SYNCS_WHOLE_LIBRARY), `the text line of mcp-claude: ${mcpLine}`);
  // A direct registration does not say it.
  const direct = await installJson(host, []);
  assert.ok(
    !(direct.byId["mcp-claude"]?.detail ?? "").includes(SYNCS_WHOLE_LIBRARY),
    direct.byId["mcp-claude"]?.detail ?? "",
  );

  // The entry lists Claude Code with one item to fix: also said.
  machine.state.magpie = {
    command: wrapper,
    args: ["mcp"],
    agents: ["claude", "codex", "pi"],
    local: false,
    hub: "direct",
  };
  const fix = await installJson(host, []);
  assert.equal(fix.byId["mcp-claude"]?.status, "pending");
  assert.deepEqual(fix.byId["mcp-claude"]?.commands, [["magpie", "library", "mcp", "local", "agent-whisker", "on"]]);
  assert.ok(
    (fix.byId["mcp-claude"]?.detail ?? "").endsWith(`; ${SYNCS_WHOLE_LIBRARY}`),
    fix.byId["mcp-claude"]?.detail,
  );

  // No command to run: not said.
  machine.state.magpie.local = true;
  const ok = await installJson(host, []);
  assert.equal(ok.byId["mcp-claude"]?.status, "ok");
  assert.ok(!(ok.byId["mcp-claude"]?.detail ?? "").includes(SYNCS_WHOLE_LIBRARY), ok.byId["mcp-claude"]?.detail);
  machine.state.magpie = {
    command: "/opt/elsewhere/bin/agent-whisker",
    args: ["mcp"],
    agents: ["claude"],
    local: true,
    hub: "direct",
  };
  const wrong = await installJson(host, []);
  assert.equal(wrong.byId["mcp-claude"]?.status, "pending");
  assert.deepEqual(wrong.byId["mcp-claude"]?.commands, []);
  assert.ok(!(wrong.byId["mcp-claude"]?.detail ?? "").includes(SYNCS_WHOLE_LIBRARY), wrong.byId["mcp-claude"]?.detail);

  assert.deepEqual(machine.mutations, [], "only checks were run");
  assertChangesWithin(empty, treeState(machine.root), ["home"], "install");
  assertKnownCommandsOnly(machine);
});

// Guards the herdr plugin: when herdr links a plugin, `min_herdr_version` is required, must be `major.minor.patch`,
// and is rejected if newer than the running herdr (validate_min_herdr_version in Herdr's
// src/app/api/plugins/manifest.rs).
// - reading the repository's real manifest: the top level (before the first `[[`) has one line each for `id`,
//   `name`, `version` and `min_herdr_version`; `min_herdr_version` is `major.minor.patch` with the specified value
//   0.9.0;
// - the fake herdr validates manifests like the real one: the real manifest links (install's herdr-plugin step is
//   applied); a copy of the same manifest with only the `min_herdr_version` line removed is refused (non-zero exit,
//   invalid_plugin_min_herdr_version on stderr, not registered); writing `0.9` or a version newer than the fake herdr
//   is refused too. That way the fake herdr no longer checks only whether the manifest file exists.
test("the herdr plugin manifest has every field herdr requires", { skip: MADE_UP_MACOS }, async (t: TestContext) => {
  guardRealEnvironment(t);
  const manifest = readFileSync(join(HERDR_PLUGIN_DIR, "herdr-plugin.toml"), "utf8");
  const top = manifestTopLines(manifest);
  for (const key of ["id", "name", "version", "min_herdr_version"]) {
    assert.equal(top.filter((entry) => entry.key === key).length, 1, `one ${key} line at the top of the manifest`);
  }
  const minimum = top.find((entry) => entry.key === "min_herdr_version")?.value ?? "";
  assert.match(minimum, /^\d+\.\d+\.\d+$/, "min_herdr_version is major.minor.patch");
  assert.equal(minimum, "0.9.0", "the version installed on the machine the manifest was written for (section 14)");

  const machine = fakeMachine(t);
  const host = machine.host();
  const linked = await installJson(host, ["--apply", "wrapper,herdr-plugin"]);
  assert.equal(linked.byId["herdr-plugin"]?.status, "applied", linked.byId["herdr-plugin"]?.detail ?? "");
  assert.deepEqual(
    machine.state.herdrPlugins.map((plugin) => [plugin.id, plugin.root]),
    [["agent-whisker", HERDR_PLUGIN_DIR]],
  );

  const copyWith = (name: string, edit: (text: string) => string) => {
    const dir = join(machine.root, "plugins", name);
    fileAt(join(dir, "herdr-plugin.toml"), edit(manifest));
    return dir;
  };
  const withoutMinimum = (text: string) =>
    text
      .split("\n")
      .filter((entry) => !/^min_herdr_version\s*=/.test(entry.trim()))
      .join("\n");
  assert.notEqual(withoutMinimum(manifest), manifest, "the copy really lost the line");
  const setMinimum = (value: string) => (text: string) =>
    text.replace(/^min_herdr_version\s*=.*$/m, `min_herdr_version = "${value}"`);
  for (const [name, edit, code] of [
    ["missing", withoutMinimum, "invalid_plugin_min_herdr_version"],
    ["two-parts", setMinimum("0.9"), "invalid_plugin_min_herdr_version"],
    ["newer", setMinimum("99.0.0"), "plugin_requires_newer_herdr"],
  ] as const) {
    const dir = copyWith(name, edit);
    const refused = host.run("herdr", ["plugin", "link", dir]);
    assert.notEqual(refused.code, 0, `herdr links a manifest whose min_herdr_version is ${name}`);
    assert.match(refused.stderr, new RegExp(code));
  }
  // An unmodified copy links: only the changed line is what gets refused.
  const same = copyWith("same", (text) => text);
  assert.equal(host.run("herdr", ["plugin", "link", same]).code, 0);
  assert.deepEqual(
    machine.state.herdrPlugins.map((plugin) => plugin.root),
    [HERDR_PLUGIN_DIR, same],
    "no refused manifest was registered",
  );
  assertKnownCommandsOnly(machine);
});

// ---------------------------------------------------------------------------
// Supplementary specification: what counts as present, the new frameworks conditions, the two TUI steps, herdr-mod
// ---------------------------------------------------------------------------

/** A `command -v <name>` in the login shell (as the fake machine records it: arguments joined by spaces). */
const lookupLine = (name: string) => `/bin/zsh -lc printf '\\nagent-whisker:lookup\\n'; command -v ${name} || exit 1`;
/** The same command as written in a detail (shell-quoted, see shown). */
const lookupShown = (name: string) => shown(["/bin/zsh", "-lc", `command -v ${name}`]);
/** Detail of the two TUI steps on a machine without the TUI (verbatim from the supplementary specification). */
const TUI_ABSENT = "Herdr TUI is not installed; nothing to do";
/** Detail of herdr-mod on a machine without the app (verbatim from the supplementary specification). */
const APP_ABSENT = "the Herdr app is not installed; nothing to do";

/** Whether path is dir itself or inside dir. */
const inside = (path: string | undefined, dir: string) =>
  path !== undefined && (path === dir || path.startsWith(`${dir}${sep}`));

/**
 * The regular files in a folder: name → content (UTF-8). null when the folder does not exist or is not a folder
 * (symlinks do not count). Tests use it to see what the target looks like after each file system action of herdr-mod.
 */
function folderFiles(dir: string): Record<string, string> | null {
  const stats = lstatSync(dir, { throwIfNoEntry: false });
  if (stats === undefined || !stats.isDirectory()) return null;
  const out: Record<string, string> = {};
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isFile()) out[entry.name] = readFileSync(join(dir, entry.name), "utf8");
  }
  return out;
}

/**
 * Records every file system action of the herdr-mod step through a callback on this test's host.onFileOperation, which
 * only affects calls that explicitly receive this Host. also is called after each action (the test snapshots the
 * target at that moment). Returns the accumulated action list without touching module globals.
 */
function recordModOperations(host: Host, also: (operation: ModOperation) => void = () => {}): ModOperation[] {
  const seen: ModOperation[] = [];
  host.onFileOperation = (operation) => {
    seen.push(operation);
    also(operation);
  };
  return seen;
}

/** Gives main.js in the source directory the marker the fake herdr-app check rejects: a "bad" mod. */
function breakSource(machine: FakeMachine): void {
  writeFileSync(
    join(machine.modSource, "main.js"),
    `${MOD_MARKER}\n// ${FAKE_CHECK_REJECTS}\nexport default class Fake {}\n`,
  );
}

// Guards the supplementary specification's completion criterion and its frameworks, herdr-pi and herdr-plugin rules:
// on a machine with only the Herdr app and no TUI, install does not fail because herdr is missing:
// - frameworks is ok, with herdr-app's path in the detail and the TUI not installed;
// - the herdr-pi and herdr-plugin checks pass as ok, with the detail verbatim
//   `Herdr TUI is not installed; nothing to do` and empty commands;
// - the whole install (including --apply all) runs no herdr command; --apply all exits with 0 and herdr-mod is
//   installed as usual; a second run has all ten steps ok.
test("a machine with only the Herdr app passes frameworks and has nothing to do in the TUI steps", {
  skip: MADE_UP_MACOS,
}, async (t: TestContext) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t, { frameworks: { herdr: false } });
  const host = machine.host();
  const empty = treeState(machine.root);

  const looked = await installJson(host, []);
  assert.equal(looked.code, 0);
  assert.equal(looked.byId.frameworks?.status, "ok");
  const detail = looked.byId.frameworks?.detail ?? "";
  assert.ok(detail.includes(`herdr-app ${join(machine.sys, "bin", "herdr-app")}`), detail);
  assert.match(detail, /(^|, )herdr not installed(,|$)/);
  for (const id of ["herdr-pi", "herdr-plugin"]) {
    assert.equal(looked.byId[id]?.status, "ok", id);
    assert.equal(looked.byId[id]?.detail, TUI_ABSENT, id);
    assert.deepEqual(looked.byId[id]?.commands, [], id);
  }

  const all = await installJson(host, ["--apply", "all"]);
  assert.equal(all.code, 0, all.result.stdout);
  assert.deepEqual(statuses(all.steps), {
    node: "ok",
    frameworks: "ok",
    sessions: "ok",
    wrapper: "applied",
    init: "applied",
    "herdr-pi": "ok",
    "pi-package": "applied",
    ...allMcp("applied"),
    "claude-plugin": "applied",
    "codex-plugin": "applied",
    "antigravity-plugin": "applied",
    "dsh-skill": "ok",
    "dsh-plugin": "ok",
    ...RULES_GIVEN,
    "herdr-plugin": "ok",
    "herdr-mod": "applied",
    service: "applied",
  });
  assert.deepEqual(
    host.calls.filter((call) => call.command === "herdr"),
    [],
    "no herdr command was run on a machine without the TUI",
  );
  assert.ok(!machine.mutations.some((entry) => entry.startsWith("herdr ")));

  const again = await installJson(host, ["--apply", "all"]);
  assert.deepEqual(statuses(again.steps), ALL_OK);
  assertChangesWithin(empty, treeState(machine.root), ["home"], "install");
  assertKnownCommandsOnly(machine);
});

// Guards the frameworks rule: nothing is required, so with neither Herdr present frameworks is ok and says both are
// not installed; the two TUI steps and herdr-mod have nothing to do (ok), and --apply all exits with 0.
test("a machine with neither Herdr has nothing to do in the Herdr steps", {
  skip: MADE_UP_MACOS,
}, async (t: TestContext) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t, { frameworks: { herdr: false, "herdr-app": false, hc: false } });
  const host = machine.host();
  const empty = treeState(machine.root);

  const looked = await installJson(host, []);
  assert.equal(looked.code, 0);
  assert.equal(looked.byId.frameworks?.status, "ok");
  const detail = looked.byId.frameworks?.detail ?? "";
  assert.match(detail, /(^|, )herdr not installed(,|$)/);
  assert.match(detail, /(^|, )herdr-app not installed(,|$)/);
  assert.deepEqual(looked.byId.frameworks?.commands, []);
  assert.equal(looked.byId["herdr-pi"]?.detail, TUI_ABSENT);
  assert.equal(looked.byId["herdr-plugin"]?.detail, TUI_ABSENT);
  assert.equal(looked.byId["herdr-mod"]?.status, "ok");
  assert.equal(looked.byId["herdr-mod"]?.detail, APP_ABSENT);

  const all = await installJson(host, ["--apply", "all"]);
  assert.equal(all.code, 0, all.result.stdout);
  assert.equal(all.byId.frameworks?.status, "ok");
  for (const id of ["herdr-pi", "herdr-plugin", "herdr-mod"]) assert.equal(all.byId[id]?.status, "ok", id);
  const text = await machineCli(host, ["install"]);
  assertExit(text, 0, "install");
  assert.match(text.stdout, /^ok +frameworks +.*herdr-app not installed/m);
  assert.ok(!machine.mutations.some((entry) => entry.startsWith("herdr")), "no Herdr command changed anything");
  assertChangesWithin(empty, treeState(machine.root), ["home"], "install");
  assertKnownCommandsOnly(machine);
});

// Guards the supplementary specification's rules on what counts as present: each command is looked up once per
// install and shared by all steps; "could not determine" (timeout, unrecognisable output) is not "absent":
// - herdr cannot be determined: frameworks is manual and its detail names the command that did not answer; the
//   herdr-pi and herdr-plugin checks fail, with the undetermined command in the detail, and do nothing even when
//   named (failed, empty commands, no herdr command run). Unrecognisable output behaves the same.
// - herdr-app cannot be determined: the herdr-mod check fails and does nothing even when named (failed, no herdr-app
//   check run).
// - neither can be determined: frameworks says it could not tell for both.
// - in one --apply all (check, action, recheck), the four agent programs, magpie, herdr and herdr-app are each
//   looked up once.
test("a command that cannot be looked up is not treated as missing", {
  skip: MADE_UP_MACOS,
}, async (t: TestContext) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t);
  const host = machine.host();
  assert.equal((await installJson(host, ["--apply", "wrapper"])).code, 0);
  const lookups = (from: number, name: string) =>
    host.calls.slice(from).filter((call) => [call.command, ...call.args].join(" ") === lookupLine(name)).length;

  // herdr times out.
  machine.failNext((entry) => entry === lookupLine("herdr"), { code: null });
  let from = host.calls.length;
  const slow = await installJson(host, ["--apply", "herdr-pi,herdr-plugin"]);
  assert.equal(slow.code, 1);
  assert.equal(slow.byId.frameworks?.status, "manual", slow.byId.frameworks?.detail ?? "");
  assert.ok(
    slow.byId.frameworks?.detail.includes(`herdr: ${lookupShown("herdr")} did not finish`),
    slow.byId.frameworks?.detail,
  );
  assert.match(slow.byId.frameworks?.detail ?? "", /could not tell whether herdr is installed/);
  for (const id of ["herdr-pi", "herdr-plugin"]) {
    const step = slow.byId[id];
    assert.equal(step?.status, "failed", id);
    assert.ok(step?.detail.includes(`${lookupShown("herdr")} did not finish`), `${id}: ${step?.detail}`);
    assert.deepEqual(step?.commands, [], `${id} ran nothing`);
  }
  assert.deepEqual(
    host.calls.slice(from).filter((call) => call.command === "herdr"),
    [],
    "no herdr command was run while it could not be looked up",
  );
  assert.equal(lookups(from, "herdr"), 1, "herdr was looked up once");

  // herdr's output is unrecognisable: also "unknown". When not named it is pending, with the command in the detail.
  machine.failNext((entry) => entry === lookupLine("herdr"), {
    code: 0,
    stdout: "\nagent-whisker:lookup\n/a/bin/herdr\n/b/bin/herdr\n",
  });
  const garbled = await installJson(host, []);
  assert.equal(garbled.byId["herdr-pi"]?.status, "pending");
  assert.ok(garbled.byId["herdr-pi"]?.detail.includes(`unrecognised output from ${lookupShown("herdr")}`));
  assert.equal(garbled.byId.frameworks?.status, "manual");

  // herdr-app times out: herdr-mod does nothing and herdr-app check is not run.
  machine.failNext((entry) => entry === lookupLine("herdr-app"), { code: null });
  from = host.calls.length;
  const app = await installJson(host, ["--apply", "herdr-mod"]);
  assert.equal(app.code, 1);
  assert.match(app.byId.frameworks?.detail ?? "", /could not tell whether herdr-app is installed/);
  assert.equal(app.byId["herdr-mod"]?.status, "failed");
  assert.ok(app.byId["herdr-mod"]?.detail.includes(`${lookupShown("herdr-app")} did not finish`));
  assert.deepEqual(app.byId["herdr-mod"]?.commands, []);
  assert.equal(machine.state.appChecks.length, 0, "herdr-app check was not run");
  assert.equal(existsSync(machine.modTarget), false);
  assert.equal(lookups(from, "herdr-app"), 1);

  // Neither can be determined: frameworks says so for both.
  machine.failNext((entry) => entry === lookupLine("herdr"), { code: null });
  machine.failNext((entry) => entry === lookupLine("herdr-app"), { code: null });
  const both = await installJson(host, []);
  assert.equal(both.byId.frameworks?.status, "manual");
  assert.match(both.byId.frameworks?.detail ?? "", /could not tell whether herdr, herdr-app is installed/);
  assert.deepEqual(machine.mutations, [], "only checks were run");

  // Each command is looked up only once in one --apply all.
  const fresh = fakeMachine(t);
  const freshHost = fresh.host();
  const all = await installJson(freshHost, ["--apply", "all"]);
  assert.equal(all.code, 0, all.result.stdout);
  for (const name of ["claude", "codex", "pi", "agy", "magpie", "herdr", "herdr-app"]) {
    const count = freshHost.calls.filter((call) => [call.command, ...call.args].join(" ") === lookupLine(name)).length;
    assert.equal(count, 1, `${name} was looked up ${count} times in one install`);
  }
  assertKnownCommandsOnly(machine);
  assertKnownCommandsOnly(fresh);
});

// Guards the app directory rule of herdr-mod in the supplementary specification: an absolute HERDR_APP_HOME is used
// as is; an empty or unset one means `<home>/.config/herdr-app`; a relative one is rejected (as with
// AGENT_WHISKER_HOME, it is not silently replaced by the default). The detail always names the directory used.
test("the herdr-mod step uses HERDR_APP_HOME when it is absolute and refuses it when it is relative", {
  skip: MADE_UP_MACOS,
}, async (t: TestContext) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t);
  const elsewhere = join(machine.root, "elsewhere", "herdr-app");
  mkdirSync(elsewhere, { recursive: true });
  const empty = treeState(machine.root);

  // Absolute path: installed there, the default directory untouched.
  const absolute = machine.host({ env: { HERDR_APP_HOME: elsewhere } });
  const applied = await installJson(absolute, ["--apply", "wrapper,herdr-mod"]);
  assert.equal(applied.code, 0, applied.result.stdout);
  assert.equal(applied.byId["herdr-mod"]?.status, "applied");
  assert.ok(applied.byId["herdr-mod"]?.detail.includes(elsewhere), applied.byId["herdr-mod"]?.detail);
  assert.match(applied.byId["herdr-mod"]?.detail ?? "", /HERDR_APP_HOME/);
  assert.deepEqual(folderFiles(join(elsewhere, "mods", "agent-whisker")), FAKE_MOD);
  assert.equal(existsSync(join(machine.appHome, "mods")), false, "the default folder was left alone");

  // Empty string: the default directory is used (nothing installed there yet).
  const blank = await installJson(machine.host({ env: { HERDR_APP_HOME: "" } }), []);
  assert.equal(blank.byId["herdr-mod"]?.status, "pending");
  assert.ok(blank.byId["herdr-mod"]?.detail.includes(machine.appHome), blank.byId["herdr-mod"]?.detail);
  // Unset: likewise.
  const unset = await installJson(machine.host(), []);
  assert.ok(unset.byId["herdr-mod"]?.detail.includes(machine.appHome));

  // Relative path: rejected, neither replaced by the default nor resolved against the working directory.
  const relativeHost = machine.host({ env: { HERDR_APP_HOME: "herdr-app" } });
  const looked = await installJson(relativeHost, []);
  assert.equal(looked.byId["herdr-mod"]?.status, "pending");
  assert.match(looked.byId["herdr-mod"]?.detail ?? "", /HERDR_APP_HOME is "herdr-app", a relative path/);
  const refused = await installJson(relativeHost, ["--apply", "herdr-mod"]);
  assert.equal(refused.code, 1);
  assert.equal(refused.byId["herdr-mod"]?.status, "failed");
  assert.deepEqual(refused.byId["herdr-mod"]?.commands, []);
  assert.equal(existsSync(join(machine.appHome, "mods")), false, "not installed into the default folder either");
  assert.equal(existsSync(join(relativeHost.cwd, "herdr-app")), false, "nor relative to the working directory");
  assert.equal(machine.state.appChecks.length, 1, "only the absolute folder was checked and installed");

  assertChangesWithin(empty, treeState(machine.root), ["home", "elsewhere"], "install");
  assertKnownCommandsOnly(machine);
});

// Guards the herdr-mod action that stages the first install and the reasoning behind it: on first install the files
// are staged **next to** the app directory (in its parent, as `.agent-whisker-mod-<random>`), and once all three files
// are written they are renamed in one step to `<app directory>/mods/agent-whisker`:
// - after every file system action the target, whenever it exists, holds all three files with bytes identical to the
//   source (the moment the app sees it, all three files are there);
// - the target appears through a single rename whose source is outside the app directory and shares its parent;
//   before the rename only mods/ was created inside the app directory;
// - a staging folder left by an earlier interrupted run is cleaned up, this run's is not left behind either, and not
//   a byte of the other mods in mods/ is touched;
// - a folder beside it whose name merely starts like a staging folder's, or that holds files the staging never holds,
//   is not install's and stays as it was.
test("a first install moves a complete folder into place", { skip: MADE_UP_MACOS }, async (t: TestContext) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t);
  const host = machine.host();
  assert.equal((await installJson(host, ["--apply", "wrapper"])).code, 0);
  const beside = dirname(machine.appHome);
  fileAt(join(beside, ".agent-whisker-mod-0123456789abcdef", "main.js"), "left by an interrupted install\n");
  fileAt(join(beside, ".agent-whisker-mod-old", "main.js"), "a copy a person moved away\n");
  fileAt(join(beside, ".agent-whisker-mod-fedcba9876543210", "notes.md"), "a person's notes\n");
  const people = [".agent-whisker-mod-fedcba9876543210", ".agent-whisker-mod-old"];
  const peopleBefore = people.map((name) => treeState(join(beside, name)));
  const target = machine.modTarget;

  const snapshots: { operation: ModOperation; target: Record<string, string> | null }[] = [];
  recordModOperations(host, (operation) => snapshots.push({ operation, target: folderFiles(target) }));
  const applied = await installJson(host, ["--apply", "herdr-mod"]);
  assert.equal(applied.code, 0, applied.result.stdout);
  assert.equal(applied.byId["herdr-mod"]?.status, "applied");

  for (const { operation, target: seen } of snapshots) {
    if (seen !== null)
      assert.deepEqual(seen, FAKE_MOD, `after ${operation.op} ${operation.path} the target is complete`);
  }
  const appear = snapshots.findIndex((entry) => entry.target !== null);
  assert.ok(appear >= 0, "the target appeared");
  const move = snapshots[appear]?.operation;
  assert.equal(move?.op, "rename");
  assert.equal(move?.path, target);
  assert.equal(dirname(move?.from ?? ""), beside, "the folder was made beside the app's folder");
  assert.match(basename(move?.from ?? ""), /^\.agent-whisker-mod-[0-9a-f]+$/);
  assert.ok(!inside(move?.from, machine.appHome), "the folder was made outside the app's folder");
  for (const { operation } of snapshots.slice(0, appear)) {
    if (inside(operation.path, machine.appHome)) {
      assert.deepEqual(
        [operation.op, operation.path],
        ["mkdir", join(machine.appHome, "mods")],
        "only mods/ is made first",
      );
    }
  }
  assert.deepEqual(
    readdirSync(beside)
      .filter((name) => name.startsWith(".agent-whisker-mod-"))
      .sort(),
    people,
    "no folder of install's is left beside the app's folder, and the person's stay",
  );
  assert.deepEqual(
    people.map((name) => treeState(join(beside, name))),
    peopleBefore,
    "the person's folders are as they were",
  );
  assert.deepEqual(folderFiles(target), FAKE_MOD);

  // mods/ already exists with another mod inside: the other mod is untouched.
  const other = fakeMachine(t);
  const otherHost = other.host();
  assert.equal((await installJson(otherHost, ["--apply", "wrapper"])).code, 0);
  const neighbour = join(other.appHome, "mods", "clock");
  fileAt(join(neighbour, "main.js"), "// someone's clock\n");
  const neighbourBefore = treeState(neighbour);
  assert.equal((await installJson(otherHost, ["--apply", "herdr-mod"])).byId["herdr-mod"]?.status, "applied");
  assert.deepEqual(treeState(neighbour), neighbourBefore);
  assert.deepEqual(folderFiles(other.modTarget), FAKE_MOD);
  assertKnownCommandsOnly(machine);
  assertKnownCommandsOnly(other);
});

// Guards the completion criterion and herdr-mod action that run herdr-app check in a temporary folder under TMPDIR
// and install only after it passes:
// - not named: pending, empty commands, the detail says what will be done and which directory is used; herdr-app
//   check is not run.
// - named: herdr-app check checks exactly the source directory's three files (already written to a folder under
//   TMPDIR when checked), and that folder is deleted afterwards; every action in the app directory comes after
//   herdr-app check; commands records the command actually run; the three installed files match the source, and the
//   gpui-kit.d.ts and jsconfig.json herdr-app check writes are not carried over.
// - herdr-app check fails: failed, the detail carries its output, and nothing appears in the app directory.
test("the mod is installed only after herdr-app accepts it", { skip: MADE_UP_MACOS }, async (t: TestContext) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t);
  const host = machine.host();
  assert.equal((await installJson(host, ["--apply", "wrapper"])).code, 0);

  const looked = await installJson(host, []);
  const pending = looked.byId["herdr-mod"];
  assert.equal(pending?.status, "pending");
  assert.deepEqual(pending?.commands, []);
  for (const part of [
    machine.modTarget,
    machine.appHome,
    "herdr-app check",
    "agent-whisker install --apply herdr-mod",
  ]) {
    assert.ok(pending?.detail.includes(part), `the pending detail names ${part}: ${pending?.detail}`);
  }
  assert.deepEqual(machine.mutations, []);
  assert.equal(machine.state.appChecks.length, 0);

  const seen: { operation: ModOperation; checks: number }[] = [];
  recordModOperations(host, (operation) => seen.push({ operation, checks: machine.state.appChecks.length }));
  const applied = await installJson(host, ["--apply", "herdr-mod"]);
  assert.equal(applied.code, 0, applied.result.stdout);
  assert.equal(applied.byId["herdr-mod"]?.status, "applied");
  assert.equal(machine.state.appChecks.length, 1);
  const check = machine.state.appChecks[0];
  assert.ok(check !== undefined);
  assert.equal(dirname(check.dir), machine.tmp, "the check folder is in TMPDIR");
  assert.equal(statSync(machine.tmp).isDirectory(), true);
  assert.deepEqual(check.files, FAKE_MOD, "herdr-app checked the three files of the source, byte for byte");
  assert.deepEqual(applied.byId["herdr-mod"]?.commands, [["herdr-app", "check", check.dir]]);
  assert.deepEqual(machine.mutations, [`herdr-app check ${check.dir}`]);
  assert.equal(existsSync(check.dir), false, "the check folder was removed");
  assert.deepEqual(readdirSync(machine.tmp), []);
  const inApp = seen.filter(
    ({ operation }) => inside(operation.path, machine.appHome) || inside(operation.from, machine.appHome),
  );
  assert.ok(inApp.length > 0);
  for (const { operation, checks } of inApp) {
    assert.equal(checks, 1, `${operation.op} ${operation.path} came after herdr-app check`);
  }
  assert.deepEqual(folderFiles(machine.modTarget), FAKE_MOD, "the files herdr-app check wrote did not come along");
  assert.match(applied.byId["herdr-mod"]?.detail ?? "", /is current/);

  // Fails: nothing is installed.
  const other = fakeMachine(t);
  const otherHost = other.host();
  assert.equal((await installJson(otherHost, ["--apply", "wrapper"])).code, 0);
  breakSource(other);
  const before = treeState(other.homeDir);
  const refused = await installJson(otherHost, ["--apply", "herdr-mod"]);
  assert.equal(refused.code, 1);
  assert.equal(refused.byId["herdr-mod"]?.status, "failed");
  const detail = refused.byId["herdr-mod"]?.detail ?? "";
  assert.match(detail, /the fake herdr-app rejects this mod/);
  assert.match(detail, /check failed: /);
  assert.deepEqual(refused.byId["herdr-mod"]?.commands, [["herdr-app", "check", other.state.appChecks[0]?.dir ?? ""]]);
  assert.equal(existsSync(other.modTarget), false);
  assert.deepEqual(treeState(other.homeDir), before, "nothing was written into the home directory");
  assert.deepEqual(readdirSync(other.tmp), []);
  assertKnownCommandsOnly(machine);
  assertKnownCommandsOnly(other);
});

// Guards the herdr-mod actions for check failures: when herdr-app check fails (non-zero exit), times out or cannot
// start, the step is failed: not a byte of the app directory (the whole temporary home) changes, the temporary folder
// the step created is deleted, and commands records the command that ran; the detail carries the first 200
// characters of output (the full command and the reason on timeout or failure to start).
test("a failed, slow or missing herdr-app check leaves the app's folder untouched and its own folder removed", {
  skip: MADE_UP_MACOS,
}, async (t: TestContext) => {
  guardRealEnvironment(t);
  const isCheck = (entry: string) => APP_CHECK_LINE.test(entry);
  const long = "y".repeat(300);
  const cases: { what: string; setup(machine: FakeMachine): void; said: (detail: string) => void }[] = [
    {
      what: "a failed check",
      setup: breakSource,
      said: (detail) => {
        assert.match(detail, /herdr-app check did not accept the mod \(exit 1\)/);
        assert.match(detail, /error: main\.js:3: render\(\) threw/);
      },
    },
    {
      what: "a long failure",
      setup: (machine) => machine.failNext(isCheck, { code: 1, stdout: long }),
      said: (detail) => {
        assert.ok(detail.includes("y".repeat(200)), detail);
        assert.ok(!detail.includes("y".repeat(201)), "the output is cut at 200 characters");
      },
    },
    {
      what: "a slow check",
      setup: (machine) => machine.failNext(isCheck, { code: null }),
      said: (detail) => assert.match(detail, /herdr-app check \S+ did not finish within 60 s/),
    },
    {
      what: "a herdr-app that cannot start",
      setup: (machine) => machine.failNext(isCheck, { code: 127 }),
      said: (detail) => assert.match(detail, /herdr-app check \S+ could not start/),
    },
  ];
  for (const { what, setup, said } of cases) {
    const machine = fakeMachine(t);
    const host = machine.host();
    assert.equal((await installJson(host, ["--apply", "wrapper"])).code, 0);
    const before = treeState(machine.homeDir);
    setup(machine);
    const run = await installJson(host, ["--apply", "herdr-mod"]);
    assert.equal(run.code, 1, what);
    assert.equal(run.byId["herdr-mod"]?.status, "failed", what);
    said(run.byId["herdr-mod"]?.detail ?? "");
    const checked = machine.state.appChecks[0]?.dir ?? "";
    assert.equal(dirname(checked), machine.tmp, what);
    assert.deepEqual(run.byId["herdr-mod"]?.commands, [["herdr-app", "check", checked]], what);
    assert.deepEqual(treeState(machine.homeDir), before, `${what}: the home directory is untouched`);
    assert.equal(existsSync(machine.modTarget), false, what);
    assert.deepEqual(readdirSync(machine.tmp), [], `${what}: the check folder was removed`);
    assertKnownCommandsOnly(machine);
  }
});

// Guards the completion criterion and the herdr-mod target and update rules, and the reasoning behind them:
// - running again after install: ok, no action, no herdr-app check, no file changed; the two extra files herdr-app
//   writes into the mod folder are ignored.
// - one file changed or missing (the process died mid-update, or someone edited it): the check finds it by
//   comparing bytes and pending's detail names it; once named, herdr-app check runs first in a temporary folder,
//   then each file is written to its temporary file in the target (`.<name>.agent-whisker-<12 hex>.tmp`) and renamed
//   into place, in the order status.js, mod.json and **main.js last**; such files left from an earlier run are cleaned
//   up, as are the `.agent-whisker-tmp-<random>` files versions before the shared writer left, and the two extra files
//   are kept.
// - --remove deletes the three files and both kinds of temporary file, and keeps the folder for the two extra files.
test("a second install leaves the mod alone, and a changed file is put back with main.js last", {
  skip: MADE_UP_MACOS,
}, async (t: TestContext) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t);
  const host = machine.host();
  const target = machine.modTarget;
  assert.equal((await installJson(host, ["--apply", "wrapper,herdr-mod"])).byId["herdr-mod"]?.status, "applied");
  const extra = { "gpui-kit.d.ts": "// written by the app\n", "jsconfig.json": "{}\n" };
  for (const [name, text] of Object.entries(extra)) fileAt(join(target, name), text);

  const operations = recordModOperations(host);
  const installed = treeState(machine.root);
  const mutationsBefore = [...machine.mutations];
  const second = await installJson(host, ["--apply", "herdr-mod"]);
  assert.equal(second.byId["herdr-mod"]?.status, "ok");
  assert.deepEqual(second.byId["herdr-mod"]?.commands, []);
  assert.deepEqual(machine.mutations, mutationsBefore, "no herdr-app check the second time");
  assert.deepEqual(treeState(machine.root), installed, "no file changed");
  assert.equal(operations.length, 0, "no file operation the second time");

  writeFileSync(join(target, "status.js"), "// edited by hand\n");
  const leftovers = [".status.js.agent-whisker-0123456789ab.tmp", ".agent-whisker-tmp-0123456789abcdef"];
  for (const name of leftovers) fileAt(join(target, name), "left by an interrupted install\n");
  const looked = await installJson(host, []);
  assert.equal(looked.byId["herdr-mod"]?.status, "pending");
  assert.match(looked.byId["herdr-mod"]?.detail ?? "", /differs from this checkout \(status\.js\)/);
  assert.deepEqual(looked.byId["herdr-mod"]?.commands, []);

  const updated = await installJson(host, ["--apply", "herdr-mod"]);
  assert.equal(updated.code, 0, updated.result.stdout);
  assert.equal(updated.byId["herdr-mod"]?.status, "applied");
  assert.deepEqual(updated.byId["herdr-mod"]?.commands, [
    ["herdr-app", "check", machine.state.appChecks[1]?.dir ?? ""],
  ]);
  const renames = operations.filter((operation) => operation.op === "rename");
  assert.deepEqual(
    renames.map((operation) => basename(operation.path)),
    ["status.js", "mod.json", "main.js"],
    "the files are put back one by one, main.js last",
  );
  for (const operation of renames) {
    assert.equal(dirname(operation.path), target);
    assert.equal(dirname(operation.from ?? ""), target, "each file is written next to its place first");
    const temp = new RegExp(
      `^\\.${basename(operation.path).replaceAll(".", "\\.")}\\.agent-whisker-[0-9a-f]{12}\\.tmp$`,
    );
    assert.match(basename(operation.from ?? ""), temp);
  }
  assert.deepEqual(folderFiles(target), { ...FAKE_MOD, ...extra }, "the leftover is gone, the app's two files stay");

  // One file missing: restored the same way, main.js still last.
  operations.length = 0;
  rmSync(join(target, "mod.json"));
  assert.equal((await installJson(host, [])).byId["herdr-mod"]?.status, "pending");
  assert.equal((await installJson(host, ["--apply", "herdr-mod"])).byId["herdr-mod"]?.status, "applied");
  assert.equal(operations.filter((operation) => operation.op === "rename").at(-1)?.path, join(target, "main.js"));
  assert.deepEqual(folderFiles(target), { ...FAKE_MOD, ...extra });
  assert.equal((await installJson(host, ["--apply", "herdr-mod"])).byId["herdr-mod"]?.status, "ok");

  // Removed: the temporary files are install's own too, so only the app's two files are what keeps the folder.
  for (const name of leftovers) fileAt(join(target, name), "left by an interrupted install\n");
  const removed = await installJson(host, ["--remove", "herdr-mod"]);
  assert.deepEqual(
    [removed.byId["herdr-mod"]?.status, removed.byId["herdr-mod"]?.detail],
    [
      "applied",
      `deleted main.js, mod.json, status.js from ${target}, keeping the folder, which also holds gpui-kit.d.ts, jsconfig.json, which install did not write`,
    ],
  );
  assert.deepEqual(folderFiles(target), extra);
  assertKnownCommandsOnly(machine);
});

// Guards the supplementary specification's target rules: `mods/agent-whisker` exists but is not a folder, is a symlink
// (even one pointing at a complete mod), has no main.js, or main.js's first line is not
// `// agent-whisker mod for the Herdr app`, so it was not written by this step: the check fails and refuses, with the
// path in the detail and a request to move it away; when named it is failed too, nothing runs (empty commands, no
// herdr-app check) and not a byte changes.
test("a folder at mods/agent-whisker that install did not write is left alone", {
  skip: MADE_UP_MACOS,
}, async (t: TestContext) => {
  guardRealEnvironment(t);
  const cases: { what: string; setup(machine: FakeMachine): void }[] = [
    { what: "a file", setup: (machine) => fileAt(machine.modTarget, "not a folder\n") },
    {
      what: "a symbolic link to a complete mod",
      setup: (machine) => {
        const real = join(machine.root, "real-mod");
        for (const name of MOD_FILES) fileAt(join(real, name), FAKE_MOD[name]);
        mkdirSync(dirname(machine.modTarget), { recursive: true });
        symlinkSync(real, machine.modTarget);
      },
    },
    { what: "a folder without main.js", setup: (machine) => fileAt(join(machine.modTarget, "mod.json"), "{}\n") },
    {
      what: "a main.js with another first line",
      setup: (machine) => fileAt(join(machine.modTarget, "main.js"), `// someone else's mod\n${MOD_MARKER}\n`),
    },
  ];
  for (const { what, setup } of cases) {
    const machine = fakeMachine(t);
    const host = machine.host();
    assert.equal((await installJson(host, ["--apply", "wrapper"])).code, 0);
    setup(machine);
    const before = treeState(machine.root);
    const looked = await installJson(host, []);
    assert.equal(looked.byId["herdr-mod"]?.status, "pending", what);
    const detail = looked.byId["herdr-mod"]?.detail ?? "";
    assert.ok(detail.includes(machine.modTarget), `${what}: ${detail}`);
    assert.match(detail, /was not written by install/, what);
    assert.match(detail, /move it away/, what);
    const named = await installJson(host, ["--apply", "herdr-mod"]);
    assert.equal(named.code, 1, what);
    assert.equal(named.byId["herdr-mod"]?.status, "failed", what);
    assert.deepEqual(named.byId["herdr-mod"]?.commands, [], what);
    assert.equal(machine.state.appChecks.length, 0, `${what}: herdr-app check was not run`);
    assert.deepEqual(treeState(machine.root), before, `${what}: nothing was touched`);
    assertKnownCommandsOnly(machine);
  }
});

// Guards the first herdr-mod rule and its first action:
// - no app: the check passes as ok, the detail is verbatim `the Herdr app is not installed; nothing to do`, and even
//   when named nothing is done and herdr-app is not run.
// - the app is present but its directory does not exist yet or is not a folder: refused at check time, asking the
//   user to open the Herdr app once first (it creates the directory itself); when not named this goes in pending's
//   detail, when named it is failed; install neither creates the directory nor stages files next to it.
test("the herdr-mod step has nothing to do without the Herdr app, and refuses before the app has made its home", {
  skip: MADE_UP_MACOS,
}, async (t: TestContext) => {
  guardRealEnvironment(t);
  const none = fakeMachine(t, { frameworks: { "herdr-app": false, hc: false } });
  const noneHost = none.host();
  const noneEmpty = treeState(none.root);
  const nothing = await installJson(noneHost, ["--apply", "wrapper,herdr-mod"]);
  assert.equal(nothing.code, 0, nothing.result.stdout);
  assert.equal(nothing.byId["herdr-mod"]?.status, "ok");
  assert.equal(nothing.byId["herdr-mod"]?.detail, APP_ABSENT);
  assert.deepEqual(nothing.byId["herdr-mod"]?.commands, []);
  assert.deepEqual(
    noneHost.calls.filter((call) => call.command === "herdr-app"),
    [],
    "no herdr-app command was run",
  );
  assert.equal(existsSync(join(none.appHome, "mods")), false);
  assertChangesWithin(noneEmpty, treeState(none.root), ["home"], "install");

  const unopened = fakeMachine(t, { appHome: false });
  const host = unopened.host();
  assert.equal((await installJson(host, ["--apply", "wrapper"])).code, 0);
  const before = treeState(unopened.root);
  const looked = await installJson(host, []);
  assert.equal(looked.byId["herdr-mod"]?.status, "pending");
  const said = looked.byId["herdr-mod"]?.detail ?? "";
  assert.ok(said.includes(unopened.appHome), said);
  assert.match(said, /open the Herdr app once/);
  const named = await installJson(host, ["--apply", "herdr-mod"]);
  assert.equal(named.code, 1);
  assert.equal(named.byId["herdr-mod"]?.status, "failed");
  assert.match(named.byId["herdr-mod"]?.detail ?? "", /open the Herdr app once/);
  assert.deepEqual(named.byId["herdr-mod"]?.commands, []);
  assert.equal(existsSync(unopened.appHome), false, "install did not make the app's folder");
  assert.equal(unopened.state.appChecks.length, 0);
  assert.deepEqual(treeState(unopened.root), before);

  // The app directory is a file: also refused.
  fileAt(unopened.appHome, "not a folder\n");
  const file = await installJson(host, ["--apply", "herdr-mod"]);
  assert.equal(file.byId["herdr-mod"]?.status, "failed");
  assert.match(file.byId["herdr-mod"]?.detail ?? "", /is not a folder.*open the Herdr app once/);
  assert.equal(unopened.state.appChecks.length, 0);
  assertKnownCommandsOnly(none);
  assertKnownCommandsOnly(unopened);
});

// A plist at the service's label that install did not write is refused by the service step before anything is booted
// out, and doctor's service row says the same in the same words.
test("the service step refuses a plist install did not write, and doctor's row says the same", {
  skip: MADE_UP_MACOS,
}, async (t) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t, onlyPrograms());
  const host = machine.host();
  assert.equal((await installJson(host, ["--apply", "wrapper,init"])).code, 0);
  const plist = plistOf(machine.homeDir);
  fileAt(plist, "<plist><dict><key>Label</key><string>dev.agent-whisker.service</string></dict></plist>\n");
  machine.state.loaded = true;
  const before = treeState(dirname(plist));
  const sentence = `${plist} was not written by install, so install does not write over it, and any service launchd runs from it is left as it is; move it away, then run agent-whisker install --apply service`;
  const dry = await installJson(host, ["--dry-run"]);
  assert.equal(dry.byId.service?.status, "pending");
  assert.equal(dry.byId.service?.detail, sentence);
  const run = await installJson(host, ["--apply", "service"]);
  assert.equal(run.byId.service?.status, "failed");
  assert.equal(run.byId.service?.detail, sentence);
  assert.deepEqual(run.byId.service?.commands, []);
  assert.ok(!machine.mutations.some((line) => line.includes("launchctl")), machine.mutations.join("\n"));
  assert.deepEqual(treeState(dirname(plist)), before, "the plist is left as it was");
  const doctor = JSON.parse((await machineCli(host, ["doctor", "--json"])).stdout) as {
    checks: { id: string; status: string; detail: string }[];
  };
  const row = doctor.checks.find((check) => check.id === "service");
  assert.equal(row?.status, "warn");
  assert.ok(row?.detail.startsWith(`${sentence}; `), row?.detail);
  assertKnownCommandsOnly(machine);
});
