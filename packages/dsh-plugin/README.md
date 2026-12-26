# @agent-whisker/dsh-plugin

Task hooks default to off. The task views, automatic attachment and writer hooks below apply only when the host starts with `AGENT_WHISKER_TASK_STATE=on`. Manual commands remain available.

English · [简体中文](README.zh-CN.md)

The DeepSeek Harness (dsh) plugin: one plain JavaScript file, `index.js`, that dsh loads from a row of its home patch layer and runs in its own process. dsh's model already sees the MCP server's instructions in full, so the plugin adds only what those cannot say: the earlier sessions recorded in the session's directory, the attached task's view, the writer of each task entry, and a nudge when a turn ends. It carries no MCP server: install registers the server in the same file, as an entry of its own.

## Parts

- **Two runtime contexts** of the root session, which dsh puts after the conversation in the model's context and sends again only when one of them changes: the start line that `agent-whisker hook dsh` gives (how many earlier main sessions are recorded in the directory or below it, the latest date, and the `mcp__agent-whisker__session_search` call that lists those same sessions, naming the directory), and the attached task's view from `taskstate hook session-start dsh`, checked before each step that takes a new prompt (`taskstate hook prompt dsh`) and at the end of each turn. An unattached root session adopts the sole non-parked task active within seven days that was worked on nearby or explicitly held with `taskstate hold <T>`, even from home in the latter case. Multiple matches are offered as a list at start, and again whenever an agent goes idle: each idle refresh re-evaluates the `session-start` candidates, so the list can also appear mid-session. While the journal and binding are unchanged, each step reuses the cached context without launching a hook. A changed task refreshes it; after a task is closed or parked, a stale view or offer is cleared if there is no replacement. `taskstate park <T>` excludes a task from automatic handoff. Subagents receive only the attached view. Neither context is ever read for `{{…}}` variables.
- **Two variables in every shell call**: `DSH_AGENT_WHISKER_TASK_SESSION`, the root session's id, and `DSH_AGENT_WHISKER_TASK_AGENT`, `main` or a subagent's `<id>/<provider>`. `taskstate` records an entry under that session and names that writer. A `bash` or `pwsh` command that names `taskstate` and sets either of them, `AGENT_WHISKER_TASK_AGENT`, `AGENT_WHISKER_TASK_MODEL` (which the command that started dsh sets), `ANTIGRAVITY_SOURCE_METADATA`, or a session variable `taskstate` reads before them (`AGENT_WHISKER_TASK_SESSION`, `CODEX_SESSION_ID`, `PI_SESSION_ID`, `ANTIGRAVITY_CONVERSATION_ID`), is refused, in any of the ways a shell or PowerShell sets a variable (`NAME=`, a quoted name before `=`, `export`, `declare`, `read`, `printf -v`, `env`, `$env:`, `Set-Item env:` and the like); one that only mentions them runs, and so does one that does not name `taskstate`, such as a nested launch of another program that sets `AGENT_WHISKER_TASK_MODEL`. That keeps an honest call honest and is no boundary: a shell that can write the task-state folder can append any entry there itself.
- **The nudge**: `agent-whisker nudge` in the background when any agent's turn ends and when a root session ends, so the service collects the new session content at its next tick.
- **The load record**: `$DSH_HOME/agent-whisker-plugin.json`, `{"at": <time>, "dsh": <version>, "session": <id>}`, written whole at each root session's start, so `agent-whisker doctor` can tell whether dsh still loads the plugin after an update.

The plugin starts `agent-whisker` and `taskstate` at the paths its row gives in its `config`, which install writes (the launchers in `~/.local/bin`), since a dsh started from the Finder has no `~/.local/bin` on its `PATH`; without them it looks the two names up on that `PATH`. Each command runs on its own Node. The plugin itself runs on dsh's Node (24 or 26) and imports only Node's own modules. Each command is killed after 5 seconds and its answer dropped; a missing command, a failure, a dsh service that is missing or of another shape, or an event with fields missing makes that part silent and nothing else. Its `package.json` declares no dsh peer and no `engines.dsh`, so dsh admits it at every version; `checked.json` lists the dsh versions it was checked with. Tests: `tests/dsh-plugin/plugin.test.ts`, on a made-up dsh context and made-up commands, and `tests/dsh-plugin/commands.test.ts`, with this checkout's CLI and `taskstate`.

