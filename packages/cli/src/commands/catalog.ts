// `agent-whisker catalog [--kind <kind>] [--title <substring>] [--folder <folder>] [--limit <n>] [--after <cursor>]
// [--removed]`: lists the visible documents, or with --removed the hidden ones (`document remove`, `exclude add
// --hide-ingested`), read-only, in the same view, tier ceiling and output.
//
// The view is the current project plus user, or user alone when no project is found; the tier ceiling is personal
// (currentView in store-access.ts). Arguments go to store.catalog as given: --kind becomes a one-item docKinds,
// --limit is an integer (core checks that it is at least 1, with no maximum, and reports InvalidArgument, exit code 1),
// --after is the previous call's next, and --folder keeps the documents under one folder (core checks and normalises it).
//
// Output:
// - --json: the object store.catalog returns, unchanged: `{ "documents": [ … ], "next"?: … }`.
// - Text: one line per document, `<doc id>  <scope>  <kind>  <bytes>  <source>  <title>` (two-space separated; control
//   characters in source and title become `?`); `no documents` when there are none; when more remain, the last line
//   is `next: agent-whisker catalog --after '<next>'`.
// Usage errors (exit code 2): extra positional arguments; --kind not note, paper, web or skill; --limit not a
// non-negative integer.
import { type CatalogResult, DOC_KINDS, type DocKind } from "@agent-whisker/core";
import {
  type Command,
  displayField,
  EXIT,
  integerOption,
  parseCommandArgs,
  UsageError,
  writeResult,
} from "../command.ts";
import { documentPath, markerChecker } from "../exclusion.ts";
import { currentView, withStore } from "../store-access.ts";

/** The --kind value: one of core's DOC_KINDS, or undefined when not given. Throws UsageError. ingest and grep use it too. */
export function docKindOption(value: string | undefined): DocKind | undefined {
  if (value === undefined) return undefined;
  const kind = DOC_KINDS.find((candidate) => candidate === value);
  if (kind === undefined) throw new UsageError(`--kind must be one of ${DOC_KINDS.join(", ")}`);
  return kind;
}

const OPTIONS = {
  kind: { type: "string" },
  limit: { type: "string" },
  after: { type: "string" },
  title: { type: "string" },
  folder: { type: "string" },
  removed: { type: "boolean" },
} as const;

/** The `catalog` entry in the command table. */
export const catalogCommand: Command = {
  name: "catalog",
  summary: "List the documents of the current project and the user's notes",
  usage:
    "agent-whisker catalog [--kind <kind>] [--title <substring>] [--folder <folder>] [--limit <n>] [--after <cursor>] [--removed]",
  help: "The default --limit is 50.",
  needsStore: true,
  checksIntegrity: false,
  run(ctx) {
    const { values } = parseCommandArgs(ctx.args, OPTIONS, { min: 0, max: 0 });
    const kind = docKindOption(values.kind);
    const limit = integerOption(values.limit, "limit");
    return withStore(ctx, (store) => {
      const view = currentView(store, ctx.cwd);
      const result = store.catalog({
        scopes: view.scopes,
        maxTier: view.maxTier,
        ...(kind === undefined ? {} : { docKinds: [kind] }),
        ...(limit === undefined ? {} : { limit }),
        ...(values.after === undefined ? {} : { after: values.after }),
        ...(values.title === undefined ? {} : { title: values.title }),
        ...(values.folder === undefined ? {} : { folder: values.folder }),
        ...(values.removed === true ? { removed: true } : {}),
      });
      if (values.removed !== true) {
        writeResult(ctx, result, catalogText(result, false));
        return EXIT.ok;
      }
      // A hidden document says whether its file lies under an exclusion marker (exclude add), so a view can tell a
      // document hidden on its own from one kept out with its directory.
      const marked = markerChecker();
      const documents = result.documents.map((doc) => {
        const path = documentPath(doc, ctx.host.homeDir, view.project);
        return { ...doc, excluded: path !== null && marked(path) };
      });
      writeResult(ctx, { ...result, documents }, catalogText(result, true));
      return EXIT.ok;
    });
  },
};

/** Text output of catalog, as described in the file header. */
function catalogText(result: CatalogResult, removed: boolean): string[] {
  if (result.documents.length === 0 && result.next === undefined)
    return [removed ? "no hidden documents" : "no documents"];
  const lines = result.documents.map(
    (doc) =>
      `${doc.docId}  ${doc.scope}  ${doc.docKind}  ${doc.bytes}  ${displayField(doc.source)}  ${displayField(doc.title)}`,
  );
  lines.unshift("doc  scope  kind  bytes  source  title");
  if (result.next !== undefined)
    lines.push(`next: agent-whisker catalog${removed ? " --removed" : ""} --after '${displayField(result.next)}'`);
  return lines;
}
