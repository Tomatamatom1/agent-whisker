// Library cleanup only sets a deletion flag. MCP never writes.
import { type Command, EXIT, parseCommandArgs, UsageError, writeResult } from "../command.ts";
import { currentView, withStore } from "../store-access.ts";

/** The first id that fails stops the command, the ones before it set; setting one again changes nothing. */
export const documentCommand: Command = {
  name: "document",
  summary: "Hide a library document or restore it without deleting its files",
  usage: "agent-whisker document remove|restore <doc-id>… [--scope project|user]",
  needsStore: true,
  checksIntegrity: true,
  run(ctx) {
    const [action, ...args] = ctx.args;
    if (action !== "remove" && action !== "restore") throw new UsageError("use document remove or restore");
    const { values, positionals } = parseCommandArgs(args, { scope: { type: "string" } }, { min: 1, max: Infinity });
    if (values.scope !== undefined && values.scope !== "project" && values.scope !== "user") {
      throw new UsageError("--scope must be project or user");
    }
    return withStore(ctx, (store) => {
      const { project, maxTier } = currentView(store, ctx.cwd);
      if (values.scope === "project" && project === null)
        throw new UsageError("no registered project for --scope project");
      const scope = values.scope === "user" ? "user" : (project?.scope ?? "user");
      const documents = positionals.map((docId) =>
        store.setDocumentDeleted({ scope, maxTier, docId, deleted: action === "remove", actor: "human", entry: "cli" }),
      );
      const state = action === "remove" ? "removed from catalog and search" : "visible in catalog and search";
      writeResult(
        ctx,
        { documents },
        documents.map((result) => `document ${result.docId} (${scope}): ${result.changed ? "" : "already "}${state}`),
      );
      return EXIT.ok;
    });
  },
};
