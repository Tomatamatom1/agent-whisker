// Loaded through one row of dsh's home patch layer ($DSH_HOME/cordis.patch.yml), so every profile the dsh launcher
// starts has it.
// It runs inside dsh's process, where a throw in agent/created fails a session's creation and an unhandled rejection
// ends dsh: no listener or callback throws, every promise is caught, every child is killed at its bound and never
// awaited past it, and a missing service or an event of another shape silences that part alone. Plain ESM on Node's
// built-ins (dsh's Node may be 24), nothing imported from dsh; the package.json beside it declares no dsh peer and no
// engines.dsh, so dsh's admission check passes it at every dsh version.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readdirSync, statSync } from "node:fs";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, win32 } from "node:path";

// The upstream names this file depends on, read in dsh's source at 0.2.2-rc.5 and 0.2.3-alpha.2; look for each in a
// new release's upgrade guide before raising the versions checked:
// - the module: `exports.default ?? exports` is the plugin; `name`, and `apply(ctx, config)` called once per load with
//   the row's config unchanged (no Config export);
// - ctx: `on(event, listener)`, `inject(services, callback)` (the callback's context holds them), `get(service)`;
// - agent/created {agent} (serial, awaited before the first turn), agent/pre-step ({agent, messages}, next) (waterfall),
//   agent/status {agent, status: "idle"}, agent/disposed {agent}, subagent/start {id, provider}, tools/pre-execute
//   (exec, next) (waterfall) answered `{kind: "deny", reason}`;
// - systemPrompt.context({name, order, interpolate, text(assembly)}), assembly.agent, its text read at assembly and
//   again at admission; shellEnv.register({name, variables: {<DSH_ key>: {description}}, resolve(execution)}),
//   execution.agent; profileContext.home (dsh's home) and profileContext.installAnchor (dsh's package.json);
// - agent.session.header.{id, origin ("subagent"), parentSession, cwd}; exec.name ("bash", "pwsh") and
//   exec.arguments.command.

export const name = "agent-whisker";

const SESSION_VAR = "DSH_AGENT_WHISKER_TASK_SESSION";
const WRITER_VAR = "DSH_AGENT_WHISKER_TASK_AGENT";

/**
 * EARLIER: the session variables taskstate reads before SESSION_VAR, which would file an entry under another session
 * with no writer. The refusal keeps an honest call honest; it is no boundary, since a shell that can write the task
 * home can append any entry there directly. A command that does not name taskstate is left alone, so that a nested
 * launch (`env -u AGENT_WHISKER_TASK_SESSION ... codex exec ...`) runs.
 */
const EARLIER = ["AGENT_WHISKER_TASK_SESSION", "CODEX_SESSION_ID", "PI_SESSION_ID", "ANTIGRAVITY_CONVERSATION_ID"];
const NAMES = `(?:${[SESSION_VAR, WRITER_VAR, "AGENT_WHISKER_TASK_AGENT", "AGENT_WHISKER_TASK_MODEL", "ANTIGRAVITY_SOURCE_METADATA", ...EARLIER].join("|")})`;
/**
 * A command that only reads or names them (a search, a print, a comparison of `"$NAME"`) runs. taskstate's pre-bash
 * hook builds the same pattern over its own names, and tests/claude-plugin/taskstate-writer-forms.test.ts holds the two
 * to the same verdicts.
 */
const REFUSED = new RegExp(
  [
    `${NAMES}\\s*(?:\\+|\\?\\?)?=`,
    `(?<![\\w$]|\\$\\{)${NAMES}(?:\\\\?["']|\\})\\s*(?:\\+|\\?\\?)?=`,
    `(?<![\\w$.-])(?:declare|typeset|export|readonly|local|read|env)\\s[^\\n;&|]*?(?<![\\w\${:])["']?${NAMES}\\b`,
    `(?<![\\w$.-])printf\\s[^\\n;&|]*?-v\\s*["']?${NAMES}\\b`,
    `(?<![\\w$.-])set-item\\s[^\\n;&|]*?env:[\\\\/]?["']?${NAMES}\\b`,
    `setenvironmentvariable\\s*\\(\\s*\\\\?["']${NAMES}\\b`,
  ].join("|"),
  "i",
);
const REFUSAL = `${SESSION_VAR} and ${WRITER_VAR} are set by agent-whisker's plugin for each shell call, and AGENT_WHISKER_TASK_MODEL by the command that started dsh; run the command without setting them, AGENT_WHISKER_TASK_AGENT, ANTIGRAVITY_SOURCE_METADATA, or a session variable taskstate reads before them (${EARLIER.join(", ")})`;
const NAMES_TASKSTATE = /\btaskstate\b/;

