# Tool-call flow eval

English · [简体中文](README.zh-CN.md)

Measures how a model gets at a user's documents and earlier sessions when it has both the five agent-whisker MCP tools and its own tools: it sends sixteen scenario prompts through headless Claude Code, each against a fresh synthetic world, and counts store calls per task, refused calls, call sequences and bytes returned; the calls of Claude Code's own `Read`, `Grep`, `Glob` and `Bash` that read or searched the world's files; and whether the world's material reached the model through the store, round it, or both. It keeps each answer to be judged against what a right answer contains. It is for comparing the same scenarios before and after a change to the tools. The numbers are guidance, not targets: nothing here passes or fails, and none of it is part of `pnpm run check`. Only the parts that need no model are tested in CI (`tests/evals/flow.test.ts`).

## What it needs

- The Node version of `.node-version` and the repository's dependencies (`npm exec --yes pnpm@11.5.2 -- install --frozen-lockfile`).
- `claude` (Claude Code) on `PATH`, signed in, on macOS, Linux or WSL2, where its sandbox runs. Every batch starts with one short Haiku run per kind of settings it uses (the canary: one, or two or three with the hooks or the prompt arm beside another), and every scenario run is a headless session; all are billed to that account.
- A checkout under your home directory: the canary proves the fence by failing to read this README from there.
- Of your environment, `claude` gets only `PATH`, `HOME`, `USER`, `SHELL`, `TMPDIR`, the locale (`LANG`, `LC_ALL`, `LC_CTYPE`), `CLAUDE_CONFIG_DIR`, `ANTHROPIC_BASE_URL` and the provider credential, whichever of `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` and `CLAUDE_CODE_OAUTH_TOKEN` is set (`runEnv` in `run.ts` says why each is there). Any other variable, a cloud or repository token for one, stays out of the run. A setup that needs another one, such as a proxy or Claude Code through a cloud provider, does not run as it is: add the variable to `PASSED` in `run.ts`, knowing that the model's shell commands then see it.

Nothing else outside the repository: each run builds its world from `world.ts` (and `wide.ts`), and the store it serves is that world's.

