// The sole public entry point for the MCP server and tool definitions.
// Transport limits and roots-wait policy stay internal; callers supply the environment through options. The library
// description cleaner, the folder switch's and the whisker line's variables are public so that the install step
// stores what the server would read; the lines every program is told, so that the CLI's rule block and units give
// them in the instructions' words.
export {
  cleanLibraryDescription,
  LIBRARY_DESCRIPTION_ENV,
  LIBRARY_FOLDERS_ENV,
  SHARED_LINES,
} from "./instructions.ts";
export { createMcpServer } from "./server.ts";
export { PRAISE_ENV } from "./whisker.ts";
