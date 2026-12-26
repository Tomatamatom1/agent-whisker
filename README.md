# agent-whisker

English · [简体中文](README.zh-CN.md)

Search your documents and coding sessions from the terminal or an MCP client. The native edition targets **English retrieval**. One Rust binary embeds DuckDB and runs offline. Search results carry locators so you can read the source behind each match.

## Quick start

Build with Rust 1.91 or newer, Cargo and a C++17 compiler. The first build compiles DuckDB. Run these commands from the checkout for a demo with synthetic sessions.

```sh
cargo build --release --locked
aw="$PWD/target/release/agent-whisker"
export AGENT_WHISKER_HOME="$(mktemp -d)"
"$aw" init
"$aw" ingest evals/library/corpus
"$aw" search "shell probes"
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

- Use a single quoted shell argument for a question. Separate arguments are alternative queries. Double quotes inside a query require adjacent words. English stemming and identifier splitting connect `parseHTTPResponse` with `parse_http_response`.
- `ingest` reads UTF-8 text and Markdown. PDF text needs `pdftotext`. Read a physical page with `read --page 2`. Office, EPUB and HTML conversion uses a local `pandoc` supporting the input format. Add `--ocr` for English image OCR with `tesseract`. Scanned PDFs need a text layer.
- `project add` registers a root. Use `ingest --scope project` for private project documents. User documents are shared across working directories. Folder exclusions affect future imports. Existing `.agent-whisker-exclude` markers are respected.
- `sessions sync` collects Claude Code, Codex, pi and DeepSeek Harness logs. Use `AGENT_WHISKER_AGENTS` to restrict collection and visibility. Antigravity history can come from the offline transfer or exported JSONL. Search defaults to main-session dialogue. Pass `--role all --subagents` for tools and children.
- `service run` keeps collecting in the foreground. `nudge` requests an early pass. `service stop` ends it. The CLI can also run without the service. `doctor` checks references and `index repair` rebuilds the search index from retained text.

## MCP

Register the absolute path to the binary with the argument `mcp` in a stdio client. Point every process at the same collection. The server opens it read-only, sees newly published snapshots between requests and exposes no SQL execution tool.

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

Treat results as historical data. A full keyword match gives `confident: true`. Check the cited passage before relying on it. Tool failures count only when the source recorded one. Session text is clipped and known token shapes are masked. Other private information may remain. The collection and transfer files need the same protection as your logs.

## One call from pi

The native `retrieve` tool searches both collections on one read-only snapshot. Start with a single English question. It returns exact quotes, their locations, and adjacent dialogue when available. The same request works from the CLI.

```sh
"$aw" retrieve "bicycle chain" --json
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

The old launcher continues to use its own format. Run the exporter from a source checkout with the old Node dependencies available. Use a private temporary folder. The destination must be an empty initialized native collection. The export is plaintext and cannot restore the original store.

```sh
transfer="$(mktemp -d)"
node packages/core/export-native.ts "$HOME/.agent-whisker" "$transfer/records.jsonl"
"$aw" --home "$HOME/.agent-whisker-duckdb" init
"$aw" --home "$HOME/.agent-whisker-duckdb" import "$transfer/records.jsonl"
"$aw" --home "$HOME/.agent-whisker-duckdb" doctor
```

If the exporter reports a stale projection, run `node packages/cli/src/main.ts status` against the old store first. The transfer includes visible current open and personal documents, a local root for each mapped project, retained entries for enabled programs and forgotten-session markers. It skips sensitive and deleted documents, old document versions, unmapped projects, model indexes, task records and installer configuration. Keep the original store. Remove the private transfer file once finished.

## Development

[Native design and checks](docs/native.md) · [Contributor guide](AGENTS.md) · [Older package guides](docs/README.md)

```sh
cargo test --workspace --locked
cargo clippy --workspace --all-targets --locked -- -D warnings
python3 -I -B scripts/bench-native.py
```

The current release is `0.3.0` on npm. The Node edition in `packages/` retains the installer, TUI, CJK search and optional model integrations. The Rust edition runs independently. Task tracking is off by default. Only set `AGENT_WHISKER_TASK_STATE=on` to opt into the legacy host hooks. No task ledger is required.

## License

[MIT](LICENSE)
