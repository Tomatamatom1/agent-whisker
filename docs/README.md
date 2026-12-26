# Documentation

For Rust, see [native design and checks](native.md). The following guide covers the Node edition.

[Project README](../README.md) · [AGENTS.md](../AGENTS.md) · English · [简体中文](README.zh-CN.md)

This page is a map: find the task, open the guide, run the command. Commands use the launcher name; from a checkout
without the launcher, run `node packages/cli/src/main.ts` in its place.

The README, the package guides, this map, the architecture page, the roadmap and the content and flow evaluation
pages are written in English, each with a Chinese version beside it (`*.zh-CN.md`) that changes with it.

## By task

| I want to … | Guide | Command |
| --- | --- | --- |
| Install from source and connect the agents on your Mac | [README](../README.md), [CLI](../packages/cli/README.md#installation-and-diagnostics) | `install --dry-run`, then `install --apply all`, then `agent-whisker doctor` |
| See what Codex, pi, Antigravity or dsh gets beyond the server, and what it does not | [CLI](../packages/cli/README.md#agent-programs) | `install --apply all`, then `agent-whisker doctor` |
| Add documents, or keep a folder out of the library | [CLI](../packages/cli/README.md#ingest) | `agent-whisker ingest <path>`; `agent-whisker exclude add <dir>`, which puts an empty file named `.agent-whisker-exclude` in the folder |
| Give a project its own documents | [CLI](../packages/cli/README.md#projects) | `agent-whisker project add`, `agent-whisker project path add <project-id>` |
| Search documents or sessions from a terminal | [CLI](../packages/cli/README.md) | `agent-whisker search <query>…`, `agent-whisker sessions search <query>…` |
| See tasks, the library, sessions and setup on one terminal screen | [CLI](../packages/cli/README.md#terminal-interface) | `agent-whisker tui` |
| Register the MCP server in a client by hand | [MCP](../packages/mcp/README.md#manual-registration) | `claude mcp add --scope user agent-whisker -- <launcher> mcp` |
| Make agents call the tools when they should | [CLI](../packages/cli/README.md#agent-programs), [MCP](../packages/mcp/README.md#the-rule-block) | `install --apply all`; `AGENT_WHISKER_LIBRARY_DESCRIPTION` |
| Keep a task's expectations and checks | [Claude Code plugin](../packages/claude-plugin/README.md) | `taskstate open`, `taskstate run --for <E> -- <command>` |
| Be woken when another session has new entries or stops changing | [CLI](../packages/cli/README.md#waiting-for-another-session) | `agent-whisker sessions wait <session>`, run in the background |
| Use the `/agent-whisker` command in pi | [pi extension](../packages/pi-extension/README.md) | `install --apply pi-package` |
| Find a passage in other words than the query's, in another language or a paraphrase | [CLI](../packages/cli/README.md#installation-and-diagnostics), [semantic search](../packages/core/README.md#semantic-search) | `AGENT_WHISKER_EMBED_URL`, `AGENT_WHISKER_EMBED_MODEL`; `agent-whisker index embed` |
| Rerank library search, or turn reranking off | [CLI](../packages/cli/README.md#external-tools), [reranking](../packages/core/README.md#reranking) | `AGENT_WHISKER_RERANK_URL`, `AGENT_WHISKER_RERANK_MODEL`; `AGENT_WHISKER_RERANK=off` |
| Use Magpie or Herdr | [CLI](../packages/cli/README.md#installation-and-diagnostics), [Herdr](../packages/herdr-plugin/README.md) | `install --apply mcp --via magpie`; `install --apply herdr-plugin,herdr-mod` |
| Repair a damaged derived file, or check the service | [CLI](../packages/cli/README.md#installation-and-diagnostics), [service](../packages/service/README.md) | `agent-whisker index repair`, `agent-whisker service status` |
| Add a kind of file | [core](../packages/core/README.md#adding-a-kind-of-file) | one row in `packages/core/src/extractors.ts`, with fixtures |
| Add an agent program's sessions | [core](../packages/core/README.md#adding-an-agent-program) | one row of `SESSION_SOURCES` in `packages/core/src/session-files.ts`, with made-up fixtures |
| Measure tool-call flow | [flow](../evals/flow/README.md) | `node evals/flow/run.ts` |
| Check a change before handing it off | [package.json](../package.json) | `run typecheck`, `run lint`, `node --test <files>`; CI runs `run check` |

`search` and `sessions search` take one query per positional argument: up to 8 queries, each at most 1024 UTF-8 bytes. Quote multiple words to make one query, e.g. `agent-whisker search "audit risk"`.

Read [Finding decisions and checking their sources](epistemic-retrieval.md) to define bilingual terms, follow changes and check whether a question has evidence.

## Guides and design

- Packages: [CLI](../packages/cli/README.md), [MCP](../packages/mcp/README.md), [core](../packages/core/README.md),
  [service](../packages/service/README.md), [pi extension](../packages/pi-extension/README.md),
  [Herdr](../packages/herdr-plugin/README.md), [Claude Code plugin](../packages/claude-plugin/README.md),
  [Antigravity plugin](../packages/antigravity-plugin/README.md), [dsh plugin](../packages/dsh-plugin/README.md).
- [Architecture](architecture.md): package topology, storage layout, shared code.
- [Roadmap](roadmap.md): what comes next (Now, Next, Horizon), what the project will not do, and the evidence for both.
- [Code map](code-map.md): the passages of the pi package the design draws on, checked with
  `node scripts/code-map.ts --check`; in English only.
- Evaluations: [content search](../evals/content/README.md), [tool-call flow](../evals/flow/README.md).
