// The command table, shared by runCli's help and dispatch; names are unique and sorted.
// `help` is handled by runCli itself and must not be registered here.
import type { Command } from "../command.ts";
import { catalogCommand } from "./catalog.ts";
import { doctorCommand } from "./doctor.ts";
import { documentCommand } from "./document.ts";
import { excludeCommand } from "./exclude.ts";
import { extractCommand } from "./extract.ts";
import { grepCommand } from "./grep.ts";
import { hookCommand } from "./hook.ts";
import { indexCommand } from "./index-command.ts";
import { ingestCommand } from "./ingest.ts";
import { initCommand } from "./init.ts";
import { installCommand } from "./install.ts";
import { mcpCommand } from "./mcp.ts";
import { nudgeCommand } from "./nudge.ts";
import { projectCommand } from "./project.ts";
import { readCommand } from "./read.ts";
import { searchCommand } from "./search.ts";
import { serviceCommand } from "./service.ts";
import { sessionsCommand } from "./sessions.ts";
import { statusCommand } from "./status.ts";
import { tuiCommand } from "./tui.ts";
import { versionCommand } from "./version.ts";

/** Every command, sorted by name. Frozen: nothing can be added at runtime. */
export const commands: readonly Command[] = Object.freeze([
  catalogCommand,
  doctorCommand,
  documentCommand,
  excludeCommand,
  extractCommand,
  grepCommand,
  hookCommand,
  indexCommand,
  ingestCommand,
  initCommand,
  installCommand,
  mcpCommand,
  nudgeCommand,
  projectCommand,
  readCommand,
  searchCommand,
  serviceCommand,
  sessionsCommand,
  statusCommand,
  tuiCommand,
  versionCommand,
]);
