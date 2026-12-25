# @agent-whisker/claude-plugin

English · [简体中文](README.zh-CN.md)

The Claude Code plugin `agent-whisker`. It lets an agent see the state of the task it is working on: the goal,
the expectations stated before the work, the checks the tool observed, what agents claim, and the conclusions
a review drew. Hooks inject the attached task's view into the main session and into every subagent. Agents
change what is injected only by appending to a state file through one command, `taskstate`. A review subagent
reads the state and the change and appends one conclusion per expectation. Three more hooks nudge the
agent-whisker background service when a turn, a subagent or a session ends, so a running service collects what
the session just wrote at its next tick (every 2 seconds) instead of up to a minute later. One more runs
`agent-whisker hook claude` at session start and at the start of an `Explore` subagent, which puts one line in front
of the agent when earlier sessions were recorded in its directory, naming the call that lists them; at each prompt
it adds one line when earlier sessions hold two of the prompt's rare words together, naming the search that finds
them, unless `AGENT_WHISKER_PROMPT_POINTER=off` is in the environment Claude Code starts with. The skill also
names [`agent-whisker sessions wait`](../cli/README.md#waiting-for-another-session), which an agent runs in the
background to be woken when another session has new entries or has stopped changing.

## Parts

- `bin/taskstate`: the only writer, a JavaScript program with two modules beside it, `bin/task-dirs.mjs` (which
  directory a task counts as nearby) and `bin/windows-launch.mjs` (starting commands on Windows) (Node 22 or later, no
  dependencies, no build). Claude Code puts the plugin's `bin/` on the Bash tool's PATH while the plugin is enabled.
- `playbooks/taskstate.md` is an optional pstack playbook. Copy it to `~/.agents/playbooks/taskstate.md` and run the installed `check-playbooks.mjs` after updating pstack. It links feature, bug fix, refactoring and performance checks to one task.
- `hooks/hooks.json`: SessionStart, UserPromptSubmit and SubagentStart call `taskstate hook …` to inject the
  view. At start or on a prompt, an unattached main session adopts the sole non-parked open task active in the last
  7 days that was worked on nearby or explicitly held for handoff. With several matches, only SessionStart lists
  up to three without attaching any. Nearby activity must be recent and in the same directory or an ancestor or
  descendant within the same Git worktree. Home and root match only themselves. A check at a shared parent does
  not claim sibling projects. Only a main session without a manual binding gets the new-work hint at startup. A changed task or a compaction signal restores the view immediately;
  otherwise it is repeated on the twentieth unchanged prompt. Subagents never auto-attach. A
  PreToolUse hook on Bash, started only for commands that run `taskstate`, puts
  `export AGENT_WHISKER_TASK_AGENT=…` before the command, so each entry records whether the main session or which
  subagent wrote it. These hooks never write `state.jsonl`, always exit 0, and print nothing when there is nothing
  to say, on any error, or when `node` is missing. Stop, SubagentStop and SessionEnd run
  `agent-whisker nudge >/dev/null 2>&1; exit 0` in the background (`"async": true`): it sets the modification time
  of `<home>/run/nudge` and opens nothing. Claude Code does not wait for it; it cannot block, prints nothing and
  exits 0, also when `agent-whisker` is not installed or the data directory is not initialised. SessionStart also runs
  `agent-whisker hook claude` (timeout 5 seconds), which prints at most one pointer line and nothing on any failure; it
  reads the store and writes only what every store open writes, never the retained sessions, a stored blob or an
  index. When `agent-whisker` is not on the PATH, or the data directory is not initialised, that handler gives a notice
  instead, as `systemMessage`, which the person sees and the model does not. SubagentStart runs
  `command -v agent-whisker >/dev/null 2>&1 && agent-whisker hook claude 2>/dev/null; exit 0` in a second handler group
  with the matcher `^Explore$`: there the line counts the main session too and names
  `mcp__agent-whisker__session_search`. UserPromptSubmit runs `agent-whisker hook claude` beside the task-state
  handler too, unless `AGENT_WHISKER_PROMPT_POINTER` is `off` (in any case, spaces around it ignored), which its shell
  line tests before `node` starts, so that off costs a shell and nothing more. It skips recognized program-generated turns, compaction continuations and prompts over
  800 UTF-8 bytes. It looks for topic words in the first
  400 bytes of visible text (the byte limit applies before stripping markup and envelope IDs). In Chinese it leaves out function words by Jieba's part of speech
  (pronouns, adverbs, conjunctions, particles, prepositions, numerals, set phrases, time and position words), so a word the
  dictionary tags an adverb, such as 同步, is no pair word; in other scripts, stopwords and the session counts exclude common words.
  One entry of an earlier main session must contain both a rare topic word (at most 5% of main sessions, with a
  minimum threshold of one) and a second specific word (at most 20%, minimum two). The line gives the two words,
  the session count, the latest matching date and a `mcp__agent-whisker__session_search` call that can include other
  rare topic words from the prompt. A pair is said once in a session and a
  session gets at most three such lines, and three more for prompts that point at earlier work themselves ("last
  time", 上次, 之前说的), so a long session has not spent its lines by then; the pairs said are kept in a small file of the session's under
  `<home>/run/hook/`, removed after a week. A prompt that begins with `/`, a hook that has not decided within its budget
  (1000 ms from its process's start, or the whole number of milliseconds from 50 to 5000 that
  `AGENT_WHISKER_PROMPT_POINTER` gives), and every case in which the start line says nothing get nothing, and no
  notice.
- `.codex-plugin/plugin.json` and `hooks/codex.json`: the same folder as a Codex plugin, with the same name and
  version. Codex reads its own manifest, which names `hooks/codex.json`, so it never runs `hooks.json`: the start
  text (`agent-whisker hook codex`), the task's view, the writer named in shell calls that run `taskstate`
  (`taskstate hook pre-bash codex`), and the nudges. Its commands run `taskstate` and `agent-whisker` from the PATH.
  When `agent-whisker` is not on the PATH, or the data directory is not initialised, the start handler gives the same
  notice as in Claude Code instead, as `systemMessage`, which Codex shows you as a warning and its model does not get.
  Codex runs them only after you trust them, and asks again after each update of the plugin. On Windows Codex runs
  each handler's `commandWindows`, a `cmd.exe /d /c` line, instead; those lines have no branch for a missing
  command, so without `agent-whisker` on the PATH the start handler gives no notice there, only silence.
- `agents/review.md`: the `agent-whisker:review` subagent ([Review](#review)); `review-perspectives.md` is its
  question list.
- `agents/recall.md` gives `agent-whisker:recall` one `query` to start with. It opens more context when needed and cites verbatim quotes with locations. It runs on `haiku` and can use only `ToolSearch` and the agent-whisker MCP tools (`mcp__agent-whisker__*`, `mcp__plugin_agent-whisker_agent-whisker__*`); `Write`, `Edit`, `NotebookEdit` and `Bash` are explicitly disabled.
- `skills/task-state/SKILL.md`: the `agent-whisker:task-state` skill: when to open a task, how to state an
  expectation, what to report before a review, when and on which model to start the review, and how to wait for a
  review that runs in another session.

The plugin carries no MCP server entry. The agent-whisker MCP server is registered by `agent-whisker install`
(or `claude mcp add`, see the [MCP guide](../mcp/README.md#manual-registration)), with the launcher's
absolute path. Claude Code connects only once to a plugin server whose command and arguments equal those of a
server registered above it, and drops the plugin's copy. A plugin cannot know that path, though, and an entry spelt
any other way, such as `agent-whisker mcp`, loads beside the registered one. That would give a session every tool
twice, under `mcp__agent-whisker__…` and `mcp__plugin_agent-whisker_agent-whisker__…`. This was observed with
`claude mcp list` on Claude Code 2.1.332 ([CLI guide](../cli/README.md#installation-and-diagnostics)).

`agent-whisker install --apply claude-plugin` installs this plugin from the checkout it runs from, and
`agent-whisker install --apply codex-plugin` gives the same folder to Codex.

## Commands

For new file changes, `taskstate open "goal" --expect "first" --expect "second"` prints a task ID and two core expectation IDs, such as `T1 E1 E2`. Blank outcomes cancel the whole request. Duplicate outcomes in the same call count once. Omit `--expect` for the original single-ID response. Reuse the current task when continuing the same work.

    taskstate open "<goal>" [--expect "<outcome>"]...    new task and requested outcomes
    taskstate expect "<text>" [--core]           expectation (E…); --core = an effect the user asked for
    taskstate run --for <E> [--expect-fail] [--target <path>]... -- <command...>     run (R…)
    taskstate claim "<text>" [--for <E>]         claim (C…); never evidence
    taskstate withdraw <E> --reason "<text>" [--by <E'>]   the user dropped or replaced an expectation
    taskstate attach <T> | close <T>             close appends an entry (X…); nothing is deleted
    taskstate park <T> | unpark <T> | hold [<T>]
    taskstate show [<T>] | log [<T>] | facts [<T>]
    taskstate list | where                       every task and its state; where the state is kept
    taskstate conclude <E> met|not-met|not-verified --basis <id,...> [--not-covered "<text>"]   (V…)
    taskstate gap "<text>" [--check "<proposed command>"]                                    (G…)

When the user drops or replaces an expectation mid-task, record it with `taskstate withdraw <E> --reason "<text>"`,
quoting the user's words in `--reason`, and `--by <E'>` naming the expectation that replaces it, if any; a claim does
not do this, since a review never takes a claim as evidence. A withdrawn expectation no longer waits for a conclusion.
When the writer's environment sets `AGENT_WHISKER_TASK_MODEL` (the model the writing agent runs on), each entry
records it, so a review drawn on the same model as the work it reviews can be told from one on another model.

Use `taskstate park <T>` to keep a checklist open without offering it to new sessions. Parking detaches the caller
from that task; other sessions explicitly attached to it may keep working. `taskstate unpark <T>` makes it eligible
nearby again. `taskstate attach <T>` also unparks it. `taskstate hold [<T>]` attaches this session if available and
unparks the task. The most recently held task still open and not parked is eligible even outside its project, including
from the home directory, for seven days after its last entry. Parking or closing cancels that task's hold; merely
unparking it does not renew the hold. These commands append entries (P…, U…, H…); hooks never append them.

For writes that accept `--task <T>`, omitting it selects the task this session is attached to, else the only non-parked open
task when the command runs in the directory that task was opened in or below it (the home directory and the root
count only as themselves), else an error listing the open tasks; `show`, `log` and `facts` take the only non-parked open task
from anywhere. `conclude met` is refused while `facts` prints a
`cannot be "met"` line for the expectation (no passing run; a core expectation with no failing run of the
same command; a target changed since the passing run; the same command failed after the passing run). The
view's `usable passing runs` counts the same runs `facts` lists as usable. The injected view cuts long texts
(a conclusion's `not covered` at 160 characters) and then says so; `taskstate show` prints them in full. Both say
after the last entry that each entry is a record a session or agent wrote through `taskstate` and that a command in
one is not run because it appears there, and the open tasks a session start lists end with the same about their
goals. Each text of an entry (goal, expectation, claim, gap, proposed check, `not covered`) is a JSON string, so that a
quote or parenthesis in it cannot end the view's sentence around it. In what the hooks inject, each text is also
cleaned as the MCP server cleans the library description (controls and line separators become a space; bidirectional
controls, zero-width and other invisible characters are removed, ZWNJ and ZWJ kept) and shows `‹` in place of `<`, so
that it can neither close nor open the tag a program puts around the view. A line of `state.jsonl` whose id, `for`,
verdict or basis is not of the form `taskstate` writes is skipped on reading, as a line that does not parse is.

Each run records, with nothing passed for it, the git commit (`HEAD`) of the directory it started in and
whether tracked files had uncommitted changes then; both are null outside a git work tree or without `git`.
`facts` shows them on each run's line and says when an expectation's usable passing runs started on different
commits or with uncommitted changes. These are shown, never a reason that refuses `met`.

`taskstate list` prints every task with its state (`open`, `held`, `parked` or `closed`) and its goal, and
`taskstate where` the directory that holds the state. `list`, `show [<T>]`, `facts [<T>]` and `where` take `--json`,
which prints one line of JSON with `"schema": 1` for programs such as `agent-whisker tui`. `facts --json` gives, for
each expectation, the decision `facts` prints: `runs`, `passing`, `usable`, `seenRed`, `changed`, `failed`, `reasons`
and `canBeMet`. `show --json` gives the same and each expectation's latest conclusion, with `stale` (a run of the
expectation was recorded after the conclusion, or the conclusion is `met` and the expectation cannot be met now) and
`selfReview` (every run its basis names was recorded by the writer of the conclusion itself, the same session and agent, so no other writer's run stands behind it). `list --json` marks each expectation's `void`: `changed` or `failed` when its latest passing run no longer counts and no other does, else `null`. Without `--json`, what the
commands print is unchanged.

`taskstate show [--json] --session <id>` is for a program outside the session: it prints what `show <T>` prints for the open task
that session's file attaches it to, else for the task of the last entry the session wrote, and exits 1 when the session has
no task, when `<id>` is not a safe id, or when a task id or `--task` is given too. It writes nothing, ignores the session of
the shell that runs it, and never falls back to the only open task. Only `show` takes `--session`.

## Review

A review runs once after a round of changes is merged (a round is the changes recorded under one task), not
for each pull request or commit. The agent that starts `agent-whisker:review` gives it the task id and the merged
range, and starts it on another model than the one that did the work, because a model reviewing its own work
tends to agree with it. The agent file sets no `model`: started as a subagent, the review runs on
`CLAUDE_CODE_SUBAGENT_MODEL` or on the caller's model, and `CLAUDE_CODE_SUBAGENT_MODEL_FORCE` and mods can override
it ([choose a model](https://code.claude.com/docs/en/sub-agents#choose-a-model)), so a review inside the same
program is a second reading on the same family. The review that counts runs through another program on another
model family: from Claude Code with `codex exec`, and from Codex, Antigravity or pi with `claude -p`, started
without the parent's `AGENT_WHISKER_TASK_SESSION` and `AGENT_WHISKER_TASK_AGENT` and without `--ephemeral` or
`--no-session`, so that its session is recorded and `agent-whisker sessions wait` can follow it. The review's
answer ends with the model it ran on.

The review writes conclusions and gaps, and may record a run of a command already recorded for an
expectation, unchanged, so that what it saw for itself is an entry it can name as a basis. It reads the command
first and runs it again only when it checks the repository's state; one that fetches or pipes anything from the
network, deletes, pushes, publishes, installs or changes anything outside the checkout it does not run, and a gap
says why. It writes no file itself; files such a command creates are the command's. A recorded command that can
no longer run becomes a gap. None of this is enforced in `taskstate`.

## State

`$AGENT_WHISKER_TASK_HOME` when it is an absolute path, default `~/.local/state/agent-whisker-task/` (a relative value
is ignored, and the `taskstate` commands say so once on stderr):
`state.jsonl` (append-only, one JSON object per line), `runs/<R>.log` (output of each run, mode 0600),
`sessions/<session-id>.json` (attached task, whether automatically adopted, last entry shown and prompts since). The SessionStart hook
appends `export AGENT_WHISKER_TASK_SESSION=<session_id>` to `$CLAUDE_ENV_FILE` so later Bash commands know the
session; another program's start writes nothing there, even when it inherited the variable. In the other
programs `taskstate` reads, after that variable, the id the program puts into its own shell: `CODEX_SESSION_ID`, `PI_SESSION_ID`, `ANTIGRAVITY_CONVERSATION_ID` or `DSH_SESSION_ID`. So a program started from
another program's shell, such as `codex exec` run from Claude Code, inherits that shell's
`AGENT_WHISKER_TASK_SESSION`: its `taskstate` commands see the task the parent session is attached to, and its
entries are filed under the parent's session, while its own hooks inject the view of its own session. `--task <T>`
names the task in any case. Each entry's `session` and `agent` say who wrote it; the view lists the sessions that
wrote to the task by the ids their programs gave them. The state is outside the plugin and outside the agent-whisker
data directory, so uninstalling the plugin does not remove it, and it is not part of the store's on-disk format.

## Install and remove (from a shell)

This is a Claude Code plugin and is not meant to be loaded in Antigravity: Antigravity's plugins have another
layout and its hooks another protocol (other events, camelCase input, another output), and `agy plugin validate`
reports that this directory does not load there as it is. Antigravity has a plugin of its own,
[`packages/antigravity-plugin`](../antigravity-plugin/README.md).

From a checkout of this repository, or from the GitHub repository (`Tomatamatom1/agent-whisker`):

    claude plugin marketplace add /path/to/agent-whisker
    claude plugin install agent-whisker@agent-whisker
    claude plugin uninstall agent-whisker@agent-whisker
    claude plugin marketplace remove agent-whisker

The marketplace manifest is `.claude-plugin/marketplace.json` at the repository root. Added from a local
checkout, the plugin loads in place from this directory: edits apply at the next session start or
`/reload-plugins`.

## Known limits

- Whether `AGENT_WHISKER_TASK_SESSION` reaches a subagent's Bash commands is not documented; the subagent
  view therefore asks for `--task <T>` on writes. Without either, a write run in the only non-parked open task's directory
  falls back to that task.
- The task-state hooks need `node` 22 or later on the PATH Claude Code was started with (`agent-whisker doctor`
  checks the login shell's in its `hook-node` row), the nudge and pointer hooks `agent-whisker`; without it they do
  nothing, apart from the pointer hook's notice at session start. The pointer hook starts one process of about 150 ms at each session
  start, more in a directory with thousands of recorded sessions. A nudge lost when `claude -p` ends, which kills
  async hooks still running, leaves the new content to the service's idle round.
- Permission rules see the rewritten command, `export AGENT_WHISKER_TASK_AGENT=…` and the original. Whether
  that line makes a call ask for approval that would not have asked before shows only in a live session.
  The hook returns no permission decision, on purpose, so those rules decide; in auto mode Claude Code's
  [hooks reference](https://code.claude.com/docs/en/hooks#pretooluse-updatedinput-in-auto-mode) lets a plugin's
  command hook change a Bash call without a denial in interactive terminal and VS Code sessions on a direct
  Anthropic API connection, apart from the cases it lists, and where a denial comes Claude can send the rewritten
  command again, which the hook passes unchanged.
  The hook starts one process (about 30 ms) per Bash call that runs `taskstate`, and none for other calls,
  except commands Claude Code cannot split into subcommands. `taskstate` called by a path, inside a script, or
  from the Monitor tool is recorded with `agent: null`, and such a command can set `AGENT_WHISKER_TASK_AGENT`,
  `AGENT_WHISKER_TASK_MODEL`, `ANTIGRAVITY_SOURCE_METADATA`, or a session variable `taskstate` reads, itself: the
  hook refuses only the commands it sees that set one, in the ways a shell or PowerShell sets a variable (`NAME=`, a
  quoted name before `=`, `export`, `declare`, `read`, `printf -v`, `env`, `$env:` and the like). That keeps an honest call honest and is no boundary: a shell that can write the state
  directory can append any entry to `state.jsonl` itself.
- A subagent shares its session's id, so `session` alone does not tell the main session's writes from a
  subagent's; `agent` does, where it is known.
- `taskstate run` wraps a command, so permission rules see `taskstate run`, not the command inside it.
- The view hashes the target files of each passing run when it is shown, so a very large target slows the
  hooks, which have 5 seconds.
- Each run starts one `git status` before its command: about 20 ms more per run in a repository of some
  400 tracked files, about 8 ms outside a repository (measured on macOS), more in a large repository; git
  that does not answer within 5 seconds, or one older than 2.17, leaves both fields null.
- `commit` and `dirty` describe the work tree of the directory `taskstate run` started in: a command that changes
  directory, or tests code outside that work tree, ran on code the record does not name, and an untracked file,
  such as a new test not yet added, is not an uncommitted change. `--target` ties a run to a file's content.
- Any session can write a conclusion, and any writer can record a run of any command: what the review runs and
  writes is an instruction, not a check.
- The plugin neither sets nor sees the model the review runs on, and that the review's system prompt names its
  model, which its last line relies on, is not documented.
- The injected view grows with the number of expectations, conclusions and gaps, up to its cut at 6,000
  characters.
- A session is attached to one task at a time. The plugin loads in Claude Code and, through its own manifest,
  in Codex; pi, Antigravity and dsh get the same `taskstate`, skill and review files through their own units.
- Agents with file access can still edit the plugin directory or the state directory; nothing here
  prevents it. Keeping both outside the working directories, and deny rules, are the only protection.
- A long check run through the Bash tool is bounded by that tool's timeout.
- Gaps and expectations have no "resolved" state; the view lists all of them for the task.
- Targets are files; a directory or missing path is recorded with a null hash.
- After 10 seconds a writer can reclaim an empty legacy lock or one whose recorded process has exited. A live owner is not evicted on age alone; a waiting writer times out after 15 seconds.

## Tests

    node --test tests/claude-plugin/taskstate.test.ts

The tests run `bin/taskstate` as a child process, each with its own temporary `AGENT_WHISKER_TASK_HOME`. The nudge
and pointer hooks' tests run the hook command with an `agent-whisker` on the PATH that starts this checkout's CLI,
against a made-up data directory in a temporary directory. The command itself is tested in
`tests/cli/hook-start.test.ts`.
