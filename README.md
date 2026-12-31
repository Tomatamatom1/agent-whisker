<div align="center">

<picture>
  <source media="(prefers-reduced-motion: no-preference)" srcset=".github/assets/agent-whisker.webp">
  <img src=".github/assets/agent-whisker.png" width="100%" alt="agent-whisker">
</picture>

**Search coding sessions and docs locally. Go straight to the source.**

**[Quick start](#quick-start)** · [MCP](#connect-your-agent) · [CLI](docs/usage.md) · [How it works](docs/native.md)

[简体中文](README.zh-CN.md) [![CI](https://github.com/Tomatamatom1/agent-whisker/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Tomatamatom1/agent-whisker/actions/workflows/ci.yml) Rust · DuckDB

</div>

**“Did we agree to roll out the editor to everyone on Friday?”**

In the [sample conversation](examples/rollout/en/editor.jsonl), the user said yes, then changed the plan two messages later.

| Turn | Original text |
| --- | --- |
| [`#1`](examples/rollout/en/editor.jsonl#L2) | *Assistant* Should I enable it for everyone on Friday? |
| [`#2`](examples/rollout/en/editor.jsonl#L3) | *User* Yes, everyone. |
| [`#4`](examples/rollout/en/editor.jsonl#L5) | *User* **Correction, start with 5% on Friday.** We still see a flicker on mobile. |

`agent-whisker retrieve SHIP-42 --trace` links `#4` to `#2` as a possible correction. You can open the original session to check the wording, speaker and surrounding turns. Search in Chinese, English or a mix of both from the CLI or the read-only MCP server.

## Quick start

Build from `main` with Rust 1.91+, Cargo and a C++17 compiler. The first build compiles DuckDB. Already using 0.3? See [migration from Node](docs/usage.md#transfer-from-03).

```sh
git clone https://github.com/Tomatamatom1/agent-whisker.git
cd agent-whisker
cargo build --release --locked
sh examples/rollout/demo.sh
```

Look for `#4 user (possible revision of #2)`. The [demo](examples/rollout/demo.sh) reads only the bundled example and removes its temporary database on exit. No API key or model is required. [See the individual commands](docs/usage.md#reproduce-the-quick-start) · [Install on your PATH](docs/usage.md#choose-a-binary-and-a-collection)

## Search your own work

From the repository root, create a collection and try a search against the guides you just cloned.

```sh
aw="$PWD/target/release/agent-whisker"
"$aw" init
"$aw" ingest ./docs
"$aw" retrieve "Decision gateway"
```

Add sessions from a tool you use. Replace `codex` with `claude`, `pi` or `dsh` for Claude Code, pi or DeepSeek Harness. Repeat `sessions sync` to pick up changes on this machine.

```sh
"$aw" sessions sync --harness codex
"$aw" retrieve "deployment rollback" --trace
"$aw" sessions failures --context 2 --trace
```

The default collection is `~/.agent-whisker-duckdb`. To keep projects or private conversations separate, [choose a different collection](docs/usage.md#choose-a-binary-and-a-collection) before importing. Protect the index like the original logs.

## Connect your agent

Add this entry to your client's stdio MCP settings. Replace `command` with the absolute path printed by `echo "$aw"`. The client and CLI should use the same collection. [Codex TOML and pi setup →](docs/usage.md#mcp)

```json
{
  "mcpServers": {
    "agent-whisker": {
      "command": "/absolute/path/to/agent-whisker",
      "args": ["mcp"],
      "env": { "AGENT_WHISKER_MCP_PROFILE": "evidence" }
    }
  }
}
```

After reconnecting, try this prompt.

> Use Whisker to find our last discussion about a deployment rollback. Quote the decision and any later correction. Include the session ID and message positions.

| What you want to find | Start with | Read more |
| --- | --- | --- |
| A decision buried in a long thread | `retrieve` with `trace: true` | [Answers and corrections](docs/usage.md#optional-session-evidence) |
| The source of a quote | `session_read` or `library_read` | [Locations and filters](docs/usage.md#search-and-read) |
| A file edit followed by a retry | `session_files` and `session_failures` | [Calls, failures and SQL](docs/usage.md#file-history-failures-and-analysis) |
| The original session logs | `sessions archive` and `sessions restore` in the CLI | [Backups and recovery](docs/usage.md#back-up-and-restore-original-sessions) |

**Retrieval stays offline with this configuration.** The optional [Decision gateway](docs/native.md#decision-gateway) can review a short search topic and up to six assistant questions. These may contain private information. In that profile, pass `decision: false` to keep a query local. Session archives contain unredacted, unencrypted originals.

## Project

[Upgrades](docs/usage.md#incremental-updates) · [Benchmarks](docs/native.md#measurements) · [Development](AGENTS.md) · [Security](SECURITY.md) · [License](LICENSE)
