# agent-whisker

> Archived Node 0.3 workspace. See the repository root for the current version and migration commands.

English · [简体中文](README.zh-CN.md)

`agent-whisker` is a local store for coding agents that sits outside any one agent program. It keeps three things: one verbatim record of every agent program's sessions, your own documents as evidence, and a record of the work that a reviewer on another model can audit. None of the three belongs inside a single agent program. Every program on the machine reads the same record and the same documents, and the check on a program's work should not run inside that program.

The same rules hold for all three:

- Agents get seven read-only MCP tools over stdio, plus `library_extract` when an extraction endpoint is configured. No MCP tool imports, changes or deletes anything.
- A record comes back as history, never as an instruction to follow.
- The store stays on your machine. agent-whisker sends a request only to a rerank, extraction or embedding endpoint that you configure.
- Every index can be rebuilt. `truth/` under `~/.agent-whisker` holds the append-only journal, versioned document text and retained sessions. The SQLite FTS5 indexes in `derived/` use Node's built-in `node:sqlite` and `jieba-wasm` for CJK word segmentation, and `agent-whisker index repair` rebuilds them from `truth/`. The document vectors in `derived/vectors.db` exist only when you configure an embedding endpoint, and `index repair` makes them again through it.

## What it does

### One record across agent programs

`agent-whisker sessions sync` collects the sessions of Claude Code, Codex, pi, Antigravity and DeepSeek Harness into one store, and the background service keeps it current. An agent in one program finds what an agent in another decided with `session_search`, reads the turns around a hit with `session_read`, and finds exact text with `session_grep`. Each entry stays readable after its program deletes its own log, and known secret-token patterns are redacted when the entry is kept.

Two pointer lines tell an agent when to look. At session start, one line says that earlier sessions were recorded in the agent's directory and names the call that lists them. In Claude Code, a prompt that a person typed gets one more line when an earlier session covers the same topic, and that line names the search. Task notifications, worker briefs and other turns that no person typed get no line. Neither line quotes a record.

### Your documents as evidence

`agent-whisker ingest <path>` imports Markdown, plain text, PDF and DOCX files. This checkout also reads Excel workbooks, CSV, TSV and individual images. Add `--ocr` for images in directories and scanned pages in PDFs. `library_search` returns passages, and `library_read` opens the matched section or physical PDF page. `library_grep` finds literal text, PDFs included, and `library_catalog` lists titles without searching their text. Each hit is pinned to the version that was searched. Re-ingesting an edited file, or passing `--doc <id>`, writes a new version, and `read --version <hash>` still opens the version that the search returned.

### Work you can audit