const SHELL_TOOLS = new Set(["bash", "pwsh"]);

/** After dsh's own contexts, whose highest order is 220. */
const START_CONTEXT = { name: "agent-whisker:start", order: 900 };
const VIEW_CONTEXT = { name: "agent-whisker:task", order: 901 };

const RECORD = "agent-whisker-plugin.json";

/**
 * How to start a program on Windows, a copy of core's findProgram and windowsInvocation (packages/core/src/host.ts),
 * which this file cannot import; tests/fixtures/windows-commands.json is run against every copy, so none drifts. The
 * name is looked up in PATH and PATHEXT as cmd.exe does. A `.cmd` or `.bat` runs as `cmd.exe /d /v:off /s /c ""<program>"
 * "<arg>" ..."`, built verbatim; a program or argument holding `"`, `%` or a control character is refused, the reason
 * naming its position and never its value. Null: not found. No shell, and a refusal is never retried another way.
 */
export function windowsLaunch(command, args, env, listDir) {
  const get = (name) => env[Object.keys(env).find((key) => key.toUpperCase() === name) ?? name];
  let program = command;
  if (!/[\\/:]/.test(command)) {
    const exts = (get("PATHEXT") || ".COM;.EXE;.BAT;.CMD").toLowerCase().split(";").filter(Boolean);
    const lower = command.toLowerCase();
    const wanted = [...(exts.some((ext) => lower.endsWith(ext)) ? [lower] : []), ...exts.map((ext) => lower + ext)];
    program = null;
    for (const dir of (get("PATH") ?? "").split(";")) {
      const folder = dir.replace(/^"(.*)"$/, "$1");
      const names = folder === "" ? null : listDir(folder);
      const hit = names && wanted.map((name) => names.find((entry) => entry.toLowerCase() === name)).find(Boolean);
      if (hit) {
        program = win32.join(folder, hit);
        break;
      }
    }
    if (program === null) return null;
  }
  if (!/\.(cmd|bat)$/i.test(program)) return { file: program, args: [...args], verbatim: false };
  const unsafe = (part) => [...part].some((ch) => ch === '"' || ch === "%" || ch < " " || ch === "\u007f");
  const position = [program, ...args].findIndex(unsafe);
  if (position >= 0) {
    const where = position === 0 ? "the program path" : `argument ${position}`;
    return {
      refused: `${where} holds a quote, a percent sign or a control character, which cmd.exe would expand or misread`,
    };
  }
  const quoted = [program, ...args].map((part) => `"${part.replace(/(\\+)$/, "$1$1")}"`).join(" ");
  return { file: "cmd.exe", args: ["/d", "/v:off", "/s", "/c", `"${quoted}"`], verbatim: true };
}

/** A refusal throws, as a start that failed: the callers' catch answers it. */
function start(program, args, options) {
  if (process.platform !== "win32") return spawn(program, args, options);
  const listDir = (dir) => {
    try {
      return readdirSync(dir);
    } catch {
      return null;
    }
  };
  const plan = windowsLaunch(program, args, options.env ?? process.env, listDir);
  if (plan !== null && "refused" in plan) throw new Error(plan.refused);
  const found = plan ?? { file: program, args: [...args], verbatim: false };
  return spawn(found.file, found.args, { ...options, windowsHide: true, windowsVerbatimArguments: found.verbatim });
}

const MAX_ANSWER_BYTES = 64 * 1024;

