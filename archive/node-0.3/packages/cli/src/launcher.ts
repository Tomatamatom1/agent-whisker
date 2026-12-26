// install/wrapper.ts writes the launcher in the line shapes defined here and judges a file by them, so the reader and
// the writer change together.
import { closeSync, openSync, readSync, statSync } from "node:fs";
import { AGENTS_ENV, type AgentsSetting, agentsSetting, type Host, RERANK_ENV } from "@agent-whisker/core";
import { errnoText } from "./command.ts";
import { wrapperPathOf } from "./install/external.ts";

/** The one install writes is under 1 KiB, so a much larger file is not its own. */
export const WRAPPER_READ_MAX = 64 * 1024;

export const HOME_LINE = /^AGENT_WHISKER_HOME="\$\{AGENT_WHISKER_HOME:-([^}\n]*)\}"; export AGENT_WHISKER_HOME$/m;

/** Also how it wrote the rerank key before the key moved to the key store. The value may span lines. */
export const CARRIED_LINE = /^if \[ "\$\{([A-Z_]+)\+set\}" != set \]; then \1='((?:[^']|'\\'')*)'; fi; export \1$/gm;

const SETTING_LINE = /^process\.env\.([A-Z_]+) \?\?= ("[^\n]*");$/gm;

export const SETTING_NODE = /^const node = ("[^\n]*");$/m;

export const SETTING_ENTRY = /^const entry = ("[^\n]*");$/m;

/**
 * "foreign" when the file names the key's variable other than in one line in install's form: install cannot read it
 * back exactly and so must not overwrite.
 */
type LauncherKey = null | { value: string } | "foreign";

export type WrapperFacts = {
  node: string | null;
  main: string | null;
  home: string | null;
  carried: string[];
  values: Readonly<Record<string, string>>;
  key: LauncherKey;
  agents: LauncherKey;
};

/** node is null when the file exists but holds no exec line as install writes it. Callers never print key. */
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

type Parts = {
  exec: [string, string] | null;
  home: string | null;
  lines: RegExpMatchArray[];
  unquote: (quoted: string) => string;
};

function shellParts(text: string): Parts {
  const exec = /^exec "([^"\n]*)" "([^"\n]*)" "\$@"$/m.exec(text);
  return {
    exec: exec === null ? null : [exec[1] ?? "", exec[2] ?? ""],
    home: HOME_LINE.exec(text)?.[1] ?? null,
    lines: [...text.matchAll(CARRIED_LINE)],
    unquote,
  };
}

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

function unquote(quoted: string): string {
  return quoted.replaceAll("'\\''", "'");
}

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
 * Without AGENTS_ENV, the value the launcher carries, which a process started without the launcher reads there. A
 * launcher that names the variable another way, or cannot be read, gives a wrong setting rather than every program, so
 * a list is never widened by a run that cannot see it.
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
