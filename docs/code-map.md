# Reference code map

The generated table below locates passages in the installed pi package that this project's design draws on: how pi keeps its session files and loads extensions and MCP servers. They are read-only references, not installation requirements.

- Locations use `path:line`; `@pi/` is relative to an installed pi package.
- [Anchors](code-map.anchors.tsv) supply each path, regular expression, and note. The first match determines the line. Run `node scripts/code-map.ts` after changing anchors or updating pi. `node scripts/code-map.ts --check` verifies the generated table.
- The script finds pi through `PI_PKG_DIR` or the global npm package directory.
- When pi is not installed, both modes reuse the last row matched by path and note and warn that it was not verified; such a check shows that the table matches its anchors, not that the lines are still there in pi. Missing repository files and mismatches in an installed pi still fail.
- Follow the licensing rules in [AGENTS.md](../AGENTS.md).

<!-- anchors:begin -->

### Session files

| Location | What is there, and how it is used here |
| --- | --- |
| `@pi/docs/session-format.md:64` | The header and version of a pi session file. |
| `@pi/dist/core/session-manager.js:768` | Loading an old format rewrites the whole file, so a session file is not strictly append-only. |
| `@pi/dist/core/session-manager.js:1230` | A branch copies entries into a new file, so the same entry appears in two files. |

### pi

| Location | What is there, and how it is used here |
| --- | --- |
| `@pi/docs/extensions.md:311` | The order of a pi extension's events. |
| `@pi/docs/packages.md:1` | The pi package format, its install sources, and version pinning. |
| `@pi/docs/mcp.md:38` | pi's MCP configuration format. |
| `@pi/dist/extensions/mcp/runtime.js:285` | pi reports the session's working directory to an MCP server as its only root. |

<!-- anchors:end -->
