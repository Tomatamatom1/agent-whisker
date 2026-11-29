// Every store a package opens for session work goes by the agent list in force: a
// forgotten openStore would show and collect every program silently. A call that opens the store for other work only
// is named here with its reason.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { test } from "node:test";

const ROOT = join(import.meta.dirname, "..");

/** Files whose store opens do no session work, with why. */
const NO_SESSIONS: Readonly<Record<string, string>> = {
  "packages/service/src/files.ts": "opens and closes the store to check that it is one",
  "packages/cli/src/commands/init.ts": "creates the store",
  "packages/cli/src/commands/status.ts": "reads the device, the project and the library index",
};

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : sources(path);
    return entry.name.endsWith(".ts") ? [path] : [];
  });
}

test("every openStore outside core passes the agent list, or is named as doing no session work", () => {
  const missing: string[] = [];
  for (const pkg of ["cli", "mcp", "service"]) {
    for (const file of sources(join(ROOT, "packages", pkg, "src"))) {
      const rel = relative(ROOT, file).replaceAll(sep, "/");
      const text = readFileSync(file, "utf8");
      for (const match of text.matchAll(/openStore\(\{/g)) {
        const line = text.slice(text.lastIndexOf("\n", match.index) + 1, match.index);
        if (line.trimStart().startsWith("*") || line.trimStart().startsWith("//")) continue;
        const call = text.slice(match.index, text.indexOf("})", match.index) + 2);
        if (!/\bagents\b/.test(call) && NO_SESSIONS[rel] === undefined) missing.push(`${rel}: ${call.slice(0, 80)}`);
      }
    }
  }
  assert.deepEqual(missing, []);
});
