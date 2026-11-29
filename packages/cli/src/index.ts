// Public entry point of @agent-whisker/cli (each package has a single entry, src/index.ts; see docs/architecture.md).
//
// Exports:
// - runCli(argv, host, options?): the command line itself; returns the exit code (run.ts). The executable entry,
//   src/main.ts, calls it only through here.
// - Command, CliError: from the command contract (command.ts), the type of a command and the failure a command
//   detects itself, with its own code. Commands inside the package under src/commands/ import ../command.ts directly.
// - KeyStore, keyStoreFor: key storage for the rerank key (keystore.ts), for tests that use the implementation the
//   CLI picks.
//
// Not exported: the individual command objects (tests take the table from src/commands/index.ts) and the helpers for
// argument parsing, output and opening the data directory (command.ts, store-access.ts; commands import them directly).
export type { Command } from "./command.ts";
export { CliError } from "./command.ts";
export type { KeyStore } from "./keystore.ts";
export { keyStoreFor } from "./keystore.ts";
export type { RunCliOptions } from "./run.ts";
export { runCli } from "./run.ts";
