# Design Notes

Internal engineering notes and empirical audits that supplement [AGENTS.md](../../AGENTS.md) and [docs/architecture.md](../architecture.md). Active behavioral contracts for users and integrators live in each package's `README.md` and the test suite; superseded historical migration plans and process logs have been removed so automated coding agents do not follow outdated designs.

- [`code-map.md`](code-map.md) — Rules for maintaining [`docs/code-map.anchors.tsv`](../code-map.anchors.tsv) and [`docs/code-map.md`](../code-map.md).
- [`field-audit-2026-11-29.md`](field-audit-2026-11-29.md) — Historical `6c79346` stress test (~9,000 documents, ~445 MiB text, ~500 sessions), seven-way CJK tokenizer bake-off, and pre-`T15` defect inventory.
- [`benchmarks-and-models-2026-11-30.md`](benchmarks-and-models-2026-11-30.md) — `LongMemEval-S` (500 questions) and `ADEBENCH` (`quick` and `public2`) benchmarks, cloud/local `System One: Decide` reranker bake-off, and `Clairic-Flash` 9B (`System One: Extract`) evaluation and integration.
