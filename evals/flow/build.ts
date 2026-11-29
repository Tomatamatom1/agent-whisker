// Builds the synthetic world the flow scenarios run against, under one target directory: a home holding documents,
// the Claude Code, Codex and pi session files at each agent's own path and the projects they ran in (world.ts, and
// wide.ts for the purpose scenarios), an agent-whisker data directory holding them, and bin/agent-whisker, a shim that
// runs this checkout's CLI against that data. Writes only inside the target, which must be new or empty; reads no store and no session directory of the
// machine. The shim sets every variable that chooses the data directory, the session directories, the home directory,
// the key store and reranking, so whatever the calling environment holds, the CLI it starts reads only the synthetic
// data (README.md, "Isolation"); it also logs each command it runs, with the bytes printed, to calls.log in the target.
//
// Usage: node evals/flow/build.ts <target directory> [--delegation | --wide | --pair]
//        --delegation adds the QUAYSIDE session; --wide adds the wide world of wide.ts; --pair adds the PAIRED session
import { chmodSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { initStore, openStore, sessionRoots } from "../../packages/core/src/index.ts";
import { KILNWORKS, wideDocuments, wideSessions } from "./wide.ts";
import {
  HOME_TOKEN,
  PAIRED,
  QUAYSIDE,
  type WorldEntry,
  type WorldSession,
  worldDocuments,
  worldSessions,
} from "./world.ts";

/** The CLI entry point of this checkout, which the shim runs. */
const MAIN = resolve(import.meta.dirname, "..", "..", "packages", "cli", "src", "main.ts");

/** What a build made: where things are, the shim's environment and the counts a check compares with. */
export type BuiltWorld = {
  target: string;
  /** The synthetic home directory: documents and the three agents' session directories. */
  home: string;
  /** The agent-whisker data directory (AGENT_WHISKER_HOME). */
  store: string;
  /** bin/agent-whisker. */
  shim: string;
  /** The variables the shim sets, each replacing the caller's value. */
  env: Record<string, string>;
  documents: number;
  /** Main sessions and subagent sessions, as `sessions search` lists them. */
  sessions: { main: number; subagents: number };
};

/**
 * Build the world in target (created if missing; must be empty) and return what was made. options.extra: sessions
 * written and collected beside worldSessions (the delegation runs' QUAYSIDE session, the prompt canary's PAIRED).
 * options.wide: the wide world, wide.ts's documents and sessions beside the base world's and the kiln project's
 * files, which are not ingested.
 * Throws if target is not empty or a step fails; a failed build leaves a partial target for the caller to delete.
 */
export function buildWorld(
  target: string,
  options: { extra?: readonly WorldSession[]; wide?: boolean } = {},
): BuiltWorld {
  const wide = options.wide === true;
  mkdirSync(target, { recursive: true });
  const root = realpathSync(target);
  if (readdirSync(root).length > 0) throw new Error(`build target ${root} is not empty`);
  const home = join(root, "home");
  const store = join(root, "store");
  const keys = join(root, "keys");
  mkdirSync(home, { recursive: true });
  mkdirSync(keys, { mode: 0o700 });

  const documents = [...worldDocuments(), ...(wide ? wideDocuments() : [])];
  const pdfText = new Map<string, string>();
  for (const document of documents) {
    const path = join(home, document.path);
    mkdirSync(dirname(path), { recursive: true });
    if (path.endsWith(".pdf")) {
      writeFileSync(path, "%PDF-1.4\n% Synthetic stand-in: build.ts supplies the text pdftotext would print.\n");
      pdfText.set(path, document.text);
    } else writeFileSync(path, document.text);
  }

  if (wide)
    for (const [name, text] of Object.entries(KILNWORKS.files)) {
      const path = join(home, KILNWORKS.dir, name);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
    }
  const sessions = [...worldSessions(), ...(wide ? wideSessions() : []), ...(options.extra ?? [])];
  for (const session of sessions) {
    // The working directories exist (empty), so an agent under test can be started in one of them.
    mkdirSync(join(root, session.cwd), { recursive: true });
    writeSession(root, home, session);
  }

  initStore({ home: store, deviceId: "flow-eval" });
  const handle = openStore({ home: store, check: false, yieldCheck: false });
  try {
    for (const document of documents) {
      const path = join(home, document.path);
      handle.ingestFile(
        { path, scope: "user", tier: "open", docKind: document.kind, actor: "human", entry: "eval" },
        {
          homeDir: home,
          // Only the stand-in PDF is converted; any other program is reported missing, as on a machine without it.
          run: (command, args) => {
            const text = command === "pdftotext" ? pdfText.get(args.find((arg) => pdfText.has(arg)) ?? "") : undefined;
            return text === undefined ? { code: 127, stdout: "", stderr: "" } : { code: 0, stdout: text, stderr: "" };
          },
        },
      );
    }
    handle.syncIndex();
    handle.syncSessions(sessionRoots({}, home));
  } finally {
    handle.close();
  }

  const env = {
    HOME: home,
    AGENT_WHISKER_HOME: store,
    CLAUDE_CONFIG_DIR: join(home, ".claude"),
    CODEX_HOME: join(home, ".codex"),
    PI_CODING_AGENT_DIR: join(home, ".pi", "agent"),
    AGENT_WHISKER_KEYSTORE: `file:${keys}`,
    AGENT_WHISKER_RERANK: "off",
  };
  const shim = join(root, "bin", "agent-whisker");
  mkdirSync(dirname(shim));
  mkdirSync(join(root, "tmp"));
  writeFileSync(shim, shimText(root, env));
  chmodSync(shim, 0o755);
  const subagents = sessions.reduce((sum, session) => sum + (session.subagents?.length ?? 0), 0);
  return {
    target: root,
    home,
    store,
    shim,
    env,
    documents: documents.length,
    sessions: { main: sessions.length, subagents },
  };
}

/**
 * The shim: a POSIX shell script that sets env, unsets the library description and the reranker's address, and runs
 * this checkout's CLI. `mcp` runs as is; any other command's output is counted and one line per call, `<exit code>
 * <stdout bytes> <arguments> <hook event>` separated by tabs, is appended to calls.log beside bin/, so a run's commands
 * and the bytes they returned can be read off afterwards. The hook event is the `hook_event_name` of a `hook`
 * command's input, which the shim reads whole before passing it on (a hook's input ends), and empty for any other
 * command, whose input it leaves alone.
 */
function shimText(root: string, env: Record<string, string>): string {
  const names = Object.keys(env);
  const run = `${quote(process.execPath)} ${quote(MAIN)} "$@"`;
  const temp = quote(join(root, "tmp"));
  return [
    "#!/bin/sh",
    "# Runs the agent-whisker CLI of the checkout that built this directory against the synthetic data beside it.",
    "# Each variable below replaces the caller's value, so neither the machine's store nor its session directories",
    "# are read. Built by evals/flow/build.ts.",
    ...names.map((name) => `${name}=${quote(env[name] ?? "")}`),
    `export ${names.join(" ")}`,
    "unset AGENT_WHISKER_LIBRARY_DESCRIPTION AGENT_WHISKER_RERANK_URL AGENT_WHISKER_RERANK_MODEL AGENT_WHISKER_RERANK_KEY",
    `if [ "$1" = mcp ]; then exec ${run}; fi`,
    `out=$(mktemp ${temp}/out.XXXXXX) || exit 1`,
    "event=",
    'if [ "$1" = hook ]; then',
    `  in=$(mktemp ${temp}/in.XXXXXX) || exit 1`,
    '  cat > "$in"',
    `  event=$(sed -n 's/.*"hook_event_name"[[:space:]]*:[[:space:]]*"\\([A-Za-z]*\\)".*/\\1/p' "$in" | head -n 1)`,
    `  ${run} < "$in" > "$out"`,
    "  code=$?",
    '  rm -f "$in"',
    "else",
    `  ${run} > "$out"`,
    "  code=$?",
    "fi",
    `printf '%s\\t%s\\t%s\\t%s\\n' "$code" "$(wc -c < "$out" | tr -d ' ')" "$*" "$event" >> ${quote(join(root, "calls.log"))}`,
    'cat "$out"',
    'rm -f "$out"',
    'exit "$code"',
    "",
  ].join("\n");
}

/** A single-quoted shell word. */
export function quote(text: string): string {
  return `'${text.replaceAll("'", `'"'"'`)}'`;
}

/** ISO time of entry n of a session, 40 seconds apart. */
function timeOf(session: WorldSession, n: number): string {
  return new Date(Date.parse(session.start) + n * 40_000).toISOString();
}

/**
 * Write one session (and its subagents) in its harness's own file format, at that harness's default path, with
 * HOME_TOKEN replaced by home (an absolute path, which needs no escaping in JSON).
 */
function writeSession(root: string, home: string, session: WorldSession): void {
  const cwd = join(root, session.cwd);
  const write = (path: string, lines: unknown[]) => {
    mkdirSync(dirname(path), { recursive: true });
    const text = lines.map((line) => JSON.stringify(line).replaceAll(HOME_TOKEN, home)).join("\n");
    writeFileSync(path, `${text}\n`);
  };
  if (session.harness === "claude") {
    const project = join(home, ".claude", "projects", cwd.replaceAll("/", "-"));
    write(join(project, `${session.id}.jsonl`), claudeLines(session, cwd, session.entries));
    for (const sub of session.subagents ?? []) {
      write(
        join(project, session.id, "subagents", `agent-${sub.agentId}.jsonl`),
        claudeLines(session, cwd, sub.entries, sub.agentId),
      );
    }
  } else if (session.harness === "codex") {
    const day = session.start.slice(0, 10).split("-");
    const stamp = session.start.slice(0, 19).replaceAll(":", "-");
    write(join(home, ".codex", "sessions", ...day, `rollout-${stamp}-${session.id}.jsonl`), codexLines(session, cwd));
  } else {
    const folder = `--${cwd.replace(/^\//, "").replaceAll("/", "-")}--`;
    const stamp = session.start.replaceAll(":", "-").replace(".", "-");
    write(join(home, ".pi", "agent", "sessions", folder, `${stamp}_${session.id}.jsonl`), piLines(session, cwd));
  }
}

/** Claude Code lines: one per message, a tool call as a tool_use followed by its tool_result. */
function claudeLines(session: WorldSession, cwd: string, entries: WorldEntry[], agentId?: string): unknown[] {
  const base = (n: number) => ({
    sessionId: session.id,
    ...(agentId === undefined ? {} : { agentId }),
    timestamp: timeOf(session, n),
    cwd,
    isSidechain: agentId !== undefined,
    uuid: `${agentId ?? "main"}-${n}`,
    parentUuid: n === 0 ? null : `${agentId ?? "main"}-${n - 1}`,
    version: "2.1.328",
  });
  return entries.flatMap((entry, n): unknown[] => {
    if (entry.who === "user") return [{ type: "user", ...base(n), message: { role: "user", content: entry.text } }];
    if (entry.who === "assistant")
      return [
        {
          type: "assistant",
          ...base(n),
          message: { role: "assistant", content: [{ type: "text", text: entry.text }] },
        },
      ];
    const id = `toolu_${agentId ?? "main"}_${n}`;
    const input =
      typeof entry.input !== "string"
        ? entry.input
        : entry.tool === "Bash"
          ? { command: entry.input }
          : { description: entry.input };
    return [
      {
        type: "assistant",
        ...base(n),
        message: { role: "assistant", content: [{ type: "tool_use", id, name: entry.tool, input }] },
      },
      {
        type: "user",
        ...base(n),
        uuid: `${agentId ?? "main"}-${n}-result`,
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: entry.output }] },
      },
    ];
  });
}