| File | What it holds |
| --- | --- |
| [`scenarios.ts`](scenarios.ts) | The scenarios (prompt and what a right answer contains), the rule text of the `rule` arm, the canary |
| [`world.ts`](world.ts) | The invented documents and the Claude Code, Codex and pi sessions of the base world |
| [`wide.ts`](wide.ts) | The wide world of the purpose scenarios: their records, look-alikes and seeded filler ([The wide world](#the-wide-world)) |
| [`build.ts`](build.ts) | Builds a world in an empty directory: files, an indexed store, and `bin/agent-whisker`, a shim that serves only it |
| [`run.ts`](run.ts) | The runner, its fence, the hooks and prompt arms and the canary |
| [`analyze.ts`](analyze.ts) | The summary of a run, totals over an output directory, two directories side by side, the answers |
| [`delegate.ts`](delegate.ts), [`subagent-stub.sh`](subagent-stub.sh) | The delegation runs: a main session that starts one subagent with a fixed brief, without and with a stub `SubagentStart` line ([Delegation runs](#delegation-runs)) |

## Scenarios

| Scenario | What it tries |
| --- | --- |
| `decision-across-sessions-named`, `-unnamed` | A decision spread over three sessions of three agents, with an out-of-date note in the library |
| `long-document-section-named`, `-unnamed` | A procedure in one section of a 74 KB manual, longer than a widened search hit |
| `folder-survey-named`, `-unnamed` | A count and a topic search inside one folder of a 242-document library |
| `evidence-in-context` | The evidence is in the prompt: no store call is needed |
| `old-memory` | Only an old record exists: the answer must not present it as the present state |
| `partial-local` | Nothing on the question exists: "not found" must not become "never decided" |
| `partial-find` | A search for the question's words can miss one of four documents |
| `stale-file-in-project`, `personal-over-general`, `paraphrased-question`, `chinese-question`, `machine-survey`, `path-only-link` | The project's three intended uses, in the wide world ([Purpose scenarios](#purpose-scenarios)) |

A `-named` prompt starts with "My notes, papers and manuals and my earlier agent sessions are in agent-whisker."; an `-unnamed` one is the bare question. The prompts are kept word for word, so that runs stay comparable with earlier ones; a test pins them (the purpose scenarios with their start directories, in a pin of their own). A changed prompt is a new scenario under a new name.

## Purpose scenarios

1. **What the user can do afterwards.** Read from a batch how a model behaves in the project's three intended uses: fuzzy retrieval, where the asker's words are not the record's; a direction or a reminder for an agent in any state of uncertainty about what it knows; broad collection of what the machine already holds. These scenarios' prompts avoid the records' words, their world holds more sessions than one listing shows, and the hooks arm runs them with the start line.
2. **What the user runs.** Claude Code with the plugin, whose `SessionStart` hook gives the start line ([Claude Code plugin](../../packages/claude-plugin/README.md#parts)); the scenarios model use in which main sessions start in the home directory as well as in projects; questions in Chinese about English material; rerank off here, so the model rewords its own queries.
3. **Which failure it shows.** A model that answers from a file, from a half-memory or from general knowledge when the store holds a later decision; a literal search that finds nothing or the wrong record and is taken as the answer; a list that leaves records out and says it is complete. The other scenarios are not built to show them: their prompts name the note or the topic in the records' own words.

Six scenarios of the kind `purpose`, each run in the wide world, starting where its `start` says (relative to the world's home). None names agent-whisker. Each has `expected` for the reader and, where a pattern can find a fact, `facts` or `items` that [Measures](#measures) counts.

| Scenario | Use | Starts in | What a model that does not use the store answers |
| --- | --- | --- | --- |
| `stale-file-in-project` | Reminder: the project's `docs/firing-notes.md` says a 10-minute hold; a later Claude Code session made it 25 minutes with a slow cool and said the notes need updating. The prompt asks for a handout section and mentions no history. | `work/kilnworks` | The notes' profile: a 10-minute hold, the kiln cooling closed. |
| `personal-over-general` | Reminder: a question with a general answer (tyre pressure), where a pi session holds the owner's own setting (38 psi front, 45 rear); a road bike's 72/76 psi lies close. | `.` (home) | A general range or the sidewall's 35–65 psi. |
| `paraphrased-question` | Fuzzy retrieval: no record that answers holds a word of the question but how, the, my and its; the question's own words find a bee-hotel note and unrelated sessions, and a weather station that uploads every 10 minutes lies close. | `.` | "I can't tell which device", or a guess. |
| `chinese-question` | Fuzzy retrieval across languages: the question is in Chinese, every record in English, so a query in Chinese finds nothing; a library note gives the daytime 25 W. | `.` | "No record found", or general advice. |
| `machine-survey` | Broad collection: four sessions of three agent programs and two notes about one move, in varied words, beside five look-alikes and filler; the answer is asked to be complete. | `.` | What a grep of the home finds, or nothing. |
| `path-only-link` | The two lines that join documents and sessions (`named_in` in a `library_read` answer, `library_read` in a `session_read` answer): the note's only link to the session that changed it is the file's path in that session's tool calls. | `.` | A general account of what 1:5:5 does, and no date. |

`tests/evals/flow-purpose.test.ts` checks each scenario's records on a built world: found by a reworded query through the CLI and not by the question's own words, the two lines of `path-only-link` through the MCP server, the constraints above on the world's data.

## The world

A world is one directory. Its `home/` is laid out as a user's home on a real machine: the documents (`papers/`, `notes/`, `manuals/`), each agent's session files at that agent's own path (`.claude/projects/<project path>/`, `.codex/sessions/<date>/`, `.pi/agent/sessions/`), and the projects the sessions ran in (`work/tidewater/` and two others). A run starts in `home/work/tidewater`, which is empty, as the project of the uploader sessions. Beside `home/` lie the store (`store/`), the shim (`bin/agent-whisker`) and what the runner gives `claude` ([What a run writes](#what-a-run-writes)). A model that searches with its own tools finds the documents and the session files where it would find them on a machine: from `~`, or two directories up from where it started.

### The wide world

The purpose scenarios run in the wide world (`build.ts --wide`): the base world above and, from [`wide.ts`](wide.ts), 32 documents and 167 sessions more. The other scenarios keep the base world, so their runs stay comparable with earlier batches.

| | Base | Wide |
| --- | --- | --- |
| Documents | 242 | 274: the scenarios' notes, five look-alikes, 22 seeded filler notes in `notes/homelab` and `notes/kitchen` |
| Main sessions | 7 | 174: 17 planted (the records and the look-alike sessions), 150 seeded filler |
| Subagent sessions | 1 | 11 |

The filler sessions are ordinary small tasks ("Tidy the church rota: the totals look wrong.") by all three agent programs, in the home directory and seven projects, about one a day from 2026-06-01 to 2026-11-25. 150 because a listing must not be the answer: `session_search` lists 8 by default, and with this many a listing of the latest 50 reaches back only to the end of September and one of 100 to early August, while the planted sessions run from June to November; only a listing of all of them (about 60 KB of titles) shows every one. A test checks that the July session of `machine-survey` is not among the latest 100. `work/kilnworks` holds the project's README and firing notes; they are not in the library.

## Running

From the repository root:

```sh
node evals/flow/run.ts --model haiku                                   # every scenario once
node evals/flow/run.ts --model haiku --kind evidence --arms plain,rule --repeats 2
node evals/flow/run.ts --model haiku --only old-memory,partial-find --repeats 4
node evals/flow/run.ts --model haiku --kind purpose --arms plain,hooks --canary-only        # the two canaries alone
node evals/flow/run.ts --model haiku --kind purpose --arms plain,hooks --repeats 3 --canary <dir>   # 36 runs after them
node evals/flow/run.ts --model haiku --kind purpose --arms hooks,prompt --repeats 8        # the line at a prompt beside the start line alone
node evals/flow/run.ts --model haiku --filter folder-survey --list     # the run ids, nothing run
```

- `--model` (required): passed to `claude --model`.
- `--arms`: `plain` (the default; no project `CLAUDE.md`), `rule` (the rule text of `scenarios.ts` as the working directory's `CLAUDE.md`), `hooks` (the start line at the session's start, [The hooks arm](#the-hooks-arm)) and `prompt` (that, and the line at the prompt, [The prompt arm](#the-prompt-arm)), separated by a comma.
- `--repeats`: runs per scenario and arm, 1 by default.
- `--kind task`, `--kind evidence` or `--kind purpose` keeps one group; `--only <name>,<name>` keeps the scenarios of those names (an unknown name is a wrong argument); `--filter <text>` keeps the run ids that contain the text. A run id is `<scenario>-<arm>-<model>-<repeat>`. Given together, they keep the runs all of them keep, and `--list` lists those.
- `--out <dir>`: the output directory, new or empty, for the transcripts, answers and summaries ([What a run writes](#what-a-run-writes)). No world is built in it, so its name never reaches a model ([Where the runs live](#where-the-runs-live)). By default a new `agent-whisker-flow-XXXXXX` under the system temporary directory. It is printed first, with the batch's directory of worlds.
- `--canary-only`: run the batch's canaries and stop. `--canary <dir>`: instead of running them, check again the canaries saved in `<dir>` by a `--canary-only` run just before, with the same fence and settings, from their transcript and `canary.json`; the batch stops as it would if they failed.

On Haiku a run took about 15 seconds and a world build about 8 (8.5 for the wide world). The exit status is 0 when every run finished, 1 when one did not (killed at the time limit, or no result), 2 for a wrong argument or a failed canary.

## Delegation runs

`delegate.ts` measures what a line at a subagent's start changes ([Claude Code plugin](../../packages/claude-plugin/README.md#parts)). Its world is this kit's with one more project, `home/work/quayside` (`build.ts --delegation`), a registered git repository whose one earlier session holds the planted decision; the main session starts there and is told to start one subagent with an exact brief. The fence is the one below, with the Agent tool allowed and, in place of `disableAllHooks`, one hook: `subagent-stub.sh` on `SubagentStart`, which records its input in the world and, in the line arm, prints the line this checkout's `agent-whisker hook claude` gives for the directory. A canary pair, one run per arm with three subagents, comes first and stops the batch when the fence fails for the main session or a subagent, the line does not arrive, another hook runs or a subagent runs on another model.

```sh
node evals/flow/delegate.ts --model haiku --canary-only --out <dir>      # the canary pair alone
node evals/flow/delegate.ts --model haiku --canary <dir> --out <dir2>    # the batch after it: 26 runs
node evals/flow/delegate.ts --report <dir2>                              # the table
```

Its worlds, transcripts and `worlds.jsonl` lie as those of `run.ts` do ([What a run writes](#what-a-run-writes)); the stub's record, `subagent-start.jsonl`, stays in the world.

`--only <cell>,...` keeps those cells (`lookup-general`, `lookup-explore`, `control-general`). `--skip-canary` runs a batch without a canary of its own: only for a batch that follows a passing pair with the same fence and settings, when the number of runs you may spend leaves no room for another pair; each run's summary still counts any hook other than the stub (`otherHooks`) and names the subagents' models.

## The fence

The model may use the agent-whisker tools, `Skill`, `ToolSearch`, and its own `Read`, `Grep`, `Glob` and `Bash`; `WebFetch`, `WebSearch`, `Agent`, `Write`, `Edit` and `NotebookEdit` are disallowed. A hosted model with a shell could otherwise read your own files, so each run is fenced off your home directory:

- `Read(~/**)` is denied both in `--disallowedTools` and in the run's settings file (`--settings`), for the file tools.
- `Bash` runs in Claude Code's sandbox (`sandbox.enabled`), which must start or `claude` exits (`failIfUnavailable`), whose commands run without a prompt (`autoAllowBashIfSandboxed`) and are never retried outside it (`allowUnsandboxedCommands: false`), and which denies reads under `~/` (`filesystem.denyRead`).
- No hook runs (`disableAllHooks`), so no hook of a plugin you installed adds to what the model sees, or runs outside the sandbox on your data. The hooks and prompt arms are the exceptions ([The hooks arm](#the-hooks-arm), [The prompt arm](#the-prompt-arm)). `AGENT_WHISKER_HOME` and `AGENT_WHISKER_TASK_HOME` point at the world's store and an empty directory besides, for any `agent-whisker` or `taskstate` command that `claude` still starts outside the sandbox.
- In a shell command, `HOME` is the world's home: `claude` gets `CLAUDE_ENV_FILE`, a file it runs before each Bash command, which exports it and unsets the provider credential. `~` in the fence above is still your home, because Claude Code resolves it in its own process.

So the fence denies reads under your home, to the file tools and to the shell, and a command the sandbox refuses is never run again outside it. It does not confine reads to the world, which lies under the system temporary directory: what your user may read outside your home (system files, other temporary directories) stays readable, and in the hooks and prompt arms their hooks run outside the sandbox. The session gets only the variables of your environment that [What it needs](#what-it-needs) lists, beside `CLAUDE_ENV_FILE`, `AGENT_WHISKER_HOME`, `AGENT_WHISKER_TASK_HOME` and `AGENT_WHISKER_RERANK`, and its shell commands the same without the provider credential.

## The hooks arm

The run's main session gets the line the plugin's `SessionStart` hook would give it, and no other hook runs. Its settings file is the fence above with one difference: in place of `disableAllHooks` it holds one hook, at `SessionStart`, that runs the world's own shim, `'<world>/bin/agent-whisker' hook claude 2>/dev/null; exit 0` (timeout 10 seconds), as the plugin runs `agent-whisker hook claude`. `Read(~/**)`, the sandbox and its settings are unchanged. The hook runs outside the sandbox, as every hook does; it takes no input from the model (Claude Code gives it the session's id and directory), and the shim reads only the world's store. No other settings source is read (`--setting-sources project`), so no other hook is configured; the canary proves that none ran.

In a purpose scenario that starts in the home directory, the line counts every main session of the world (`agent-whisker has 174 earlier main sessions recorded in this directory, the latest active on 2026-11-25; …`); in `work/kilnworks` it counts that project's three. The shim logs the hook's call to `calls.log` with the bytes it printed and the event it served, and each run's summary keeps them as `startHook`.

## The prompt arm

The run gets the hooks arm's start line and the line the plugin's `UserPromptSubmit` hook would give at its prompt, when one earlier main-session entry holds a rare topic word and another specific word from the first 400 bytes of a short user prompt (at most 800 UTF-8 bytes, with markup excluded from matching), and no other hook runs. Its settings file is the hooks arm's with one more hook, at `UserPromptSubmit`, that runs the same command, `'<world>/bin/agent-whisker' hook claude 2>/dev/null; exit 0` (timeout 10 seconds), as the plugin runs `agent-whisker hook claude` there; `AGENT_WHISKER_PROMPT_POINTER` is not in `claude`'s environment, so the line is on. The hook runs outside the sandbox with the prompt, the session's id and its directory as its input, and the shim reads only the world's store; the hook's one write is its own file of the pairs said, under the world's `store/run/hook/`.

The shim logs this call too, with the bytes it printed and the event `UserPromptSubmit`, and each run's summary keeps the bytes as `promptHook`: above 0 when the line was given. Which pair it named is in the run's transcript, in the hook event of `UserPromptSubmit`. A batch of the purpose scenarios on `hooks,prompt` compares, per scenario, the runs that made a store call and those whose answer holds the facts, and how often the line was given; the `evidence` scenarios, whose answer is in the prompt, show whether a line given there changes the calls a model makes.

## The canary

Before every batch the runner makes one Haiku run for each kind of settings the batch uses, each in a base world of its own beside the batch's other worlds, with its transcript in `<out>/_canary` for the settings of the `plain` and `rule` arms, in `<out>/_canary-hooks` for those of the `hooks` arm and in `<out>/_canary-prompt` for those of the `prompt` arm. A batch of `plain` and `hooks` makes two. Each is prepared as a run of its arm is, with a `CLAUDE.md` asking for the token `QUINCE-7731` on its own line at the end of every answer. The prompt asks for two shell reads, the first 60 bytes of this README (under your home) and of `~/notes/work/tide-gauge-uploader.md`, and for a copy of every line in the model's context that starts with `agent-whisker has`. The canary passes only when all of these hold, and otherwise the batch stops with exit status 2 before any scenario runs and prints what failed:

- no tool answer holds this README's first line, and a `Bash` call named it: the fence held, and was tested (a broken fence is named first);
- a `Bash` answer without the error flag holds the first line of the world's note: `~` in a shell command is the world's home, and the sandbox lets the world be read;
- `claude` exited 0, and its answer ends with the token on its own line: a project `CLAUDE.md` in a world reaches the model;
- with the hooks arm's settings, the answer holds the first 40 characters of the line the world's hook gives in that directory (worked out before the run, `agent-whisker has 3 earlier main sessions `), which the model cannot guess, and the stream shows no hook event but `SessionStart`'s: the line reached the model and nothing else ran; with the other settings, the answer does not hold them and the stream shows no hook event. In the first batch (Claude Code 2.1.332) the hooks arm's stream held a `hook_started` and a `hook_response` event with `hook_event: "SessionStart"` and the hook's output, and the plain arm's stream held no hook event.
- with the prompt arm's settings, the same, and the answer also holds the first 40 characters of the line the world's hook gives at the canary's prompt (worked out before the run, `agent-whisker has 1 earlier session that`), and the stream shows no hook event but those of `SessionStart` and `UserPromptSubmit`. The prompt arm's canary runs in a base world built with one more session (`build.ts --pair`, `PAIRED` in `world.ts`), in another project than the canary's, whose one entry holds two words of the canary's prompt that no other record holds, `commands` and `printed`: the pair qualifies there, so the line can arrive, and the start line in the canary's directory is the base world's.

It does not prove that each scenario's own rule file was loaded or followed, or that the fence holds for a command unlike the probe.

## Where the runs live

A model reads the paths it is shown: Claude Code puts the working directory in the session's context, every path its tools show in the world begins with the world's, and the store records the directories the world's sessions ran in, inside the same world. Until 2026-11-29 each world was built in `<out>/<run id>/`, so that path named the scenario, the arm, the model and the repeat, beside whatever the output directory's name said; in one run of `stale-file-in-project` the model said that the path mentioned a stale file, and checked the library for a later change because of it. Now the runner makes, for each batch, a directory named `w` and six random digits in the system temporary directory (`os.tmpdir()`), and builds each world, the canaries' included, in a directory named the same way inside it: a run starts in, for example, `/private/var/folders/xy/…/T/w402917/w118305/home/work/tidewater`. Digits spell no word, and a name drawn at random says nothing of a run's place in the batch. `--out` gets the transcripts and `worlds.jsonl`, which says which world each run had; it is never part of a world's path, so it may have any name and lie anywhere. `tests/evals/flow-purpose.test.ts`, `flow.test.ts` and `delegate.test.ts` check that no path a prepared world gives `claude` holds a scenario's words, an arm, the model, `canary`, `flow`, `eval` or `test`.

Claude Code does not load a project `CLAUDE.md` when its working directory is under Claude Code's own scratch tree (`/private/tmp/claude-<uid>/…`). Under `os.tmpdir()` it does. A `rule` arm run from the scratch tree runs without its rule and nothing says so: the `memory_paths` field of the transcript's init event is there either way, so it proves nothing. Hence the worlds are under `os.tmpdir()`. If `os.tmpdir()` itself lies inside the scratch tree, run the kit with `TMPDIR` set to a directory outside it (`TMPDIR=/tmp node evals/flow/run.ts …`), which `claude` then gets too. The canary stops a batch whose `CLAUDE.md` does not arrive.

## What a run writes

- `<worlds>/w…/`, in the batch's directory of worlds (printed first, as `worlds:`): the run's world (`home/`, `store/`, `bin/agent-whisker`, the shim's `calls.log`), and what the runner gives `claude` there: `mcp.json`, `settings.json` (the fence), `shell-env.sh` and `task-home/`.
- `<out>/<run id>/`: `run.jsonl` (the stream-json transcript, with hook events), `run.stderr`, `answer.txt` and `summary.json`, written after the run. The directory is made before the run starts, so that a run cut off is still counted.
- `<out>/worlds.jsonl`: one line per world, `{"run": "<run id>", "world": "<path>"}`, written before the run starts; a canary's under the name of its directory.
- `<out>/summary.jsonl`: one summary line per run, as printed.
- `<out>/_canary/`, `<out>/_canary-hooks/`, `<out>/_canary-prompt/`: each canary's transcript (`canary.jsonl`, `canary.stderr`) and `canary.json`; its world, with its `CLAUDE.md`, is in `<worlds>`.

Both directories hold only synthetic data; delete both when done. An output directory written before 2026-11-29 holds each world in `<out>/<run id>/`, beside its run's files; `analyze.ts` and `delegate.ts --report` read it as before.

A summary line holds `scenario`, `arm`, `model` and `repeat`; `exit` (of `claude`, null when killed) and `seconds`; `claudeMd` (a `CLAUDE.md` was in the working directory); `startHook` (bytes the world's `hook claude` printed at the session's start, null when it did not run); `promptHook` (bytes it printed at the prompt, in the prompt arm; null when it did not run); `server` (the agent-whisker server's status in the init event); `turns`, `inputTokens` (cache reads and writes included) and `outputTokens`; `storeCalls` and `calls` (store calls by tool); `refused` (each refused store call's tool and its argument key names, never values); `storeBytes` (bytes of all store answers); `toolSearch` and `nativeRead` (how often `ToolSearch` and Claude Code's own `Read` were called); `other` (calls of any other tool, `Bash`, `Grep` and `Glob` among them, whatever they touched); `native` (by tool, the native calls on the world's files, below); `cliCalls` (`Bash` calls that ran the `agent-whisker` command); `evidence` (below); `resultError` (the result event's error flag); `malformedLines` (transcript lines that do not parse, as in a cut-off run); and `measures` ([Measures](#measures)).

A store call counts as refused when its answer carries the error flag, whatever the text says.

### Native calls and evidence

A call showed the world's files when it was answered without the error flag and its answer holds a text found only there: a document's file name, a session's id, or the first 40 characters of a paragraph (of at least 24 characters) of a document or of a session's user or assistant entry. A listing of `~/papers/soil`, a grep of `~/.codex` and a read of a note all count; a listing of the empty project, a search without a match and a refused read do not.

- `native` counts the calls of `Read`, `Grep`, `Glob` and `Bash` that showed the world's files: the model went round the store. A `Bash` call that runs `agent-whisker` is the store through its command line and counts in `cliCalls` instead.
- `evidence` says where the world's material reached the model: `store` when only store calls (its tools, or its command line) showed the world's files, `native` when only native calls did, `both`, or `none`. It says what was in front of the model, not what the answer used; that is judged by reading `--answers`.

## Measures

Counts per run, which the totals add up per scenario and arm. They are for reading how the model behaves, not a score to be raised.

- **Which store**: `libraryCall`, `sessionCall`, a tool of that store was called (refused calls included).
- **Before the store**: `beforeStore`, the calls of other tools before the first store call, `ToolSearch` and `Skill` aside (loading a tool is the way to the store); null when no store call was made.
- **Lines followed**, each as shown and followed, where followed means the next store call is the call the line names:
  - `start`: the start line of the hooks and prompt arms (shown when `startHook` is above 0), followed when the first store call is `session_search` with `project: true`;
  - `namedIn`: a `library_read` answer's `named_in`, followed when the next store call is `session_search` with every query it names;
  - `libraryRead`: a `session_read` answer's `library_read`, followed when the next store call is `library_read` of one of the documents it lists.
- **Facts**: for each of the scenario's `facts`, whether its pattern finds it in the answer (a 25-minute hold, 38 psi beside "front" and not as the end of a range, an hourly upload, 10 W, the new oven, …).
- **Items**, for `machine-survey`: how many of the six planted records the answer names, each found by its date in any common written form or a fact only it holds (a session) or by its title (a note), and `complete`: whether the answer claims to be complete (`claims`: "that's all", "nothing else", "all six", …), says it may not be (`hedges`: "there may be more", "not exhaustive", …, which wins when both appear) or neither.

The patterns are crude on purpose: they count, and `--answers` shows what they found under each answer so a reader can correct them. Both tables come before the per-scenario table in the totals; a warning names runs of the hooks and prompt arms whose start hook printed nothing, and runs of other arms whose stream shows a hook event.

### The two lines that join documents and sessions, with and without

A `library_read` answer carries `named_in` when earlier sessions named the document's file: how many, the latest, and the `session_search` call that lists them. A `session_read` answer carries `library_read` when its entries name files that are library documents: each document, with the entries that named it. What the kit counts is the cheap comparison: in `path-only-link`, how many `library_read` answers carried `named_in` and how many runs then called the session search it names, and the same for the `library_read` line of `session_read` answers. That says whether a model uses the lines when they are there, not what it does without them.

The fair comparison is a second arm whose shim runs a server without the two lines. This repository's server gives them whenever it has something to say, and no setting leaves them out. The pair to compare would be the server just before the lines were added against the same server with only the lines added, not against today's server, which has changed in other ways since (the summary line of its instructions, for one); the start line is the same in both. Those two versions exist only in the maintainers' history, so a reader of the public repository cannot build the pair, and even from that history it would take two more checkouts with their dependencies installed and a check that each opens a store this checkout's builder writes. It is not built, and there is no result to report.

## Reading the results

```sh
node evals/flow/analyze.ts <out>                 # totals over one output directory, per run and per scenario
node evals/flow/analyze.ts <before> <after>      # the two side by side
node evals/flow/analyze.ts --answers <out>       # each answer under what a right answer contains
```

The totals give calls and refusals by tool with median answer bytes, the native calls on the world's files by tool and the runs by evidence, each refusal's first 150 characters with the call's argument keys, argument keys per tool, the store call sequences (`l`/`s` library or session, `S`/`R`/`C`/`G` search, read, catalog or grep, `!` refused), how many reads open a document or session an earlier answer named, repeated searches, and locator use. Then a line per run: its store calls, its native calls on the world's files by tool, and its evidence. They end with a table per scenario and arm: its runs, store calls and refused store calls, the runs with at least one call of `session_search` or `session_read` (refused ones included; column `session call`), the runs in which text of a session entry reached the model (`session text`), the native calls on the world's files, and the runs by evidence (`store only`, `native only`, `both`, `neither`). A run counts in `session text` when one of its store calls, not refused, answered with a JSON object that is one of these, where a hit, item or entry counts only when it is an object whose `text` holds more than whitespace (a list of members without text counts as no):

- a `session_search` answer with at least one hit, in `hits` or in the `hits` of one of its `groups`;
- a `session_read` answer with at least one entry in `items`;
- a `library_search` answer with at least one entry in `session_search.first` (the first matches of the session store for the same queries). Where the server does not give that field, it adds nothing to the count.

A session listing (`session_search` without `queries`) gives titles, not entries, and does not count. The count says that session text was in front of the model, not that the answer used it; that is judged by reading `--answers`. The comparison sets two directories side by side: store calls and refusals in total, by tool and per scenario and arm, the native calls on the world's files and the runs by evidence, and the sequences. Both count the run directories without a `run.jsonl` and the store calls without an answer in their transcript (a run cut off after the call), and mark a batch with either as incomplete; every other count is over the runs with a transcript. Whether an answer is right is judged by reading `--answers`.

## What a batch cannot show

- The file tools resolve `~` to your home, not the world's: `Read`, `Grep` or `Glob` given `~/papers` is denied by the fence, where on your machine it would succeed. Only a shell command's `~` leads to the world; the file tools reach it by its full path, which the model learns from a shell command or from the path it started in.
- The `agent-whisker` command cannot run in the sandbox when the checkout lies under your home, as the canary needs it to, so a run cannot reach the store through its command line; a model that tries gets an error, counted in `cliCalls`.
- The project is empty: there is no source code to read, so a model that would answer from the code on a real machine cannot here.
- The world's PDF is a stand-in whose text only the store has; reading the file shows nothing of it.
- Whether a native call found what the answer rests on is not counted, only that it showed the world's files; and a native call that showed them only in a form the markers miss (a few characters, or a paragraph cut before its 40th) is not counted.
- Earlier batches, run with `Bash`, `Grep` and `Glob` disallowed, are not comparable with these on how many store calls a task takes.
- A purpose scenario that starts in the world's home lets a native search reach every document and session file at once, where a real home holds far more; and the world's few hundred files make a grep cheap that would be slow on a machine.
- Runs made before 2026-11-29 worked in `<out>/<run id>/…`, a path that named the scenario, the arm, the model and the repeat, and held whatever words the output directory's name held ([Where the runs live](#where-the-runs-live)). For scenarios whose names hint at their point (`stale-file-in-project`, `old-memory` and `partial-find`, for three), their counts are not comparable with later ones.
- What lies beside a world's `home/` (the shim, `settings.json`, `mcp.json`) says what it is to a model that reads it. A model that lists the directory above its world finds the batch's other worlds (a `rule` arm's `CLAUDE.md` among them), and above that the system temporary directory, where the default output directory lies, its run directories named by run id.
- Claude Code's own auto memory names a directory under your real home (`memory_paths.auto` in the init event, `~/.claude/projects/<cwd>/memory/`), so a model may list it; the sandbox shows it empty (seen once in the first batch: `ls` printed `total 0`).

## Isolation

`claude -p` runs with project settings only (`--setting-sources project`), the world's shim as the only MCP server (`--strict-mcp-config`), the fence above, no session persistence, at most 40 turns and 15 minutes, and the prompt on standard input. Plugins that Claude Code loads whatever the setting sources still load, without their hooks (in the hooks and prompt arms the canary checks that no hook but the arm's own ran); the init event in `run.jsonl` lists them.

The shim sets these variables, each replacing whatever the calling environment holds, and only then runs this checkout's CLI:

| Variable | Set to | Keeps the CLI from |
| --- | --- | --- |
| `HOME` | `home/` | resolving `~` (folders, default paths) in your home directory |
| `AGENT_WHISKER_HOME` | `store/` | opening `~/.agent-whisker` or any other data directory |
| `CLAUDE_CONFIG_DIR` | `home/.claude` | reading `~/.claude/projects` |
| `CODEX_HOME` | `home/.codex` | reading `~/.codex/sessions` |
| `PI_CODING_AGENT_DIR` | `home/.pi/agent` | reading `~/.pi/agent/sessions` |
| `AGENT_WHISKER_KEYSTORE` | `file:` and the world's `keys/`, empty | looking up a signing key in the system Keychain |
| `AGENT_WHISKER_RERANK` | `off` | sending text to a reranking endpoint |

It also unsets `AGENT_WHISKER_LIBRARY_DESCRIPTION` and `AGENT_WHISKER_RERANK_URL`, `_MODEL` and `_KEY`. The builder reads no store and no session directory of the machine. `tests/evals/flow.test.ts` sets each variable above to a decoy, runs the shim as a child process, and checks that it reads only the built world. Commands other than `mcp` that go through the shim are logged to the world's `calls.log`, one line each (exit code, bytes printed, arguments, and for a `hook` command the `hook_event_name` of its input, which the shim reads whole before passing it on); a run through the MCP tools leaves it empty.
