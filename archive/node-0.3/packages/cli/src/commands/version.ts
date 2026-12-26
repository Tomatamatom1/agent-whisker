// The version comes from packages/cli/package.json through a JSON module import, so a version bump edits package.json
// only.
import manifest from "../../package.json" with { type: "json" };
import { type Command, type CommandContext, EXIT, parseCommandArgs, writeResult } from "../command.ts";

export const versionCommand = {
  name: "version",
  summary: "Print the version of agent-whisker and of the Node it runs on",
  usage: "agent-whisker version",
  needsStore: false,
  checksIntegrity: false,
  run(ctx: Pick<CommandContext, "args" | "host" | "json">) {
    parseCommandArgs(ctx.args, {}, { min: 0, max: 0 });
    const node = ctx.host.nodeVersion;
    writeResult(ctx, { version: manifest.version, node }, [`agent-whisker ${manifest.version} (node ${node})`]);
    return EXIT.ok;
  },
} satisfies Command;
