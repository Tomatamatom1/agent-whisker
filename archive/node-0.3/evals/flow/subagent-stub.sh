#!/bin/sh
# The stub SubagentStart hook of the delegation runs (delegate.ts), not the product's hook: it appends the hook's
# input, one JSON line, to subagent-start.jsonl in the world given as its argument, and, when the world holds
# subagent-reply.json (the line arm), prints that file, the JSON a SubagentStart hook answers with. Always exits 0, so
# a failure here never stops a subagent from starting.
world=$1
input=$(cat)
printf '%s\n' "$input" >> "$world/subagent-start.jsonl"
if [ -f "$world/subagent-reply.json" ]; then cat "$world/subagent-reply.json"; fi
exit 0
