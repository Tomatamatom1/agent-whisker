#!/bin/sh
# Run from the repository root after cargo build --release --locked.
set -eu
lang=${1:-en}
case "$lang" in
  en|zh-CN) ;;
  *) echo "Usage: sh examples/rollout/demo.sh [en|zh-CN]" >&2; exit 2 ;;
esac

aw="${CARGO_TARGET_DIR:-target}/release/agent-whisker"
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
export AGENT_WHISKER_AGENTS=claude
"$aw" --home "$work" init >/dev/null
"$aw" --home "$work" sessions sync --harness claude --root "examples/rollout/$lang" >/dev/null
"$aw" --home "$work" retrieve SHIP-42 --trace
