# Architecture

For Rust, see [native design and checks](native.md). The following guide covers the Node edition.

[Documentation index](README.md) · English · [简体中文](architecture.zh-CN.md)

This page describes the current workspace. Each package's guide, linked below, describes its behavior in detail.

## Package boundaries

Each workspace package is named `@agent-whisker/<directory>`.

| Package | Owns |
| --- | --- |
| [`core`](../packages/core/README.md) | Store identity, journal, blobs, reducers, scopes, ingestion, catalog, document and session search, derived index rebuilds, optional document vectors and passage reranking, and page-level field extraction. |
| [`cli`](../packages/cli/README.md) | The `agent-whisker` executable, keystore selection, diagnostics, installation, and the terminal interface in `src/tui/`, which reads through the CLI's own commands with `--json` and through `taskstate`, and holds no lock while idle. |
| [`mcp`](../packages/mcp/README.md) | Stdio protocol, client roots, and seven read-only retrieval tools (plus `library_extract` when configured). |
| [`service`](../packages/service/README.md) | Background indexing, process coordination, and LaunchAgent management. |
| [`pi-extension`](../packages/pi-extension/README.md) | The pi package: at session start what agent-whisker holds, when to call it and the start line, as a system-prompt section; the task's view; the writer named in a `taskstate` call; the task-state skill; the tool `agent_whisker_wait`; `/agent-whisker`; the nudges. It starts the CLI and `taskstate` for each and imports only Node's own modules, so a Git or npm install of it resolves nothing. |
| [`herdr-plugin`](../packages/herdr-plugin/README.md) | The TUI plugin manifest and the separate Herdr app mod. Both call the CLI. |
| [`claude-plugin`](../packages/claude-plugin/README.md) | The Claude Code plugin `agent-whisker`: the `taskstate` command, its four task-state hooks, three that run `agent-whisker nudge` and three that run `agent-whisker hook claude`, the task-state skill, the review agent and the recall agent ([task state](../packages/claude-plugin/README.md#state), [pointer lines](../packages/claude-plugin/README.md#parts)). One dependency-free JavaScript file that does not open the store; the hooks that need it call the CLI. The same folder is the Codex plugin, read through a manifest of its own (`.codex-plugin/plugin.json`) that names Codex's hooks (`hooks/codex.json`): `agent-whisker hook codex`, `taskstate hook …` and `agent-whisker nudge`. |
| [`antigravity-plugin`](../packages/antigravity-plugin/README.md) | The Antigravity plugin `agent-whisker`, which agy installs with `agy plugin install`: an always-on rule with four lines of the rule block, hooks that run `agent-whisker hook antigravity`, `taskstate hook … antigravity` and `agent-whisker nudge`, and copies of the Claude Code plugin's task-state skill and review agent. Files only, no code; its hooks call the CLI and `taskstate`. |
| [`dsh-plugin`](../packages/dsh-plugin/README.md) | The DeepSeek Harness (dsh) plugin, one JavaScript file that dsh loads from a row of its home patch layer and runs in its own process: the start line (`agent-whisker hook dsh`) and the task's view (`taskstate hook … dsh`) as runtime contexts of the root session, which a subagent shares; the variables that name a `taskstate` writer; the refusal of a shell command that sets them; the nudges; a load record for `doctor`. It imports only Node's own modules and starts the CLI and `taskstate`. |

### Package topology

Who starts what, and which package depends on which. Each coding agent loads its host package (Codex also loads `claude-plugin` through its Codex manifest). None of the five host packages depends on a workspace package; each invokes `agent-whisker` (and, where applicable, standalone `taskstate`) as a subprocess.

![Package topology](images/package-topology.svg)

Runtime code uses the public package entry points; do not import another package's internals. Each TypeScript package exports its public API from `src/index.ts`. The CLI, MCP server and service share `Host` and `systemHost()` from core for environment access. Core's only runtime dependency is `jieba-wasm`. Run source directly through Node's type stripping; use erasable syntax and include `.ts` on relative imports.

## Storage and retrieval

Runtime data is outside the repository. `AGENT_WHISKER_HOME` selects an absolute data path; the default is `~/.agent-whisker`. Only core opens `store.lock` and the files under `truth/` and `derived/`. Everything under `derived/` can be deleted and rebuilt from `truth/`; the vectors need the embedding endpoint that made them. The reranker's key is not in the store: it is in the macOS Keychain, or in the directory `AGENT_WHISKER_KEYSTORE` names.

| Path | Kind | Holds | Written by |
| --- | --- | --- | --- |
| `store.lock` | Coordination | A SQLite file whose identity marks the directory as a store; its lock is the maintenance barrier. | `init` creates it. Every open holds its lock shared; maintenance (`index repair`, `index reclassify-kinds`, `index gc`) holds it exclusively. |
| `maintenance/` | Coordination | The request files of maintenance waiting for the exclusive lock. | Core's barrier. |
| `truth/journal.db` | Authoritative | The append-only journal: the events of the `library`, `registry` and `trace` streams in the order they were appended, numbered by `seq`, and the device id. | `init` creates it. Then core's append function only, for the CLI commands that change the library or the projects (`ingest`, `document`, `project`, `index reclassify-kinds`). |
| `truth/blobs/` | Authoritative | Immutable files named by their SHA-256: each version's extracted text and outline (not the source file's bytes). | `ingest` writes them; `index gc`, under the exclusive lock, deletes those no event references. |
| `truth/sessions.db` | Authoritative | Retained sessions of each agent program, entries and kept tool-result excerpts included, still readable after the program deletes its own files. | `sessions sync` and the service's rounds; `sessions forget`; a session read, from the CLI or the MCP server, refreshes the one session it reads. Its own SQLite transactions, not journal events. |
| `derived/state.db` | Rebuildable | Journal projections for projects, paths, documents, versions, locations, recorded evidence, aliases, revision links and extraction checkpoints. | Core's projection, at open and before reads, in whichever process opened the store. |
| `derived/index.db` | Rebuildable | FTS5 over chunks and titles, plus evidence across document versions, aliases and noise flags. | `agent-whisker index`, the service's rounds, and a library search that finds it behind. |
| `derived/sessions.db` | Rebuildable | FTS5 over retained entries, plus local evidence, aliases and noise flags. | `sessions sync` and the service's rounds; a session read updates the rows of its session, `sessions forget` removes them. |
| `derived/vectors.db` | Rebuildable, with an embedding endpoint | The semantic stage's vectors: one row per document, its chunks as signed bytes, kept only while the row still matches the index's (146 MB for 8,944 documents). Present only once a store has embedded. | `agent-whisker index embed`, and `index repair` when the stage is configured, which keeps a healthy file and makes again only what it lacks; `index repair --vectors` drops it to make every vector again. A search reads it and never creates it. |
| `run/` | Process state | `nudge`, `stop`, `service.lock`, `service.json` and `service.log` ([service files](../packages/service/README.md)). | `nudge`: `agent-whisker nudge`, which the plugins' hooks and the pi extension run. `stop`: `service uninstall` and a restart on Windows. The others: the service; `service.log` is opened by launchd on macOS and by the detached start (`service ensure`) on Windows. |
| `~/.local/state/agent-whisker-task/state.jsonl` (`$AGENT_WHISKER_TASK_HOME` when it is an absolute path), **outside the store** | Authoritative, for the task state | The Claude Code plugin's append-only task record: goals, expectations, runs with their exit status, claims, conclusions. Run logs and session files lie beside it. | `taskstate` only. It never opens the store and never touches `truth/` ([plugin guide](../packages/claude-plugin/README.md#state)). |

A document's id is fixed when the document is created; ingest never changes it. Where its file is, is recorded as locations: a project document has one location for all checkouts, its path relative to the project root; a user document has one location per device, `~/…` under the home directory or the absolute path elsewhere, so each machine records its own. To pick the document for a file, ingest takes, in order: the document named by `--doc`; the document that already has this location, or one whose location differs only in case or Unicode normalisation and resolves to the same file; a document with the same source bytes whose old location is gone, which is a moved file; otherwise a new document.

The background service compacts `derived/index.db` and `derived/sessions.db` with `VACUUM` through `node:sqlite` when enough of a file is free; nothing else is compacted. The [service guide](../packages/service/README.md) gives the conditions.

The CLI manages writes. MCP exposes no library or history management tools, though retrieval can perform internal index catch-up. Library search uses SQLite FTS5 and rank fusion, with one more list of the chunks nearest the query in meaning when an embedding endpoint is configured and the documents are embedded; on a library of 8,944 documents the median search in a long-lived process went from 31 ms to 99 ms. An optional configured reranking endpoint can receive the question and candidate excerpts. The [MCP guide](../packages/mcp/README.md#tools) describes the result shapes of each tool.

### Independent search controls

The old result count also selected a deeper search and could increase how much text went to a reranker. The [design matrix](https://web.mit.edu/people/hlipson/papers/icad.pdf#page=4) below assigns one parameter (DP) to each functional requirement (FR). A check marks the budget that can change when one parameter varies. Actual hits still depend on the corpus, filters and ranking.

| FR | `limit` | `deep` | `rerank_pool` | `max_excerpt_bytes` |
| --- | --- | --- | --- | --- |
| Number returned, up to 50 | ✓ | | | |
| Candidates per lexical or vector list, 50 or 200 | | ✓ | | |
| Candidates sent for scoring when enabled, default 20 | | | ✓ | |
| Bytes of preview shown per hit | | | | ✓ |

Core owns the bounds in `search-budget.ts`. CLI and MCP validate before embedding. Reranker batching is private to its transport. The excerpt cap controls display only. To keep passages local, disable reranking.

For the [information axiom](https://web.mit.edu/pccs/pub/2003/tlee-complexity.pdf#page=48), `node scripts/eval-design.ts` estimates `I = −log₂ P(success)` by counting questions with annotated evidence in the top eight. The 61 fixture questions gave 57 hits at both depths, 0.0978 bits each, with unchanged first-hit ranks. The tie favours 50 for less work. This measures one requirement on one collection. Recheck with representative data before changing the default.

For a decision question, core reads the scoped topic index before the candidate cutoff. An explicit edge names its predecessor. Inferred links require a matching settled decision and an explicit change or review. The [evidence guide](epistemic-retrieval.md) explains how the answer is checked after retrieval. Session-derived text stays out of the journal so that forgetting a session can remove its evidence as well.

## Platform boundaries

The integrated installer supports macOS and Windows, and the managed background service is a LaunchAgent on macOS. On Windows nothing is registered with the system: `service ensure`, which `nudge` and the MCP server's start run, starts the service when it is not running, `service install` starts it now and `service uninstall` stops it with a stop file ([CLI guide](../packages/cli/README.md#windows)). On other platforms, `service run` and `service status` are not themselves platform-gated, but there is no systemd or other service manager integration. On them, `launchAgentState` does not run launchd commands, `doctor` warns, `service install` and `uninstall` report `NotAvailable`, and `service ensure` reports the same condition with exit status 0. Service install on Linux is part of the standard install on the [roadmap](roadmap.md#next).

Installer and doctor shell probes prefer a nonempty `AGENT_WHISKER_SHELL`. Otherwise they use `SHELL` if its basename is zsh, bash, or sh, or fall back to `/bin/zsh` on macOS and `/bin/sh` elsewhere. The shell must support `-lc` for login probes and `-c` for non-login probes.

## Shared primitives

Reuse these helpers without changing the caller's accepted input, errors, or ordering policies.

| Location | Contract |
| --- | --- |
| `packages/core/src/db.ts` | `rollbackQuietly`, `withReadSnapshot`, `withImmediateTransaction`, `derivedDbError`, and `statementCache`. `statementCache` memoizes compiled statements by SQL text for one unit of work (a projection round, a session sync) and is not keyed per connection, because a statement holds its connection alive. Clean up only transactions the caller actually opened. Rollback failures do not replace the original error; callers retain their normal commit/rollback policy. |
| `packages/core/src/validation.ts` | `isPlainObject` rejects null, arrays, and non-objects but does not check the prototype. `checkKnownFields` checks own enumerable string keys; it does not replace the append path's strict checks. The caller supplies defaults to `checkLimit`, and a maximum only where one applies (library search passes 50; session search passes none). |
| `packages/core/src/ranking.ts` | `rrfScore` and `RRF_K`. Candidate identity, grouping, and tie-breaking belong to the caller. `search.ts` retains the `RRF_K` export used by evaluation. |
| Core public entry point | `isErrno`, `sqliteErrcode`, and `SQLITE_BUSY`. SQLite classification checks for an Error with a numeric code and uses its low eight bits. Other packages should not duplicate it. `fsyncDir` syncs a directory's entries and does nothing on Windows, which cannot open a directory to sync it. `writeFileAtomic` writes a whole file outside the store (the launcher, install's files, the file key store, the service's `run/` files) through a synced temporary file beside it, put in place by a rename (retried on Windows while a reader holds the file) or, for a file that must not exist yet, a link, then syncs the directory; `atomicTempTarget` tells the temporary file an interrupted write left from a person's file. `isoTime` prints a time in milliseconds as ISO 8601 UTC (the epoch for a value `Date` cannot hold) and `oneLine` puts a message on one line; the CLI, the MCP server and the service print with them. `onDiskPath` resolves a path as core records a document's location (a missing one through its nearest existing ancestor); the CLI and the MCP server give grep's place through it. |
| `packages/cli/src/command.ts` | `describeError` recognizes `ServiceError` and reuses `errorText` without changing command exit policies. `counted` and `listOf` word a count and a list in every command's lines. `errnoText` names why a file could not be read by the error's code, and `harnessOption` reads every sessions command's `--harness`. |

Do not expose private transaction helpers to unrelated callers.

## Storage compatibility

Version gates and rebuild rules for authoritative and derived databases live under [storage compatibility](../packages/core/README.md#storage-compatibility). Reclassifying document kinds appends ordinary `doc.put` events rather than rewriting history.

## Workspace verification

`tests/<package>/` holds package tests; `tests/fixtures/` holds synthetic fixtures. `tests/workspace.test.ts` enforces the allowed root entries, package dependencies, and source conventions. `scripts/` holds maintenance and verification tools.

See the [evaluation suites](README.md#guides-and-design) for search benchmarks. Evaluation tools must abort on tool failures, malformed JSON, or invalid result shapes; only valid empty hits count as misses.
