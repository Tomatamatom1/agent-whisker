// The description cleaner and the variables are public so that install stores what the server would read.
export {
  cleanLibraryDescription,
  LIBRARY_DESCRIPTION_ENV,
  LIBRARY_FOLDERS_ENV,
  SHARED_LINES,
} from "./instructions.ts";
export { createMcpServer } from "./server.ts";
export { PRAISE_ENV } from "./whisker.ts";
