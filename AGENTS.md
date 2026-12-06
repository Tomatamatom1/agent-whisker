# AGENTS.md

`agent-whisker` is a local document library and coding-agent session store built on Node's built-in `node:sqlite` (FTS5) and type stripping. See [docs/architecture.md](docs/architecture.md) for the package graph and storage layout, and [docs/README.md](docs/README.md) for package guides.

## Commands

Requires Node `24.22.1+` (`<25`) or `26.13.0+` (`<27`) and `pnpm`; the test suite also needs Git Bash on Windows and Python 3 (standard library only). Source runs directly through Node without a build step: use erasable TypeScript syntax only and keep `.ts` extensions on relative imports.

```sh
pnpm install                        # workspace links and dev tooling (typescript, biome)
pnpm run typecheck                  # tsc --noEmit across workspaces, tests, evals, scripts
pnpm run lint                       # biome check .
node --test tests/core/search.test.ts   # run targeted test file(s) while iterating
node scripts/code-map.ts --check    # verify docs/code-map.md anchors
pnpm run check                      # full gate: typecheck + lint + full test suite
```

A failing check names the rule it enforces: follow its message instead of loosening the check.

Implementation subagents work in an isolated `git worktree` on their own branch, never in the main checkout in place: local plugins, hooks and the launcher may run directly from the main checkout.

## Release

1. From a clean checkout with current origin refs and tags, run `pnpm release status`, then `pnpm release bump <version>` (optional `--plugins <version>`). The three host manifests share a separate version; a change to their shipped files since the last reachable release tag defaults to a host patch bump.
2. Review the bilingual release lines and manifest diff, commit as `Tomatamatom1 <Tomatamatom1@users.noreply.github.com>` without co-author trailers, then run `pnpm release preflight`. It checks outgoing commits, the suite, code map and the offline installation of `dist/release/*.tgz`; a running Docker daemon also enables the optional Linux smoke command.
3. Stop for explicit authorization before pushing a commit or creating/pushing any tag. On an authorized release tag the full Ubuntu (pinned and Node 24), macOS and Windows CI must pass before the `npm` approval. Only after publication are GitHub notes created; backports and prereleases do not take GitHub Latest.

## Package boundaries

- **Public entry points only**: Workspace packages (`core`, `cli`, `mcp`, `service`, `pi-extension`, `herdr-plugin`, `claude-plugin`, `antigravity-plugin`, `dsh-plugin`) import each other only via `@agent-whisker/<pkg>` (`src/index.ts`), never deep relative paths across packages. `tests/workspace.test.ts` and `tests/architecture.test.ts` enforce the dependency graph.
- **`core` owns the store**: Only `@agent-whisker/core` opens `store.lock`, `truth/`, and `derived/` (`packages/service/src/files.ts` imports `node:sqlite` solely for the single-instance lock on `run/service.lock`, never touching `store.lock`, `truth/`, or `derived/`). `@agent-whisker/core`'s sole runtime npm dependency is `jieba-wasm` (pure WebAssembly CJK word segmentation).
- **`Host` injection**: Code in `core`, `cli`, `mcp`, and `service` accesses environment variables, home directories, and child processes through `Host` (`packages/core/src/host.ts`), not raw `process.env`, `os.homedir()`, `process.exit()`, or `node:child_process` (`tests/architecture.test.ts` enforces the allowlist). Agent program home variables (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `PI_CODING_AGENT_DIR`, `DSH_HOME`) are defined once in `SESSION_SOURCES` (`packages/core/src/session-files.ts`).
- **`taskstate` stays standalone**: `packages/claude-plugin/bin/taskstate` records task expectations and verification runs outside `~/.agent-whisker` and never opens the store.

## Core invariants

- **Truth vs. rebuildable derived**: `truth/journal.db`, `truth/blobs/`, and `truth/sessions.db` hold authoritative data; everything under `derived/` (`state.db`, `index.db`, `sessions.db`, and `vectors.db` once a store has embedded) is disposable and comes back from `truth/` through `agent-whisker index repair`, the vectors by way of the embedding endpoint that made them. Database version gates and schema upgrade rules live in [packages/core/README.md](packages/core/README.md#storage-compatibility) and `packages/core/src/schema.ts`.
- **Read-only MCP**: `@agent-whisker/mcp` exposes read-only retrieval tools (`readOnlyHint: true`). It may catch up internal projections/indexes or refresh a read session, but never initializes the store, mutates user registrations, or deletes data. When changing `packages/mcp/src/tools/definitions.ts`, update `tests/mcp/tool-definitions.json` and `TOOLS_LIST_BUDGET` in `tests/mcp/server.test.ts`.
- **Safe installer & secret handling**: `install` never modifies user-owned files outside marked rule blocks (`<!-- agent-whisker:begin -->` .. `<!-- agent-whisker:end -->`) or files `install` itself wrote. Never write `AGENT_WHISKER_RERANK_KEY` or credentials into launcher scripts or logs: `install` refuses any newly supplied rerank URL that carries a user name, password or credential query parameter. The one exception is compatibility: an existing launcher's legacy rerank URL with a credential in its query is kept untouched on rewrite, and `doctor`'s `wrapper` row warns of it.
- **Bilingual documentation parity**: User-facing English Markdown guides (`README.md`, `packages/*/README.md`, `docs/{README,architecture,roadmap}.md`, `evals/{content,flow}/README.md`) have synchronized `*.zh-CN.md` counterparts with matching headings, code blocks, and per-section inline code spans (`node --test tests/readme-parity.test.ts tests/markdown-links.test.ts`).
- **Hermetic tests & local safety**: Tests must use temporary directories and synthetic fixtures—never read or write the developer's live `~/.agent-whisker`, `~/.local/bin`, or agent home directories. Never `git push`, publish to npm, or run `install --apply` against the real machine unless the user explicitly asks.
