# agent-whisker

The supported workspace is Rust with embedded DuckDB. See [design and checks](docs/native.md) and the [public commands](README.md).

- `crates/core` owns the collection, transactions, ingestion, Chinese and English ranking, visibility and read tools. `crates/cli` owns environment lookup, argument parsing, file conversion, the local service and MCP transport. Keep MCP read-only.
- Initialise an empty file once. Existing collections use transactions in place. Check the generation inside each read transaction before using cached data. Route writes to the collector when it is running.
- Choose checks for the changed behavior. Use isolated temporary homes and synthetic records. Keep personal exports, configuration and credentials out of Git and logs.
- Keep the English and Chinese guides aligned. The Node 0.3 workspace under `archive/node-0.3` is historical. Do not enable archived plugins, old startup hooks or the TUI in native installs.
- Only update a real installation when the user asks. Get explicit authorization for pushes, tags and publication. Use `Tomatamatom1 <Tomatamatom1@users.noreply.github.com>` as commit author and credit participating agents with a `Co-Authored-By` trailer.

```sh
cargo build --release --locked
cargo test --workspace --locked
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo fmt --all --check
python3 -I -B scripts/bench-native.py
```
