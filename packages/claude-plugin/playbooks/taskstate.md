---
extends: feature, bug-fix, refactoring, perf-issue
when: Code changes for the user where taskstate records outcomes and checks.
---

Bind the work once. Reuse the current task if it fits, or resume a listed task with `taskstate attach T`. For new work use `taskstate open "goal" --expect "user outcome"` before editing. Repeat `--expect` for distinct requests. Read existing expectations before adding any. Skip task creation for questions and read-only exploration.

Record checks with `taskstate run --for E -- command`. For a new effect, use `--expect-fail` before `--` on the initial failing check and repeat the same command after the change. Keep a passing baseline for existing behavior. Leave conclusions to review and close only with the user's agreement.

- **Before** "Trace the affected subsystem." — Bind the task.
- **Before** "Delegate code-writing to a subagent" — Record the initial check and pass the task and expectation IDs to the implementer.
- **In** "Verify on the matching surface." — Rerun the check.
- **Before** "Reproduce it yourself on the matching surface" — Bind the task and record the reproduction.
- **In** "Verify on the same surface." — Rerun the reproduction.
- **Before** "Pin the behavior contract first." — Bind the task and record the baseline.
- **In** "Prove behavior is unchanged on the real artifact" — Record the comparison.
- **Before** "Capture a baseline trace via the matching driver skill." — Bind the task and record the baseline for the requested target.
- **In** "Parse and compare the artifacts" — Repeat the measurement.
