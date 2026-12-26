// Read-only: it builds no index and changes no install configuration. A program that is not installed is not a warning
// (nothing is required), and an unavailable reranker is warn since local retrieval still works. No command that starts
// a server or opens a connection is run (codex app-server is not, so Codex's hook trust is not read).
import { existsSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, win32 } from "node:path";
import {
  type AgentsSetting,
  EMBED_ENV,
  type EmbedOn,
  EXTRACT_ENV,
  EXTRACTOR_PROGRAMS,
  embedSettings,
  evidenceSettings,
  HARNESSES,
  type HarnessStatus,
  type Host,
  initCreatesStore,
  isPlainObject,
  oneLine,
  openStore,
  POPPLER_NEEDED,
  pdftotextMaker,
  probeEmbed,
  probeExtract,
  probeRerank,
  probeStore,
  RERANK_ENV,
  StoreError,
  sessionRoots,
  unreadSessions,
  type VectorStatus,
  vectorFit,
} from "@agent-whisker/core";
import {
  foreignPlist,
  launchAgentState,
  type RecordedFailure,
  type ServiceState,
  serviceStatus,
  stateFields,
} from "@agent-whisker/service";
import {
  CliError,
  type Command,
  type CommandContext,
  counted,
  displayField,
  EXIT,
  errorText,
  parseCommandArgs,
  writeResult,
} from "../command.ts";
import { isOff, offStatement, staleService } from "../install/agents.ts";
import {
  AGY_OTHER_FIX,
  AGY_UNINSTALL,
  type AgyPluginLook,
  agyOlder,
  agyOurs,
  lookAgyPlugin,
} from "../install/antigravity-plugin.ts";
import {
  CLAUDE_PLUGIN_DIR,
  gitBashNote,
  lookPlugin,
  PLUGIN_ENABLE,
  PLUGIN_UNINSTALL,
  type PluginLook,
} from "../install/claude-plugin.ts";
import {
  CLIENT,
  CLIENTS,
  type ClientId,
  type ClientRow,
  disabledText,
  lookClient,
  mcpArgv,
  type PatchRow,
  probeClient,
  runsLauncher,
} from "../install/clients.ts";
import {
  CODEX_REMOVE,
  CODEX_TRUST_UNREAD,
  type CodexPluginLook,
  codexDisabled,
  codexElsewhere,
  codexHas,
  codexOtherMarket,
  codexPluginVersion,
  codexRemoves,
  lookCodexPlugin,
  MARKET_REMOVE,
} from "../install/codex-plugin.ts";
import {
  checkedVersions,
  DSH_PLUGIN_FILE,
  type DshSkill,
  dshState,
  entryLine,
  entryPlace,
  entryText,
  foreignSkillText,
  lookDsh,
  lookDshPlugin,
  lookDshSkill,
  partialAdvice,
  pluginRowLine,
  pluginRowText,
  readPluginRecord,
  twiceText,
} from "../install/dsh.ts";
import {
  ask,
  CHECK_TIMEOUT_MS,
  executable,
  exitedText,
  HERDR_APP,
  HERDR_CORE,
  isLauncherPath,
  isWantedNode,
  LAUNCHER_NAME,
  type LoginNode,
  type Lookup,
  loginNode,
  lookPiPackage,
  lookupCommand,
  lookupOnce,
  type NodeInfo,
  nodeVersionAt,
  olderThan,
  PI_EXTENSION_DIR,
  PI_PROGRAM,
  type PiPackageLook,
  runFound,
  SERVER_NAME,
  shellArgv,
  shellLine,
  unrecognised,
  WANTED_NODE_TEXT,
  wrapperPathOf,
} from "../install/external.ts";
import { APP_HOME_ENV, appHomeText, inspectMod } from "../install/herdr-mod.ts";
import { listsClient, MAGPIE, type MagpieView, magpieOnce, ROUTER_DIRECT } from "../install/mcp.ts";
import { lookRule, planRemoval, RULE_SPOTS, rulePart, unitTexts } from "../install/rules.ts";
import { clientStepId, NOT_VERIFIED_ON_WINDOWS, PROGRAMS, piTwiceText, ruleStepId } from "../install/steps.ts";
import {
  foreignLauncher,
  keptCredentialText,
  LAUNCHER_URLS,
  launcherNode,
  notWrittenText,
  plainHttpText,
  TASKSTATE_BIN,
  taskstateContent,
  taskstatePathOf,
  taskstateState,
  windowsLauncherState,
} from "../install/wrapper.ts";
import { getRerankKey, type KeptRerankKey, keptKeyText } from "../keystore.ts";
import { readHead, readWrapper, type WrapperFacts } from "../launcher.ts";
import { lastSyncFinished } from "./status.ts";

type CheckStatus = "ok" | "warn" | "fail";
type CheckReport = { id: string; status: CheckStatus; detail: string; key?: { kept: boolean; origin: string | null } };

const PI_HEAD_BYTES = 256;

/** The plist install writes is under 1 KiB. */
const PLIST_READ_MAX = 64 * 1024;

export const doctorCommand: Command = {
  name: "doctor",
  summary: "Report what each entry point of agent-whisker actually runs on, changing nothing",
  usage: "agent-whisker doctor",
  needsStore: false,
  checksIntegrity: true,
  async run(ctx) {
    parseCommandArgs(ctx.args, {}, { min: 0, max: 0 });
    // Install can wait for a cold catalogue refresh. An interactive diagnostic needs a prompt answer.
    const host = { ...ctx.host, coldCheckMs: 2_000 };
    const checks = await runChecks({ ...ctx, host });
    const rerank = await probeRerank(ctx.host);
    // the key store is asked only for a reranker that is switched on and configured
    const probed = rerank.state === "ok" || rerank.state === "failed";
    const stored: StoredKey = probed ? keptRerankKey(ctx) : { read: false, kept: null, unreadable: "" };
    const notes = probed ? rerankNotes(ctx, stored) : { warn: false, text: "" };
    const found =
      rerank.state === "off"
        ? "switched off"
        : rerank.state === "not-configured"
          ? "not configured"
          : rerank.state === "ok"
            ? rerank.format === "chat"
              ? `${rerank.model} (chat): ${rerank.ms} ms${rerank.cachedTokens ? `, cached ${rerank.cachedTokens} tokens` : ""}`
              : `${rerank.model} (rerank format): ${rerank.ms} ms`
            : rerank.reason;
    const unread = rerank.state === "off" ? "" : switchText(ctx.host.env[RERANK_ENV.enabled]);
    const removed = removedText(ctx.host.env);
    checks.push({
      id: "rerank",
      status: rerank.state === "failed" || notes.warn || unread !== "" || removed !== "" ? "warn" : "ok",
      detail: [found, notes.text, unread, removed].filter((part) => part !== "").join("; "),
      ...(stored.read ? { key: { kept: stored.kept !== null, origin: stored.kept?.origin ?? null } } : {}),
    });
    checks.push(await embedCheck(ctx));
    const evidence = evidenceSettings(ctx.host.env);
    if (evidence.state !== "off")
      checks.push({
        id: "evidence",
        status: evidence.state === "refused" ? "warn" : "ok",
        detail:
          evidence.state === "refused"
            ? evidence.reason
            : `configured for ${evidence.maxTier} documents, background ${evidence.background ? "on" : "off"} (configuration only)`,
      });
    if (ctx.host.env[EXTRACT_ENV.url]?.trim() || ctx.host.env[EXTRACT_ENV.enabled]?.trim()) {
      const extract = await probeExtract(ctx.host);
      checks.push({
        id: "extract",
        status: extract.state === "failed" ? "warn" : "ok",
        detail:
          extract.state === "failed"
            ? extract.reason
            : extract.state === "ok"
              ? `${extract.model}: ${extract.ms} ms`
              : extract.state === "off"
                ? "switched off"
                : "not configured",
      });
    }
    const width = Math.max(...checks.map((check) => check.id.length));
    writeResult(
      ctx,
      { checks },
      checks.map((check) => textLine(check, width)),
    );
    return checks.some((check) => check.status === "fail") ? EXIT.failure : EXIT.ok;
  },
};

function switchText(value: string | undefined): string {
  const word = value?.trim().toLowerCase() ?? "";
  if (word === "" || word === "on") return "";
  return `${RERANK_ENV.enabled} is ${JSON.stringify(value)}, which is taken as on; off, 0, false or no switches reranking off`;
}

const REMOVED_SETTINGS = ["AGENT_WHISKER_RERANK_CHOICE_URL", "AGENT_WHISKER_RERANK_CHOICE_MODEL"];

function removedText(env: Readonly<Record<string, string | undefined>>): string {
  const names = REMOVED_SETTINGS.filter((name) => env[name]?.trim());
  const url = env[RERANK_ENV.url]?.trim() ?? "";
  const fragment = url.includes("#") ? url.slice(url.indexOf("#")).toLowerCase() : "";
  if (fragment === "#choice" || fragment === "#parallel") names.push(`the ${fragment} fragment of ${RERANK_ENV.url}`);
  return names.length === 0 ? "" : `${names.join(", ")} ${names.length === 1 ? "is" : "are"} no longer read`;
}

/**
 * The key store is read again for its origin, since the probe's read answers with a key or none. A read that fails with
 * the key store's own CliError adds its message, which carries no key, stored text or program output, last, as it may
 * end in a command; any other error adds nothing.
 */
type StoredKey = { read: boolean; kept: KeptRerankKey | null; unreadable: string };

/** Never the key itself. */
function keptRerankKey(ctx: CommandContext): StoredKey {
  if (ctx.host.env[RERANK_ENV.key] !== undefined || ctx.keyStore === null)
    return { read: false, kept: null, unreadable: "" };
  try {
    return { read: true, kept: getRerankKey(ctx.keyStore), unreadable: "" };
  } catch (error) {
    const unreadable = error instanceof CliError && error.code === "KeyStore" ? error.message : "";
    return { read: false, kept: null, unreadable };
  }
}

