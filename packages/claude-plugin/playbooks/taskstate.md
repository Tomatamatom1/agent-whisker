---
extends: feature, bug-fix, refactoring, perf-issue
when: The user explicitly asks to record a task or a particular check with taskstate.
---

Reuse the requested record when one exists. For a new record, capture the goal once.
Record only the checks the user asked to track. Existing results are enough when they cover the change.
Do not trigger extra test runs, forced failures, delegation or review to fill a record.

- **In** "Verify on the matching surface." — Record the requested result.
- **In** "Verify on the same surface." — Note the observed outcome.
- **In** "Prove behavior is unchanged on the real artifact" — Link the comparison.
- **In** "Parse and compare the artifacts" — Keep the relevant measurement.
