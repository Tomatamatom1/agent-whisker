// The table of hook handlers (install/handlers.ts) against every hook file: each handler's POSIX line, its Codex
// `commandWindows` and its generated Antigravity cmd.exe line name the same program, subcommand and arguments. A handler
// added to a file and not to the table, or the other way round, fails here.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  antigravityWindowsHooks,
  HANDLERS,
  type Handler,
  windowsLine,
} from "../../packages/cli/src/install/handlers.ts";
import { tempRoot } from "./cli-helpers.ts";

const PLUGINS = join(import.meta.dirname, "..", "..", "packages");
const readJson = (...path: string[]): unknown => JSON.parse(readFileSync(join(PLUGINS, ...path), "utf8"));

type Line = { event: string; matcher?: string; command: string; commandWindows?: string };
type Leaf = { command: string; commandWindows?: string };
type Group = { matcher?: string; hooks: Leaf[] };

/** Claude Code's and Codex's file: events of groups of handlers. */
function nested(file: unknown): Line[] {
  const events = (file as { hooks: Record<string, Group[]> }).hooks;
  return Object.entries(events).flatMap(([event, groups]) =>
    groups.flatMap((g) =>
      g.hooks.map((h) => ({ event, ...(g.matcher === undefined ? {} : { matcher: g.matcher }), ...h })),
    ),
  );
}

/** Antigravity's file: one hook named agent-whisker, events of handlers. */
function flat(file: unknown): Line[] {
  const hook = (file as Record<string, Record<string, Leaf[]>>)["agent-whisker"] ?? {};
  return Object.entries(hook).flatMap(([event, leaves]) => leaves.map((leaf) => ({ event, ...leaf })));
}

/** The program and words of a line's one call of taskstate or agent-whisker: `<program> hook <words>` or `<program> nudge`. */
function callOf(command: string): string {
  const calls = [...command.matchAll(/\b(taskstate|agent-whisker) (hook(?: [a-z][a-z-]*){1,2}|nudge)(?![\w-])/g)];
  assert.equal(calls.length, 1, `one call in: ${command}`);
  return `${calls[0]?.[1]} ${calls[0]?.[2]}`;
}

const rows = (program: Handler["program"]) => HANDLERS.filter((h) => h.program === program);
const same = (row: Handler) => `${row.call} ${row.args.join(" ")}`;

function checkFile(lines: Line[], program: Handler["program"], windows: (line: Line, row: Handler) => void) {
  const expected = rows(program);
  assert.equal(lines.length, expected.length, `${program}: the file and the table have as many handlers`);
  lines.forEach((line, i) => {
    const row = expected[i];
    assert.ok(row);
    assert.equal(line.event, row.event, `${program} handler ${i}: event`);
    assert.equal(line.matcher, row.matcher, `${program} handler ${i}: matcher`);
    assert.equal(
      callOf(line.command),
      same(row),
      `${program} handler ${i}: the POSIX line calls the row's program and words`,
    );
    windows(line, row);
  });
}

test("Claude Code: every POSIX line is a row of the table, and the file has no Windows line (Git Bash runs it)", () => {
  checkFile(nested(readJson("claude-plugin", "hooks", "hooks.json")), "claude", (line) => {
    assert.equal(line.commandWindows, undefined);
  });
});

test("Codex: every POSIX line and its commandWindows name the row's program and words", () => {
  checkFile(nested(readJson("claude-plugin", "hooks", "codex.json")), "codex", (line, row) => {
    assert.equal(line.commandWindows, windowsLine(row));
    assert.equal(callOf(line.commandWindows ?? ""), same(row));
  });
});

test("Antigravity: the committed file's POSIX lines and the cmd.exe file generated for Windows follow the table", () => {
  checkFile(flat(readJson("antigravity-plugin", "hooks.json")), "antigravity", (line) => {
    assert.equal(line.commandWindows, undefined, "the committed file stays POSIX: install generates the Windows one");
  });
  const generated = flat(JSON.parse(antigravityWindowsHooks()));
  assert.equal(generated.length, rows("antigravity").length);
  generated.forEach((line, i) => {
    const row = rows("antigravity")[i];
    assert.ok(row);
    assert.equal(line.event, row.event);
    assert.equal(line.command, windowsLine(row));
    assert.equal(callOf(line.command), same(row));
    assert.equal((line as Line & { timeout?: number }).timeout, 5);
  });
});

test("the Windows lines use cmd for redirection and return success even if a hook is missing", () => {
  for (const row of HANDLERS) {
    const redirect = row.args[0] === "nudge" ? ">nul 2>&1" : "2>nul";
    const guard = row.call === "taskstate" ? "if x%AGENT_WHISKER_TASK_STATE%==xon " : "";
    assert.equal(
      windowsLine(row),
      `cmd.exe /d /c "${guard}call ${[row.call, ...row.args].join(" ")} ${redirect} & exit /b 0"`,
    );
  }
});

test("cmd.exe hooks are silent when missing, preserve hook stdout and silence nudges", {
  skip: process.platform !== "win32",
}, (t) => {
  const shell = process.env.ComSpec ?? "cmd.exe";
  for (const row of rows("codex").filter((handler) => handler.event === "SessionStart" || handler.event === "Stop")) {
    const cwd = tempRoot(t);
    const run = () =>
      spawnSync(shell, [windowsLine(row).slice("cmd.exe ".length)], {
        cwd,
        env: { AGENT_WHISKER_TASK_STATE: "on", SystemRoot: process.env.SystemRoot, PATH: cwd, PATHEXT: ".CMD" },
        windowsVerbatimArguments: true,
        encoding: "utf8",
      });
    for (const installed of [false, true]) {
      if (installed)
        writeFileSync(join(cwd, `${row.call}.cmd`), "@echo hook-output\r\n@echo error 1>&2\r\n@exit /b 42\r\n");
      const result = run();
      assert.ifError(result.error);
      assert.equal(result.status, 0);
      assert.equal(result.stderr, "");
      assert.equal(result.stdout.trim(), installed && row.args[0] !== "nudge" ? "hook-output" : "");
    }
  }
});
