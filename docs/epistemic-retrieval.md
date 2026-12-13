# Finding decisions and checking their sources

A document about a method can explain the method. To establish why a team rejected it, look for the team's decision and its reason. To establish what changed, follow the linked records.

## Try it offline

Document indexing and session sync collect evidence automatically. With an existing store, run the following against notes and sessions you have already saved.

```sh
agent-whisker evidence extract
agent-whisker search '公理设计' --no-rerank --no-semantic --json
agent-whisker search '"公理设计"' --no-rerank --json
agent-whisker sessions search '我们为什么没采用按句切块？后来有没有重新考虑？' --project --json
agent-whisker evidence inspect '按句切块' --json
```

With the definitions below, the first search can find a literal mention, an English note on `Axiomatic Design` or `FR-DP independence`, and a decision. The quotes in the second search require adjacent normalized tokens. Use `library_grep` or `session_grep` for exact text. Inspection lists document records, including historical versions and proposals. Search sessions to see retained turns.

## Write a useful record

This Markdown example defines an alias, states the reason for a deferral, then records a later test and its outcome. A code like `C1` needs a prior mention in context.

```md
Concept: 公理设计 | Axiomatic Design | FR-DP independence
Concept: sentence-aware chunking | 按句切块 | C1

> [!decision]
> We deferred sentence-aware chunking C1 because it split code fences. Reconsider when hybrid search lands.

We reconsidered C1 after hybrid search landed. The retrial still split fenced blocks.
We reaffirmed the deferral of C1 because the retest damaged 9 code blocks.
```

Explicit `Concept:` or `概念：` lines add local synonyms. A heading or standalone line such as `盐釉（Salt glazing）` or `Clay slip (陶土泥浆)` also defines a pair. Search learns these pairs from visible documents. After indexing a revision, the old version no longer supplies aliases. Expansion follows up to three rounds per index and keeps at most 32 terms. A shared short code cannot link two unrelated topics. An ADR can use a heading like `# ADR-14: event sourcing`, a status, a decision section and a rationale or context section. Decision tables can supply dates, status, reasons and reconsideration conditions. Code fences, empty rows, proposals and repeated path logs do not establish decisions. A saved one-line `taskstate show --json` export in a text document yields findings from current conclusions with a basis. A passing conclusion needs usable evidence. The collector preserves the conclusion date and flags self-review. It never opens the task ledger.

To annotate an existing document, copy its full ID, version and a unique verbatim quote from a read. Set `DOC` and `VERSION` accordingly. For a repeated quote also pass `--start` with its UTF-8 byte offset. Choose `--scope project` for a project document.

```sh
agent-whisker evidence record "$DOC" --version "$VERSION" --scope user \
  --quote 'We retired the north route because it lost packets.' \
  --kind decision --stance rejected --topic 'north route' \
  --aliases '北线|northern route' --rationale 'lost packets'
```

Use `--proposed` for an unsettled claim. A later settled record can name a previously recorded, settled ID in the same scope with `--target` and `--relation`. The relation points from later to earlier. Repeating an identical write returns the original ID.

| Relation | What changes |
| --- | --- |
| `supersedes`, `refines` | The earlier record becomes superseded. |
| `reaffirms` | The new record carries the decision forward. |
| `reconsiders` | A review is recorded. A trigger alone does not establish that a review happened. |
| `contradicts` | Conflicting active records are contested. |

## Verify a search

Both search tools can return `evidence`. Its `facets` separate literal locations, concept locations and active decision IDs. Its `chain` contains up to ten records in time order, with `omitted` counting others. The selection prioritizes the answer, review and current decision, including targets when space allows. Check `validity`, `stance` and the link target before citing a reason. Opposing current decisions in the same scope under the same conditions are contested until the conflict is resolved. A date in a decision table takes precedence over ingestion time. Unmarked text uses the version or turn time.

- A document locator carries `doc`, `version`, `from` and a half-open UTF-8 byte range in the stored extracted text. Give the first three to `library_read`. A historical reason may exist only in the chain.
- For `session_read` use `session` and `at`. The byte range is relative to the retained entry. `max_excerpt_bytes: 0` keeps the locators and omits the text.
- In a registered project, `session_search` with `project: true` can follow a review back to a project document. The same history appears in the session preview of `library_search` with `scope: "project"`. Narrowing by time, file, session, parent or a single role disables the join. Each store's confidence applies to its own results.

`confident: false` calls for verification and never hides what was found: the hits come from ordinary search and may still hold the answer. A question about a decision without a recorded one gets them too, with the passages naming the topic first. A reranker with a threshold settles the doubt when it clears a passage, though it cannot stand in for a missing decision. A `partial` result names missing evidence. Pure vector leads and bilingual keywords found only in separate passages are tentative. `index status` counts unreadable historical versions separately. `insufficient` indicates weak or conflicting support, `absent` means no matching evidence in the searched view and `incomplete` means an index or source could not be checked fully. None proves that an event never happened. A document survey may retain low-scoring locations for browsing.

## Optional model proposals

Local rules need no model. For model proposals supply `AGENT_WHISKER_EVIDENCE_URL` ending in `/chat/completions`, `AGENT_WHISKER_EVIDENCE_MODEL` and, if needed, `AGENT_WHISKER_EVIDENCE_KEY` in the process environment. Run `agent-whisker evidence extract --model --limit 8`. The default limit is 32 passages. `doctor` checks configuration without sending a document.

Remote calls require HTTPS and receive only `open` passages. Explicit `AGENT_WHISKER_EVIDENCE_LOCAL=1` permits `personal` passages on loopback. Never enable it for a proxy that forwards elsewhere. Neither `sensitive` text nor session text is sent. The endpoint must return up to eight exact, unique quotes with kinds, stances and topics. These remain proposals. A changed source or invalid reply cannot commit an invented quotation.

For the background service, opt in separately with `AGENT_WHISKER_EVIDENCE_BACKGROUND=1`. A round processes at most two passages. A cursor skips completed work until the index content or the model profile changes. `service status` reports the last batch. Checkpoints are keyed by document version, range, endpoint, model and prompt. `index repair` replays saved records and reharvests local text without calling the proposal model.

## Measure the trade-off

```sh
node scripts/eval-epistemic.ts
node --test tests/evals/epistemic.test.ts tests/core/epistemic-*.test.ts
node scripts/eval-design.ts
```

The offline sweep compares 101 cutoffs on 18 positive/negative pairs per channel, then tests 12 different pairs. The local cutoff is `0.81`. The reference ranker uses cosine over English words and Han bigrams. Scores wholly within the unit interval default to `0.50`. Other scales need `AGENT_WHISKER_RERANK_THRESHOLD` for a numerical cutoff. A synthetic 32-dimensional embedding model uses `0.10` for exploratory leads. The two lexical thresholds use the median optimal grid point. Vector-only discovery uses the strictest optimum.

The held-out local rule had no errors, the reference ranker alone accepted one near miss and the embedding model alone accepted two. These are synthetic measurements. For a deployed reranker, use labeled examples from its own score distribution and the [offline evaluation tools](../evals/content/README.md). The hard tests separately exercise document and session searches with 210 distractors per source, a simulated overconfident ranker, source repair, privacy boundaries and missing answers.
