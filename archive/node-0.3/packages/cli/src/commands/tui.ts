// It opens no store itself: every read and write is one of the CLI's own commands with --json, run in this process, or
// taskstate's, so an idle interface holds no lock.
import { join } from "node:path";
import { CliError, type Command, EXIT, parseCommandArgs, UsageError } from "../command.ts";
import { CLAUDE_PLUGIN_DIR } from "../install/claude-plugin.ts";
import { runCli } from "../run.ts";
import { hostRunner } from "../tui/data/call.ts";
import { PAGES, type PageId } from "../tui/model.ts";
import { runTui } from "../tui/run.ts";

/** Run with this Node, never looked up on the PATH. */
const TASKSTATE_PATH = join(CLAUDE_PLUGIN_DIR, "bin", "taskstate");

export const tuiCommand: Command = {
  name: "tui",
  summary: "Browse tasks and search documents and sessions in the terminal",
  usage: "agent-whisker tui [--page tasks|library|sessions|agents|doctor] [query…]",
  help: "Press / to search, Enter to read a hit, Esc to go back and ? for page shortcuts.",
  needsStore: false,
  checksIntegrity: false,
  async run(ctx) {
    const { values, positionals } = parseCommandArgs(
      ctx.args,
      { page: { type: "string" } },
      { min: 0, max: Number.POSITIVE_INFINITY },
    );
    const page = PAGES.find((name) => name === (values.page ?? "tasks"));
    if (page === undefined) throw new UsageError(`--page must be one of ${PAGES.join(", ")}`);
    const tty = ctx.host.tty;
    if (tty === undefined || ctx.host.env.TERM === "dumb" || !tty.isTTY())
      throw new CliError(
        "NotATerminal",
        "tui needs an interactive terminal; use agent-whisker status, or taskstate show, instead",
      );
    const runner = hostRunner(
      ctx.host,
      (argv, host) =>
        runCli(argv, host, {
          keyStore: ctx.keyStore,
          appModDir: ctx.appModDir,
          ...(ctx.observers ? { observers: ctx.observers } : {}),
        }),
      TASKSTATE_PATH,
      ctx.cwd,
    );
    const code = await runTui({
      tty,
      runner,
      env: ctx.host.env,
      homeDir: ctx.host.homeDir,
      home: ctx.home,
      page: page as PageId,
      query: positionals.join(" ").trim(),
      timers: {
        setTimeout: (fn, ms) => setTimeout(fn, ms),
        clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
        setInterval: (fn, ms) => setInterval(fn, ms),
        clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
      },
      now: () => ctx.host.now(),
      err: (text) => ctx.host.err(text),
    });
    return code === 0 ? EXIT.ok : code;
  },
};
