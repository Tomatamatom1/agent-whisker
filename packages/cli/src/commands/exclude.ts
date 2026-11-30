// `agent-whisker exclude add|remove <dir> [--hide-ingested]`: writes or removes the ingest exclusion marker,
// `<dir>/.agent-whisker-exclude`, which keeps the directory and everything below it out of later ingests (core's
// exclude.ts holds the rule). add writes an empty marker (an existing one is left as it is); with --hide-ingested it
// also hides the visible documents already ingested from under dir, as `document remove` does each (restore one with
// `document restore`). remove deletes the marker only when it is an empty regular file: a directory, a symlink or a
// file with content is refused, so no file of the user's is ever deleted; hidden documents stay hidden.
//
// Output: --json gives `{ dir, marker, created, hidden, documents }` for add (documents: the `{ scope, docId }` hidden
// by this call) and `{ dir, marker, removed }` for remove; text gives one line each. Needs an initialised data
// directory, opened right after the usage check, with quick_check, since --hide-ingested appends journal events.
import { lstatSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { isErrno, type Store } from "@agent-whisker/core";
import {
  CliError,
  type Command,
  displayField,
  EXIT,
  errnoText,
  parseCommandArgs,
  UsageError,
  writeResult,
} from "../command.ts";
import { documentPath, folderFor, isUnder } from "../exclusion.ts";
import { currentView, withStore } from "../store-access.ts";

/** The marker's name, as core's exclude.ts names it. */
const EXCLUDE_MARKER = ".agent-whisker-exclude";

/** The most documents one `exclude add --hide-ingested` hides: 100 000. */
const HIDE_MAX = 100_000;

/** The `exclude` entry in the command table. */
export const excludeCommand: Command = {
  name: "exclude",
  summary: "Keep a directory out of the library with an exclusion marker, or remove the marker",
  usage: "agent-whisker exclude add|remove <dir> [--hide-ingested]",
  needsStore: true,
  checksIntegrity: true,
  run(ctx) {
    const [action, ...rest] = ctx.args;
    if (action !== "add" && action !== "remove") throw new UsageError("use exclude add or remove");
    const { values, positionals } = parseCommandArgs(
      rest,
      { "hide-ingested": { type: "boolean" } },
      { min: 1, max: 1 },
    );
    if (action === "remove" && values["hide-ingested"] === true)
      throw new UsageError("--hide-ingested goes with exclude add");
    const dir = resolve(ctx.cwd, positionals[0] ?? "");
    const marker = join(dir, EXCLUDE_MARKER);
    return withStore(ctx, (store) => {
      requireDirectory(dir);
      if (action === "remove") {
        const removed = removeMarker(marker);
        writeResult(ctx, { dir, marker, removed }, [
          removed ? `removed ${displayField(marker)}` : `no marker in ${displayField(dir)}`,
        ]);
        return EXIT.ok;
      }
      let created = true;
      try {
        writeFileSync(marker, "", { flag: "wx", mode: 0o644 });
      } catch (error) {
        if (!isErrno(error, "EEXIST"))
          throw new CliError("WriteFailed", `cannot write ${marker} (${errnoText(error)})`);
        created = false;
      }
      const documents = values["hide-ingested"] === true ? hideUnder(store, ctx.cwd, ctx.host.homeDir, dir) : [];
      const lines = [
        `${created ? "wrote" : "kept"} ${displayField(marker)}: later ingests skip ${displayField(dir)}`,
        ...(values["hide-ingested"] === true
          ? [`hid ${documents.length} ingested ${documents.length === 1 ? "document" : "documents"}`]
          : []),
      ];
      writeResult(ctx, { dir, marker, created, hidden: documents.length, documents }, lines);
      return EXIT.ok;
    });
  },
};

/** Throws NotFound when dir does not exist and NotADirectory when it is something else; follows symlinks as ingest does. */
function requireDirectory(dir: string): void {
  let stat: ReturnType<typeof statSync> | undefined;
  try {
    stat = statSync(dir);
  } catch (error) {
    throw new CliError("NotFound", `${dir} cannot be read (${errnoText(error)})`);
  }
  if (!stat.isDirectory()) throw new CliError("NotADirectory", `${dir} is not a directory`);
}

/**
 * Deletes marker when it is an empty regular file and returns true; false when there is none. Refuses (CliError
 * NotAMarker) a directory, a symlink or anything else in its place, and (NotEmpty) a file with content, which
 * someone may have written on purpose: only the empty file `exclude add` writes is ever deleted.
 */
function removeMarker(marker: string): boolean {
  let stat: ReturnType<typeof lstatSync> | undefined;
  try {
    stat = lstatSync(marker);
  } catch (error) {
    if (isErrno(error, "ENOENT")) return false;
    throw new CliError("NotFound", `${marker} cannot be read (${errnoText(error)})`);
  }
  if (!stat.isFile()) throw new CliError("NotAMarker", `${marker} is not a regular file, so it is left in place`);
  if (stat.size !== 0) throw new CliError("NotEmpty", `${marker} is not empty, so it is left in place`);
  // A file swapped in between this check and the unlink is a race with someone writing the marker at that instant;
  // the check is what keeps a file written on purpose from ever being removed by mistake.
  try {
    unlinkSync(marker);
  } catch (error) {
    if (isErrno(error, "ENOENT")) return false;
    throw new CliError("RemoveFailed", `cannot remove ${marker} (${errnoText(error)})`);
  }
  return true;
}

/**
 * Hides each visible document of the current view whose label lies under dir, as `document remove` does, and returns
 * the ones this call hid. The user scope's and the current project's documents are found by catalog's folder filter.
 */
function hideUnder(store: Store, cwd: string, homeDir: string, dir: string): { scope: string; docId: string }[] {
  const view = currentView(store, cwd);
  const groups: { scopes: string[]; folder: string | null }[] = [
    { scopes: ["user"], folder: folderFor(dir, "user", homeDir) },
  ];
  if (view.project !== null)
    groups.push({ scopes: [view.project.scope], folder: folderFor(dir, view.project, homeDir) });
  const hidden: { scope: string; docId: string }[] = [];
  for (const { scopes, folder } of groups) {
    if (folder === null) continue;
    const { documents } = store.catalog({
      scopes,
      maxTier: view.maxTier,
      limit: HIDE_MAX,
      ...(folder === "" ? {} : { folder }),
    });
    for (const doc of documents) {
      // The folder filter is by label; the file's own path decides, so a label outside dir (an absolute one when dir
      // is the home directory) is never hidden by this call.
      const path = documentPath(doc, homeDir, view.project);
      if (path === null || !isUnder(path, dir)) continue;
      const result = store.setDocumentDeleted({
        scope: doc.scope,
        maxTier: view.maxTier,
        docId: doc.docId,
        deleted: true,
        actor: "human",
        entry: "cli",
      });
      if (result.changed) hidden.push({ scope: doc.scope, docId: doc.docId });
    }
  }
  return hidden;
}
