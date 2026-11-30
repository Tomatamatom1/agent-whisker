// The hook handlers of the three programs that run hooks, as one table: the single source of the Windows lines. A row
// names the program (its session-source id), the event (and matcher), the program it calls, and the call's words after
// it. The POSIX lines in
// the plugin's hook files stay as they are; the Windows line of a row is a quiet, best-effort call by name, which Codex reads
// as `commandWindows` and which Antigravity gets in a hooks.json generated for cmd.exe at install. A test checks
// every line of every hook file against these rows, so a copy that drifts fails it.
import type { Harness } from "@agent-whisker/core";
import { LAUNCHER_NAME } from "./external.ts";

export type Handler = {
  program: Harness;
  event: string;
  matcher?: string;
  call: "taskstate" | "agent-whisker";
  args: readonly string[];
};

const NUDGE = ["nudge"];
const row = (
  program: Handler["program"],
  event: string,
  call: Handler["call"],
  args: readonly string[],
  matcher?: string,
): Handler => ({
  program,
  event,
  ...(matcher === undefined ? {} : { matcher }),
  call,
  args,
});

/** Every handler, in the order of its hook file. Claude Code's rows have their POSIX line only: Git Bash runs it. */
export const HANDLERS: readonly Handler[] = [
  row("claude", "SessionStart", "taskstate", ["hook", "session-start"]),
  row("claude", "SessionStart", "agent-whisker", ["hook", "claude"]),
  row("claude", "UserPromptSubmit", "taskstate", ["hook", "prompt"]),
  row("claude", "UserPromptSubmit", "agent-whisker", ["hook", "claude"]),
  row("claude", "SubagentStart", "taskstate", ["hook", "subagent-start"]),
  row("claude", "SubagentStart", "agent-whisker", ["hook", "claude"], "^Explore$"),
  row("claude", "PreToolUse", "taskstate", ["hook", "pre-bash"], "Bash"),
  row("claude", "Stop", "agent-whisker", NUDGE),
  row("claude", "SubagentStop", "agent-whisker", NUDGE),
  row("claude", "SessionEnd", "agent-whisker", NUDGE),
  row("codex", "SessionStart", "agent-whisker", ["hook", "codex"]),
  row("codex", "SessionStart", "taskstate", ["hook", "session-start", "codex"]),
  row("codex", "UserPromptSubmit", "taskstate", ["hook", "prompt", "codex"]),
  row("codex", "SubagentStart", "taskstate", ["hook", "subagent-start", "codex"]),
  row("codex", "PreToolUse", "taskstate", ["hook", "pre-bash", "codex"], "^Bash$"),
  row("codex", "Stop", "agent-whisker", NUDGE),
  row("codex", "SubagentStop", "agent-whisker", NUDGE),
  row("codex", "SessionEnd", "agent-whisker", NUDGE),
  row("antigravity", "SessionStart", "agent-whisker", ["hook", "antigravity"]),
  row("antigravity", "SessionStart", "taskstate", ["hook", "session-start", "antigravity"]),
  row("antigravity", "PreInvocation", "taskstate", ["hook", "prompt", "antigravity"]),
  row("antigravity", "Stop", "agent-whisker", NUDGE),
];

/** A row's Windows line: a best-effort call that preserves hook output (PATHEXT finds the `.cmd`). */
export function windowsLine(handler: Handler): string {
  const redirect = handler.args[0] === "nudge" ? ">nul 2>&1" : "2>nul";
  return `cmd.exe /d /c "call ${[handler.call, ...handler.args].join(" ")} ${redirect} & exit /b 0"`;
}

/**
 * The text of Antigravity's hooks.json for cmd.exe, from the table: one hook named after the plugin, each event's
 * handlers in table order, each a plain call with the 5-second timeout the POSIX file gives.
 */
export function antigravityWindowsHooks(): string {
  const events: Record<string, unknown[]> = {};
  for (const handler of HANDLERS.filter((h) => h.program === "antigravity")) {
    const leaf = { type: "command", command: windowsLine(handler), timeout: 5 };
    events[handler.event] = [...(events[handler.event] ?? []), leaf];
  }
  return `${JSON.stringify({ [LAUNCHER_NAME]: events }, null, 2)}\n`;
}
