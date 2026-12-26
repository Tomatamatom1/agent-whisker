// Helpers shared by the tests of `agent-whisker hook` (hook-start.test.ts) and `agent-whisker sessions wait`
// (sessions-wait.test.ts); not a test file itself.
// world() makes a temporary home with made-up Claude Code and Codex session files and an initialised data directory;
// claudeSession, codexSession and grow write and extend those files; sync collects them into the store the way the
// background service does; hook runs this checkout's CLI as a child process with a host's JSON on stdin, as a hook
// runs it. Nothing reads the real environment: HOME, AGENT_WHISKER_HOME and the session roots all lie in the temporary
// directory, the child's environment holds only what is set here, and TZ is UTC so dates are fixed.
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";
import { initStore, openStore, sessionRoots } from "../../packages/core/src/index.ts";
import { dirAt, tempRoot } from "./cli-helpers.ts";

export const MAIN = join(import.meta.dirname, "..", "..", "packages", "cli", "src", "main.ts");

/** A made-up machine: its home directory, its data directory (initialised unless asked otherwise) and a work tree. */
export type World = { root: string; homeDir: string; store: string; work: string };

export function world(t: TestContext, { init = true }: { init?: boolean } = {}): World {
  const root = tempRoot(t);
  const homeDir = dirAt(root, "home");
  const store = join(root, "store");
  if (init) initStore({ home: store, deviceId: "hook-test" });
  return { root, homeDir, store, work: dirAt(root, "work") };
}

/** One made-up session file: where it is and the line writer that extends it. */
export type SessionFile = { path: string; line: (i: number, time: string) => string };

/** Entry times: a minute apart from `start`, one per entry. */
function times(start: string, n: number): string[] {
  return Array.from({ length: n }, (_, i) => new Date(Date.parse(start) + i * 60_000).toISOString());
}

/**
 * A Claude Code session of `entries` entries (user first, then assistant and user in turn) recorded in cwd, starting
 * at `start`; with `agent`, a subagent of the session `native` under its subagents/ directory.
 */
export function claudeSession(
  w: World,
  o: { native: string; cwd: string; title: string; entries: number; start: string; agent?: string },
): SessionFile {
  const project = join(w.homeDir, ".claude", "projects", o.cwd.replace(/[^A-Za-z0-9]/g, "-"));
  const path =
    o.agent === undefined
      ? join(project, `${o.native}.jsonl`)
      : join(project, o.native, "subagents", `agent-${o.agent}.jsonl`);
  const line = (i: number, time: string): string => {
    const user = i % 2 === 0;
    const text = i === 0 ? o.title : `${user ? "Then" : "Noted"}: step ${i} of ${o.title}`;
    return JSON.stringify({
      type: user ? "user" : "assistant",
      sessionId: o.native,
      ...(o.agent === undefined ? {} : { agentId: o.agent }),
      timestamp: time,
      cwd: o.cwd,
      isSidechain: o.agent !== undefined,
      uuid: `${o.native}-${i}`,
      parentUuid: null,
      version: "2.1.328",
      message: user ? { role: "user", content: text } : { role: "assistant", content: [{ type: "text", text }] },
    });
  };
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    times(o.start, o.entries)
      .map((time, i) => `${line(i, time)}\n`)
      .join(""),
  );
  return { path, line };
}

/** A Codex session of `entries` entries (user first, then assistant and user in turn) recorded in cwd. */
export function codexSession(
  w: World,
  o: { native: string; cwd: string; title: string; entries: number; start: string },
): SessionFile {
  const day = o.start.slice(0, 10).split("-");
  const stamp = o.start.slice(0, 19).replace(/:/g, "-");
  const path = join(w.homeDir, ".codex", "sessions", ...day, `rollout-${stamp}-${o.native}.jsonl`);
  const meta = JSON.stringify({
    timestamp: o.start,
    type: "session_meta",
    payload: { id: o.native, timestamp: o.start, cwd: o.cwd, originator: "codex_cli_rs", cli_version: "0.170.0" },
  });
  const line = (i: number, time: string): string => {
    const user = i % 2 === 0;
    const text = i === 0 ? o.title : `${user ? "Then" : "Noted"}: step ${i} of ${o.title}`;
    return JSON.stringify({
      timestamp: time,
      type: "response_item",
      payload: {
        type: "message",
        role: user ? "user" : "assistant",
        content: [{ type: user ? "input_text" : "output_text", text }],
      },
    });
  };
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    `${meta}\n${times(o.start, o.entries)
      .map((time, i) => `${line(i, time)}\n`)
      .join("")}`,
  );
  return { path, line };
}

/** Appends n entries to a session file whose first `had` entries exist, the new ones a minute apart from `start`. */
export function grow(file: SessionFile, had: number, n: number, start: string): void {
  appendFileSync(
    file.path,
    times(start, n)
      .map((time, i) => `${file.line(had + i, time)}\n`)
      .join(""),
  );
}

/** The agent-whisker id of each listed session, by title: what session_read takes. */
export function idsByTitle(w: World): Record<string, string> {
  const store = openStore({ home: w.store, check: false, yieldCheck: false });
  try {
    const found = store.searchSessions({ limit: 1000 });
    return found.mode === "sessions" ? Object.fromEntries(found.sessions.map((s) => [s.title, s.session])) : {};
  } finally {
    store.close();
  }
}

/** Collects the world's session files into its store and catches the session index up, as a service round does. */
export function sync(w: World): void {
  const store = openStore({ home: w.store, check: false, yieldCheck: false });
  try {
    store.syncSessions(sessionRoots({}, w.homeDir));
  } finally {
    store.close();
  }
}

/** What one hook run gave: its exit status, standard output and standard error. */
export type HookRun = { status: number | null; stdout: string; stderr: string };

/**
 * Runs `agent-whisker hook <host>` with stdin, as the host's hook does, against the world's store; extra adds variables
 * to the child's environment (AGENT_WHISKER_AGENTS, for one).
 */
export function hook(
  w: World,
  stdin: string,
  {
    host = "claude",
    home = w.store,
    extra = {},
  }: { host?: string; home?: string; extra?: Record<string, string> } = {},
): HookRun {
  const env = {
    // On Windows the home directory comes from USERPROFILE, not HOME.
    HOME: w.homeDir,
    USERPROFILE: w.homeDir,
    AGENT_WHISKER_HOME: home,
    AGENT_WHISKER_RERANK: "off",
    TZ: "UTC",
    PATH: "/usr/bin:/bin",
    ...extra,
  };
  const r = spawnSync(process.execPath, [MAIN, "hook", host], {
    input: stdin,
    encoding: "utf8",
    timeout: 30_000,
    killSignal: "SIGKILL",
    env,
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

/** The JSON Claude Code gives a SessionStart or UserPromptSubmit hook, for a session id and working directory. */
export function claudeInput(event: "SessionStart" | "UserPromptSubmit", sessionId: string, cwd: string): string {
  return JSON.stringify({
    session_id: sessionId,
    transcript_path: `/made/up/${sessionId}.jsonl`,
    cwd,
    hook_event_name: event,
    ...(event === "SessionStart" ? { source: "startup", model: "claude-made-up" } : { prompt: "Carry on." }),
    ...(event === "UserPromptSubmit" ? { permission_mode: "default" } : {}),
  });
}

/** The additionalContext of a Claude Code hook's answer split into lines; an empty answer gives no lines. */
export function contextLines(run: HookRun): string[] {
  if (run.stdout === "") return [];
  const out = JSON.parse(run.stdout) as { hookSpecificOutput: { additionalContext: string } };
  return out.hookSpecificOutput.additionalContext.split("\n");
}
