import {
  type Assessment,
  EVIDENCE_KINDS,
  EVIDENCE_RELATIONS,
  EVIDENCE_STANCES,
  type EvidenceRecord,
  sessionRoots,
  syncEvidence,
} from "@agent-whisker/core";
import {
  type Command,
  type CommandContext,
  counted,
  displayField,
  EXIT,
  integerOption,
  parseCommandArgs,
  UsageError,
  writeResult,
} from "../command.ts";
import { currentView, withStore } from "../store-access.ts";

const value = { type: "string" } as const;
const options = {
  scope: value,
  version: value,
  quote: value,
  start: value,
  topic: value,
  kind: value,
  stance: value,
  claim: value,
  aliases: value,
  alternatives: value,
  rationale: value,
  conditions: value,
  "reconsider-when": value,
  relation: value,
  target: value,
  proposed: { type: "boolean" },
} as const;

export const evidenceCommand: Command = {
  name: "evidence",
  summary: "Extract, inspect or record source-backed decisions and findings",
  usage: [
    "agent-whisker evidence extract [--model] [--limit <chunks>]",
    "agent-whisker evidence inspect [<topic>]",
    "agent-whisker evidence record <doc> --version <version> --quote <text> --topic <topic> --kind <kind> --stance <stance> [--scope user|project] [--start <byte>] [--claim <claim>] [--aliases <pipe-list>] [--alternatives <pipe-list>] [--rationale <text>] [--conditions <text>] [--reconsider-when <text>] [--relation <relation> --target <id>] [--proposed]",
  ].join("\n"),
  needsStore: true,
  checksIntegrity: true,
  run(ctx) {
    const [action, ...args] = ctx.args;
    if (action === "extract") return extract(ctx, args);
    if (action === "inspect") {
      const {
        positionals: [topic],
      } = parseCommandArgs(args, {}, { min: 0, max: 1 });
      return withStore(ctx, (store) => {
        const { scopes, maxTier } = currentView(store, ctx.cwd);
        const records = store.inspectEvidence({ scopes, maxTier, ...(topic !== undefined && { topic }) });
        writeResult(ctx, { records }, records.length ? records.flatMap(linesOf) : ["no evidence in this view"]);
        return EXIT.ok;
      });
    }
    if (action !== "record") throw new UsageError("use evidence extract, inspect or record");
    const {
      values: v,
      positionals: [doc],
    } = parseCommandArgs(args, options, { min: 1, max: 1 });
    const { version, topic, quote } = v;
    if (!doc || !version || !topic || !quote || !v.kind || !v.stance)
      throw new UsageError("supply --version, --quote, --topic, --kind and --stance");
    if (v.scope !== undefined && v.scope !== "user" && v.scope !== "project")
      throw new UsageError("--scope must be project or user");
    const start = integerOption(v.start, "start");
    return withStore(ctx, (store) => {
      const kind = EVIDENCE_KINDS.find((x) => x === v.kind),
        stance = EVIDENCE_STANCES.find((x) => x === v.stance);
      if (!kind || !stance)
        throw new UsageError(
          `--kind takes ${EVIDENCE_KINDS.join(", ")} and --stance takes ${EVIDENCE_STANCES.join(", ")}`,
        );
      const relation = EVIDENCE_RELATIONS.find((x) => x === v.relation);
      if ((v.target !== undefined || v.relation !== undefined) && (!v.target || !relation))
        throw new UsageError(`give --target and --relation together (${EVIDENCE_RELATIONS.join(", ")})`);
      const { project } = currentView(store, ctx.cwd);
      if (v.scope === "project" && !project) throw new UsageError("no registered project for --scope project");
      const scope = v.scope === "user" ? "user" : (project?.scope ?? "user");
      const receipt = store.recordEvidence({
        scope,
        doc,
        version,
        quote,
        topic,
        kind,
        stance,
        ...(start !== undefined && { start }),
        ...(v.claim && { claim: v.claim }),
        ...(v.aliases && { aliases: v.aliases.split("|") }),
        ...(v.alternatives && { alternatives: v.alternatives.split("|") }),
        ...(v.rationale && { rationale: v.rationale }),
        ...(v.conditions && { conditions: v.conditions }),
        ...(v["reconsider-when"] && { reconsiderWhen: v["reconsider-when"] }),
        ...(v.proposed && { proposed: true }),
        ...(relation && v.target && { link: { relation, target: v.target } }),
      });
      writeResult(ctx, receipt, [`${receipt.changed ? "recorded" : "already recorded"} ${receipt.id}`]);
      return EXIT.ok;
    });
  },
};

async function extract(ctx: CommandContext, args: string[]) {
  const { values } = parseCommandArgs(args, { model: { type: "boolean" }, limit: value }, { min: 0, max: 0 });
  const limit = integerOption(values.limit, "limit");
  if (limit !== undefined && (!values.model || limit < 1))
    throw new UsageError("--limit needs --model and a positive number");
  const local = withStore(ctx, (store) => {
    const index = store.syncIndex();
    const sessions = store.syncSessions(sessionRoots(ctx.host.env, ctx.host.homeDir));
    return { index, sessions };
  });
  const model = values.model
    ? await syncEvidence(ctx.host, (step) => withStore(ctx, step), limit ? { limit } : {})
    : undefined;
  writeResult(ctx, { ...local, ...(model && { model }) }, [
    "Updated local document and session indexes.",
    ...(model
      ? [
          `Model ${model.state}, ${counted(model.scanned, "passage")} scanned, ${counted(model.proposed, "new proposal")}`,
          ...(model.reason ? [model.reason] : []),
        ]
      : []),
  ]);
  return model?.state === "failed" || ("failed" in local.index && local.index.failed > 0) ? EXIT.failure : EXIT.ok;
}

function linesOf(r: EvidenceRecord): string[] {
  const a = r.source;
  const locator = "doc" in a ? `read ${a.doc} --from ${a.from}` : `sessions read ${a.session} --at ${a.at}`;
  return [
    `${r.id}  ${r.kind} / ${r.stance} / ${r.validity}  ${displayField(r.topic)}`,
    ...(r.link ? [`    ${r.link.relation} ${r.link.target}`] : []),
    ...[r.quote, r.rationale, r.reconsiderWhen].filter((s): s is string => !!s).map((s) => `    ${displayField(s)}`),
    `    agent-whisker ${displayField(locator)}`,
  ];
}

export function evidenceLines(result: Assessment) {
  const e = result.evidence;
  if (!e || (e.intent === "lookup" && !e.chain.length && (e.status === "absent" || e.status === "incomplete")))
    return [];
  const f = e.facets;
  return [
    `Evidence ${e.status} for ${displayField(e.topic)} (${e.intent})`,
    ...(e.missing ? [`Missing ${e.missing.join(", ")}`] : []),
    ...(e.status === "supported" || e.status === "partial"
      ? [
          `${counted(f.decisions.length, "active decision")}, ${counted(f.concept.length, "concept match", "concept matches")}, ${counted(f.literal.length, "literal match", "literal matches")}`,
        ]
      : []),
    ...e.chain.flatMap(linesOf),
    ...(e.omitted ? [`${e.omitted} more records omitted`] : []),
  ];
}
