// `agent-whisker version`: prints the cli version and the version of the running Node.
//
// The version comes from `version` in packages/cli/package.json through a JSON module import (Node 26's
// `with { type: "json" }`) rather than a separate constant, so a version bump edits package.json only. The Node version
// comes from host.nodeVersion (Host is the only channel to the outside environment), not process.versions.
//
// Output: text `agent-whisker <version> (node <node version>)`; with --json, `{ "version": <version>, "node": <node version> }`.
// Needs no data directory (needsStore is false) and touches no file. Takes no arguments; any extra is a usage error.
import manifest from "../../package.json" with { type: "json" };
import { type Command, type CommandContext, EXIT, parseCommandArgs, writeResult } from "../command.ts";

/** The `version` entry in the command table. */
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
