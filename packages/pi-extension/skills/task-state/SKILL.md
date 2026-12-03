---
name: task-state
description: Use the taskstate command to record user expectations and link checks to them before reporting results. Use it when starting or delegating consequential work and when handing off review after merge.
---

# Task state

`taskstate` (on the shell's PATH) is the only way to write the task state. The state is append-only.
A hook shows the attached task's view in this session and its subagents; in DeepSeek Harness, agent-whisker's
plugin does once `agent-whisker install --apply dsh-plugin` has added it. Where none does, `taskstate show` prints it.

## Before the work

1. If the work continues the task shown at session start, the session is already attached. A new main session
   automatically takes the sole recent, non-parked task worked on nearby or explicitly held for handoff. If several
   match, pick the right one with `taskstate attach <T>`. For new work, `taskstate open "<goal>"` prints the new
   task id (T…) and attaches this session to it instead.
   The view's "Sessions that wrote to this task" line names earlier sessions by the ids their programs gave
   them, which agent-whisker's `session_read`, where that server is connected, opens as a session's native id.
2. Read existing expectations before adding one. For a new outcome the user requested, run `taskstate expect "<text>"`
   before implementation. Describe the outcome in their words, not your plan.
3. Add `--core` only for an effect the user asked for. Not for your own sub-steps, refactors or nice-to-haves.
4. If the user stated no outcome, ask or continue without one. Do not invent an expectation to justify a check.

## During the work

- To continue from another directory (including the home directory), use `taskstate hold [<T>]`. Only the most
  recently held open, non-parked task is offered outside its project, and only within seven days of its last entry.
  `taskstate park <T>` sets an umbrella task aside without closing it; it no longer competes for new sessions.
  `taskstate unpark <T>` restores local selection, `taskstate attach <T>` also attaches this session, and an explicit
  write with `--task <T>` does not unpark it. A subagent never chooses a task automatically.
- Run each check through taskstate so it records the actual exit status:
  `taskstate run --for <E> [--target <file>]... -- <command>`
  `--target` records a file's hash; a later change to that file voids the run as evidence. Each run also
  records the git commit it started on and whether tracked files had uncommitted changes.
- For a core expectation, show the check failing first and passing after:
  1. against the old state, or a deliberately broken one: `taskstate run --for <E> --expect-fail -- <command>`
  2. restore the state, make the change;
  3. the same command string again, without `--expect-fail`.
  Keep the command string identical so the two runs form a red/green pair.
- Use `taskstate claim "<text>" [--for <E>]` for a short handoff. Cite run IDs for evidence; the claim itself is not proof.
- A check on a live service, another machine or a target OS is evidence only as a `taskstate run` of the command
  that performs it (or of a wrapper script that points `AGENT_WHISKER_HOME` and `AGENT_WHISKER_TASK_HOME` at
  disposable directories). A claim that it worked, or a note, is never evidence.
- When the user cancels an expectation or replaces it with another, record it with
  `taskstate withdraw <E> --reason "<the user's words>" [--by <E'>]`, not with a claim. The reason quotes the user;
  a withdrawn expectation needs no run and takes no conclusion. Never withdraw an expectation because a check is hard.

## Delegating implementation

- An implementer works in its own `git worktree` on a branch such as `t<n>/<slug>`, never in the main checkout,
  which installed plugins and launchers may run from. It may commit on that branch; it does not push.
- The brief states: the task id (`--task <T>` on every write) and target expectations; the worktree, branch and base
  commit; a closed list of files it may change; the red/green check command; and what it must not do (touch the main
  checkout or the live store, run `install` or `service`, push or publish, run `conclude`, `close` or `open`). Say
  that the worker does not see this conversation, so the brief carries everything it needs.
- At most two attempts per expectation; after the second failure, ask the user. A retry starts on a new branch, and
  a claim records that the earlier attempt's entries are void.
- The worker's completion report has three parts: what changed, what it found, what remains; then its run IDs and
  its head commit.
- To wait for a worker, a reviewer or another session, never poll in a loop: wait for your program's own wakeup, or
  for `agent-whisker sessions wait` as described at the end of the next section.
- When one program starts another (`codex exec`, `claude -p`, `pi -p`), start it under
  `env -u AGENT_WHISKER_TASK_SESSION -u AGENT_WHISKER_TASK_AGENT` so its entries are filed under its own session,
  and set `AGENT_WHISKER_TASK_MODEL=<model>` there so they name the model it runs on. `codex exec` passes that
  variable on to the commands it runs only with `-c shell_environment_policy.inherit=all`:

  ```sh
  env -u AGENT_WHISKER_TASK_SESSION -u AGENT_WHISKER_TASK_AGENT AGENT_WHISKER_TASK_MODEL=<model> \
    codex exec -c shell_environment_policy.inherit=all -m <model> - < prompt.txt
  ```

  Do not pass `--ephemeral` or `--no-session` to an implementer or a reviewer: its session could then not be waited
  on or read afterwards. Keep the word `taskstate` out of that command line (put the prompt in a file): a command
  that names it and sets these variables is refused.

## Reporting, and the review

1. Until a review has run, do not report the work as verified: say what is recorded (`taskstate facts`
   lists each expectation's runs and why it cannot yet be concluded "met") and that no review has run yet.
2. A review runs once after a round of changes is merged, not for each pull request or commit; a round is
   the changes recorded under one task. Start it once, with the task id and the merged range (for example
   `<commit before the round>..<last merge commit>`), not an account of the work.
3. Start it on another model family than the one that did the work, because a model reviewing its own work tends
   to agree with it. The review's instructions are `agents/review.md` in this skill's folder or two folders above it.
   An independent review is another program started from the shell in a detached worktree at the merged head
   (`git worktree add --detach <dir> <head>`), told to follow that file for the task and range: `codex exec`,
   `claude -p --agent agent-whisker:review` from a program other than Claude Code, or `pi -p --model
   <provider/model> --tools read,grep,find,ls,bash --append-system-prompt <that file> "<task id and range>"`.
   Start it as described under "Delegating implementation", with `AGENT_WHISKER_TASK_MODEL` set. A program's
   built-in review agent (Claude Code's `agent-whisker:review` subagent, Antigravity's review agent) runs on your
   own model family: it is a second read, not an independent review. The review's answer names the model it ran
   on, and `taskstate show` marks a conclusion written on the same model as the work (or by the same session) as a
   self-review; say so when you report.
4. Report its conclusions as they are. "not verified" is an honest result to report; do not turn it
   into "done".
5. When the user agrees the task is finished, `taskstate close <T>`.

A review or other work that runs in another session (another program, another terminal) is recorded by
agent-whisker as it goes. Where your program wakes you when a background command ends (Claude Code, Antigravity,
dsh's Web presets), run in the background `agent-whisker sessions wait <session>`, which ends when that session has
new entries, with `--quiet <seconds>` when it has stopped changing, or `agent-whisker sessions wait --new --harness
<name>`, which ends when a session of that program begins in this directory; each ends with the call that reads it.
In pi, call the tool `agent_whisker_wait` instead: its line arrives as a message. The `agent-whisker:review` subagent
needs none of this: Claude Code reports its end.

## Commands

    taskstate open "<goal>" | attach <T> | close <T>
    taskstate park <T> | unpark <T> | hold [<T>]
    taskstate expect "<text>" [--core]
    taskstate withdraw <E> --reason "<the user's words>" [--by <E'>]
    taskstate run --for <E> [--expect-fail] [--target <path>]... -- <command...>
    taskstate claim "<text>" [--for <E>]
    taskstate show [<T>] | log [<T>] | facts [<T>]
    taskstate conclude <E> met|not-met|not-verified --basis <id,...> [--not-covered "<text>"]   (review)
    taskstate gap "<text>" [--check "<proposed command>"]                                    (review)

For writes that take `--task <T>`, omitting it selects the task this session is attached to, else the only
non-parked open task if the command runs in the directory that task was opened in or below it, else the command fails
and lists the open tasks.