function rerankNotes(ctx: CommandContext, { kept, unreadable }: StoredKey): { warn: boolean; text: string } {
  const url = ctx.host.env[RERANK_ENV.url];
  const plain = plainHttpText(url);
  const fromEnv =
    ctx.host.platform === "win32" && ctx.keyStore === null && ctx.host.env[RERANK_ENV.key] === undefined
      ? `no key is kept on Windows; the key comes from ${RERANK_ENV.key}`
      : "";
  const retired = RETIRED_MODELS.has(ctx.host.env[RERANK_ENV.model]?.trim() ?? "") ? RETIRED_TEXT : "";
  return {
    warn: plain !== "" || retired !== "" || unreadable !== "",
    text: [plain, retired, keptKeyText(kept, url), fromEnv, unreadable].filter((part) => part !== "").join("; "),
  };
}

/** Names no server: its guide gives the flags. */
const WHOLE_CHUNKS = "give the server a larger batch and context, then run agent-whisker index embed --retry";

/** Not configured is ok. Each warning gives the one command or setting that fixes it. */
async function embedCheck(ctx: CommandContext): Promise<CheckReport> {
  const id = "embed";
  try {
    const settings = embedSettings(ctx.host.env);
    if (settings.state === "not-configured") return { id, status: "ok", detail: "not configured" };
    if (settings.state === "refused") {
      return { id, status: "warn", detail: `${settings.reason}; search stays lexical until it is fixed` };
    }
    const probe = await probeEmbed(ctx.host, settings);
    const endpoint =
      probe.state === "ok"
        ? `${probe.model}: ${probe.ms} ms`
        : `${probe.model} at ${probe.url}: ${probe.reason}; check that the server runs and that ${EMBED_ENV.url} and ${EMBED_ENV.model} are right`;
    const refuses =
      probe.state === "ok" && probe.chunkRefused !== undefined
        ? `the endpoint refuses a chunk-sized text (${probe.chunkRefused}), so long chunks are embedded from their first part: ${WHOLE_CHUNKS}`
        : "";
    const held = heldVectorsText(ctx, settings, { answers: probe.state === "ok", whole: refuses === "" });
    const plain = plainHttpText(settings.url, "embedding");
    return {
      id,
      status: probe.state === "failed" || refuses !== "" || held.warn || plain !== "" ? "warn" : "ok",
      detail: [endpoint, refuses, held.text, plain].filter((part) => part !== "").join("; "),
    };
  } catch (error) {
    return { id, status: "warn", detail: `could not check: ${errorText(error)}` };
  }
}

/**
 * The command that makes the vectors is given only when the endpoint answered: while it is down that command cannot
 * work. `index embed --retry` for shortened text is given only when the endpoint now takes a whole chunk: otherwise the
 * row has said what to do first.
 */
function heldVectorsText(
  ctx: CommandContext,
  settings: EmbedOn,
  endpoint: { answers: boolean; whole: boolean },
): { warn: boolean; text: string } {
  const { answers } = endpoint;
  const read = readHeld(ctx, settings);
  if (read === null) return { warn: false, text: "" };
  if ("unreadable" in read) return { warn: true, text: `the vectors cannot be read: ${read.unreadable}` };
  const { vectors, pending } = read;
  const makes = (more: string) => (answers ? `; agent-whisker index embed makes them${more}` : "");
  if (!vectors.present) {
    return pending.documents === 0
      ? { warn: false, text: "" }
      : { warn: true, text: `no vectors yet for ${counted(pending.documents, "indexed document")}${makes("")}` };
  }
  const fit = vectorFit(vectors, { model: settings.model, passage: settings.passageTemplate });
  if (fit === "other-model") {
    return {
      warn: true,
      text: `the vectors are of ${vectors.model}, not ${settings.model}, so search ignores them${makes(" again")}`,
    };
  }
  if (fit === "other-passage") {
    return {
      warn: true,
      text: `the vectors were made with another passage template than ${EMBED_ENV.passageTemplate} gives, so search ignores them${makes(" again")}`,
    };
  }
  if (fit === "other-revisions") {
    return {
      warn: true,
      text: `the vectors were made by other revisions of the code, so search ignores them${makes(" again")}`,
    };
  }
  const them = (n: number) => (n === 1 ? "it" : "them");
  const retry = (does: string) => (answers ? `; agent-whisker index embed --retry ${does}` : "");
  const parts = [
    ...(vectors.shortened > 0
      ? [
          `${counted(vectors.shortened, "document")} embedded from shortened text${endpoint.whole ? retry(`embeds ${them(vectors.shortened)} whole`) : ""}`,
        ]
      : []),
    ...(vectors.failed > 0
      ? [
          `${counted(vectors.failed, "document")} could not be embedded (found by words alone)${retry(`tries ${them(vectors.failed)} again`)}`,
        ]
      : []),
    ...(pending.documents > 0 ? [`${counted(pending.documents, "indexed document")} to embed${makes("")}`] : []),
  ];
  return {
    warn: parts.length > 0,
    text: parts.length > 0 ? parts.join("; ") : `${counted(vectors.documents, "document")} embedded`,
  };
}

function readHeld(
  ctx: CommandContext,
  settings: EmbedOn,
): { vectors: VectorStatus; pending: { documents: number; chunks: number } } | { unreadable: string } | null {
  let store: ReturnType<typeof openStore>;
  try {
    probeStore({ home: ctx.home });
    store = openStore({ home: ctx.home, check: false, yieldCheck: false, agents: ctx.agents });
  } catch {
    return null;
  }
  try {
    requireReadableIndex(store);
    try {
      const pending = store.vectorPending({
        model: settings.model,
        passage: settings.passageTemplate,
        maxTier: settings.maxTier,
      });
      return { vectors: store.vectorStatus(), pending };
    } catch (error) {
      return { unreadable: errorText(error) };
    }
  } catch {
    return null;
  } finally {
    store.close();
  }
}

/** indexStatus reads the index; its answer is not needed here. */
function requireReadableIndex(store: ReturnType<typeof openStore>): void {
  store.indexStatus();
}

/** DeepSeek retired them on 2026-07-24. */
const RETIRED_MODELS: ReadonlySet<string> = new Set(["deepseek-chat", "deepseek-reasoner"]);

const RETIRED_TEXT = "deepseek-chat and deepseek-reasoner were retired; use deepseek-flash or deepseek-v4-pro";

/** Share per-run lookups and keep the displayed order independent of when each client answers. */
async function runChecks(ctx: CommandContext): Promise<CheckReport[]> {
  if (ctx.host.platform === "win32") return windowsChecks(ctx);
  const lookup = lookupOnce(ctx.host);
  const host = runFound(ctx.host, lookup, PROGRAMS);
  const wrapper = wrapperPathOf(host);
  const magpie = magpieOnce(host, lookup);
  let login: LoginNode | undefined;
  const shellNode = (): LoginNode => {
    login ??= loginNode(host);
    return login;
  };
  // Each program's `--version`, asked once: the frameworks row and the dsh-plugin row share dsh's.
  const versions = new Map<string, ReturnType<typeof frameworkVersion>>();
  const versionOf = (name: string, path: string) => {
    const key = `${name}\0${path}`;
    const known = versions.get(key) ?? frameworkVersion(host, name, path);
    versions.set(key, known);
    return known;
  };
  if (host.platform === "linux") {
    return [
      guarded("frameworks", () => frameworksCheck(lookup, ctx.agents, versionOf, host.platform)),
      guarded("cli", () => cliCheck(host)),
      guarded("service", () => serviceCheck(host, ctx.home, wrapper, null)),
      guarded("store", () => storeCheck(ctx)),
      guarded("convert", () => convertCheck(host)),
      guarded("sessions", () => sessionsCheck(ctx)),
    ];
  }
  const wrapperFacts = guarded("wrapper", () => wrapperCheck(host, wrapper, lookup));
  const wrapperNode = "node" in wrapperFacts ? wrapperFacts.node : null;
  const pending = Promise.all(
    CLIENTS.map((row) => clientReport(host, row, lookup, magpie.get, wrapper, wrapperNode, ctx.agents)),
  );
  const units: Units = { on: new Set(), uncertain: new Set(), claude: null };
  const unit = (id: string, check: () => UnitRow): CheckReport =>
    guarded(id, () => {
      const made = check();
      if (made.uncertain) units.uncertain.add(id);
      if (made.gives !== undefined) units.on.add(made.gives);
      if (made.claude !== undefined) units.claude = made.claude;
      return { status: made.status, detail: made.detail };
    });
  // Check the units while the independent MCP listings are in flight.
  const unitRow = unitChecks(ctx, host, wrapper, versionOf);
  const unitReports = CLIENTS.map((row) => unit(row.unit.step, () => unitRow[row.id](lookup(row.program))));
  const clients = await pending;
  const served = new Set(clients.filter((report) => report.served).map((report) => report.client));
  return [
    guarded("frameworks", () => frameworksCheck(lookup, ctx.agents, versionOf, host.platform)),
    guarded("cli", () => cliCheck(host)),
    { id: "wrapper", status: wrapperFacts.status, detail: wrapperFacts.detail },
    guarded("pi", () =>
      isOff(ctx.agents, "pi")
        ? { status: "ok" as const, detail: offStatement(PI_PROGRAM, ctx.agents) }
        : piCheck(host, lookup(PI_PROGRAM), shellNode),
    ),
    ...clients.map(({ id, status, detail }) => ({ id, status, detail })),
    ...unitReports,
    guarded("hook-node", () => hookNodeCheck(host, lookup(CLIENT.claude.program), ctx.agents, shellNode)),
    guarded("rules", () => rulesCheck(host, lookup, served, ctx.agents, units)),
    guarded("service", () => serviceCheck(host, ctx.home, wrapper, wrapperNode)),
    guarded("herdr-mod", () => herdrModCheck(ctx, lookup(HERDR_APP))),
    guarded("ssh", () => sshCheck(host, wrapper)),
    guarded("store", () => storeCheck(ctx)),
    guarded("convert", () => convertCheck(host)),
    guarded("sessions", () => sessionsCheck(ctx)),
  ];
}

const unitCheck = ({ status, detail }: UnitRow) => ({ status, detail });

const NOT_ON_WINDOWS = "doctor does not check this integration on Windows yet";

