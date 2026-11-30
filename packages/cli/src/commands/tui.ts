// `agent-whisker tui [--page tasks|library|sessions|agents|doctor]`: the terminal interface (src/tui/). It needs an
// interactive terminal: Host.tty present, stdin and stdout both terminals, and TERM not `dumb`; otherwise it fails
// with NotATerminal before writing a byte to stdout. It opens no store itself: every read and write is one of the
// CLI's own commands with --json, run in this process (runCli), or taskstate's, so an idle interface holds no lock.
import { join } from "node:path";
import { CliError, type Command, EXIT, parseCommandArgs, UsageError } from "../command.ts";
import { CLAUDE_PLUGIN_DIR } from "../install/claude-plugin.ts";
import { runCli } from "../run.ts";
import { hostRunner } from "../tui/data/call.ts";
import { PAGES, type PageId } from "../tui/model.ts";
import { runTui } from "../tui/run.ts";

/** The taskstate script of this checkout or package, run with this Node (never looked up on the PATH). */
const TASKSTATE_PATH = join(CLAUDE_PLUGIN_DIR, "bin", "taskstate");

/** The `tui` entry in the command table. */
export const tuiCommand: Command = {
  name: "tui",
  summary: "Open the terminal interface: tasks, library, sessions, agents, and models and doctor",
  usage: "agent-whisker tui [--page tasks|library|sessions|agents|doctor]",
  needsStore: false,
  checksIntegrity: false,
  async run(ctx) {
    const { values } = parseCommandArgs(ctx.args, { page: { type: "string" } }, { min: 0, max: 0 });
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
