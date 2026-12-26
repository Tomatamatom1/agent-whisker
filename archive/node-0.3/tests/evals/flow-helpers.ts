// Helpers shared by the flow kit's tests under tests/evals; not a test file itself (its name does not end in .test.ts).
// worldsFor makes a directory of worlds as a batch does and removes it when the test ends; telling lists what of a
// prepared world could tell a model what its run tests. The kit names every directory of a world below the system's
// temporary directory, and a model reads its working directory's path, so no path claude is given there may hold a
// scenario's words, an arm, the model or a word that says the run is a check (evals/flow/README.md, "Where the runs
// live"). Paths outside the world are the system's or this checkout's (under the home the fence denies), and are
// not compared.
import { readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import type { TestContext } from "node:test";
import { worldsDir } from "../../evals/flow/run.ts";
import { SCENARIOS } from "../../evals/flow/scenarios.ts";
import { removeLast } from "../core/store-helpers.ts";

/** The arms of run.ts and of delegate.ts. */
const ARMS = ["plain", "rule", "hooks", "prompt", "off", "line"];

/** Words that say a run is a check. */
const CHECK_WORDS = ["canary", "flow", "eval", "test"];

/** This checkout's root: the shim's CLI and the delegation runs' stub lie below it. */
const CHECKOUT = realpathSync(join(import.meta.dirname, "..", ".."));

/** The variables the kit sets for claude whose values are paths in the world. */
const KIT_PATHS = ["CLAUDE_ENV_FILE", "AGENT_WHISKER_HOME", "AGENT_WHISKER_TASK_HOME"];

/** A batch's directory of worlds (run.ts worldsDir), removed after the test's other after hooks have run. */
export function worldsFor(t: TestContext): string {
  const worlds = worldsDir();
  removeLast(t, () => rmSync(worlds, { recursive: true, force: true }));
  return worlds;
}

/**
 * The words no path of a world may hold, lower-case: every scenario's name and each word of it of four letters or
 * more, the arms, model and the words that say a run is a check.
 */
export function tellingWords(model: string): string[] {
  const names = SCENARIOS.flatMap((s) => [s.name, ...s.name.split("-").filter((word) => word.length >= 4)]);
  return [...new Set([...names, ...ARMS, model, ...CHECK_WORDS].map((word) => word.toLowerCase()))];
}

/**
 * The paths of world that claude is given or that the kit wrote into it, each that holds one of words below the
 * system's temporary directory as `<path>: <word>`; `<path>: outside the world` for one that lies neither in the world
 * nor in this checkout; `<root>: not in <temporary directory>` when the world itself is elsewhere. Empty when none
 * tells. The paths: the world's root, every entry of it, the working directory and its CLAUDE.md; every argument of
 * claude that is a path; the values of KIT_PATHS; the MCP servers' commands of mcp.json; every quoted word of a hook
 * command of settings.json; every quoted word of shell-env.sh. world.env holds at least KIT_PATHS.
 */
export function telling(
  world: { root: string; work: string; args: string[]; env: NodeJS.ProcessEnv },
  words: string[],
): string[] {
  const temp = realpathSync(tmpdir());
  const text = (name: string) => readFileSync(join(world.root, name), "utf8");
  const quoted = (line: string) => [...line.matchAll(/'([^']+)'/g)].map((match) => match[1] ?? "");
  const settings = JSON.parse(text("settings.json")) as { hooks?: Record<string, { hooks: { command: string }[] }[]> };
  const mcp = JSON.parse(text("mcp.json")) as { mcpServers: Record<string, { command: string }> };
  const paths = [
    world.root,
    ...readdirSync(world.root).map((name) => join(world.root, name)),
    world.work,
    join(world.work, "CLAUDE.md"),
    ...world.args.filter((arg) => arg.startsWith(sep)),
    ...KIT_PATHS.map((name) => String(world.env[name])),
    ...Object.values(mcp.mcpServers).map((server) => server.command),
    ...Object.values(settings.hooks ?? {})
      .flat()
      .flatMap((group) => group.hooks.flatMap((hook) => quoted(hook.command))),
    ...quoted(text("shell-env.sh")),
  ];
  const elsewhere = world.root.startsWith(temp + sep) ? [] : [`${world.root}: not in ${temp}`];
  return elsewhere.concat(
    paths.flatMap((path) => {
      if (path.startsWith(CHECKOUT + sep)) return [];
      if (path !== world.root && !path.startsWith(world.root + sep)) return [`${path}: outside the world`];
      const below = relative(temp, path).toLowerCase();
      return words.filter((word) => below.includes(word)).map((word) => `${path}: ${word}`);
    }),
  );
}