/** On Windows there is no POSIX login shell, so programs are found by core's lookup on this process's own PATH. */
async function windowsChecks(ctx: CommandContext): Promise<CheckReport[]> {
  const notYet = (id: string): CheckReport => ({ id, status: "warn", detail: NOT_ON_WINDOWS });
  const lookup = lookupOnce(ctx.host);
  const host = runFound(ctx.host, lookup, PROGRAMS);
  const launcher = wrapperPathOf(host);
  const wrapper = guarded("wrapper", () => wrapperCheck(host, launcher, lookup));
  const wrapperNode = "node" in wrapper ? wrapper.node : null;
  const magpie = magpieOnce(host, lookup);
  const versionOf = (name: string, path: string) => frameworkVersion(host, name, path);
  const unitRow = unitChecks(ctx, host, launcher, versionOf);
  return [
    guarded("frameworks", () => frameworksCheck(lookup, ctx.agents, versionOf, host.platform)),
    guarded("cli", () => cliCheck(ctx.host)),
    { id: "wrapper", status: wrapper.status, detail: wrapper.detail },
    notYet("pi"),
    ...(
      await Promise.all(
        CLIENTS.map((row) => clientReport(host, row, lookup, magpie.get, launcher, wrapperNode, ctx.agents)),
      )
    ).map(({ id, status, detail }) => ({ id, status, detail })),
    ...CLIENTS.map((row) =>
      row.unit.windows
        ? guarded(row.unit.step, () => unitCheck(unitRow[row.id](lookup(row.program))))
        : notYet(row.unit.step),
    ),
    notYet("hook-node"),
    notYet("rules"),
    guarded("service", () => serviceCheck(ctx.host, ctx.home, wrapperPathOf(ctx.host), null)),
    notYet("herdr-mod"),
    notYet("ssh"),
    guarded("store", () => storeCheck(ctx)),
    guarded("convert", () => convertCheck(ctx.host)),
    guarded("sessions", () => sessionsCheck(ctx)),
  ];
}

/** Reads no session text and builds no session index. */
function sessionsCheck(ctx: CommandContext): { status: CheckStatus; detail: string } {
  const agents = ctx.agents;
  if (!agents.ok) {
    return { status: "fail", detail: `${agents.why}: sessions are neither collected nor shown until it is fixed` };
  }
  const roots = sessionRoots(ctx.host.env, ctx.host.homeDir);
  const kept = sessionIndexText(ctx.home, agents);
  const parts = HARNESSES.map((harness) => {
    const root = roots[harness];
    let found = false;
    try {
      found = statSync(root).isDirectory();
    } catch {
      // Deliberately ignored: absent or unreadable both count as not found; this check only reports.
    }
    if (isOff(agents, harness)) {
      // A program that is off: its directory is only checked to exist, never listed.
      const row = kept.rows.find((h) => h.harness === harness);
      const held =
        row === undefined || row.sessions === 0 || row.firstMs === null || row.lastMs === null
          ? ""
          : `, ${row.sessions} ${row.sessions === 1 ? "session" : "sessions"} kept from ${isoDay(row.firstMs)} to ${isoDay(row.lastMs)}, not shown`;
      return found || held !== "" ? `${harness} off: ${root} not read${held}` : `${harness} off`;
    }
    const unread = found ? unreadSessions(harness, root) : [];
    const notRead = unread.length === 0 ? "" : ` (not read: ${unread.join("; ")})`;
    return `${harness} ${root} ${found ? "found" : "not found"}${notRead}`;
  });
  parts.push(kept.detail);
  return { status: kept.status, detail: parts.join("; ") };
}

function isoDay(ms: number): string {
  const day = new Date(ms);
  return `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}`;
}

function sessionIndexText(
  home: string,
  agents: AgentsSetting,
): { status: CheckStatus; detail: string; rows: readonly HarnessStatus[] } {
  if (!existsSync(home)) return { status: "ok", detail: "there is no data directory, so no session index", rows: [] };
  let store: ReturnType<typeof openStore>;
  try {
    store = openStore({ home, check: false, yieldCheck: false, agents });
  } catch (error) {
    return { status: "ok", detail: `the session index cannot be read: ${errorText(error)}`, rows: [] };
  }
  try {
    const status = store.sessionStatus();
    if (!status.present) return { status: "ok", detail: "the session index has not been built yet", rows: [] };
    const sessions = status.harnesses.reduce((sum, h) => sum + h.sessions, 0);
    const gone = status.harnesses.reduce((sum, h) => sum + h.sourceGone, 0);
    const synced =
      status.syncedMs === null ? "not synced yet" : `index synced ${new Date(status.syncedMs).toISOString()}`;
    return {
      status: "ok",
      detail: `${synced}: ${sessions} ${sessions === 1 ? "session" : "sessions"} kept, ${gone} source gone`,
      rows: status.harnesses,
    };
  } catch (error) {
    return { status: "fail", detail: `truth/sessions.db cannot be read: ${errorText(error)}`, rows: [] };
  } finally {
    store.close();
  }
}

/**
 * Programs are found on PATH through host.run, as ingest finds them. A pdftotext that is Xpdf's, whatever its exit, or
 * names no maker, is warn, as ingest refuses it.
 */
function convertCheck(host: Host): { status: CheckStatus; detail: string } {
  let warn = false;
  const parts = EXTRACTOR_PROGRAMS.map(({ program, versionFlag: flag, missing, oldest }) => {
    const argv = [program, flag];
    // Keep a missing program distinct from a timeout.
    const result = host.run(program, [flag], { timeoutMs: CHECK_TIMEOUT_MS });
    if (result.code === 127) {
      warn = true;
      const install =
        program === "pdftotext" || program === "pdftoppm"
          ? "Poppler (poppler on Homebrew, poppler-utils on Debian/Ubuntu)"
          : program;
      return `${program} not found, so ${missing}; install ${install}`;
    }
    if (result.code === null) {
      warn = true;
      return `${shellLine(argv)} did not finish within ${CHECK_TIMEOUT_MS / 1000} s`;
    }
    // Xpdf's pdftotext exits 99 for -v, and ingest refuses any pdftotext that does not name Poppler.
    const maker = program === "pdftotext" ? pdftotextMaker(`${result.stdout}\n${result.stderr}`) : "poppler";
    if (
      maker === "xpdf" ||
      (maker === "other" && result.code === 0 && `${result.stdout}${result.stderr}`.trim() !== "")
    ) {
      warn = true;
      return POPPLER_NEEDED;
    }
    if (result.code !== 0) {
      warn = true;
      return exitedText(argv, { code: result.code, stderr: result.stderr });
    }
    const first = `${result.stdout}\n${result.stderr}`.split("\n").find((line) => line.trim() !== "");
    if (first === undefined) {
      warn = true;
      return unrecognised(argv);
    }
    const text = first.trim();
    const prefix = [`${program} version `, `${program} `, ...(program.startsWith("python") ? ["Python "] : [])].find(
      (candidate) => text.startsWith(candidate),
    );
    const version = prefix === undefined ? text : text.slice(prefix.length);
    if (oldest !== undefined && olderThan(version, oldest)) {
      warn = true;
      return `${program} ${version} is older than ${oldest}, so ${missing}; install ${program} ${oldest} or later`;
    }
    return `${program} ${version}`;
  });
  return { status: warn ? "warn" : "ok", detail: parts.join("; ") };
}

function guarded<T extends { status: CheckStatus; detail: string }>(
  id: string,
  check: () => T,
): (T & { id: string }) | CheckReport {
  try {
    return { id, ...check() };
  } catch (error) {
    return { id, status: "warn", detail: `could not check: ${errorText(error)}` };
  }
}

/**
 * On Windows the real PATH of a program started from Explorer is the user's, which is not read, so the names are said
 * to come from this process's PATH.
 */
function frameworksCheck(
  lookup: (name: string) => Lookup,
  agents: AgentsSetting,
  versionOf: (name: string, path: string) => { version: string } | { why: string },
  platform: Host["platform"],
): { status: CheckStatus; detail: string } {
  const windows = platform === "win32";
  const parts: string[] = [];
  let warn = false;
  const report = (name: string): void => {
    const row = CLIENTS.find((client) => client.program === name);
    if (row !== undefined && isOff(agents, row.id)) {
      parts.push(`${name} off for ${SERVER_NAME}`);
      return;
    }
    const found = lookup(name);
    if (found.kind === "missing") {
      parts.push(windows ? `${name} not found on this process's PATH` : `${name} not found in the login shell`);
      return;
    }
    if (found.kind === "unknown") {
      warn = true;
      parts.push(`${name}: ${found.why}`);
      return;
    }
    const version = versionOf(name, found.path);
    if ("why" in version) {
      warn = true;
      parts.push(`${name} at ${found.path}: ${version.why}`);
    } else parts.push(`${name} ${version.version} (${found.path})`);
  };
  for (const name of [...PROGRAMS, HERDR_CORE]) report(name);
  return { status: warn ? "warn" : "ok", detail: parts.join("; ") };
}

/** Compares files only, without running herdr-app check, which writes files. */
function herdrModCheck(ctx: CommandContext, app: Lookup): { status: CheckStatus; detail: string } {
  const host = ctx.host;
  const apply = "agent-whisker install --apply herdr-mod";
  const seen = inspectMod(app, host.env, host.homeDir, ctx.appModDir);
  if (seen.kind === "no-app")
    return { status: "ok", detail: "the Herdr app is not installed, so there is no mod to check" };
  if (seen.kind === "unknown") return { status: "warn", detail: seen.why };
  if (seen.kind === "relative") {
    return {
      status: "warn",
      detail: `${APP_HOME_ENV} is ${JSON.stringify(seen.value)}, a relative path; set it to an absolute path, or unset it to use ${seen.fallback}`,
    };
  }
  const where = appHomeText(seen.home);
  if (seen.kind === "no-home") {
    const state = seen.notFolder ? "is not a folder" : "does not exist";
    return { status: "warn", detail: `${seen.home.path} ${state}; open the Herdr app once, then ${apply}; ${where}` };
  }
  if (seen.kind === "no-source") {
    return { status: "warn", detail: `this checkout has no mod files to compare with: ${seen.why}; ${where}` };
  }
  const { target, state } = seen;
  if (state.kind === "current")
    return { status: "ok", detail: `the agent-whisker mod in ${target} is current; ${where}` };
  if (state.kind === "absent") {
    return {
      status: "warn",
      detail: `the agent-whisker mod is not installed at ${target}; install it with: ${apply}; ${where}`,
    };
  }
  if (state.kind === "stale") {
    return {
      status: "warn",
      detail: `the agent-whisker mod in ${target} differs from this checkout (${state.differing.join(", ")}); update it with: ${apply}; ${where}`,
    };
  }
  return {
    status: "warn",
    detail: `${target} was not written by install (${state.why}); move it away, then ${apply}; ${where}`,
  };
}

