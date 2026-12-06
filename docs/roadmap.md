# Roadmap

[Documentation index](README.md) · [Project README](../README.md) · English · [简体中文](roadmap.zh-CN.md)

agent-whisker keeps three things outside any one agent program: one verbatim record of every program's sessions, your own documents as evidence, and a record of the work that a reviewer can audit. This page lists what comes next for them and what the project will not do. The last section gives the evidence for both. Paused work is not listed.

## Now

- **A prompt line that agents follow.** The line now comes only when a person typed the prompt and an earlier session covers its topic. Task notifications, worker briefs and other turns that no person typed get no line. Next is to count, from real sessions, how often an agent follows the line.
- **A warning when a later session replaced a project file.** An agent that reads the file learns at the read that a later session changed what the file says. Today an agent that opens the file with its own tools gets no sign of it (0 of 9 runs). The design is not written yet.
- **The `taskstate` review measured as a checker.** Seed known-bad changes, count how many of them the review flags, and record infrastructure failures apart from failed checks.

## Next

- **Proof that retrieval changes outcomes.** Run real tasks with and without the store, and report cost beside success. A tool that does not raise the outcome leaves the MCP tool list.
- **Proposed edits to your rules and skills.** A correction that recurs across sessions becomes a candidate lint or test. An instruction that no session opened becomes a candidate deletion. agent-whisker reports, and you decide.
- **Reversed decisions marked.** When a later session reverses a decision, a hit on the old decision points to the new one.
- **Recall past the words of the query.** For about one question in ten on the maintainer's library, the exact words of the query miss the passage that answers: it uses a synonym, or another language than the query. Appending unweighted model-written subqueries to the 50-candidate pool displaced about as many found answers as it recovered. How to reach these, by fallback or weighted expansion or by an opt-in local semantic stage beside the lexical one, is the open design.
- **A standard install.** Node 22, from 22.18, beside the 24 and 26 supported now, and the background service on Linux.
- **One versioned JSON shape for every CLI result**, so that other programs can build on the CLI.

## Horizon

- Which session touched which file, kept when the file moves. The warning about replaced project files builds on it.
- More kinds of file, starting with images.
- Read-only sharing between devices, which needs its own design.
- Optional and off by default: incremental scans of registered folders.

## Not doing

What agent-whisker leaves out defines what it is when it is finished.

- **Fact extraction, knowledge graphs, reflection memory, or a rebuild around embeddings.** Records stay verbatim, and words stay the first way to them.
- **Context compaction, tool-output compression, skill caching, or a proxy between an agent program and its model.** The vendor of the agent program builds these into the program.
- **Record content pushed into an agent's context unasked, or MCP tools that write.** A pointer names a call and never quotes a record.
- **Guardrails, permission enforcement, sandboxes or call budgets.** These need a layer that sees every call, and agent-whisker sees none.
- **Moving or resuming a session from one agent program in another.**
- **Model serving, or work on a model's cache.**
- **Sync between several writers.**
- **More behavior inside each agent program.** New work goes into the MCP server, the session collector, the task state and the pointer, not into features of one program.
- **A sufficiency score on search answers, or a cap on passages per document.** An answer says how many candidates the judge did not read (`unsent`), and a larger `limit` has it read them. Whether the passages are enough is the model's call, and a cap per document hid more answers than it showed.

## What this rests on

Three threads run through the maintainer's notes on NeurIPS 2026 papers about agent programs and memory:

- **The agent program, not the model, is where capability and cost are engineered, and its vendor takes in what sits inside it.** Cached skills cut tokens by 74 to 81% at comparable reward inside Claude Code. A layer outside the program cut tokens by up to 35%, a saving that the vendor can take inside.
- **Autonomy depends on how strong the checker is and whether a bad change can be undone, both measured outside the agent.** An LLM judge gave constant scores in 9 of 37 settings. A declared limit of 5 let 155 calls through two levels of delegation. Crashed sandboxes were scored as wrong answers.
- **Simple memory is enough when each entry says where it came from and what replaced it, and an evaluation should score actions and report cost.** Minimal retrieval matched the published state of the art on LongMemEval-S and BEAM. No single kind of memory won across 26 metrics. Memory pushed into context unasked is a way in for attacks.

Measured on the maintainer's machine on 2026-12-05 and 2026-12-06:

- **Retrieval fails when agents do not call it, not when a search is too shallow.** Since 2026-11-28, 2 of 47 everyday Claude Code sessions outside this project called the store. In the [flow evaluation](../evals/flow/README.md#purpose-scenarios), Sonnet and Haiku found every planted fact in 2 to 8 calls whenever they searched. `personal-over-general` failed 4 of 4 runs because no search was made.
- **Empty answers are rare and recoverable.** In real use, 4 of 110 searches came back empty. After each one, the agent reworded the search and recovered within 8 calls.
- **The prompt pointer was mostly noise.** Of 16 lines shown in four days, 13 paired words with no topic or answered a turn that no person typed, and agents followed 1. Replayed over 148 real turns, it added a line to 43 of 48 task notifications, all 19 worker briefs and 38 of 81 typed prompts. With the rule that requires a typed prompt and leaves out function words, the same replay adds a line to no notification, no brief and 31 of the 81 typed prompts, none of them on a pair of function words.
- **Depth is the larger retrieval loss on a large library.** On 110 questions over the maintainer's library, the passage that answers was among the 50 lexical candidates for 93, and past the judge's first 20 for 11 of those. Reading each query four times as deep before fusing finds 98. A cap of 4 passages per document would let the judge see 72 answers instead of 80, because the document that fills the pool is usually the right one.
- **Unweighted rewording trades answers for answers.** Appending unweighted model-written queries to the 50-candidate pool recovered 5 or 6 of the 17 missed answers while pushing 4 or 5 found ones out. Seven of the 17 lay past rank 200 for every wording tried. The trial told the writing model that the library held accounting and tax material, when about 38% of the questions were on AI and computing papers, so it measured unweighted expansion only, not expansion as such.
- **A precise pointer changes outcomes.** On `personal-over-general`, Sonnet answered correctly 0 of 3 times without a hint, 1 of 3 times with the start line and 2 of 3 times with the prompt pointer. On `stale-file-in-project`, all three setups scored 0 of 3. The agent read the project's file and never checked whether a later session had replaced it.