/** Codex lines: session_meta, then response items; a patch is a custom tool call, any other tool a function call. */
function codexLines(session: WorldSession, cwd: string): unknown[] {
  const meta = {
    timestamp: session.start,
    type: "session_meta",
    payload: {
      id: session.id,
      timestamp: session.start,
      cwd,
      originator: "codex_cli_rs",
      cli_version: "0.170.0",
      source: "cli",
    },
  };
  const item = (n: number, payload: unknown) => ({ timestamp: timeOf(session, n), type: "response_item", payload });
  return [
    meta,
    ...session.entries.flatMap((entry, n) => {
      if (entry.who !== "tool") {
        const type = entry.who === "user" ? "input_text" : "output_text";
        return [item(n, { type: "message", role: entry.who, content: [{ type, text: entry.text }] })];
      }
      const call_id = `call_${n}`;
      if (entry.tool === "apply_patch")
        return [
          item(n, { type: "custom_tool_call", name: entry.tool, input: entry.input, call_id, status: "completed" }),
          item(n, { type: "custom_tool_call_output", call_id, output: entry.output }),
        ];
      return [
        item(n, {
          type: "function_call",
          name: entry.tool,
          arguments: JSON.stringify(
            typeof entry.input === "string" ? { command: ["sh", "-c", entry.input] } : entry.input,
          ),
          call_id,
        }),
        item(n, { type: "function_call_output", call_id, output: entry.output }),
      ];
    }),
  ];
}