/** Follow npm's link to the pi package whose bin entry owns this executable. */
function piPackageVersion(path: string): string | undefined {
  if (!isAbsolute(path)) return;
  try {
    const entry = realpathSync(path);
    const owner = /^(.*[\\/]node_modules[\\/](@earendil-works|@mariozechner)[\\/]pi-coding-agent)[\\/]/.exec(entry);
    if (!owner?.[1]) return;
    const manifestPath = join(owner[1], "package.json");
    const stat = statSync(manifestPath);
    if (!stat.isFile() || stat.size > 64 * 1024) return;
    const manifest: unknown = JSON.parse(readHead(manifestPath, stat.size).toString("utf8"));
    if (
      isPlainObject(manifest) &&
      manifest.name === `${owner[2]}/pi-coding-agent` &&
      isPlainObject(manifest.bin) &&
      typeof manifest.bin.pi === "string" &&
      resolve(owner[1], manifest.bin.pi) === entry &&
      typeof manifest.version === "string" &&
      /^\d+\.\d+\.\d+[0-9A-Za-z.+-]*$/.test(manifest.version)
    )
      return manifest.version;
  } catch {
    // Custom layouts and unreadable manifests use the program's own answer.
  }
  return undefined;
}

function frameworkVersion(host: Host, name: string, path: string): { version: string } | { why: string } {
  const version = name === PI_PROGRAM ? piPackageVersion(path) : undefined;
  if (version !== undefined) return { version };
  const argv = [path, "--version"];
  const answer = ask(host, argv, CHECK_TIMEOUT_MS);
  if (answer.kind === "silent") return { why: answer.why };
  if (answer.code !== 0) return { why: exitedText(argv, answer) };
  const first = answer.stdout.split("\n").find((line) => line.trim() !== "");
  if (first === undefined) return { why: unrecognised(argv) };
  const text = first.trim();
  return { version: text.startsWith(`${name} `) ? text.slice(name.length + 1) : text };
}

function cliCheck(host: Host): { status: CheckStatus; detail: string } {
  const node = `node ${host.nodeVersion} (${host.execPath})`;
  if (isWantedNode(host.nodeVersion)) return { status: "ok", detail: `this command runs on ${node}` };
  return { status: "fail", detail: `this command runs on ${node}; agent-whisker needs node ${WANTED_NODE_TEXT}` };
}

/** A launcher that holds the rerank key, or a URL with a credential in its query, is warned of without the value. */
function wrapperCheck(
  host: Host,
  wrapper: string,
  lookup: (name: string) => Lookup,
): { status: CheckStatus; detail: string; node: NodeInfo | null } {
  const launcher = launcherWithKey(host, wrapper);
  const task = taskstateLine(host, launcher.node?.path ?? launcherNode(host), launcher.refused);
  const shims = host.platform === "win32" && !launcher.refused ? shimsLine(wrapper, launcher.node) : null;
  const first = existsSync(wrapper) ? foundFirst(lookup, wrapper, host.platform === "win32") : null;
  const warn = task.warn || shims !== null || first !== null;
  const status: CheckStatus = launcher.status === "fail" ? "fail" : warn ? "warn" : launcher.status;
  const detail = [launcher.detail, shims, task.text, first].filter((part) => part !== null).join("; ");
  return { status, detail, node: launcher.node };
}

/**
 * What a person types there and the hooks that call the command by name run that one, which names no Node of its own
 * (npm's link runs the PATH's node) and carries none of the launcher's settings.
 */
function foundFirst(lookup: (name: string) => Lookup, wrapper: string, windows: boolean): string | null {
  const found = lookup(LAUNCHER_NAME);
  if (found.kind !== "found") return null;
  // On Windows the lookup finds a `.cmd` shim, never the settings file: it is ours when it is in the launcher's folder.
  const absolute = windows ? win32.isAbsolute : isAbsolute;
  if (!absolute(found.path) || isLauncherPath(found.path, wrapper, windows)) return null;
  const finds = windows ? "this process's PATH finds" : "the login shell finds";
  const before = windows ? win32.dirname(found.path) : dirname(found.path);
  return `${finds} ${LAUNCHER_NAME} at ${found.path} before ${wrapper}, so what you type there and the hooks that call ${LAUNCHER_NAME} by name run that one, without the launcher's node and settings; put ${dirname(wrapper)} before ${before} in PATH`;
}

function shimsLine(wrapper: string, node: NodeInfo | null): string | null {
  if (node === null) return null;
  const state = windowsLauncherState(wrapper, readHead(wrapper, 64 * 1024).toString("utf8"), node.path);
  if (state.ok) return null;
  if (state.problem === "foreign") {
    const { what, fix } = notWrittenText(state.path ?? wrapper);
    return `${what}; ${fix}`;
  }
  return `the .cmd and shell script beside ${wrapper} are missing or differ from the ones install writes for ${node.path}; ${LAUNCHER_NAME} install --apply wrapper writes them`;
}

/**
 * Missing or not install's is a warning, since the units' hooks and the shells of Codex, pi, Antigravity and dsh then
 * find no taskstate or another one.
 */
function taskstateLine(host: Host, node: string, refused: boolean): { warn: boolean; text: string } {
  const path = taskstatePathOf(host);
  const look = host.platform === "win32" ? windowsLauncherState(path, taskstateContent(node, true), node) : null;
  const state = look === null ? taskstateState(path, taskstateContent(node)) : look.ok ? "current" : look.problem;
  const apply = `${LAUNCHER_NAME} install --apply wrapper`;
  if (state === "current") return { warn: false, text: `${path} runs this checkout's taskstate` };
  if (state === "missing") {
    const lost = `${path} does not exist, so the units' hooks and the agents' shells find no taskstate`;
    return { warn: true, text: refused ? lost : `${lost}; write it with: ${apply}` };
  }
  if (state === "differs") {
    const other = `${path} does not run ${TASKSTATE_BIN} on this node`;
    return { warn: true, text: refused ? other : `${other}; ${apply} writes it again` };
  }
  const { what, fix } = notWrittenText(look !== null && !look.ok && look.path ? look.path : path);
  return { warn: true, text: `${what}; ${fix}` };
}

function launcherWithKey(
  host: Host,
  wrapper: string,
): { status: CheckStatus; detail: string; node: NodeInfo | null; refused: boolean } {
  const read = readWrapper(wrapper);
  if (read === null) {
    return {
      status: "warn",
      detail: `${wrapper} does not exist; write it with: agent-whisker install --apply wrapper`,
      node: null,
      refused: false,
    };
  }
  const part = launcherPart(host, wrapper, read);
  const credential = LAUNCHER_URLS.map((carried) => keptCredentialText(wrapper, read.values[carried.name], carried))
    .filter((part) => part !== "")
    .join("; ");
  if (credential === "") return part;
  return { ...part, status: part.status === "fail" ? "fail" : "warn", detail: `${part.detail}; ${credential}` };
}

function launcherPart(
  host: Host,
  wrapper: string,
  read: WrapperFacts,
): { status: CheckStatus; detail: string; node: NodeInfo | null; refused: boolean } {
  const found = launcherCheck(host, wrapper, read);
  const atLeastWarn: CheckStatus = found.status === "fail" ? "fail" : "warn";
  if (read.key !== "foreign" && foreignLauncher(wrapper)) {
    const { what, fix } = notWrittenText(wrapper);
    const calls = read.node === null ? "" : `${found.detail}; `;
    return { status: atLeastWarn, detail: `${calls}${what}; ${fix}`, node: found.node, refused: true };
  }
  if (read.key === null) return { ...found, refused: false };
  const fix =
    read.key === "foreign"
      ? `in a line install did not write: take the key out yourself and give it to install in ${RERANK_ENV.key}`
      : "in plain text: move it into the key store with: agent-whisker install --apply wrapper (install --dry-run first says what else the new launcher leaves out)";
  return {
    status: atLeastWarn,
    detail: `${found.detail}; it holds ${RERANK_ENV.key} ${fix}`,
    node: found.node,
    refused: read.key === "foreign",
  };
}

function launcherCheck(
  host: Host,
  wrapper: string,
  read: WrapperFacts,
): { status: CheckStatus; detail: string; node: NodeInfo | null } {
  if (read.node === null) {
    return {
      status: "warn",
      detail: `unrecognised wrapper ${wrapper}: it has no ${wrapper.endsWith(".mjs") ? 'lines const node = "<node>"; and const entry = "<entry>";' : 'line exec "<node>" "<entry>" "$@"'}`,
      node: null,
    };
  }
  const home = read.home === null ? "" : `, data directory ${read.home}`;
  if (!existsSync(read.node)) return { status: "fail", detail: pinnedNodeGone(wrapper, read), node: null };
  const version = nodeVersionAt(host, read.node);
  if ("why" in version) return { status: "warn", detail: `${wrapper} calls ${read.node}; ${version.why}`, node: null };
  const node = { path: read.node, version: version.version };
  const text = `${wrapper} calls ${nodeText(node)}${home}`;
  if (!isWantedNode(node.version)) {
    return { status: "fail", detail: `${text}; it must call node ${WANTED_NODE_TEXT}`, node };
  }
  // The package the launcher runs can go while its Node stays (a version manager removes a Node's global packages
  // with that Node; a checkout can be moved): every entry point then fails.
  if (read.main !== null && !existsSync(read.main)) {
    const again = `install ${LAUNCHER_NAME} again, then run ${LAUNCHER_NAME} install --apply all`;
    return { status: "fail", detail: `${wrapper} runs ${read.main}, which does not exist; ${again}`, node };
  }
  return { status: "ok", detail: text, node };
}

/**
 * A Node upgrade leaves it so: winget, nvm-windows, volta, fnm or nvm remove the folder of the version install ran on.
 * Every entry point that names that Node then fails and only says it cannot find node.
 */
