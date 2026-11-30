#!/usr/bin/env node
import { isWantedNode, WANTED_NODE_TEXT } from "./node-version.ts";

if (!isWantedNode(process.versions.node)) {
  process.stderr.write(`agent-whisker requires Node ${WANTED_NODE_TEXT}; running ${process.version}.\n`);
  process.exitCode = 1;
} else {
  const { systemHost } = await import("@agent-whisker/core");
  const { runCli } = await import("./index.ts");
  process.exitCode = await runCli(process.argv.slice(2), systemHost());
}
