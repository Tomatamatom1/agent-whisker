#!/usr/bin/env node
// Executable entry point of the agent-whisker command. It does one thing: calls runCli(process.argv.slice(2), …) with the
// real Host (core's systemHost) and stores the returned exit code in process.exitCode.
//
// It does not call process.exit(): writes from host.out and host.err to a pipe may be asynchronous (they are on macOS),
// and process.exit() would drop output not yet written. With process.exitCode set, the process exits on its own once
// the event loop drains, with that code.
// process.argv and process.exitCode here are the only two places in the cli package that touch `process` directly;
// everything else goes through Host. The launcher that `install` writes to ~/.local/bin/agent-whisker runs this file
// with a fixed node; the first line lets npm link it as the package's command, which runs on the PATH's node.
import { systemHost } from "@agent-whisker/core";
import { runCli } from "./index.ts";

process.exitCode = await runCli(process.argv.slice(2), systemHost());
