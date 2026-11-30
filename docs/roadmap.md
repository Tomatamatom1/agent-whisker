# Roadmap

[Documentation index](README.md) · [Project README](../README.md) · English · [简体中文](roadmap.zh-CN.md)

Where agent-whisker is going, in three horizons. Work that is paused is not listed.

## Now

- Retrieval from the library and from every agent's sessions inside the MCP: one call says whether the history holds
  what the agent needs, the detail comes without raw files, and an answer says what it did not search.
- The task state in every agent program agent-whisker sets up, each as far as its own mechanism allows: the
  expectations stated before the work, the checks that really ran, and a review on another model.
- A smaller MCP tool surface with fewer rules for the calling model to remember.
- The whole tool as one npm package, `agent-whisker`, published since `0.1.0`: each release built from the tree and
  checked against it.

## Next

- A standard install: Node 22, from 22.18, beside the 24 and 26 supported now; the background service on Linux.
- A reviewing or orchestrating session that can wake, stop and notify the sessions it follows.
- One versioned JSON shape for every CLI result, so that other programs can build on the CLI.

## Horizon

- Which session touched which file, kept when the file moves.
- More kinds of file, starting with images.
- Sharing between devices, which would need its own design.
- Optional and off by default: incremental scans of registered folders, and a local semantic retrieval plug-in.
