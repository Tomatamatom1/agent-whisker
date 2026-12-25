#!/usr/bin/env node
import { isWantedNode, WANTED_NODE_TEXT } from "./node-version.ts";

if (!isWantedNode(process.versions.node)) {
  process.stderr.write(`agent-whisker requires Node ${WANTED_NODE_TEXT}; running ${process.version}.\n`);
  process.exitCode = 1;
} else {
  // Imported here: a Node too old for this program may lack it and must still get the line above.
  const [{ enableCompileCache }, { join }] = await Promise.all([import("node:module"), import("node:path")]);
  // Beside the code, so that whoever can write the cache can already write the code; Node's default is a folder under the
  // shared temporary directory. Where it cannot be written Node goes on without it.
  enableCompileCache(join(import.meta.dirname, "..", "node_modules", ".cache", "compile"));
  const { systemHost } = await import("@agent-whisker/core");
  const { runCli } = await import("./index.ts");
  process.exitCode = await runCli(process.argv.slice(2), systemHost());
}
