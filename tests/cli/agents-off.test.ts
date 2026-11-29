// Tests for a program left out by AGENT_WHISKER_AGENTS on the CLI's session side: sessions
// sync, status, search, read and wait, and the Claude Code hook, run as the real CLI in a child process against a
// made-up home and store; and the value in force when the environment has none: the launcher's own line.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { fileAt } from "./cli-helpers.ts";
import {
  claudeInput,
  claudeSession,
  codexSession,
  contextLines,
  hook,
  MAIN,
  type World,
  world,
} from "./hook-helpers.ts";

const CWD = "/made/up/orchard";

/** Runs the CLI with args against the world's store; env adds to (or, undefined, removes from) the base environment. */
function run(w: World, args: readonly string[], env: Record<string, string | undefined> = {}) {
  const base: Record<string, string | undefined> = {
    // On Windows the home directory comes from USERPROFILE, not HOME.
    HOME: w.homeDir,
    USERPROFILE: w.homeDir,
    AGENT_WHISKER_HOME: w.store,
    AGENT_WHISKER_RERANK: "off",
    TZ: "UTC",
    PATH: "/usr/bin:/bin",
  };
  const merged = Object.fromEntries(Object.entries({ ...base, ...env }).filter(([, value]) => value !== undefined));
  const r = spawnSync(process.execPath, [MAIN, ...args], {
    encoding: "utf8",
    timeout: 30_000,
    killSignal: "SIGKILL",
    env: merged as NodeJS.ProcessEnv,
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

/** A world with one Claude Code and one Codex session recorded in CWD, both naming a lantern. */
function orchard(t: TestContext): World {
  const w = world(t);
  claudeSession(w, {
    native: "c1",
    cwd: CWD,
    title: "the lantern by the gate",
    entries: 2,
    start: "2026-03-01T10:00:00.000Z",
  });
  codexSession(w, {
    native: "x1",
    cwd: CWD,
    title: "a lantern for the shed",
    entries: 2,
    start: "2026-03-02T10:00:00.000Z",
  });
  return w;
}

/**
 * A launcher as install writes it, carrying AGENT_WHISKER_AGENTS=value in its own line. On Windows the launcher is the
 * settings file, whose own line sets the variable unless the environment has it and whose foreign form assigns it.
 */
function launcher(w: World, line: string): void {
  if (process.platform === "win32") {
    const value =
      /AGENT_WHISKER_AGENTS='([^']*)'/.exec(line)?.[1] ?? /AGENT_WHISKER_AGENTS=(\w+)/.exec(line)?.[1] ?? "";
    const setting = line.startsWith("if [") ? "??=" : "=";
    fileAt(
      join(w.homeDir, ".local", "bin", "agent-whisker.mjs"),
      `process.env.AGENT_WHISKER_AGENTS ${setting} ${JSON.stringify(value)};\nconst node = "/made/up/node";\nconst entry = ${JSON.stringify(MAIN)};\n`,
    );
    return;
  }
  fileAt(
    join(w.homeDir, ".local", "bin", "agent-whisker"),
    `#!/bin/sh\n${line}\nexec "/made/up/node" "${MAIN}" "$@"\n`,
  );
}

const OURS = (value: string) =>
  `if [ "\${AGENT_WHISKER_AGENTS+set}" != set ]; then AGENT_WHISKER_AGENTS='${value}'; fi; export AGENT_WHISKER_AGENTS`;

test("with codex off, sessions sync, status, search, read and wait leave Codex alone", (t) => {
  const w = orchard(t);
  const all = run(w, ["sessions", "sync"]);
  assert.equal(all.status, 0, all.stderr);
  const listed = JSON.parse(run(w, ["sessions", "search", "--json"]).stdout) as {
    sessions: { session: string; harness: string }[];
  };
  const codexId = listed.sessions.find((s) => s.harness === "codex")?.session ?? "";
  assert.notEqual(codexId, "");

  const off = { AGENT_WHISKER_AGENTS: "claude" };
  const synced = run(w, ["sessions", "sync"], off);
  assert.equal(synced.status, 0, synced.stderr);
  assert.match(synced.stdout, /^codex: off, not read$/m);
  const status = run(w, ["sessions", "status"], off);
  assert.match(
    status.stdout,
    /^codex {3}off \(AGENT_WHISKER_AGENTS\): 1 session kept, 2026-03-02 to 2026-03-02, not shown$/m,
  );
  const found = run(w, ["sessions", "search", "lantern"], off);
  assert.ok(found.stdout.includes("the lantern by the gate") && !found.stdout.includes("for the shed"), found.stdout);
  const named = run(w, ["sessions", "search", "--harness", "codex", "lantern"], off);
  assert.match(
    named.stdout,
    /^note: Codex is off for agent-whisker on this machine \(AGENT_WHISKER_AGENTS\), so its sessions are not searched$/m,
  );
  const read = run(w, ["sessions", "read", codexId], off);
  assert.equal(read.status, 1);
  assert.match(
    read.stderr,
    /it is a Codex session, and Codex is off for agent-whisker on this machine \(AGENT_WHISKER_AGENTS\)/,
  );
  const waited = run(w, ["sessions", "wait", "--new", "--harness", "codex", "--timeout", "1"], off);
  assert.equal(waited.status, 2);
  assert.match(
    waited.stderr,
    /--harness codex: Codex is off for agent-whisker on this machine \(AGENT_WHISKER_AGENTS\)/,
  );
  const waitRead = run(w, ["sessions", "wait", codexId, "--timeout", "1"], off);
  assert.equal(waitRead.status, 1);
  assert.match(waitRead.stderr, /Codex is off for agent-whisker/);
});

test("the Claude Code hook leaves out programs that are off, and says nothing when Claude Code itself is off", (t) => {
  const w = orchard(t);
  claudeSession(w, {
    native: "c2",
    cwd: CWD,
    title: "pruning the pear tree",
    entries: 2,
    start: "2026-03-03T10:00:00.000Z",
  });
  run(w, ["sessions", "sync"]);
  const input = claudeInput("SessionStart", "c9", CWD);
  const every = contextLines(hook(w, input));
  assert.match(every.join("\n"), /3 earlier main sessions/, every.join("\n"));
  launcher(w, OURS("claude"));
  const claudeOnly = contextLines(hook(w, input));
  assert.match(claudeOnly.join("\n"), /2 earlier main sessions/, claudeOnly.join("\n"));
  launcher(w, OURS("codex"));
  const off = hook(w, input);
  assert.equal(off.status, 0);
  assert.equal(off.stdout, "", "with Claude Code off the hook prints nothing");
});

test("without the variable, the CLI takes the list from the launcher's own line; a blank value, or one of only separators, does too, and only all clears it", (t) => {
  const w = orchard(t);
  launcher(w, OURS("claude"));
  for (const env of [
    {},
    { AGENT_WHISKER_AGENTS: "" },
    { AGENT_WHISKER_AGENTS: "  " },
    { AGENT_WHISKER_AGENTS: "," },
    { AGENT_WHISKER_AGENTS: " , , " },
  ]) {
    const synced = run(w, ["sessions", "sync"], env);
    assert.equal(synced.status, 0, synced.stderr);
    assert.match(synced.stdout, /^codex: off, not read$/m, JSON.stringify(env));
  }
  const every = run(w, ["sessions", "sync"], { AGENT_WHISKER_AGENTS: "all" });
  assert.doesNotMatch(every.stdout, /off, not read/);
  launcher(w, "AGENT_WHISKER_AGENTS=claude; export AGENT_WHISKER_AGENTS");
  const foreign = run(w, ["sessions", "sync"]);
  assert.equal(foreign.status, 1);
  assert.match(
    foreign.stderr,
    /names AGENT_WHISKER_AGENTS in a line install did not write, so the list it carries cannot be read: sessions are neither collected nor shown until it is fixed/,
  );
});

test("a wrong AGENT_WHISKER_AGENTS refuses the session commands and leaves the others working", (t) => {
  const w = orchard(t);
  const wrong = { AGENT_WHISKER_AGENTS: "claud" };
  const synced = run(w, ["sessions", "sync"], wrong);
  assert.equal(synced.status, 1);
  assert.match(
    synced.stderr,
    /AGENT_WHISKER_AGENTS names 'claud', which is no agent program \(claude, codex, pi, antigravity or dsh\)/,
  );
  assert.equal(run(w, ["status"], wrong).status, 0);
});
