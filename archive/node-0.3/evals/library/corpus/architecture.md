# Architecture

[Documentation index](README.md) · [Current status](STATUS.md)

This page describes the current workspace. The [specifications](specs/README.md) describe behavior in detail; the [design plan](plan-v0.5.md) also includes work that does not ship.

## Package boundaries

Each workspace package is named `@agent-store/<directory>`.

| Package | Owns | Workspace dependencies |
| --- | --- | --- |
| [`core`](../packages/core/README.md) | Store identity, signed journal, blobs, reducers, scopes, ingestion, catalog, document and session search, and derived index rebuilds. | None |
| [`cli`](../packages/cli/README.md) | The `agent-store` executable, keystore selection, diagnostics, and installation. | core, service, mcp |
| [`mcp`](../packages/mcp/README.md) | Stdio protocol, client roots, and five read-only retrieval tools. | core |
| [`service`](../packages/service/README.md) | Background indexing, process coordination, and LaunchAgent management. | core |
| [`pi-extension`](../packages/pi-extension/README.md) | The pi status command and session lifecycle hooks. | core |
| [`herdr-plugin`](../packages/herdr-plugin/README.md) | The TUI plugin manifest and the separate Herdr app mod. Both call the CLI. | None |

Runtime code uses the public package entry points; do not import another package's internals. Each TypeScript package exports its public API from `src/index.ts`. The CLI, MCP server, service, and pi extension share `Host` and `systemHost()` from core for environment access. Core has no runtime dependencies. Run source directly through Node's type stripping; use erasable syntax and include `.ts` on relative imports.

## Storage and retrieval

Runtime data is outside the repository. `AGENT_STORE_HOME` selects an absolute data path; the default is `~/.agent-store`. `truth/` holds the journal, blobs, and retained session history. `derived/` holds rebuildable projections and search indexes. The maintenance barrier coordinates opening the store and exclusive operations. Only core appends to the journal. Retained sessions use their own SQLite transactions, not journal events.

`derived/catalog-cache.db` is an optional, lazily created catalog snapshot cache (application ID `0x41534341`, schema version 1). It holds immutable complete matching batches for at most 24 hours, bounded to 64 snapshots and 16 MiB of serialized payload, oldest first. Unlike projections, missing snapshots are not reconstructed: deleting derived data expires their references. No journal/state schema or open-layout checks change. Catalog may write this disposable cache but never appends library events; cache failures only omit `data_ref` on otherwise successful results.

The CLI manages writes. MCP exposes no library or history management tools, though retrieval can perform internal index catch-up. Library search uses SQLite FTS5 and rank fusion. An optional configured reranking endpoint can receive the question and candidate excerpts. For more on index and result shapes, see [retrieval and context](specs/context.md) and [session retention](specs/sessions-keep.md).

## Platform boundaries

The integrated installer and managed background service support macOS. On other platforms, `service run` and `service status` are not themselves platform-gated, but there is no systemd or other service manager integration. Off macOS, `launchAgentState` does not run launchd commands, `doctor` warns, `service install` and `uninstall` report `NotAvailable`, and `service ensure` reports the same condition with exit status 0.

Installer and doctor shell probes prefer a nonempty `AGENT_STORE_SHELL`. Otherwise they use `SHELL` if its basename is zsh, bash, or sh, or fall back to `/bin/zsh`. The shell must support `-lc` for login probes and `-c` for non-login probes.

## Shared primitives

Reuse these helpers without changing the caller's accepted input, errors, or ordering policies.

| Location | Contract |
| --- | --- |
| `packages/core/src/db.ts` | `rollbackQuietly`, `withReadSnapshot`, `withImmediateTransaction`, `derivedDbError`, and `statementCache`. `statementCache` memoizes compiled statements by SQL text for one unit of work (a projection round, a session sync) and is not keyed per connection, because a statement holds its connection alive. Clean up only transactions the caller actually opened. Rollback failures do not replace the original error; callers retain their normal commit/rollback policy. |
| `packages/core/src/validation.ts` | `isPlainObject` rejects null, arrays, and non-objects but does not check the prototype. `checkKnownFields` checks own enumerable string keys; it does not replace the append path's strict checks or change feed-ID inputs. The caller supplies defaults to `checkLimit`. |
| `packages/core/src/ranking.ts` | `rrfScore` and `RRF_K`. Candidate identity, grouping, and tie-breaking belong to the caller. `search.ts` retains the `RRF_K` export used by evaluation. |
| Core public entry point | `isErrno`, `sqliteErrcode`, and `SQLITE_BUSY`. SQLite classification checks for an Error with a numeric code and uses its low eight bits. Other packages should not duplicate it. |
| `packages/cli/src/command.ts` | `describeError` recognizes `ServiceError` and reuses `errorText` without changing command exit policies. |

Do not expose private transaction helpers to unrelated callers. For details, see [shared primitives](specs/shared-primitives.md).

## Storage compatibility

The core no longer ships backup, restore, rewrite, salvage, whole-journal verification, or memory-write helpers. The event, state, index, and hash formats remain compatible; legacy memory event reducers, read paths, and opening checks remain. Legacy `PENDING.json` requests still return `RecoveryPending` rather than clearing the marker or continuing. Derived index rebuilds retain the exclusive maintenance barrier. CLI reclassification of old document kinds appends ordinary `doc.put` events rather than rewriting history.

## Workspace verification

`tests/<package>/` holds package tests; `tests/fixtures/` holds synthetic fixtures. `tests/workspace.test.ts` enforces the allowed root entries, package dependencies, and source conventions. `scripts/` holds maintenance and verification tools. The optional, ignored `reference/` directory is read-only research material, not a runtime dependency.

See the [evaluation suites](README.md#evaluate-retrieval) for search benchmarks. Evaluation tools must abort on tool failures, malformed JSON, or invalid result shapes; only valid empty hits count as misses.