function taskHome(env) {
  if (isAbsolute(env.AGENT_WHISKER_TASK_HOME ?? "")) return env.AGENT_WHISKER_TASK_HOME;
  const userHome = env[process.platform === "win32" ? "USERPROFILE" : "HOME"] || homedir();
  return join(userHome, ".local", "state", "agent-whisker-task");
}

function fileStamp(file) {
  const stat = statSync(file, { throwIfNoEntry: false });
  return stat?.isFile() ? `${stat.mtimeMs}:${stat.size}:${stat.ctimeMs}:${stat.ino}` : null;
}

async function attachedTask(root, home) {
  const file = join(home, "sessions", `${root.id}.json`);
  const stamp = fileStamp(file);
  if (root.binding?.file !== file || root.binding.stamp !== stamp) {
    let task = null;
    if (stamp !== null) {
      try {
        const session = JSON.parse(await readFile(file, "utf8"));
        if (typeof session?.task === "string") task = session.task;
      } catch {
        return null;
      }
    }
    root.binding = { file, stamp, task };
  }
  return root.binding.task;
}

/**
 * config's absolute `launcher` and `taskstate` replace deps': install writes them there, since a dsh started from the
 * Finder has no ~/.local/bin on its PATH.
 */
export function createPlugin(deps) {
  return (ctx, config) => guard(() => install(ctx, withPaths(deps, config)));
}

function withPaths(deps, config) {
  const path = (key) => {
    const value = config !== null && typeof config === "object" ? config[key] : undefined;
    return typeof value === "string" && isAbsolute(value) && !value.includes("\0") ? { [key]: value } : {};
  };
  const given = { ...path("launcher"), ...path("taskstate") };
  return Object.keys(given).length === 0 ? deps : { ...deps, ...given };
}

export const apply = createPlugin({
  launcher: "agent-whisker",
  taskstate: "taskstate",
  env: process.env,
  limits: { hook: 5_000 },
});

