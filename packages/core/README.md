# @agent-whisker/core

English · [简体中文](README.zh-CN.md)

Core owns the local store: identity, journal, blobs, reducers, scope and tier checks, ingestion, document and session search, and derived index rebuilds. Its only runtime dependency is `jieba-wasm` (WebAssembly CJK segmentation), and it does not load any agent framework. Session adapters parse local files; library search contacts a reranking endpoint only when one is configured and reranking is enabled.

Other packages use the public API in `src/index.ts` to open and query the store. Only core appends journal events. Retained session history uses a separate authoritative database. `nudgeStore({ home, nowMs })` updates the file returned by `nudgePath(home)` without opening the store or taking a database lock. `storeStamp(home)` returns a fingerprint string made from `lstat` of `truth/journal.db`, `truth/journal.db-wal`, `truth/sessions.db`, `truth/sessions.db-wal` and `run/nudge`, without opening the store or taking a lock; an interface compares two of them to decide whether to load again. `Host` has an optional, lazy `tty` field, which only `tui` uses; the MCP server's stdio does not touch it. `store.ingestFile` picks the file's document by the [identity rules](../../docs/architecture.md#storage-and-retrieval) and returns `{ docId, version, status, removed, label }`: `status` is `added`, `moved`, `updated` or `unchanged`, `removed` says that the document is removed (ingest never restores it), and `label` is what catalog and search show as `source`.

The journal has three streams, `library`, `registry` and `trace`; the first two have reducers, and `store.state` reads projects and documents. Append refuses an event of any other stream. A data directory is a store when it holds the file `store.lock` and the directory `maintenance/`, which are checked without a lock (they are the lock and the queue of maintenance requests), and `truth/`, which is checked and opened only while the shared lock on `store.lock` is held. `probeStore({ home })` checks the directory and the first two with lstat alone, for callers that must not wait for a lock. `initCreatesStore(home)` says, reading only, whether `initStore` would create a store there (the path does not exist or is an empty directory); the CLI, MCP and the service advise `agent-whisker init` only where it is true and pass the `NotAStore` message on elsewhere. `openStore` rebuilds older derived files and refuses newer ones with `StoreTooNew`; the rules are under [storage compatibility](#storage-compatibility). A damaged database is `Corrupt`. A file or directory of the store that cannot be opened, read or written (its permissions, a full disk, I/O), at open, in a transaction or as a blob under `truth/blobs`, is `StorageFailed`, with details `{ file, sqlite }`, SQLite's extended code or the errno code; its message keeps the system's and names no command, and nothing is rebuilt, deleted or retried because of it. See [architecture](../../docs/architecture.md) for the storage layout.

## Storage compatibility

- **Authoritative files** (`store.lock`, `truth/journal.db`, `truth/sessions.db`): Each file checks `PRAGMA application_id` and `PRAGMA user_version` at open. A higher version fails with `StoreTooNew`; an in-place schema upgrade of `truth/sessions.db` runs inside the write transaction, while incompatible older journal formats are refused without modifying disk.
- **Derived files** (`derived/state.db`, `derived/index.db`, `derived/sessions.db`): Checked by version, journal identity, the reducer roster `REDUCERS` (recorded in the projection cursor), and `TOKENIZER_REV`. Older or mismatched derived files are rebuilt automatically from `truth/`; newer ones fail with `StoreTooNew` (or rebuild under `index repair`).
- **Append-only history**: Reclassification or metadata updates append new `doc.put` events rather than rewriting prior journal rows; immutable blobs in `truth/blobs/` keep their SHA-256 names.

Ingest records the SHA-256 of the original bytes in `sourceHash` for version identity and move detection. Only the extracted text and outline need blob files. Unchanged PDFs and Word documents reuse those verified blobs for the same scope and extractor without running converters again. `pruneBlobs({ home })` takes the exclusive maintenance lock and removes unreferenced blobs, including redundant originals from older versions of the software. It preserves the text and outline of every journaled version, including removed documents.

## The judge gateway

For a gateway URL (one whose last path segment, trailing slashes ignored, is not `rerank`, and whose path does not end in `/chat/completions`), search takes the first 20 `open`-tier candidates. It sends one batched `POST` with `content-type: application/json` and, when a key is set, `authorization: Bearer <key>`. The question is the search’s explicit question; without one it is the first non-blank query, unless that query is plain ASCII keywords without sentence punctuation and a later query has natural phrasing (CJK characters or sentence punctuation such as `?`), which is read instead: `["lantern wick", "灯芯怎么修剪"]` is judged by `灯芯怎么修剪`. Each entry in `state.passages` has its own `noul` question; a two-passage request looks like this:

```json
{"model":"<model>","state":{"query":"<question>","passages":{"p0":{"document":"<title>","section":"<section>","passage":"<text>"},"p1":{"document":"<title>","section":"<section>","passage":"<text>"}}},"questions":{"p0":{"type":"noul","instructions":"Passage p0 in state.passages contains the information needed to answer state.query"},"p1":{"type":"noul","instructions":"Passage p1 in state.passages contains the information needed to answer state.query"}}}
```

Each score comes from `answers.p0.noul` and its peers. In passage mode, if at least two scores meet `AGENT_WHISKER_RERANK_THRESHOLD` (default 0.5), one `choice` question named `questions.best` compares up to eight finalists with `none`. When `none` is chosen, or its probability is at least 0.5, every passing candidate, finalist or not, drops under the threshold and the answer is unsure; otherwise the choice and probabilities order the finalists, and the chosen one ranks first. Document mode skips this second stage.

For a local llama-server, append `#choice` to `AGENT_WHISKER_RERANK_URL`, for example `http://127.0.0.1:8788/v1/systemone#choice`. The fragment is stripped before sending. This bypasses the batched request; HTTP 400, 413 or 500 on a multi-question batch takes the same fallback. Each slice compares at most ten candidates in a single choice question, followed by an optional final; there a `none` choice with a probability of at least 0.8 puts every candidate that advanced under the threshold, not only the eight finalists, and a second stage set by `AGENT_WHISKER_RERANK_CHOICE_URL` still runs the final above. The single-passage `doctor` probe still sends `questions.a` of type `noul`.

## The rerank cascade

Two more settings add a second stage: `AGENT_WHISKER_RERANK_CHOICE_URL` and `AGENT_WHISKER_RERANK_CHOICE_MODEL`, set together, name a judge gateway that runs the passage-mode `choice` final over at most eight passing candidates in place of the first stage, which then only scores. Two cases still run the first stage's slice tournament first: `#choice` on the first stage, and the fallback to choice slices after HTTP 400, 413 or 500 on a multi-question batch; the second stage then has the last word over the tournament's finalists. A failed or timed-out second stage keeps the first stage's scores. With a second stage, the deadlines default to 6 seconds per request and 12 seconds in all. When the first stage is a rerank server, its one request has its own 10-second deadline and the second stage then only its 6 seconds per request, with no shared total, so the worst case is about 16 seconds. The second stage gets `AGENT_WHISKER_RERANK_KEY` only when it has the first stage's origin; at another address it gets only the key kept for that address, or none, so a keyless loopback proxy for a cloud model works. After a rerank-server first stage, the second stage only names the winner, since the server's scores have a scale of their own.

Append `#parallel` to a gateway's `AGENT_WHISKER_RERANK_URL` to score each candidate in its own single-question request, at most four at a time: stock llama-server copies the prompt state for every question of a batch. Each request looks like this:

```json
{"model":"<model>","state":{"query":"<question>","document":"<title>","section":"<section>","passage":"<text>"},"questions":{"a":{"type":"noul","instructions":"The passage contains the information needed to answer the query"}}}
```

By default only `open` passages are sent, to a loopback address too, so a local proxy for a cloud model never receives more. `AGENT_WHISKER_RERANK_LOCAL` set to `1`, `true`, `yes` or `on` lets `personal` passages in as well, and only when every configured address is loopback (`localhost`, `127.0.0.0/8`, `[::1]`); `sensitive` passages are never sent. Search falls back without sending anything, and `doctor` gives the reason, when that switch is on with any other address, when it holds a value that is neither on nor off, when a choice URL or model is set without the other, and when the choice URL is a rerank server's (its last path segment, trailing slashes ignored, is `rerank`). `doctor` probes both stages and shows each model with its latency, for example `d1-2b: 900 ms -> clef-flash-4bit: 2100 ms`. A cascade of two local servers:

```sh
AGENT_WHISKER_RERANK_URL='http://127.0.0.1:18189/v1/systemone#parallel' AGENT_WHISKER_RERANK_MODEL=d1-2b \
AGENT_WHISKER_RERANK_THRESHOLD=0.21 AGENT_WHISKER_RERANK_CHOICE_URL=http://127.0.0.1:18190/v1/systemone \
AGENT_WHISKER_RERANK_CHOICE_MODEL=clef-flash-4bit AGENT_WHISKER_RERANK_LOCAL=1 agent-whisker install --apply wrapper
```

## Chat Completions

A rerank URL whose path ends in `/chat/completions`, such as `https://api.deepseek.com/chat/completions`, selects a third format beside the judge gateway and the rerank server: search sends the question and the candidate passages in one Chat Completions request to the model in `AGENT_WHISKER_RERANK_MODEL` (for DeepSeek, `deepseek-flash`), with the key as a bearer token, and reads the scores from the JSON reply. The request carries no `user_id`, so every search on the machine shares the provider's prefix cache, and it puts the fixed instructions and the passages before the question, so a follow-up question over the same candidates reuses the cached prefix. The URL fragment sets the reasoning effort, `#high` by default: `#none` turns reasoning off for the fastest answer, and `#low`, `#high` and `#max` choose a level; the fragment is stripped before sending. `doctor`'s `rerank` row probes the endpoint with the same instructions, which also warms the cache, and shows the model, the latency and the prompt tokens the provider served from its cache (`deepseek-flash (chat): 812 ms, cached 1408 tokens`); it warns of a model named `deepseek-chat` or `deepseek-reasoner`, which DeepSeek retired. Any other fragment sends nothing, and `doctor` says why. A request without reasoning (`#none`) has 8 seconds and a search 9 in all; with reasoning, 30 and 35. A cloud address is not loopback, so only `open` passages are sent.

Moving from a local cascade, clear the cascade's settings in the same install, since a later `install --apply wrapper` keeps each carried value its environment does not set and an empty one removes it. The key goes into the key store, never into the launcher:

```sh
AGENT_WHISKER_RERANK_URL='https://api.deepseek.com/chat/completions' AGENT_WHISKER_RERANK_MODEL=deepseek-flash \
AGENT_WHISKER_RERANK_KEY='<key>' AGENT_WHISKER_RERANK_LOCAL= AGENT_WHISKER_RERANK_THRESHOLD= \
AGENT_WHISKER_RERANK_CHOICE_URL= AGENT_WHISKER_RERANK_CHOICE_MODEL= agent-whisker install --apply wrapper
```

## Adding a kind of file

`EXTRACTORS` in `src/extractors.ts` holds one row per kind of file; the CLI's directory walk, `doctor`'s programs, page reads and the index view follow from it.

1. Add a row: a name `<method>@1` that no row has ever had (the name enters every version the row produces, so it is never renamed or reused), extensions no other row claims, every program the row runs (`ifMissing` only for one it can do without), and a deadline when there are programs.
2. Write its `extract`: it returns `{ markdown }` or `{ text, sections }`, gives the same result for the same bytes and program output, and runs programs only through `file.run`. A converter goes in `src/convert.ts` and uses `runConverter`.
3. A new error code goes in `src/errors.ts`, and into `FILE_LEVEL_CODES` in `packages/cli/src/commands/ingest.ts` when it fails only that file.
4. Add made-up fixtures under `tests/fixtures/`, each program's recorded output beside its file as `<file>.<program>.<extension>`, to `successCases` in `tests/core/extractor-outputs.test.ts`, and copy the reported entries for the new inputs into `tests/fixtures/extractor-outputs.json`, changing no existing entry.
5. Update `EXTRACTOR_PROGRAMS` in `tests/core/ingest.test.ts`, the fake machine in `tests/cli/fake-machine.ts` for a new program, and the guides that name the kinds.

To change what an existing row produces, add a row with a new name; the old row stays, so stored versions keep their meaning.

## Adding an agent program

`SESSION_SOURCES` in `src/session-files.ts` holds one row per agent program whose sessions are collected; sync, status, `doctor`, the `harness` values and the session map follow from it.

1. Add the row at the end (sync writes in row order): an id of lowercase letters and digits that no row has ever had, which prefixes every session id and is never renamed; `rev: 1`; the directory (`root`: the program's default under the home directory, its variable, and as `reading` the rules its own source reads that variable's value by); and `keptResults`, naming the program's own web-lookup tools whose output its files keep.
2. Write its reader beside the others. A line parser returns `unknown` for a line type it does not know and `bad` for a known type with missing fields; a links function reads a subagent's parent where the program records one.
3. Add made-up fixtures laid out as the program lays out its directory, under `tests/fixtures/sessions/<id>/` or written by a builder at test time, never a binary file. Add the id to `AGENTS` and its variable to `agentEnv` in `tests/core/session-outputs.test.ts`, and to the `SessionRoots` literals in `tests/core/sessions.test.ts` and `tests/core/compact.test.ts`.
4. Run `tests/core/session-outputs.test.ts`. Only the new program's values may change (its status row, its root, the `harness must be one of …` message, what its fixtures add): copy them into `tests/fixtures/session-outputs.json`. Any other difference is a regression.
5. Update the frozen `tests/mcp/tool-definitions.json` and its byte budget in `tests/mcp/server.test.ts` (the `harness` enum grows), the size comment in `packages/mcp/src/instructions.ts`, the tests that list the programs (`tests/cli/doctor.test.ts`, `tests/mcp/sessions.test.ts`), and the text that names them: the `session_search` description, the instructions' first line and the guides.

Raise a row's `rev` by one whenever what its parser makes of a file changes; the next sync collects the files retained under the older revision again. A user entry the program writes and no person typed is told apart without a new revision where its text shows it: `hiddenUserPrefixes` hide harness markers from search and read, and `userOrigins` gives a notice, another agent's message or an interrupt marker its `origin` when it is shown (`userOriginOf`, which SQL calls too), so `role: "user"` leaves it out of retained copies of every revision alike. A parser that knows the origin itself stores it (dsh's `rev` 3). A copy kept at an older revision whose source is gone is never collected again, so dsh's `userOrigins` still tells a child's `subagent-settled` notice by its fixed wording (`Background subagent <name> finished`, or `failed`, `stopped`, `cancelled`); a request a person begins with those words reads as one too. An agent's or a teammate's message has no fixed wording, so in such a copy it keeps no `origin` and `role: "user"` still finds it.