The plugin grants nothing in dsh's sandbox. The commands it starts are not the model's: they run in dsh's own process tree, outside the sandbox, and in the task-state folder `~/.local/state/agent-whisker-task` they write only `sessions/<root session id>.json`, the root’s task binding and view refresh markers. A `taskstate` write the model runs goes through the sandbox like any shell command, so under `workspace-write` the first one fails with `EPERM` on `~/.local/state/agent-whisker-task/state.lock`; it passes once you approve the model's request to run it with more access, when the session has full access, or after the optional step [below](#a-writable-task-state-folder).

## Install and remove

```sh
agent-whisker install --apply dsh-plugin
agent-whisker doctor
agent-whisker install --remove dsh-plugin
```

The step, also part of `--apply all`, writes the row into `$DSH_HOME/cordis.patch.yml` (by default `~/.dsh/cordis.patch.yml`), the layer every profile reads, as a second item beside the server's entry:

```yaml
    - id: agent-whisker-plugin
      name: "/path/to/agent-whisker/packages/dsh-plugin/index.js"
      config:
        launcher: "/Users/you/.local/bin/agent-whisker"
        taskstate: "/Users/you/.local/bin/taskstate"
```

It writes the file when there is none, with the server's entry and the row, and writes over it when the file is exactly what install wrote (the entry alone, or with a row of another checkout or launcher). A file of your own, or one that is a symbolic link, is never edited: the step prints the row as one line to add, or to put in place of a row that names another file or no paths. `--remove dsh-plugin` takes the row out of install's own file, keeping the server's entry, and otherwise names the line to delete. With the row in place, `rules-dsh` writes no [rule block](../mcp/README.md#the-rule-block) and reports one already in `~/.dsh/AGENTS.md` as a second copy (`agent-whisker install --remove rules-dsh`).

dsh reads its plugins when it starts: restart it after the step. `doctor`'s `dsh-plugin` row says whether the home layer has the row (a profile's own patch file cannot switch it off, since dsh applies that layer first; a later patch in the home layer can), whether it names this checkout's file, whether both paths are executable files, whether dsh's version is one in `checked.json`, and whether the newest dsh session agent-whisker collected wrote the load record ("dsh sessions since … ran without the plugin" when it did not). It cannot tell whether a text reached the model.

**After updating agent-whisker**: nothing for the row, which loads this checkout's file; restart dsh. The task-state skill is a copy: `agent-whisker install --apply dsh-skill` writes this checkout's over it, into `$DSH_HOME/skills/task-state`, taking `SKILL.md`, `agents/review.md` and `review-perspectives.md` from the Claude Code plugin. This package's `skills/task-state/SKILL.md` is kept byte for byte equal to the other hosts' copies by a test and is not what install copies; its pointer to `agents/review.md` resolves in the installed folder, not in this package.

## A writable task-state folder

Optional, by hand. dsh's own setting is `additionalWritableRoots` on its `sandbox-policy` row: a folder that sessions under `workspace-write` may write without an approval. Install writes nothing for it, because a wrong row stops every sandboxed command:

- A patch replaces the row's whole configuration, so the row restates what that profile's row had. It belongs in a profile's own patch file, not in the home layer, which every profile reads and whose rows differ: headless's row also carries its `--add-dir` folders, and `sdk-minimal` runs with full access.
- The folder must exist and be given by its physical path. A missing folder, a symbolic link or a path through one makes every sandboxed command fail with `SANDBOX_INVALID_ROOT`.

For a profile made from dsh's base bundle (`web`, the desktop app's `desktop`, and profiles of your own made from them), create the folder, read its physical path, and add the row to `$DSH_HOME/profiles/<profile>/cordis.patch.yml`:

```sh
mkdir -p ~/.local/state/agent-whisker-task
cd ~/.local/state/agent-whisker-task && pwd -P
```

```yaml
- id: sandbox-policy
  config:
    mode: !!js process.env.DSH_PERMISSION_MODE ?? 'workspace-write'
    workspaceRoot: !!js process.cwd()
    additionalWritableRoots: ['/Users/you/.local/state/agent-whisker-task']
```

Put the path `pwd -P` printed in the list, and restart dsh. To undo it, delete those five lines and restart dsh. For `headless`, give the folder on the command line instead: `dsh --profile headless --add-dir /Users/you/.local/state/agent-whisker-task …`.
