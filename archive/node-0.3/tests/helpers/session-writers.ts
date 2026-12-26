// Writers of made-up session files for tests: Claude Code main and subagent sessions, Codex rollouts and pi sessions,
// each from a list of steps (a user or assistant message, or a tool call with its result), at the paths each source's
// reader lists under its root. Not a test file; touches only the roots it is given.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { SessionRoots } from "../../packages/core/src/index.ts";

/** One step of a made-up session at an ISO time: a message, or a tool call (its result follows, failed when error). */
export type Step =
  | { time: string; say: "user" | "assistant"; text: string }
  | { time: string; tool: string; input: unknown; error?: boolean };

/** A made-up session: its source's own id, its working directory and its steps. */
export type MadeUp = { id: string; cwd: string; steps: readonly Step[] };

/**
 * Write a Claude Code session; with parent, as the subagent agent of that main session (sessionId the parent's,
 * isSidechain true, under the parent's subagents directory). Returns the file's path.
 */
export function writeClaude(roots: SessionRoots, session: MadeUp, parent?: { id: string; agent: string }): string {
  const lines = session.steps.flatMap((step, n): unknown[] => {
    const base = {
      sessionId: parent?.id ?? session.id,
      ...(parent === undefined ? {} : { agentId: parent.agent }),
      timestamp: step.time,
      cwd: session.cwd,
      isSidechain: parent !== undefined,
      uuid: `${session.id}-${n}`,
      parentUuid: n === 0 ? null : `${session.id}-${n - 1}`,
      version: "2.1.328",
    };
    if ("say" in step)
      return step.say === "user"
        ? [{ type: "user", ...base, message: { role: "user", content: step.text } }]
        : [
            {
              type: "assistant",
              ...base,
              message: { role: "assistant", content: [{ type: "text", text: step.text }] },
            },
          ];
    const id = `toolu_${n}`;
    return [
      {
        type: "assistant",
        ...base,
        message: { role: "assistant", content: [{ type: "tool_use", id, name: step.tool, input: step.input }] },
      },
      {
        type: "user",
        ...base,
        uuid: `${session.id}-${n}-result`,
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: id,
              content: step.error ? "Error: failed" : "ok",
              is_error: step.error === true,
            },
          ],
        },
      },
    ];
  });
  const project = join(roots.claude, session.cwd.replace(/[^A-Za-z0-9]/gu, "-"));
  const file =
    parent === undefined
      ? join(project, `${session.id}.jsonl`)
      : join(project, parent.id, "subagents", `agent-${parent.agent}.jsonl`);
  return writeLines(file, lines);
}

/** Write a Codex rollout: a tool call with a string input is a custom tool call (apply_patch), others function calls. */
export function writeCodex(roots: SessionRoots, session: MadeUp): string {
  const start = session.steps[0]?.time ?? "2026-01-01T00:00:00.000Z";
  const lines: unknown[] = [
    { timestamp: start, type: "session_meta", payload: { id: session.id, cwd: session.cwd, timestamp: start } },
  ];
  session.steps.forEach((step, n) => {
    if ("say" in step) {
      const type = step.say === "user" ? "input_text" : "output_text";
      lines.push({
        timestamp: step.time,
        type: "response_item",
        payload: { type: "message", role: step.say, content: [{ type, text: step.text }] },
      });
      return;
    }
    const call_id = `call_${n}`;
    lines.push({
      timestamp: step.time,
      type: "response_item",
      payload:
        typeof step.input === "string"
          ? { type: "custom_tool_call", name: step.tool, input: step.input, call_id }
          : { type: "function_call", name: step.tool, arguments: JSON.stringify(step.input), call_id },
    });
    lines.push({
      timestamp: step.time,
      type: "response_item",
      payload: { type: "function_call_output", call_id, output: "Process exited with code 0\nOutput:\nok" },
    });
  });
  const day = start.slice(0, 10).replaceAll("-", "/");
  return writeLines(
    join(roots.codex, day, `rollout-${start.slice(0, 19).replaceAll(":", "-")}-${session.id}.jsonl`),
    lines,
  );
}

/** Write a pi session: tool calls as toolCall blocks of an assistant message, each followed by its toolResult. */
export function writePi(roots: SessionRoots, session: MadeUp): string {
  const start = session.steps[0]?.time ?? "2026-01-01T00:00:00.000Z";
  const lines: unknown[] = [{ type: "session", version: 3, id: session.id, timestamp: start, cwd: session.cwd }];
  session.steps.forEach((step, n) => {
    if ("say" in step) {
      lines.push({
        type: "message",
        timestamp: step.time,
        message: { role: step.say, content: [{ type: "text", text: step.text }] },
      });
      return;
    }
    lines.push({
      type: "message",
      timestamp: step.time,
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: `t${n}`, name: step.tool, arguments: step.input }],
      },
    });
    lines.push({
      type: "message",
      timestamp: step.time,
      message: {
        role: "toolResult",
        toolCallId: `t${n}`,
        toolName: step.tool,
        content: [{ type: "text", text: "ok" }],
        isError: step.error === true,
      },
    });
  });
  const dir = join(roots.pi, session.cwd.replace(/[^A-Za-z0-9]/gu, "-"));
  return writeLines(join(dir, `${start.replaceAll(":", "-")}_${session.id}.jsonl`), lines);
}

/** Write JSON lines to path, creating its directory; returns path. */
function writeLines(path: string, lines: readonly unknown[]): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
  return path;
}
