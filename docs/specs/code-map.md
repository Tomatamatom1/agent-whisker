# Code-map checks without external sources

Contributors must be able to verify available anchors from a fresh checkout without claiming that absent external sources were checked. The entry point is `node scripts/code-map.ts --check`; CI runs it after `pnpm run check`, in a step skipped where the script is absent.

- Resolve reference sources in this order: `REFERENCE_DIR`, the current checkout's `reference/`, then the main worktree's `reference/` using Git's common directory.
- Resolve the installed pi package from `PI_PKG_DIR` or a bounded `npm root -g` lookup. Do not fall back to a path tied to a particular machine.
- If an external reference project or the pi package is unavailable, reuse its existing generated row by path and note. Write a warning with the count and cause. If there is no prior row to reuse, fail. Generation and check mode use the same rules.
- Always check repository sources. For available external projects, a missing file or nonmatching pattern is still an error.

The code-map tests use isolated fixtures for matching, fallback, missing snapshots, and missing repository files. See the [generated map](../code-map.md).
