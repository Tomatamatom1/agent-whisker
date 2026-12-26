// needsStore is false: the server starts without an initialised data directory, and each tool call answers NotAStore.
// It bypasses Host for process.stdin and process.stdout: Host cannot read stdin. Stdout then carries protocol messages
// only, so this command writes nothing to host.out.
import type { Host } from "@agent-whisker/core";
import { createMcpServer } from "@agent-whisker/mcp";
import { ensureService } from "@agent-whisker/service";
import { type Command, EXIT, parseCommandArgs } from "../command.ts";

/**
 * ctx.cwd is the directory used when the client reports no roots. Usage is checked before stdin is touched, so a usage
 * error does not hang reading stdin. process.exit() is not called, so answers still being written are finished.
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
