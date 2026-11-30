import { resolve } from "node:path";
import { extractFromFiles, extractFromLibrary, validateExtractFields } from "@agent-whisker/core";
import { type Command, EXIT, parseCommandArgs, UsageError, writeResult } from "../command.ts";
import { currentView, withStore } from "../store-access.ts";

export const extractCommand: Command = {
  name: "extract",
  summary: "Extract typed fields from a library document, local files, or supplied text with Clairic",
  usage:
    "agent-whisker extract [<doc-or-path>…] --fields <json> [--pages 1,2] [--state <text>] [--source-only] [--reference-date YYYY-MM-DD] [--url <url>] [--model <model>]",
  needsStore: false,
  checksIntegrity: false,
  async run(ctx) {
    const { values, positionals } = parseCommandArgs(
      ctx.args,
      {
        fields: { type: "string" },
        pages: { type: "string" },
        state: { type: "string" },
        "source-only": { type: "boolean" },
        "reference-date": { type: "string" },
        url: { type: "string" },
        model: { type: "string" },
      },
      { min: 0, max: Infinity },
    );
    if (!values.fields) throw new UsageError("--fields requires a non-empty JSON object");
    let parsed: unknown;
    try {
      parsed = JSON.parse(values.fields);
    } catch {
      throw new UsageError("--fields must be valid JSON");
    }
    if (values.pages !== undefined && !/^[1-9]\d*(,[1-9]\d*)*$/.test(values.pages))
      throw new UsageError("--pages requires comma-separated positive page numbers");
    const input = {
      fields: validateExtractFields(parsed),
      sourceOnly: values["source-only"],
      pages: values.pages?.split(",").map(Number),
      state: values.state,
      referenceDate: values["reference-date"],
      url: values.url,
      model: values.model,
    };
    if (!positionals.length && !values.state?.trim())
      throw new UsageError("extract needs a document, a file, or --state <text>");
    const docId = positionals.length === 1 ? positionals[0] : undefined;
    const result = await (docId && /^(?:do|dp|ds)_[A-Za-z0-9_-]{22}$/.test(docId)
      ? withStore(ctx, (store) =>
          extractFromLibrary(store, ctx.host, { ...input, ...currentView(store, ctx.cwd), docId }),
        )
      : extractFromFiles(ctx.host, { ...input, paths: positionals.map((path) => resolve(ctx.cwd, path)) }));
    writeResult(
      ctx,
      result,
      Object.entries(result.answers).map(
        ([name, answer]) =>
          `${name}: ${JSON.stringify(answer.value)}  confidence: ${answer.confidence ?? "—"}  p_null: ${answer.p_null ?? "—"}`,
      ),
    );
    return EXIT.ok;
  },
};
