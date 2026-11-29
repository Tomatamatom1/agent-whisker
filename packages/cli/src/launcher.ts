// Reads the agent-whisker launcher install wrote, as every CLI process does at its start: the lines it carries
// (readWrapper) and, from them and the environment, the agent list in force (agentsInForce). Read-only.
// install/wrapper.ts writes the launcher in the line shapes defined here and judges a file by them, so the reader and
// the writer change together.
import { closeSync, openSync, readSync, statSync } from "node:fs";
import { AGENTS_ENV, type AgentsSetting, agentsSetting, type Host, RERANK_ENV } from "@agent-whisker/core";
import { errnoText } from "./command.ts";
import { wrapperPathOf } from "./install/external.ts";

/** The most bytes read from a launcher: the one install writes is under 1 KiB, so a much larger file is not its own. */
export const WRAPPER_READ_MAX = 64 * 1024;

/** The data directory's line as install/wrapper.ts's wrapperContent writes it; the group is the directory. */
export const HOME_LINE = /^AGENT_WHISKER_HOME="\$\{AGENT_WHISKER_HOME:-([^}\n]*)\}"; export AGENT_WHISKER_HOME$/m;

/**
 * A carried variable's line as wrapperContent writes it, and as it wrote the rerank key before the key moved to the
 * key store: the name, then the value single-quoted with `'` written as `'\''`, which may span lines.
 */
export const CARRIED_LINE = /^if \[ "\$\{([A-Z_]+)\+set\}" != set \]; then \1='((?:[^']|'\\'')*)'; fi; export \1$/gm;

/** A settings line of the Windows launcher's settings file; the value is a one-line JSON string. */
const SETTING_LINE = /^process\.env\.([A-Z_]+) \?\?= ("[^\n]*");$/gm;

/** The Node line of the Windows launcher's settings file; the value is a one-line JSON string. */
export const SETTING_NODE = /^const node = ("[^\n]*");$/m;

/** The entry line of the Windows launcher's settings file; the value is a one-line JSON string. */
export const SETTING_ENTRY = /^const entry = ("[^\n]*");$/m;

/**
 * The rerank key a launcher holds (readWrapper's key), which install no longer writes there but keeps in the key
 * store: null when the file never names the key's variable (RERANK_ENV.key); the value when it is recognised (its exec
 * line) and names the variable only in one line in install's form; "foreign" when it names it any other way, which
 * install cannot read back exactly and so must not overwrite.
 */
type LauncherKey = null | { value: string } | "foreign";

/** What readWrapper found in an existing launcher. */
export type WrapperFacts = {
  node: string | null;
  main: string | null;
  home: string | null;
  carried: string[];
  values: Readonly<Record<string, string>>;
  key: LauncherKey;
  agents: LauncherKey;
};

/**
 * Reads a launcher and extracts the Node it execs, the data directory it hard-codes, the variables it carries, the
 * rerank key it holds and the agent list it carries (doctor's launcher check uses this to see whether that Node exists
 * and which version it is, install to move the key into the key store and to say what a rewrite leaves out, and
 * agentsInForce to read the list).
 * Returns:
 * - null: the file does not exist.
 * - { node: null, … }: it exists but is not recognised (no `exec "<node>" "<entry>" "$@"` line as install writes).
 * - { node, main, home, carried, values, key, agents }: node and main are the two paths on the exec line; home is the
 *   data directory on the AGENT_WHISKER_HOME line, or null without that line; carried names the variables of the lines in
 *   install's form, in file order, and values gives their values; key is LauncherKey for the rerank key, agents the
 *   same for AGENTS_ENV.
 * Reads only the first WRAPPER_READ_MAX bytes. Throws file-system errors other than ENOENT. Callers never print key.
 */
export function readWrapper(path: string): WrapperFacts | null {
  const stats = statSync(path, { throwIfNoEntry: false });
  if (stats === undefined) return null;
  if (!stats.isFile()) return { node: null, main: null, home: null, carried: [], values: {}, key: null, agents: null };
  const text = readHead(path, WRAPPER_READ_MAX).toString("utf8");
  const { exec, home, lines, unquote } = path.endsWith(".mjs") ? settingsParts(text) : shellParts(text);
  // A variable named once, in install's own line of a launcher install recognises, is read; named any other way, it
  // is "foreign": install cannot read it back exactly, so it must not write over it.
  const named = (name: string): LauncherKey => {
    if (!text.includes(name)) return null;
    const [only, ...more] = lines.filter((line) => line[1] === name);
    const ours = only !== undefined && more.length === 0 && exec !== null;
    return ours && !text.replace(only[0], "").includes(name) ? { value: unquote(only[2] ?? "") } : "foreign";
  };
  return {
    node: exec?.[0] ?? null,
    main: exec?.[1] ?? null,
    home,
    carried: lines.map((line) => line[1] ?? ""),
    values: Object.fromEntries(lines.map((line) => [line[1] ?? "", unquote(line[2] ?? "")])),
    key: named(RERANK_ENV.key),
    agents: named(AGENTS_ENV),
  };
}