/** Each listener and service registration is guarded on its own, so that one that throws costs itself. */
function install(ctx, deps) {
  // Each root's answers form a chain, so that a later answer never lands before an earlier one.
  const tasks = deps.env.AGENT_WHISKER_TASK_STATE === "on";
  const roots = new Map();
  const rootIds = new Map();
  const providers = new Map();
  let nextNudge = -Infinity;
  const nudgeOnce = () => {
    const now = deps.now?.() ?? performance.now();
    if (now < nextNudge) return;
    nextNudge = now + 2_000;
    nudge(deps);
  };

  const rootIdOf = (header) => {
    if (header.origin !== "subagent") return header.id;
    const known = rootIds.get(header.id);
    if (known !== undefined) return known;
    const parent = header.parentSession;
    return typeof parent === "string" && parent !== "" ? (rootIds.get(parent) ?? parent) : null;
  };
  const rootFor = (agent, own) => {
    const header = headerOf(agent);
    if (header === null) return undefined;
    const id = rootIdOf(header);
    if (id === null || (own && id !== header.id)) return undefined;
    return roots.get(id);
  };
  /** Serialize refreshes; unchanged prompts keep the last view, and idle still checks the full view. */
  const refresh = (root, hook, initial = false) => {
    if (!tasks) return root.answers;
    root.answers = root.answers
      .then(async () => {
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(root.id)) return;
        const home = taskHome(deps.env);
        const state = fileStamp(join(home, "state.jsonl"));
        if (state === null && !(initial && root.input.cwd)) {
          if (hook === "prompt" && root.offerState === null) return;
          root.view = "";
          root.offerState = undefined;
          root.source = undefined;
          root.promptCheck = undefined;
          root.binding = undefined;
          return;
        }
        const task = await attachedTask(root, home);
        const source = JSON.stringify([home, task, deps.taskstate, isAbsolute(deps.taskstate) ? null : deps.env.PATH]);
        const check = `${source}\n${state}`;
        if (hook === "prompt" && root.promptCheck === check) return;
        const changed = root.source === undefined ? task !== null : root.source !== source;
        const kind = changed ? "session-start" : hook;
        const input = kind === "session-start" && !initial ? { ...root.input, taskstate_refresh: true } : root.input;
        const out = await run(deps, deps.taskstate, ["hook", kind, "dsh"], JSON.stringify(input));
        if (hook === "prompt" || (out !== null && root.promptCheck !== undefined)) root.promptCheck = check;
        if (out === null) return;
        if (kind === "session-start" || out !== "") {
          root.view = out.trimEnd();
          const offered = kind === "session-start" && root.view !== "" && (await attachedTask(root, home)) === null;
          root.offerState = offered ? state : undefined;
        } else if (
          (root.offerState !== undefined && root.offerState !== state) ||
          (task !== null && (await attachedTask(root, home)) === null)
        ) {
          root.view = "";
          root.offerState = undefined;
        }
        root.source = source;
      })
      .catch(() => {});
    return root.answers;
  };

  const on = (event, listener) => guard(() => ctx.on(event, listener));
  const inject = (service, callback) => guard(() => ctx.inject([service], callback));

  on("agent/created", (payload) => {
    try {
      const agent = payload?.agent;
      const header = headerOf(agent);
      if (header === null) return;
      const id = rootIdOf(header);
      if (id === null) return;
      rootIds.set(header.id, id);
      if (id !== header.id) return;
      const cwd = typeof header.cwd === "string" && isAbsolute(header.cwd) ? { cwd: header.cwd } : {};
      const input = { hook_event_name: "SessionStart", session_id: id, ...cwd };
      const root = { id, agent, input, start: "", view: "", answers: Promise.resolve() };
      roots.set(id, root);
      const start = run(deps, deps.launcher, ["hook", "dsh"], JSON.stringify(input)).then((out) => {
        if (out !== null) root.start = out.trimEnd();
      });
      root.answers = Promise.all([start, refresh(root, "session-start", true)])
        .then(() => {})
        .catch(() => {});
      writeRecord(ctx, id).catch(() => {});
    } catch {
      // An event of another shape: this session goes on without the plugin.
    }
  });

  on("agent/pre-step", async (payload, next) => {
    try {
      const root = rootFor(payload?.agent, true);
      if (root !== undefined && Array.isArray(payload.messages) && payload.messages.length > 0) {
        await refresh(root, "prompt");
      }
    } catch {
      // The step goes on with the contexts as they were.
    }
    return typeof next === "function" ? next() : undefined;
  });

  on("agent/status", (payload) => {
    try {
      if (payload?.status !== "idle") return;
      nudgeOnce();
      const root = rootFor(payload.agent, true);
      if (root !== undefined) refresh(root, "session-start");
    } catch {
      // Nothing to nudge or refresh.
    }
  });

  on("agent/disposed", (payload) => {
    try {
      const header = headerOf(payload?.agent);
      if (header === null) return;
      if (rootIdOf(header) === header.id) nudgeOnce();
      if (roots.get(header.id)?.agent === payload.agent) roots.delete(header.id);
      rootIds.delete(header.id);
      providers.delete(header.id);
    } catch {
      // Nothing to forget.
    }
  });

  on("subagent/start", (info) => {
    try {
      if (tasks && typeof info?.id === "string" && typeof info.provider === "string")
        providers.set(info.id, info.provider);
    } catch {
      // The child's writer goes without its provider.
    }
  });

  on("tools/pre-execute", async (exec, next) => {
    try {
      const command = SHELL_TOOLS.has(exec?.name) ? exec.arguments?.command : undefined;
      if (tasks && typeof command === "string" && NAMES_TASKSTATE.test(command) && REFUSED.test(command)) {
        return { kind: "deny", reason: REFUSAL };
      }
    } catch {
      // A call of another shape is left to the others.
    }
    return typeof next === "function" ? next() : undefined;
  });

  inject("systemPrompt", (scoped) => {
    const text = (part, own) => (assembly) => {
      try {
        const root = rootFor(assembly?.agent, own);
        if (root?.offerState !== undefined && root.id !== headerOf(assembly?.agent)?.id) return "";
        return root?.[part] ?? "";
      } catch {
        return "";
      }
    };
    // interpolate: false, since a task's text may hold `{{…}}`, which dsh would take for a variable and fail on.
    for (const [context, part, own] of [
      [START_CONTEXT, "start", true],
      [VIEW_CONTEXT, "view", false],
    ]) {
      try {
        if (!tasks && context === VIEW_CONTEXT) continue;
        scoped.systemPrompt.context({ ...context, interpolate: false, text: text(part, own) });
      } catch {
        // A registry of another shape, or the name taken: this context is missing.
      }
    }
  });

  if (!tasks) return;
  inject("shellEnv", (scoped) => {
    try {
      scoped.shellEnv.register({
        name: "agent-whisker",
        variables: {
          [SESSION_VAR]: { description: "The root session's id, which taskstate records an entry under." },
          [WRITER_VAR]: {
            description: "Who runs the command, as taskstate records a writer: main, or <id>/<provider>.",
          },
        },
        resolve: (execution) => {
          try {
            const header = headerOf(execution?.agent);
            const id = header === null ? null : rootIdOf(header);
            if (id === null) return {};
            const writer = id === header.id ? "main" : `${header.id}/${providers.get(header.id) ?? ""}`;
            return { [SESSION_VAR]: id, [WRITER_VAR]: writer };
          } catch {
            return {};
          }
        },
      });
    } catch {
      // A registry of another shape, or the names taken: no writer is named.
    }
  });
}