`taskstate` keeps three records apart: what the user asked for (`expect`), the commands that really ran and what they returned (`run`), and what the agent says it did (`claim`). A claim is never evidence. After the change merges, the agent starts the `review` subagent on another model than the one that did the work. The review reads the record and the diff and gives a conclusion for each expectation. [Task verification](#task-verification) shows one round.

## What it does not do

These are out of scope on purpose. The [roadmap](docs/roadmap.md#not-doing) gives the full list and the evidence behind it.

- Memory built from extracted facts, knowledge graphs or reflections, and embedding-first search. Records stay verbatim, and words stay the first way to them: an embedding endpoint that you configure adds one more list of passages beside the word lists, and is off until you do.
- Context compaction, tool-output compression, skill caching, and proxies between an agent program and its model. These belong inside the agent program.
- Record content pushed into an agent's context unasked, and MCP tools that write.
- Guardrails, permission enforcement, sandboxes and call budgets. These need a layer that sees every call.
- Moving or resuming a session from one agent program in another.

## Quick start

On Linux, follow the [manual setup](packages/cli/README.md#linux) instead of running the installer commands below.

From a source checkout (Node runs TypeScript directly; keep the checkout in place because the installed launcher points to it):

```sh
git clone https://github.com/Tomatamatom1/agent-whisker.git
cd agent-whisker
pnpm install
node packages/cli/src/main.ts install --dry-run
node packages/cli/src/main.ts install --apply all
```

From npm (or from a [locally packed tarball](packages/cli/README.md#the-npm-package) with `npm install -g <tarball>`):

```sh
npm install -g agent-whisker
agent-whisker install --dry-run
agent-whisker install --apply all
agent-whisker doctor
```

The current release is `0.3.0`, published to npm as `agent-whisker`. Runtime requires Node `>=24.22.1 <25` or `>=26.13.0 <27` (with `~/.local/bin` on `PATH` on macOS). The npm package bundles `jieba-wasm` and `yaml`, so it installs offline. Markdown and plain text import directly. PDF text import requires Poppler's `pdftotext` (`qpdf` adds PDF bookmarks and page slicing), and DOCX import requires Pandoc `>=2.15`.

In this checkout, spreadsheets use Python `>=3.8` with its standard library. Images use Apple Vision on macOS. Other systems, PDF scans and explicit language selections use `tesseract` with installed language data. PDF pages also need Poppler’s `pdftoppm`. After adding language data, repeat the import with `--refresh`.

CI runs checks on macOS, Ubuntu, and Windows. `agent-whisker install` configures launchers, background sync, and agent programs on macOS and Windows. On Linux, the CLI, stdio MCP server, and foreground `service run` work directly. See [Windows setup](packages/cli/README.md#windows).

## How it works

[![A coding agent queries the read-only MCP server over stdio and runs hooks against agent-whisker and standalone taskstate. agent-whisker appends to truth/ and maintains FTS5 indexes in derived/, while taskstate writes its own ledger outside the store.](docs/images/how-it-works.svg)](docs/architecture.md)

Runtime data flow across a coding agent, `~/.agent-whisker`, optional read-time HTTP endpoints, and standalone `taskstate`. The [architecture guide](docs/architecture.md) gives the storage layout and states where each mechanism stops.

## Supported agents

`agent-whisker install --apply all` sets up every installed program listed in `AGENT_WHISKER_AGENTS`, registering the MCP server, session collection, context pointers, and `taskstate` integration (any other MCP client can run `agent-whisker mcp` over stdio):

| Program | Install steps | Hooks, skills, and subagents |
| --- | --- | --- |
| Claude Code | `mcp-claude`, `claude-plugin` | `SessionStart` and `UserPromptSubmit` pointers, `taskstate` hooks/skill, `review` and `recall` subagents ([guide](packages/claude-plugin/README.md)) |
| Codex | `mcp-codex`, `codex-plugin` | `SessionStart` and `UserPromptSubmit` pointers and `taskstate` hooks once trusted via `/hooks` ([guide](packages/claude-plugin/README.md)) |
| `pi` | `mcp-pi`, `pi-package` | System-prompt guidance and start pointer, `/agent-whisker`, `agent_whisker_wait`, `taskstate` hooks/skill ([guide](packages/pi-extension/README.md)) |
| Antigravity | `mcp-antigravity`, `antigravity-plugin` | Always-on rule, `SessionStart` and `PreInvocation` hooks, `taskstate` skill, `review` subagent ([guide](packages/antigravity-plugin/README.md)) |
| DeepSeek Harness | `mcp-dsh`, `dsh-plugin`, `dsh-skill` | Root-session start pointer and `taskstate` context/skill ([guide](packages/dsh-plugin/README.md)) |

Optional host integrations route MCP entries through Magpie (`install --apply mcp --via magpie`) and connect Herdr (`install --apply herdr-plugin,herdr-mod`; see [Herdr guide](packages/herdr-plugin/README.md)).

## Task verification

`taskstate` is an append-only task ledger under `~/.local/state/agent-whisker-task`. The host hooks inject the attached task's view into main sessions and subagents. The ledger keeps four record types separate: user outcomes (`expect`), observed command runs (`run`, capturing exit code, git commit, dirty-tree status, and optional `--target` file hashes), agent handoffs (`claim`), and post-merge audit verdicts (`conclude` and `gap`).

```sh
taskstate open "Fix upload retry cap"                  # opens T1 and attaches this session
taskstate expect "Cap upload retries at 3" --core      # records E1 before implementation
taskstate run --for E1 --expect-fail -- pnpm test      # records failing baseline check (red)
# ... implement the fix ...
taskstate run --for E1 -- pnpm test                    # records passing check on clean commit (green)
taskstate claim "Retry cap enforced; see run log" --for E1
taskstate facts                                        # summarizes runs and verification status
```

Use `taskstate hold` to carry an active task across directories or `taskstate park` to set an umbrella task aside. After changes merge, invoke the `review` subagent (preferably on a different model than the implementer) to inspect recorded logs and diffs before running `taskstate close <T>`. See [Task state and review](packages/claude-plugin/README.md).

## Examples

Import documents, search passages, and trace decisions across agent sessions:

```sh
agent-whisker ingest ./runbooks
agent-whisker search "upload retry budget"
agent-whisker grep -F "UPLOAD_RETRY_LIMIT"
agent-whisker sessions sync
agent-whisker sessions search "upload retry budget" --project --group session
```

Browse tasks, the library, sessions, agent setup and `doctor` in one terminal screen (an interactive terminal is required; every write asks first and shows the exact command it runs, see [Terminal interface](packages/cli/README.md#terminal-interface)):

```sh
agent-whisker tui
agent-whisker tui upload retry
agent-whisker tui --page sessions
```

Query the read-only MCP server (`tools/call` payloads):

```json
{"name":"library_search","arguments":{"query":"upload retry budget"}}
```

```json
{"name":"session_search","arguments":{"query":"upload retry budget","project":true}}
```

Search can also call optional endpoints. With `AGENT_WHISKER_RERANK_URL` and `AGENT_WHISKER_RERANK_MODEL` set, search scores the `open`-tier library candidates with a rerank server (a URL ending in `/rerank`) or a Chat Completions endpoint (a URL ending in `/chat/completions`); see [reranking](packages/core/README.md#reranking). A `confident: false` result calls for verification. If no scored passage qualifies, `hits` is `[]` and weak locations can appear in `more`. With `AGENT_WHISKER_EXTRACT_URL` set, `agent-whisker extract` and MCP `library_extract` return typed fields from 1–4 selected PDF pages or images. A remote extraction endpoint receives only `open` documents, and a loopback one may also receive `personal` documents. With `AGENT_WHISKER_EMBED_URL` and `AGENT_WHISKER_EMBED_MODEL` set, an embedding endpoint embeds your documents once (`agent-whisker index embed`) and ordinary queries, and search adds the nearest passages as one more list, which finds a passage in other words than the query's ([semantic search](packages/core/README.md#semantic-search)). A model that wants fixed text around what it embeds takes it from `AGENT_WHISKER_EMBED_QUERY_TEMPLATE` and `AGENT_WHISKER_EMBED_PASSAGE_TEMPLATE`, which the guide gives for EmbeddingGemma-2. The commands below use a local rerank server for filtering and `Clairic-Flash` for extraction:

```sh
export AGENT_WHISKER_RERANK_URL='http://127.0.0.1:8788/v1/rerank'
export AGENT_WHISKER_RERANK_MODEL='bge-reranker-v2-m3'
agent-whisker search "upload retry budget"

export AGENT_WHISKER_EXTRACT_URL='http://127.0.0.1:18093/v1/systemone'
agent-whisker extract "$DOC_ID" --pages 1,2 --fields '{"invoice_total":{"type":"number"}}' --source-only
```

Search works offline. Try `agent-whisker search '公理设计'` for literal mentions, English equivalents and active decisions. Ask `agent-whisker sessions search '为什么没采用按句切块？后来有没有重新考虑？' --project` for the original reason and review history. The [evidence guide](docs/epistemic-retrieval.md) explains source locators, limited confidence and optional model proposals.

## Boundaries

MCP is read-only (imports and maintenance run through the CLI or background sync service); importing a separate file with a newer value keeps both documents searchable as written; PDF import reads existing text layers up to 256 MiB per PDF (64 MiB for non-PDF sources and extracted text) without automatic OCR.

## Packages

Nine workspace packages live under `packages/`:

- **Runtime DAG (`cli` → `{mcp, service, core}`, `{mcp, service}` → `core`).** `core` owns storage, FTS5 indexing, `jieba-wasm` tokenization, reranking, optional document vectors, and page extraction; `mcp` serves the read-only stdio server; `service` runs background indexing and session sync; `cli` provides the `agent-whisker` command and installer.
- **Host plugins (`claude-plugin`, `pi-extension`, `antigravity-plugin`, `dsh-plugin`, `herdr-plugin`).** None depends on a workspace package; each invokes `agent-whisker` and standalone `taskstate` as subprocesses. See the [package topology](docs/architecture.md#package-topology).

## By role

- Connecting agent programs: [CLI guide](packages/cli/README.md), then [Agent programs](packages/cli/README.md#agent-programs)
- Importing folders and excluding paths: [Ingest](packages/cli/README.md#ingest), then [Core guide](packages/core/README.md)
- Registering an MCP client manually: [MCP guide](packages/mcp/README.md#manual-registration)
- Recording checks for post-merge review: [Task state and review](packages/claude-plugin/README.md)
- Operating and repairing the store: [Architecture](docs/architecture.md), then [Background service](packages/service/README.md)
- Contributing changes: [Documentation map](docs/README.md), [Roadmap](docs/roadmap.md), and [AGENTS.md](AGENTS.md)

## Releases

[`main`](https://github.com/Tomatamatom1/agent-whisker/commits/main/) is the development branch. `node scripts/package.ts pack <directory>` builds a self-contained npm tarball from tracked files, and `v*.*.*` release tags publish to npm through GitHub Actions. The first release, `0.1.0` (tag `v0.1.0`), is on npm as `agent-whisker`.

## License

`agent-whisker` is licensed under the [MIT License](LICENSE). The npm package bundles `jieba-wasm` (MIT) and `yaml` (ISC) and retains their upstream license notices.
