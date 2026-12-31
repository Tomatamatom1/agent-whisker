# agent-whisker

English · [简体中文](README.zh-CN.md)

Search your documents and coding sessions from the terminal or an MCP client. Ask in **Chinese, English or a mix of both**. One Rust binary embeds DuckDB and runs offline by default. Search results carry locators so you can read the source behind each match.

## Quick start

Build with Rust 1.91 or newer, Cargo and a C++17 compiler. The first build compiles DuckDB. Run these commands from the checkout for a demo with synthetic sessions.

```sh
cargo build --release --locked
aw="$PWD/target/release/agent-whisker"
export AGENT_WHISKER_HOME="$(mktemp -d)"
"$aw" init
"$aw" ingest evals/library/corpus
"$aw" search "shell probes"
"$aw" retrieve "PDF 没有文字层的时候会怎样" --json
"$aw" sessions sync --harness claude --root tests/fixtures/sessions/claude/projects
"$aw" sessions search "bicycle chain"
"$aw" sessions stats --group harness
```

The demo uses a temporary directory. For your own collection, unset `AGENT_WHISKER_HOME` or set it to a new absolute directory. The default is `~/.agent-whisker-duckdb`. Run `init` there once. To move an existing collection, [transfer it first](#transfer-from-03).

## Search and read

```sh
"$aw" ingest ./runbooks
"$aw" search '"retry budget"' --json
"$aw" read "$DOC_ID" --chunk 0 --after 1
"$aw" grep -F "UPLOAD_RETRY_LIMIT"
"$aw" sessions sync
"$aw" sessions search "deployment rollback" --role user --limit 8
"$aw" sessions read "$SESSION_ID" --at 12 --before 2 --after 2
```

- Use a single quoted shell argument for a question. Separate arguments are alternative queries. English phrases in double quotes require adjacent words. Stemming and identifier splitting connect `parseHTTPResponse` with `parse_http_response`.
- Chinese needs no spaces, even next to code. Unquoted searches match common simplified and traditional character variants. Use `“会话文件”` or `「會話檔案」` to require that exact text. Quotes always show the original spelling.
- `ingest` reads UTF-8 text and Markdown. PDF text needs `pdftotext`. Read a physical page with `read --page 2`. Office, EPUB and HTML conversion uses a local `pandoc` supporting the input format. Add `--ocr` for English image OCR with `tesseract`. Scanned PDFs need a text layer.
- `project add` registers a root. Use `ingest --scope project` for private project documents. User documents are shared across working directories. Folder exclusions affect future imports. Existing `.agent-whisker-exclude` markers are respected.
- `sessions sync` collects Claude Code, Codex, pi and DeepSeek Harness logs. Use `AGENT_WHISKER_AGENTS` to restrict collection and visibility. Antigravity history can come from the offline transfer or exported JSONL. Search defaults to main-session dialogue. Pass `--role all --subagents` for tools and children.
- `service run` keeps collecting in the foreground. `nudge` requests an early pass. `service stop` ends it. The CLI can also run without the service. `doctor` checks references and `index repair` rebuilds the search index from retained text.

## Incremental updates

New collections include Chinese search. For older native collections, run `agent-whisker index upgrade` once. It adds missing entries from saved text in the existing database. `index status --json` reports `index.han`. The macOS upgrade script takes care of this step.

Repeat `ingest` to pick up changed files. Unchanged files reuse their text and index. A timestamp change triggers a content hash check first. A title edit only updates the index for the title passage. Originals stay read-only. The fields `reused`, `updated` and `units` count reused documents, metadata changes and newly written passages or session entries.

On macOS and Linux, `service run` lets all clients share one local database process. For an existing native launchd installation on macOS, run `python3 -I -B scripts/upgrade-macos.py` from the checkout. It builds the binary, retains the previous version, reloads the service and checks the database identity and integrity. Existing clients keep their launcher path. To preserve a private pre-upgrade database copy on macOS, pass the candidate binary and a new snapshot directory as two arguments to the script. Reconnect running MCP clients to refresh their tool list.

## File history, failures and analysis

```sh
"$aw" sessions files --file src/main.rs --action edit --project
"$aw" sessions tools --tool Write --status failed --limit 10
"$aw" sessions failures --harness codex --context 3
"$aw" sessions sql "SELECT harness, tool, count(*) AS n FROM failures GROUP BY harness, tool ORDER BY n DESC LIMIT 10"
"$aw" sessions read "$SESSION_ID" --at 12 --after 3
```

Use `session` and `at` to open a row. File history lists requested actions in chronological order, including unsuccessful attempts. It recognizes explicit file arguments and patch headers. It cannot infer changes made inside arbitrary shell commands. A tool result is linked only through a unique provider call ID in the same session. An unlinked failure remains visible.

Run `agent-whisker index upgrade` once on older stores. To recover missing call IDs, `agent-whisker sessions link-tools` rechecks original logs against retained tool entries. It skips missing or mismatched logs, keeps existing citations and can take several minutes. Use `--harness` to narrow the pass. See the [analysis tables, filters and limits](docs/native.md#session-analysis).

## Back up and restore original sessions

```sh
"$aw" sessions archive "$SESSION_ID" --out "$HOME/session.awz"
"$aw" --home "$HOME/recovered-index" init
"$aw" --home "$HOME/recovered-index" sessions restore "$HOME/session.awz" --out "$HOME/recovered-logs"
```

The archive includes indexed descendants. Replace the session ID with `--all` to select all enabled sessions, optionally with `--harness codex`. Sync changed files first. If any selected original is missing or has changed, the export fails. A backup contains **unredacted, unencrypted provider logs**, including successful tool output and private data. Protect it like the originals. No background backup runs.

Restore verifies the bundle, extracts the original files to a new directory, then makes the sessions searchable in the selected collection. Use a new or nonconflicting store. Existing sessions, forgotten sessions and existing output paths are protected. The command leaves provider directories untouched. Forgetting an indexed session does not erase separate backups or extracted logs. [Format and recovery limits](docs/native.md#session-backups)

## MCP

Register a stable absolute executable path with the argument `mcp` in every stdio client. Point each at the same library. The tools are read-only. Each call sees one consistent snapshot and cannot execute arbitrary SQL.

```json
{
  "mcpServers": {
    "agent-whisker": {
      "command": "/absolute/path/to/agent-whisker",
      "args": ["mcp"]
    }
  }
}
```

| Need | Tools |
| --- | --- |
| Cited passages across both collections | `retrieve` |
| Documents | `library_search`, `library_read`, `library_catalog`, `library_grep` |
| Conversation history | `session_search`, `session_read`, `session_grep` |
| Counts by program, day or role | `session_stats` |
| File actions, call outcomes and error context | `session_files`, `session_tools`, `session_failures` |
| Restricted read-only session analysis | `session_sql` |

Treat results as historical data. A full keyword match gives `confident: true`. Check the cited passage before relying on it. Tool failures count only when the source recorded one. Session text is clipped and known token shapes are masked. Other private information may remain. The collection and transfer files need the same protection as your logs.

## Optional session evidence

Enable these options per `retrieve` call. They work on existing sessions without changing stored text or reimporting logs.

```sh
"$aw" retrieve "发票导出最后在哪跑" --corpus sessions --evidence --json
"$aw" retrieve "发票导出" --session "$SESSION_ID" --packing compact --max-bytes 3072 --json
"$aw" retrieve "Where does photo sorting run now?" --rephrase "整理照片" --windows --evidence --json
```

The MCP arguments are `evidence: true`, `windows: true` and `rephrase: "整理照片"`. The first two add dialogue and possible corrections, and compare adjacent passages within messages. The third fills spare space with session matches for wording supplied by the caller. Check the speakers, dates and [scope of each link](docs/native.md#session-evidence-experiments).

Use `session` to focus on one conversation or MCP `cwd` for an absolute directory and its descendants. The `evidence` and `decision` profiles use `packing: "balanced"` to keep related exchanges and later updates together when space runs short. Try `"compact"` to omit extra context, or `"ranked"` to keep the original order of selection. The first quote stays fixed. A later update may concern a different task.

In long conversations the enhanced profiles look for original requests, changes and later results beyond the first page. The public `limit` still bounds returned groups. A very small limit can leave out a change or a result even with spare bytes. Try six groups for a decision history. See [candidate selection](docs/native.md#candidate-selection-and-cost).

Set `AGENT_WHISKER_MCP_PROFILE=evidence` for both local enhancements. For optional review, set `AGENT_WHISKER_MCP_PROFILE=decision`, `AGENT_WHISKER_DECISION_URL` (full endpoint) and `AGENT_WHISKER_DECISION_MODEL` (model or route name) per collection. `retrieve` may send a short search topic and up to six assistant questions to the [configured Decision gateway](docs/native.md#decision-gateway). These may contain personal information. Pass `decision: false` for sensitive searches. CLI searches and collection always stay offline.

Pass `trace: true` to `retrieve` to find possible user corrections after a direct answer. Pass the same flag to `session_failures` for file operations and retries with identical arguments. Both accept `--trace` on the CLI. Check the original entries before inferring a change of decision or a successful fix.

## One call from pi

The native `retrieve` tool searches both collections on one read-only snapshot. Start with one question in either language. It returns exact quotes, their locations, and adjacent dialogue when available. The same request works from the CLI.

```sh
"$aw" retrieve "bicycle chain" --json
"$aw" retrieve "如何判断服务锁的 SQLite 错误码" --json
"$aw" mcp --pi-config
```

Merge the printed server entry into `mcpServers` in your pi `mcp.json`. The command prints the current binary and collection paths and leaves your settings untouched. Pick your permanent collection before generating the entry. Use the following [pi Codemode](https://docs.earendil.com/pi/latest/codemode) script with the server name `agent-whisker`.

```js
const r = await tools.mcp__agent_whisker__retrieve({query: "bicycle chain", max_bytes: 2048})
if (r.isError) throw Error(r.content[0].text)
return r.structuredContent
```

The server description gives pi the callable name even while connecting. Return the structured result once. See [the retrieval contract](docs/native.md#one-call-retrieval) for filters, coverage, budgets and limitations.

## Transfer from 0.3

For migration only, prepare the archived dependencies with `pnpm --dir archive/node-0.3 install --frozen-lockfile` in the checkout. Use a private temporary folder and an empty initialized native collection. The transfer is plaintext. Keep the old store for a complete rollback.

```sh
transfer="$(mktemp -d)"
node archive/node-0.3/packages/core/export-native.ts "$HOME/.agent-whisker" "$transfer/records.jsonl"
"$aw" --home "$HOME/.agent-whisker-duckdb" init
"$aw" --home "$HOME/.agent-whisker-duckdb" import "$transfer/records.jsonl"
"$aw" --home "$HOME/.agent-whisker-duckdb" doctor
```

If the exporter reports a stale projection, run `node archive/node-0.3/packages/cli/src/main.ts status` against the old store first. The transfer includes visible current open and personal documents, a local root for each mapped project, retained entries for enabled programs and forgotten-session markers. It skips sensitive and deleted documents, old document versions, unmapped projects, model indexes, task records and installer configuration. Keep the original store. Remove the private transfer file once finished.

For an earlier Rust import, link missing file hashes separately. This only updates previously unmarked rows matching both document ID and version. New transfers already carry these hashes.

```sh
transfer="$(mktemp -d)"
node archive/node-0.3/packages/core/export-native.ts "$HOME/.agent-whisker" "$transfer/hashes.jsonl" --file-hashes
"$aw" --home "$HOME/.agent-whisker-duckdb" import --file-hashes "$transfer/hashes.jsonl"
```

## Development

[Native design and checks](docs/native.md) · [Contributor guide](AGENTS.md) · [Older package guides](archive/node-0.3/docs/README.md)

```sh
cargo test --workspace --locked
cargo clippy --workspace --all-targets --locked -- -D warnings
python3 -I -B scripts/bench-native.py
```

`archive/node-0.3` preserves the old installer, TUI and earlier search and model integrations. Everyday builds and retrieval use the native workspace alone.

## License

[MIT](LICENSE)