function guard(fn) {
  try {
    fn();
  } catch {
    // Silent by contract: the part fn registers is missing, the rest of the plugin and dsh go on.
  }
}

/** Reading the header may throw. */
function headerOf(agent) {
  const header = agent?.session?.header;
  return header !== null && typeof header === "object" && typeof header.id === "string" && header.id !== ""
    ? header
    : null;
}

/** Never rejects. The bound's timer does not hold dsh's exit; the child does, until it ends or is killed. */
function run(deps, program, args, input) {
  return new Promise((resolve) => {
    let child;
    try {
      child = start(program, args, { env: deps.env, stdio: ["pipe", "pipe", "ignore"] });
    } catch {
      resolve(null);
      return;
    }
    const chunks = [];
    let bytes = 0;
    let done = false;
    const finish = (out) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(out);
    };
    const kill = () => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already gone.
      }
    };
    const timer = setTimeout(() => {
      kill();
      finish(null);
    }, deps.limits.hook);
    timer.unref();
    child.on("error", () => finish(null));
    child.stdin.on("error", () => {
      // EPIPE from a child that ended or never started: its close or its error decides the answer.
    });
    child.stdout.on("data", (chunk) => {
      bytes += chunk.length;
      if (bytes <= MAX_ANSWER_BYTES) chunks.push(chunk);
      else {
        kill();
        finish(null);
      }
    });
    child.on("close", (code) => finish(code === 0 ? Buffer.concat(chunks).toString("utf8") : null));
    try {
      child.stdin.end(input);
    } catch {
      // The child's error or close answers.
    }
  });
}

/** Nothing waits for the nudge, dsh's exit included. */
function nudge(deps) {
  try {
    const child = start(deps.launcher, ["nudge"], { env: deps.env, detached: true, stdio: "ignore" });
    child.on("error", () => {
      // A missing launcher: doctor says so.
    });
    child.unref();
  } catch {
    // spawn refused its arguments: no nudge, and the service's own round collects the session.
  }
}

/**
 * For doctor: the session lets it tell a dsh session that started after the record but loaded the plugin (its own id)
 * from one that did not.
 */
async function writeRecord(ctx, session) {
  const profile = ctx.get("profileContext");
  const home = profile?.home;
  if (typeof home !== "string" || !isAbsolute(home)) return;
  let dsh = null;
  try {
    const version = JSON.parse(await readFile(profile.installAnchor, "utf8")).version;
    if (typeof version === "string") dsh = version;
  } catch {
    // Not dsh's package.json as it was: the record says the version is unknown.
  }
  const file = join(home, RECORD);
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    const record = { at: new Date().toISOString(), dsh, session };
    await writeFile(tmp, `${JSON.stringify(record)}\n`, { mode: 0o600, flag: "wx" });
    await rename(tmp, file);
  } catch (error) {
    await rm(tmp, { force: true });
    throw error;
  }
}