function pinnedNodeGone(wrapper: string, read: Pick<WrapperFacts, "node" | "main">): string {
  const direct =
    read.main === null ? "" : ` (with the launcher broken, run it as: node "${read.main}" install --apply wrapper)`;
  return `${wrapper} calls ${read.node}, which does not exist (a Node upgrade or uninstall removes the version install ran on); run ${LAUNCHER_NAME} install --apply wrapper with node ${WANTED_NODE_TEXT} on PATH${direct}, then ${LAUNCHER_NAME} install --apply all for the entries that name the same node`;
}

/** Any version is ok, since the pi extension starts the launcher, which names its own Node. */
function piCheck(
  host: Host,
  found: Lookup | undefined,
  shellNode: () => LoginNode,
): { status: CheckStatus; detail: string } {
  if (found === undefined || found.kind === "missing") {
    return { status: "ok", detail: `${PI_PROGRAM} not found in the login shell` };
  }
  if (found.kind === "unknown") return { status: "warn", detail: found.why };
  if (!isAbsolute(found.path)) {
    return { status: "warn", detail: `the login shell's pi is ${found.path}, not a file doctor can read` };
  }
  const real = realpathSync(found.path);
  const first = readHead(real, PI_HEAD_BYTES).toString("utf8").split("\n")[0] ?? "";
  const shown = real === found.path ? found.path : `${found.path} -> ${real}`;
  let node: NodeInfo;
  if (/^#!\s*\/usr\/bin\/env\s+node\s*$/.test(first)) {
    const login = shellNode();
    if (login.kind === "unknown")
      return { status: "warn", detail: `pi (${shown}) runs the login shell's node; ${login.why}` };
    if (login.kind === "missing") {
      return { status: "fail", detail: `pi (${shown}) runs the login shell's node, and the login shell finds no node` };
    }
    node = login.node;
  } else {
    const interpreter = /^#!\s*(\/\S+)\s*$/.exec(first)?.[1];
    if (interpreter === undefined || !basename(interpreter).startsWith("node")) {
      return { status: "warn", detail: `unrecognised first line of ${real}; doctor cannot tell which node pi runs on` };
    }
    if (!existsSync(interpreter)) {
      return { status: "fail", detail: `pi (${shown}) runs ${interpreter}, which does not exist` };
    }
    const version = nodeVersionAt(host, interpreter);
    if ("why" in version) return { status: "warn", detail: `pi (${shown}) runs ${interpreter}; ${version.why}` };
    node = { path: interpreter, version: version.version };
  }
  return { status: "ok", detail: `pi (${shown}) runs on ${nodeText(node)}` };
}

/**
 * Magpie's entry is the installer's own, so a command there that is not the launcher is fail. A direct entry running
 * another command is only warn: a source checkout registered by hand works.
 */
async function clientReport(
  host: Host,
  row: ClientRow,
  lookup: (name: string) => Lookup,
  magpie: () => MagpieView,
  wrapper: string,
  node: NodeInfo | null,
  agents: AgentsSetting,
): Promise<CheckReport & { client: ClientId; served: boolean }> {
  const id = clientStepId(row);
  const client = row.id;
  try {
    const checked = await clientCheckOn(host, row, lookup(row.program), magpie, wrapper, node, agents);
    const detail =
      host.platform === "win32" && row.windowsUnverified === true
        ? `${checked.detail}; ${NOT_VERIFIED_ON_WINDOWS}`
        : checked.detail;
    return { id, client, ...checked, detail };
  } catch (error) {
    return { id, client, served: false, status: "warn", detail: `could not check: ${errorText(error)}` };
  }
}

async function clientCheckOn(
  host: Host,
  row: ClientRow,
  found: Lookup,
  getMagpie: () => MagpieView,
  wrapper: string,
  node: NodeInfo | null,
  agents: AgentsSetting,
): Promise<{ status: CheckStatus; detail: string; served: boolean }> {
  // On Windows the entry names the Node the launcher pins, which is not always the one doctor runs on.
  const wanted = mcpArgv(host, wrapper, node?.path);
  if (!agents.ok) {
    return {
      status: "warn",
      detail: `cannot tell whether ${row.name} is on for agent-whisker: ${agents.why}`,
      served: false,
    };
  }
  if (isOff(agents, row.id))
    return { status: "ok", detail: offClientText(host, row, found, wrapper, node?.path, agents), served: false };
  if (found.kind === "missing") return { status: "ok", detail: `${row.program} is not installed`, served: false };
  if (found.kind === "unknown") return { status: "warn", detail: found.why, served: false };
  const magpie = getMagpie();
  if (row.kind === "patch") return dshCheck(host, row, magpie, wrapper, node);
  if (magpie.kind === "unknown") {
    return { status: "warn", detail: `could not tell whether Magpie serves ${row.name}: ${magpie.why}`, served: false };
  }
  const on = node === null ? "the node the wrapper calls" : nodeText(node);
  const launched = shellLine(wanted);
  if (magpie.kind === "present" && listsClient(magpie.entry, row.magpie)) {
    const entry = magpie.entry;
    const command = shellLine([entry.command, ...entry.args]);
    if (host.platform === "win32") {
      return {
        status: "warn",
        detail: `${row.name} gets it through Magpie, which is ${NOT_VERIFIED_ON_WINDOWS}`,
        served: true,
      };
    }
    if (!runsLauncher(entry, wanted)) {
      return {
        status: "fail",
        detail: `${row.name} gets it through Magpie, but ${MAGPIE} runs ${command} for ${SERVER_NAME}, not the wrapper ${launched}`,
        served: true,
      };
    }
    const route = entry.hub === "direct" ? "direct" : "shared through the MCP router (not direct)";
    const detail = `${row.name} gets it through Magpie: ${MAGPIE} runs ${command} on ${on}, ${route}, for ${entry.agents.join(", ")}`;
    if (entry.hub === "direct") return { status: "ok", detail, served: true };
    if ((await probeClient(host, row, found.path, wrapper, node?.path)).kind !== "present")
      return { status: "warn", detail, served: true };
    return {
      status: "warn",
      detail: `${detail}; ${row.name} also has its own ${SERVER_NAME} entry, so it gets every tool twice, as ${row.tools}… and again through Magpie's router; keep one: ${shellLine(ROUTER_DIRECT)}, or ${shellLine(row.remove)}`,
      served: true,
    };
  }
  const look = await probeClient(host, row, found.path, wrapper, node?.path);
  if (look.kind === "unknown") return { status: "warn", detail: look.why, served: false };
  const step = `${LAUNCHER_NAME} install --apply ${clientStepId(row)}`;
  if (look.kind === "absent") {
    return {
      status: "warn",
      detail: `${row.name} has no ${SERVER_NAME} server; register it with: ${step}`,
      served: false,
    };
  }
  if (look.elsewhere === undefined && runsLauncher(look.entry, wanted)) {
    const detail = `${row.name} runs ${launched} on ${on}, registered directly`;
    if (look.disabled)
      return { status: "warn", detail: `${detail}; ${row.name} has it ${disabledText(row)}`, served: true };
    if (look.health === undefined || look.health.startsWith("✔")) return { status: "ok", detail, served: true };
    return { status: "warn", detail: `${detail}; ${row.name} reports: ${look.health}`, served: true };
  }
  const where = look.elsewhere === undefined ? "" : ` (${look.elsewhere})`;
  return {
    status: "warn",
    detail: `${row.name} runs ${shellLine([look.entry.command, ...look.entry.args])} as ${SERVER_NAME}${where}; install would write ${launched}; for that, run ${shellLine(row.remove)}, then ${step}`,
    served: true,
  };
}

function offClientText(
  host: Host,
  row: ClientRow,
  found: Lookup,
  wrapper: string,
  node: string | undefined,
  agents: AgentsSetting,
): string {
  const off = offStatement(row.name, agents);
  if (found.kind !== "found") return off;
  if (row.kind === "patch") {
    const state = dshState(lookDsh(host), false, mcpArgv(host, wrapper, node));
    const entries =
      state.kind === "every" || state.kind === "profiles" ? [state.entry] : state.kind === "twice" ? state.entries : [];
    const files = [...new Set(entries.map((entry) => entry.file))];
    if (files.length === 0) return off;
    return `${off}; it still has the ${SERVER_NAME} server in ${files.join(" and ")}; to take it away: remove the ${SERVER_NAME} entry from ${files.join(" and from ")}`;
  }
  const look = lookClient(host, row, wrapper, node);
  if (look.kind !== "present") return off;
  return `${off}; it still has the ${SERVER_NAME} server (${shellLine([look.entry.command, ...look.entry.args])}); to take it away: ${shellLine(row.remove)}`;
}

function dshCheck(
  host: Host,
  row: PatchRow,
  magpie: MagpieView,
  wrapper: string,
  node: NodeInfo | null,
): { status: CheckStatus; detail: string; served: boolean } {
  const listed = magpie.kind === "present" && listsClient(magpie.entry, row.magpie);
  const wanted = mcpArgv(host, wrapper, node?.path);
  const state = dshState(lookDsh(host), listed, wanted);
  const launched = shellLine(wanted);
  const step = `${LAUNCHER_NAME} install --apply ${clientStepId(row)}`;
  if (state.kind === "unknown") return { status: "warn", detail: state.why, served: false };
  if (state.kind === "twice") {
    const { what, keep } = twiceText(state, row.name);
    return { status: "warn", detail: `${what}; ${keep}`, served: false };
  }
  if (state.kind === "none") {
    const lead = [`${row.name} has no ${SERVER_NAME} entry in a file it reads`, ...state.notes].join("; ");
    const fix = state.rootExists ? `add this line to ${state.root}: ${entryLine(wanted)}` : `register it with: ${step}`;
    return { status: "warn", detail: `${lead}; ${fix}`, served: false };
  }
  const found = state.entry;
  if (!runsLauncher(found.entry, wanted)) {
    return {
      status: "warn",
      detail: `${row.name} runs ${entryText(found)} as ${SERVER_NAME}, from ${found.file}; install would write ${launched}; for that, remove the ${SERVER_NAME} entry from ${found.file}, then ${step}`,
      served: true,
    };
  }
  const on = node === null ? "the node the wrapper calls" : nodeText(node);
  const detail = `${row.name} runs ${launched} on ${on}, ${entryPlace(state)}`;
  if (state.kind === "profiles" && state.without.length > 0) {
    return { status: "warn", detail: `${detail}; ${partialAdvice(state)}`, served: true };
  }
  if (found.disabled)
    return { status: "warn", detail: `${detail}, but has it disabled in ${found.file}`, served: true };
  return { status: "ok", detail, served: true };
}