/** What readWrapper takes from a launcher's text: the two exec paths, the data directory, the carried lines, how a value is unquoted. */
type Parts = {
  exec: [string, string] | null;
  home: string | null;
  lines: RegExpMatchArray[];
  unquote: (quoted: string) => string;
};

/** The parts of the POSIX launcher. */
function shellParts(text: string): Parts {
  const exec = /^exec "([^"\n]*)" "([^"\n]*)" "\$@"$/m.exec(text);
  return {
    exec: exec === null ? null : [exec[1] ?? "", exec[2] ?? ""],
    home: HOME_LINE.exec(text)?.[1] ?? null,
    lines: [...text.matchAll(CARRIED_LINE)],
    unquote,
  };
}

/** The parts of the Windows launcher's settings file; its data directory line is one of its settings lines. */
function settingsParts(text: string): Parts {
  const lines = [...text.matchAll(SETTING_LINE)];
  const [node, entry] = [SETTING_NODE, SETTING_ENTRY].map((line) => line.exec(text)?.[1]);
  const home = lines.find((line) => line[1] === "AGENT_WHISKER_HOME")?.[2];
  return {
    exec: node === undefined || entry === undefined ? null : [JSON.parse(node), JSON.parse(entry)],
    home: home === undefined ? null : JSON.parse(home),
    lines: lines.filter((line) => line[1] !== "AGENT_WHISKER_HOME"),
    unquote: JSON.parse,
  };
}

/** The value inside a carried line's quotes: `'\''` back to `'`, the only way wrapperContent writes one. */
function unquote(quoted: string): string {
  return quoted.replaceAll("'\\''", "'");
}

/**
 * Reads at most the first max bytes of a file (the launchers', the Herdr mod's files, and doctor's reads of the first
 * line of the pi executable and of the plist); callers that want text decode them as UTF-8. Throws file-system errors,
 * ENOENT included.
 */
export function readHead(path: string, max: number): Buffer {
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(max);
    let filled = 0;
    // Each pass reads at least 1 byte and stops at end of file (a read of 0), so the loop runs at most max times.
    while (filled < max) {
      const got = readSync(fd, buffer, filled, max - filled, null);
      if (got === 0) break;
      filled += got;
    }
    return buffer.subarray(0, filled);
  } finally {
    closeSync(fd);
  }
}

/**
 * The agent list in force for one CLI process: the
 * environment's AGENTS_ENV when it gives something, a list, `all` or a wrong value; otherwise (unset, blank, or only
 * commas and spaces, which agentsSetting reads as nothing given) the value the launcher at wrapperPathOf(host) carries
 * in install's own line, which a process started without the launcher reads there; otherwise every program. from says
 * which. A launcher that names the variable another way, or cannot be read, gives a wrong setting rather than every
 * program, so a list is never widened by a run that cannot see it. Reads at most the launcher's first 64 KiB, only
 * when the environment gives nothing.
 */
export function agentsInForce(host: Host): { setting: AgentsSetting; from: "environment" | "launcher" | null } {
  const given = agentsSetting(host.env[AGENTS_ENV]);
  if (!given.ok || given.text !== null) return { setting: given, from: "environment" };
  const path = wrapperPathOf(host);
  let facts: WrapperFacts | null;
  try {
    facts = readWrapper(path);
  } catch (error) {
    return {
      setting: {
        ok: false,
        why: `${path} cannot be read (${errnoText(error)}), so the agent list it may carry is unknown`,
      },
      from: "launcher",
    };
  }
  if (facts?.agents === "foreign") {
    return {
      setting: {
        ok: false,
        why: `${path} names ${AGENTS_ENV} in a line install did not write, so the list it carries cannot be read`,
      },
      from: "launcher",
    };
  }
  if (facts?.agents?.value !== undefined) return { setting: agentsSetting(facts.agents.value), from: "launcher" };
  return { setting: agentsSetting(undefined), from: null };
}