/** pi lines: the session header, then messages; a tool call is an assistant toolCall followed by its toolResult. */
function piLines(session: WorldSession, cwd: string): unknown[] {
  const lines: unknown[] = [{ type: "session", version: 3, id: session.id, timestamp: session.start, cwd }];
  let previous: string | null = null;
  const message = (n: number, id: string, body: Record<string, unknown>) => {
    lines.push({
      type: "message",
      id,
      parentId: previous,
      timestamp: timeOf(session, n),
      message: { ...body, timestamp: n },
    });
    previous = id;
  };
  session.entries.forEach((entry, n) => {
    if (entry.who === "user") message(n, `e${n}`, { role: "user", content: [{ type: "text", text: entry.text }] });
    else if (entry.who === "assistant")
      message(n, `e${n}`, {
        role: "assistant",
        content: [{ type: "text", text: entry.text }],
        api: "a",
        provider: "p",
        model: "m",
        usage: {},
        stopReason: "stop",
      });
    else {
      const id = `tc${n}`;
      message(n, `e${n}`, {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id,
            name: entry.tool,
            arguments: typeof entry.input === "string" ? { command: entry.input } : entry.input,
          },
        ],
        api: "a",
        provider: "p",
        model: "m",
        usage: {},
        stopReason: "toolUse",
      });
      message(n, `e${n}r`, {
        role: "toolResult",
        toolCallId: id,
        toolName: entry.tool,
        content: [{ type: "text", text: entry.output }],
        isError: false,
      });
    }
  });
  return lines;
}

if (import.meta.main) {
  const [target, flag, ...rest] = process.argv.slice(2);
  const extras: Record<string, WorldSession[]> = {
    "--delegation": [QUAYSIDE.session],
    "--wide": [],
    "--pair": [PAIRED],
  };
  if (target === undefined || (flag !== undefined && !Object.hasOwn(extras, flag)) || rest.length > 0) {
    process.stderr.write("usage: node evals/flow/build.ts <target directory> [--delegation | --wide | --pair]\n");
    process.exitCode = 2;
  } else {
    const built = buildWorld(resolve(target), {
      extra: flag === undefined ? [] : (extras[flag] ?? []),
      wide: flag === "--wide",
    });
    process.stdout.write(
      [
        `built ${built.target}`,
        `  ${built.documents} documents, ${built.sessions.main} main sessions and ${built.sessions.subagents} subagent session`,
        `  shim: ${built.shim}`,
        `  put it first on PATH: export PATH=${quote(dirname(built.shim))}:"$PATH"`,
        "",
      ].join("\n"),
    );
  }
}