/** Claude Code's plugin look is carried so the rules row runs claude no second time. */
type Units = {
  on: Set<ClientId>;
  uncertain: Set<string>;
  claude: PluginLook | { kind: "unknown"; why: string } | null;
};

type UnitRow = {
  status: CheckStatus;
  detail: string;
  gives?: ClientId;
  uncertain?: boolean;
  claude?: PluginLook | { kind: "unknown"; why: string };
};

/** "cannot tell": a warning, never a failure and never a guess. */
function cannotTell(name: string, what: string, why: string): UnitRow {
  return {
    status: "warn",
    uncertain: true,
    detail: `cannot tell whether ${name} has the ${SERVER_NAME} ${what}: ${why}`,
  };
}

function unitGate(row: ClientRow, found: Lookup, agents: AgentsSetting, still: () => string | null): UnitRow | null {
  if (!agents.ok)
    return { status: "warn", detail: `cannot tell whether ${row.name} is on for agent-whisker: ${agents.why}` };
  if (isOff(agents, row.id)) {
    const off = offStatement(row.name, agents);
    const left = found.kind === "found" ? still() : null;
    return { status: "ok", detail: left === null ? off : `${off}; ${left}` };
  }
  if (found.kind === "missing") return { status: "ok", detail: `${row.program} is not installed` };
  if (found.kind === "unknown") return { status: "warn", detail: found.why };
  return null;
}

/** A row runs its program's listing only when it is called. */
function unitChecks(
  ctx: CommandContext,
  host: Host,
  wrapper: string,
  versionOf: (name: string, path: string) => { version: string } | { why: string },
): Readonly<Record<ClientId, (found: Lookup) => UnitRow>> {
  return {
    claude: (found) => claudePluginRow(host, found, ctx.agents),
    codex: (found) => codexPluginRow(host, found, ctx.agents),
    pi: (found) => piPackageRow(host, found, ctx.agents),
    antigravity: (found) => agyPluginRow(host, found, ctx.agents),
    dsh: (found) => dshPluginRow(ctx, host, found, wrapper, versionOf),
  };
}

function claudePluginRow(host: Host, found: Lookup, agents: AgentsSetting): UnitRow {
  const row = claudePluginLook(host, found, agents);
  const bash = found.kind === "found" ? gitBashNote(host) : "";
  return withNote(row, bash);
}

/** Only an ok row becomes warn; a worse status stays. */
export function withNote<T extends { status: CheckStatus; detail: string }>(row: T, note: string): T {
  if (note === "") return row;
  return { ...row, status: row.status === "ok" ? "warn" : row.status, detail: `${row.detail}${note}` };
}

function claudePluginLook(host: Host, found: Lookup, agents: AgentsSetting): UnitRow {
  const row = CLIENT.claude;
  const gate = unitGate(row, found, agents, () => {
    const look = lookPlugin(host);
    if (look.kind === "ours")
      return `it still has the ${SERVER_NAME} plugin; to take it away: ${shellLine(PLUGIN_UNINSTALL)}`;
    if (look.kind !== "elsewhere") return null;
    const remove = look.installs.map((install) => shellLine(install.remove)).join("; ");
    return `it still has the ${SERVER_NAME} plugin; to take it away: ${remove}`;
  });
  if (gate !== null) return gate;
  const look = lookPlugin(host);
  const apply = `${LAUNCHER_NAME} install --apply claude-plugin`;
  if (look.kind === "unknown") return { ...cannotTell(row.name, "plugin", look.why), claude: look };
  if (look.kind === "absent") {
    return {
      status: "warn",
      detail: `${row.name} does not have the ${SERVER_NAME} plugin; install it with: ${apply}`,
      claude: look,
    };
  }
  const has = `${row.name} has the ${SERVER_NAME} plugin`;
  if (look.kind === "ours") {
    const detail = `${has} from ${CLAUDE_PLUGIN_DIR}, at user scope`;
    if (look.enabled) return { status: "ok", detail, claude: look };
    return {
      status: "warn",
      detail: `${detail}, but has it disabled; turn it on with: ${shellLine(PLUGIN_ENABLE)}`,
      claude: look,
    };
  }
  const from = look.installs.map((install) => `${install.where} (${install.id}, ${install.scope} scope)`);
  const remove = look.installs.map((install) => shellLine(install.remove));
  return {
    status: "warn",
    detail: `${has} from ${from.join(" and ")}, not from ${CLAUDE_PLUGIN_DIR}; for this checkout's, run ${remove.join("; ")}, then ${apply}`,
    claude: look,
  };
}

/** Codex itself shows whether the hooks are trusted, which doctor does not read. */
function codexPluginRow(host: Host, found: Lookup, agents: AgentsSetting): UnitRow {
  const row = CLIENT.codex;
  const gate = unitGate(row, found, agents, () => {
    const look = lookCodexPlugin(host);
    if (look.kind === "ours")
      return `it still has the ${SERVER_NAME} plugin ${look.version}; to take it away: ${CODEX_REMOVE}`;
    if (look.kind === "elsewhere")
      return `it still has the ${SERVER_NAME} plugin; to take it away: ${codexRemoves(look.installs)}`;
    return null;
  });
  if (gate !== null) return gate;
  const look: CodexPluginLook | { kind: "unknown"; why: string } = lookCodexPlugin(host);
  const apply = `${LAUNCHER_NAME} install --apply codex-plugin`;
  if (look.kind === "unknown") return cannotTell(row.name, "plugin", look.why);
  if (look.kind === "absent") {
    if (typeof look.market === "string") {
      return {
        status: "warn",
        detail: `${row.name} does not have the ${SERVER_NAME} plugin; install it with: ${apply}`,
      };
    }
    return {
      status: "warn",
      detail: `${codexOtherMarket(look.market.source)}; for this checkout's, run ${MARKET_REMOVE}, then ${apply}`,
    };
  }
  if (look.kind === "elsewhere") {
    return {
      status: "warn",
      uncertain: true,
      detail: `${codexElsewhere(look.installs)}; for this checkout's, run ${codexRemoves(look.installs)}, then ${apply}`,
    };
  }
  const wanted = codexPluginVersion();
  if (!look.enabled) return { status: "warn", detail: `${codexDisabled(look.version, wanted)}; ${CODEX_TRUST_UNREAD}` };
  if (look.version !== wanted) {
    return {
      status: "warn",
      uncertain: true,
      detail: `${codexHas(look.version)}, and this checkout's is ${wanted}; update it with: ${apply}; ${CODEX_TRUST_UNREAD}`,
    };
  }
  return {
    status: "ok",
    detail: `${codexHas(look.version)}, this checkout's version; ${CODEX_TRUST_UNREAD}`,
    gives: "codex",
  };
}

function piPackageRow(host: Host, found: Lookup, agents: AgentsSetting): UnitRow {
  const row = CLIENT.pi;
  const gate = unitGate(row, found, agents, () => {
    const look = lookPiPackage(host);
    if (look.kind === "ours")
      return `it still has the package ${PI_EXTENSION_DIR}; to take it away: ${shellLine([PI_PROGRAM, "remove", PI_EXTENSION_DIR])}`;
    if (look.kind === "copy" || look.kind === "older") {
      return `it still has the extension from ${look.source}; to take it away: ${shellLine([PI_PROGRAM, "remove", look.source])}`;
    }
    if (look.kind === "twice") return `it still has the extension from ${look.sources.join(", ")}`;
    return null;
  });
  if (gate !== null) return gate;
  const look: PiPackageLook = lookPiPackage(host);
  if (look.kind === "unknown") return cannotTell(row.name, "package", look.why);
  if (look.kind === "none") {
    return {
      status: "warn",
      detail: `pi does not have the package ${PI_EXTENSION_DIR}; install it with: ${LAUNCHER_NAME} install --apply pi-package`,
    };
  }
  if (look.kind === "ours") return { status: "ok", detail: `pi has the package ${PI_EXTENSION_DIR}`, gives: "pi" };
  if (look.kind === "copy") return { status: "ok", detail: `pi has the extension from ${look.source}`, gives: "pi" };
  if (look.kind === "older") {
    return {
      status: "warn",
      uncertain: true,
      detail: `pi has an older copy of the extension from ${look.source}; update it with: ${shellLine([PI_PROGRAM, "update", look.source])}`,
    };
  }
  return {
    status: "warn",
    uncertain: true,
    detail: `${piTwiceText(look.sources)}; keep one, for example: ${look.remove.join("; ")}`,
  };
}

function agyPluginRow(host: Host, found: Lookup, agents: AgentsSetting): UnitRow {
  const row = CLIENT.antigravity;
  const gate = unitGate(row, found, agents, () => {
    const look = lookAgyPlugin(host);
    if (look.kind === "absent" || look.kind === "unknown") return null;
    return `it still has the ${SERVER_NAME} plugin ${look.version}; to take it away: ${shellLine(AGY_UNINSTALL)}`;
  });
  if (gate !== null) return gate;
  const look: AgyPluginLook | { kind: "unknown"; why: string } = lookAgyPlugin(host);
  const apply = `${LAUNCHER_NAME} install --apply antigravity-plugin`;
  if (look.kind === "unknown") return cannotTell(row.name, "plugin", look.why);
  if (look.kind === "absent") {
    return { status: "warn", detail: `${row.name} does not have the ${SERVER_NAME} plugin; install it with: ${apply}` };
  }
  if (look.kind === "ours") {
    const detail = agyOurs(look.version, look.enabled, host.platform === "win32");
    return look.enabled ? { status: "ok", detail, gives: "antigravity" } : { status: "warn", detail };
  }
  if (look.kind === "older")
    return { status: "warn", uncertain: look.enabled, detail: `${agyOlder(look.version)}; update it with: ${apply}` };
  return { status: "warn", uncertain: true, detail: `${look.why}; ${AGY_OTHER_FIX}` };
}

/**
 * A profile's own layer cannot disable the plugin row, so none is read for that. Whether a text reached a model is not
 * something it can tell, and it says so.
 */
