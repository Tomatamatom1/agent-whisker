// `agent-whisker mcp`: speaks MCP over stdin and stdout.
//
// Checks usage (it takes no arguments), hands the process's stdin, stdout and a Host to @agent-whisker/mcp's
// createMcpServer, waits for its `done` (input ended and every queued call answered) and returns 0. The protocol, the
// tools, project resolution and the answer for an uninitialised data directory all live in the mcp package.
//
// Decisions:
// - needsStore is false: the server starts even without an initialised data directory, and each tool call answers
//   NotAStore; the MCP process never creates a data directory. So runCli never returns 3 for it, and the CLI tests have
//   no "not initialised" case for it.
// - **It touches process.stdin and process.stdout directly.** This is one of the few places in the CLI that bypasses
//   Host (others include process.argv and process.exitCode in main.ts, and signal or stdin handling in a few commands): the protocol needs two streams (read bytes, write one
//   message per line), and Host only offers `out` for writing text, with no way to read stdin. From here on stdout
//   carries protocol messages only: this command writes nothing to host.out, and the mcp package logs to host.err.
import type { Host } from "@agent-whisker/core";
import { createMcpServer } from "@agent-whisker/mcp";
import { ensureService } from "@agent-whisker/service";
import { type Command, EXIT, parseCommandArgs } from "../command.ts";

/**
 * The `mcp` entry in the command table.
 *
 * - The host has cwd replaced by ctx.cwd, so `--cwd <dir>` works for mcp too (it is the directory used when the client
 *   reports no roots). Other fields are unchanged: the data directory is still resolveHome(host.env, host.homeDir),
 *   the same value as ctx.home.
 * - Usage is checked before stdin is touched: a usage error (e.g. --no-such-option) throws UsageError instead of
 *   reading stdin and hanging.
 * - --json means nothing here (it only speaks the protocol) but is not an error: it is a global option every command accepts.
 *
 * Exit: returns 0 once `done` resolves, and main.ts stores it in process.exitCode; process.exit() is not called, so
 * answers still being written to stdout are finished.
 */
export const mcpCommand: Command = {
  name: "mcp",
  summary: "Serve the knowledge library to an agent over MCP on standard input and output",
  usage: "agent-whisker mcp",
  needsStore: false,
  checksIntegrity: false,
  async run(ctx) {
    parseCommandArgs(ctx.args, {}, { min: 0, max: 0 });
    const host: Host = Object.freeze({ ...ctx.host, cwd: ctx.cwd });
    // Windows has no LaunchAgent: a program starting the server starts the service too, if it is not running.
    if (host.platform === "win32" && host.env.AGENT_WHISKER_MCP_WORKER !== "1") {
      try {
        ensureService(host);
      } catch {
        // Best effort: the server does not depend on the service.
      }
    }
    const server = createMcpServer({ host, input: process.stdin, output: process.stdout, agents: ctx.agents });
    await server.done;
    return EXIT.ok;
  },
};