function dshPluginRow(
  ctx: CommandContext,
  host: Host,
  found: Lookup,
  wrapper: string,
  versionOf: (name: string, path: string) => { version: string } | { why: string },
): UnitRow {
  const row = CLIENT.dsh;
  const remove = `${LAUNCHER_NAME} install --remove dsh-plugin`;
  const gate = unitGate(row, found, ctx.agents, () => {
    const look = lookDshPlugin(host);
    if (look.kind !== "read" || look.rows.length === 0) return null;
    return `the ${SERVER_NAME} plugin row is still in ${[...new Set(look.rows.map((r) => r.file))].join(", ")}; to take it away: ${remove}`;
  });
  if (gate !== null) return gate;
  const look = lookDshPlugin(host);
  if (look.kind === "unknown") return cannotTell(row.name, "plugin row", look.why);
  const want = { file: DSH_PLUGIN_FILE, launcher: wrapper, taskstate: taskstatePathOf(host) };
  const apply = `${LAUNCHER_NAME} install --apply dsh-plugin`;
  const fix = (what: string) =>
    look.text === null || look.own !== null ? apply : `${what} in ${look.root}: ${pluginRowLine(want)}`;
  const inRoot = look.rows.find((r) => r.file === look.root);
  if (inRoot === undefined) {
    const where = look.text === null ? `${look.root} does not exist` : `${look.root} has no plugin row`;
    return { status: "warn", detail: `${row.name} loads no ${SERVER_NAME} plugin: ${where}; ${fix("add this line")}` };
  }
  const warns: string[] = [];
  if (inRoot.disabled) warns.push(`it is disabled in ${look.root}`);
  const exists = existsSync(inRoot.name);
  if (inRoot.name !== DSH_PLUGIN_FILE)
    warns.push(`it names ${inRoot.name}, not this checkout's ${DSH_PLUGIN_FILE}; ${fix("use this line")}`);
  else if (!exists) warns.push(`${inRoot.name} does not exist`);
  if (inRoot.launcher === null || inRoot.taskstate === null) {
    warns.push(
      `it gives no launcher and taskstate, so the plugin looks agent-whisker and taskstate up on the PATH dsh was started with, which has no ~/.local/bin when dsh is started from the Finder; ${fix("use this line")}`,
    );
  } else {
    for (const path of [inRoot.launcher, inRoot.taskstate]) {
      if (!executable(path))
        warns.push(`${path} is not an executable file; ${LAUNCHER_NAME} install --apply wrapper writes it`);
    }
  }
  const parts = [
    `${row.name} has the ${SERVER_NAME} plugin row ${pluginRowText(inRoot)} in ${look.root}, for every profile`,
  ];
  const checked = checkedVersions();
  const version = found.kind === "found" ? versionOf(row.program, found.path) : { why: "dsh is not found" };
  if ("why" in checked) warns.push(checked.why);
  else if ("why" in version) warns.push(`dsh's version cannot be read: ${version.why}`);
  else if (checked.versions.includes(version.version))
    parts.push(`dsh ${version.version}, a version the plugin was checked with`);
  else {
    warns.push(
      `dsh ${version.version} is not a version the plugin was checked with (${checked.versions.join(", ")}): it may load all the same; start a dsh session, then run ${LAUNCHER_NAME} doctor again, which says whether that session loaded it`,
    );
  }
  const record = loadRecordPart(ctx, host, look.root);
  (record.warn ? warns : parts).push(record.text);
  const detail = [...parts, ...warns, "whether its texts reach dsh's model is not something doctor can tell"].join(
    "; ",
  );
  const gives = !inRoot.disabled && exists ? { gives: "dsh" as const } : {};
  return { status: warns.length === 0 ? "ok" : "warn", detail, ...gives };
}

function loadRecordPart(ctx: CommandContext, host: Host, root: string): { warn: boolean; text: string } {
  const record = readPluginRecord(host);
  if ("why" in record) return { warn: true, text: record.why };
  if (!existsSync(ctx.home))
    return {
      warn: false,
      text: "there is no data directory, so no collected dsh session to compare the load record with",
    };
  let store: ReturnType<typeof openStore>;
  try {
    store = openStore({ home: ctx.home, check: false, yieldCheck: false, agents: ctx.agents });
  } catch (error) {
    return { warn: false, text: `the session index cannot be read: ${errorText(error)}` };
  }
  try {
    const listing = store.searchSessions({ harness: "dsh", subagents: false, limit: 1000 });
    if (listing.mode !== "sessions" || listing.syncedMs === null) {
      return {
        warn: false,
        text: "the session index has not been built yet, so no collected dsh session to compare the load record with",
      };
    }
    const newest = listing.sessions.reduce<(typeof listing.sessions)[number] | null>(
      (latest, session) => (latest === null || session.firstMs > latest.firstMs ? session : latest),
      null,
    );
    const iso = (ms: number) => new Date(ms).toISOString();
    if ("none" in record) {
      let changed: number;
      try {
        changed = statSync(root).mtimeMs;
      } catch {
        return { warn: false, text: `no load record (${record.file})` };
      }
      if (newest !== null && newest.firstMs > changed) {
        return {
          warn: true,
          text: `dsh sessions since ${iso(changed)} ran without the plugin: none wrote its load record (${record.file})`,
        };
      }
      return {
        warn: false,
        text: `no dsh session has started since ${root} last changed, so there is no load record yet; dsh loads the plugin when it next starts`,
      };
    }
    const loaded = `load record of ${iso(record.atMs)}, dsh ${record.dsh ?? "of unknown version"}`;
    if (newest === null) return { warn: false, text: `no dsh session collected yet (${loaded})` };
    let recorded: string | null = null;
    if (record.session !== null) {
      try {
        const found = store.searchSessions({ session: record.session, harness: "dsh", subagents: false, limit: 1 });
        recorded = found.mode === "sessions" ? (found.sessions[0]?.session ?? null) : null;
      } catch (error) {
        if (!(error instanceof StoreError && error.code === "NoSuchSession")) throw error;
      }
    }
    if (newest.firstMs > record.atMs && newest.session !== recorded) {
      return {
        warn: true,
        text: `dsh sessions since ${iso(record.atMs)} ran without the plugin: the newest, started ${iso(newest.firstMs)}, wrote no load record (${loaded}); after a dsh update, see what changed in dsh's upgrade guide for the names in the plugin's header`,
      };
    }
    return { warn: false, text: `the newest dsh session collected loaded it (${loaded})` };
  } catch (error) {
    return { warn: true, text: `truth/sessions.db cannot be read: ${errorText(error)}` };
  } finally {
    store.close();
  }
}

const SILENT_HOOKS =
  "the Claude Code plugin's task-state hooks stay silent (the task's view at session start, at a prompt and at a subagent's start, and the writer named before a taskstate call); the other programs run taskstate through";

/**
 * The Claude Code plugin's task-state hooks run `node` from the PATH Claude Code was started with, here the login
 * shell's, and need 22 or later; the other programs' hooks run taskstate on the launcher's node.
 */
function hookNodeCheck(
  host: Host,
  claude: Lookup,
  agents: AgentsSetting,
  shellNode: () => LoginNode,
): { status: CheckStatus; detail: string } {
  if (agents.ok && isOff(agents, "claude")) {
    return {
      status: "ok",
      detail: `${offStatement(CLIENT.claude.name, agents)}, so no task-state hook runs on the login shell's node`,
    };
  }
  if (claude.kind === "missing") {
    return { status: "ok", detail: "claude is not installed, so no task-state hook runs on the login shell's node" };
  }
  const others = `${SILENT_HOOKS} ${taskstatePathOf(host)} on the launcher's node`;
  const login = shellNode();
  if (login.kind === "unknown") return { status: "warn", detail: login.why };
  if (login.kind === "missing") return { status: "warn", detail: `the login shell finds no node, so ${others}` };
  const { path, version } = login.node;
  const runs = `the login shell runs node ${version} (${path})`;
  if (olderThan(version, "22")) return { status: "warn", detail: `${runs}, older than 22, so ${others}` };
  return { status: "ok", detail: `${runs}; the Claude Code plugin's task-state hooks need node 22 or later there` };
}

/** An absent block is ok, since the block is optional. Prints none of the files' bytes. */
function rulesCheck(
  host: Host,
  lookup: (name: string) => Lookup,
  served: ReadonlySet<ClientId>,
  agents: AgentsSetting,
  units: Units,
): { status: CheckStatus; detail: string } {
  let warn = false;
  const parts = CLIENTS.map((row) => {
    if (isOff(agents, row.id)) {
      if (row.kind !== "patch" || lookup(row.program).kind !== "found") return `${row.name}: off`;
      const skill = lookDshSkill(host);
      const kept = skill.kind === "current" || skill.kind === "older";
      return kept
        ? `${row.name}: off; the task-state skill is still in ${skill.dir}; to take it away: delete ${skill.dir}`
        : `${row.name}: off`;
    }
    const found = lookup(row.program);
    if (found.kind === "missing") return `${row.name}: ${row.program} is not installed`;
    if (found.kind === "unknown") {
      warn = true;
      return `${row.name}: ${found.why}`;
    }
    const spot = RULE_SPOTS[row.id];
    if (spot === null) return `${row.name}: ${claudePart(units.claude ?? lookPlugin(host))}`;
    const step = ruleStepId(row);
    let block: { warn: boolean; text: string };
    if (units.uncertain.has(row.unit.step)) {
      block = { warn: true, text: unitTexts.uncertain(row.name, row.unit) };
    } else if (units.on.has(row.id)) {
      const found = planRemoval(host, spot);
      if (found.kind === "none") block = { warn: false, text: unitTexts.doctorGives(row.name, row.unit) };
      else if (found.kind === "remove") {
        const files = found.files.map(({ file }) => file);
        block = { warn: true, text: unitTexts.doctorSecond(row.name, row.unit, files, step) };
      } else {
        const why = found.kind === "unknown" ? found.why : `${found.detail}; ${found.refusal}`;
        block = { warn: true, text: `${row.name}: ${why}` };
      }
    } else {
      block = served.has(row.id)
        ? rulePart(lookRule(host, spot), spot, row.name, step)
        : { warn: false, text: `${row.name}: no ${SERVER_NAME} server` };
    }
    warn ||= block.warn;
    if (row.kind !== "patch") return block.text;
    const skill = skillPart(lookDshSkill(host));
    warn ||= skill.warn;
    return `${block.text}; ${skill.text}`;
  });
  return { status: warn ? "warn" : "ok", detail: parts.join("; ") };
}

function skillPart(skill: DshSkill): { warn: boolean; text: string } {
  const apply = `${LAUNCHER_NAME} install --apply dsh-skill`;
  if (skill.kind === "unknown") return { warn: true, text: skill.why };
  if (skill.kind === "current") return { warn: false, text: `the task-state skill of this checkout in ${skill.dir}` };
  if (skill.kind === "absent") return { warn: true, text: `no task-state skill (${apply} writes it to ${skill.dir})` };
  if (skill.kind === "older")
    return { warn: true, text: `an older task-state skill in ${skill.dir} (${apply} replaces it)` };
  const { what, fix } = foreignSkillText(skill);
  return { warn: true, text: `${what}; ${fix}` };
}

/** Never a warning: the block is not Claude Code's, and the claude-plugin row warns about the plugin. */
function claudePart(look: PluginLook | { kind: "unknown"; why: string }): string {
  if (look.kind === "unknown") return `none; whether the plugin gives the start line is not known: ${look.why}`;
  if (look.kind === "ours" && look.enabled) return "none, the plugin gives the start line";
  if (look.kind === "ours") {
    return `none; the ${SERVER_NAME} plugin is disabled, so nothing gives the start line (${shellLine(PLUGIN_ENABLE)})`;
  }
  return `none; no ${SERVER_NAME} plugin of this checkout gives the start line (${LAUNCHER_NAME} install --apply claude-plugin)`;
}

/** serviceStatus: failing to get the service lock means running. */
function serviceCheck(
  host: Host,
  home: string,
  wrapper: string,
  node: NodeInfo | null,
): { status: CheckStatus; detail: string } {
  if (host.platform === "win32") return windowsServiceCheck(host, home, wrapper);
  if (host.platform !== "darwin") {
    const { running, state } = serviceStatus(host);
    const failures = lastRoundFailures(state, home);
    const detail = running
      ? "running"
      : "not running; run agent-whisker service run in the foreground, or agent-whisker sessions sync once";
    return { status: running && failures.length === 0 ? "ok" : "warn", detail: [detail, ...failures].join("; ") };
  }
  const state = launchAgentState(host);
  if (!state.installed) {
    return {
      status: "warn",
      detail: `${state.plistPath} is not installed; install it with: agent-whisker install --apply service`,
    };
  }
  const parts: string[] = [];
  const program = state.foreign ? null : state.current ? wrapper : plistProgram(state.plistPath);
  if (state.foreign) {
    const { what, fix } = foreignPlist(state.plistPath);
    parts.push(`${what}; ${fix}`);
  } else if (program === wrapper) {
    parts.push(
      `${state.plistPath} runs ${wrapper} service run on ${node === null ? "the node the wrapper calls" : nodeText(node)}`,
    );
  } else {
    parts.push(`${state.plistPath} runs ${program ?? "an unrecognised program"}, not the wrapper ${wrapper}`);
  }
  if (!state.current && !state.foreign) parts.push("it differs from what install writes now");
  parts.push(state.loaded ? "loaded" : "not loaded by launchd");
  let running: boolean | null;
  let failures: string[] = [];
  try {
    const found = serviceStatus(host);
    running = found.running;
    failures = lastRoundFailures(found.state, home);
  } catch (error) {
    running = null;
    parts.push(`could not tell whether it is running: ${errorText(error)}`);
  }
  if (running !== null) parts.push(running ? "running" : "not running");
  parts.push(...failures);
  const stale = running === true && !state.foreign ? staleService(host, wrapper) : null;
  if (stale !== null) parts.push(`${stale}; restart it with: agent-whisker install --apply service`);
  const ok = state.current && state.loaded && running === true && failures.length === 0 && stale === null;
  return { status: ok ? "ok" : "warn", detail: parts.join("; ") };
}

/**
 * Not running is ok, not warn: an idle machine is the normal state, and it starts at the next nudge or when a program
 * starts the MCP server.
 */
function windowsServiceCheck(host: Host, home: string, wrapper: string): { status: CheckStatus; detail: string } {
  const { running, state } = serviceStatus(host);
  const failures = lastRoundFailures(state, home);
  const failed = failures.map((part) => `; ${part}`).join("");
  if (!running) {
    return {
      status: failures.length === 0 ? "ok" : "warn",
      detail: `not running; it starts at the next nudge or when a program starts the MCP server${failed}`,
    };
  }
  const { version: given } = stateFields(state);
  const version = given === undefined ? "" : `, version ${given}`;
  const runs = `the service is running (pid ${state?.pid ?? "unknown"}${version})${failed}`;
  const stale = staleService(host, wrapper);
  if (stale !== null)
    return { status: "warn", detail: `${runs}; ${stale}; restart it with: agent-whisker install --apply service` };
  return { status: failures.length === 0 ? "ok" : "warn", detail: runs };
}

/**
 * service.log holds one line for a run of repeated failures, stamped with its first time. How long ago the last round
 * ran is not judged.
 */
function lastRoundFailures(state: ServiceState | null, home: string): string[] {
  const parts: string[] = [];
  const failure = (once: string, repeated: string, recorded: RecordedFailure | undefined): void => {
    if (recorded === undefined) return;
    const words = recorded.message === "" ? "" : `: ${oneLine(recorded.message)}`;
    const { atMs, sinceMs } = recorded;
    parts.push(
      sinceMs === undefined
        ? `${once} failed at ${localTime(atMs)} with ${recorded.code}${words}`
        : `${repeated} failing since ${localTime(sinceMs)}, last at ${localTime(atMs)}, with ${recorded.code}${words}`,
    );
  };
  const fields = stateFields(state);
  failure("the last round", "the rounds", fields.lastError);
  const sessions = fields.lastSessions;
  if (sessions !== undefined && "failure" in sessions) {
    failure("collecting sessions", "collecting sessions", sessions.failure);
  }
  if (parts.length > 0) parts.push(`see ${join(home, "run", "service.log")}`);
  return parts;
}

/** A field someone else wrote is printed as it is. */
function localTime(ms: unknown): string {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return String(ms);
  const at = new Date(ms);
  if (Number.isNaN(at.getTime())) return String(ms);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}:${two(at.getMinutes())}:${two(at.getSeconds())}`;
}

function plistProgram(path: string): string | null {
  const text = readHead(path, PLIST_READ_MAX).toString("utf8");
  const match = /<key>ProgramArguments<\/key>\s*<array>\s*<string>([^<]*)<\/string>/.exec(text);
  if (match === null) return null;
  return (match[1] ?? "").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
}

function sshCheck(host: Host, wrapper: string): { status: CheckStatus; detail: string } {
  const found = lookupCommand(host, LAUNCHER_NAME, false);
  const command = shellLine(shellArgv(host, false, `command -v ${LAUNCHER_NAME}`));
  if (found.kind === "unknown") return { status: "warn", detail: found.why };
  if (found.kind === "missing") {
    return {
      status: "warn",
      detail: `${command}: a non-interactive, non-login shell (as over SSH) does not find agent-whisker; call the wrapper by its absolute path: ${wrapper}`,
    };
  }
  const which = found.path === wrapper ? "the wrapper" : `not the wrapper ${wrapper}`;
  return {
    status: "ok",
    detail: `${command}: a non-login shell (as over SSH) finds agent-whisker at ${found.path} (${which})`,
  };
}

/**
 * The integrity check covers journal.db and state.db at open, index.db through indexStatus and derived/sessions.db
 * through a listing of one session (searchSessions runs it when it opens the session index). No key store is asked: the
 * store needs none. The message never carries document content.
 */
function storeCheck(ctx: CommandContext): { status: CheckStatus; detail: string } {
  const home = ctx.home;
  const initHint =
    ctx.host.platform === "linux"
      ? "run agent-whisker init"
      : "run agent-whisker init (or agent-whisker install --apply init)";
  if (!existsSync(home) && initCreatesStore(home))
    return { status: "warn", detail: `the data directory ${home} is not initialised; ${initHint}` };
  try {
    probeStore({ home });
  } catch (error) {
    if (error instanceof StoreError && error.code === "NotAStore" && initCreatesStore(home)) {
      return {
        status: "warn",
        detail: `${home} is not initialised (it is not an agent-whisker data directory); ${initHint}`,
      };
    }
    return { status: "fail", detail: `${home}: ${errorText(error)}` };
  }
  let opened: { identity: ReturnType<ReturnType<typeof openStore>["identity"]>; index: string; failed: number };
  try {
    // Opening quick-checks the truth. The reads below touch index.db and derived/sessions.db, and no table of state.db.
    const store = openStore({ home, yieldCheck: false, agents: ctx.agents });
    try {
      const identity = store.identity();
      const status = store.indexStatus();
      store.searchSessions({ limit: 1 });
      opened = { identity, index: indexText(status), failed: status.present ? status.failedTotal : 0 };
    } finally {
      store.close();
    }
  } catch (error) {
    return { status: "fail", detail: `${home} cannot be opened: ${errorText(error)}` };
  }
  const { identity } = opened;
  const status: CheckStatus = opened.failed > 0 ? "warn" : "ok";
  return { status, detail: `${home}: device ${identity.deviceId}; ${opened.index}` };
}

/**
 * "Caught up" can only report whether the most recently started sync has finished: comparing the index with the current
 * state snapshot needs search or syncIndex, which write the derived store, and doctor does not call them.
 */
function indexText(status: ReturnType<ReturnType<typeof openStore>["indexStatus"]>): string {
  if (!status.present) return "no index yet (the first search builds it)";
  const docs = `${status.docs} document${status.docs === 1 ? "" : "s"} in the index`;
  const failed = status.failedTotal > 0 ? `, ${status.failedTotal} failed` : "";
  return `${docs}${failed}, ${lastSyncFinished(status) ? "the last sync finished" : "a sync has not finished"}`;
}

function nodeText(node: NodeInfo): string {
  return `node ${node.version} (${node.path})`;
}

function textLine(check: CheckReport, width: number): string {
  return `${check.status.padEnd(4)} ${check.id.padEnd(width)} ${displayField(check.detail)}`;
}
