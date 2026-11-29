// The CLI's table of agent programs held against core's, and the rule that the lists it replaced do not come back.
//
// Part 1: CLIENTS (and the record it is derived from) has core's ids in core's order, each row's name is core's, the
// rows' unit steps are distinct install step ids, and a program switched off is named by its MCP, rules and unit steps.
// Part 2: a pure function over the text of packages/cli/src (comment lines skipped, as architecture.test.ts skips
// them), run on the real tree and on made-up input with one case per kind of violation, so a rule that stops
// seeing anything fails instead of passing quietly.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { type TestContext, test } from "node:test";
import * as clients from "../../packages/cli/src/install/clients.ts";
import { notOnWindows, STEP_IDS } from "../../packages/cli/src/install/steps.ts";
import { HARNESS_NAMES, HARNESSES } from "../../packages/core/src/index.ts";
import { fakeMachine, guardRealEnvironment, installJson, MADE_UP_MACOS } from "./fake-machine.ts";

const root = join(import.meta.dirname, "..", "..");

// ---------------------------------------------------------------------------------------------------------------
// Part 1: the table.

const stepIds: readonly string[] = STEP_IDS;

test("the table has core's ids in core's order and core's names", () => {
  assert.deepEqual(
    clients.CLIENTS.map((row) => row.id),
    [...HARNESSES],
  );
  assert.deepEqual(Object.keys(clients.CLIENT).sort(), [...HARNESSES].sort());
  for (const [index, id] of HARNESSES.entries()) {
    assert.equal(clients.CLIENT[id].id, id);
    assert.equal(clients.CLIENTS[index], clients.CLIENT[id], `${id}: CLIENTS holds the record's row`);
    assert.equal(clients.CLIENT[id].name, HARNESS_NAMES[id], id);
  }
});

test("the rows' unit steps are distinct install step ids, and Windows follows the row", () => {
  const units = clients.CLIENTS.map((row) => row.unit.step);
  assert.equal(new Set(units).size, units.length, units.join(","));
  for (const row of clients.CLIENTS) {
    assert.ok(stepIds.includes(row.unit.step), `${row.id}: ${row.unit.step} is not an install step`);
    assert.equal(typeof row.unit.windows, "boolean", row.id);
    const gated = notOnWindows({ platform: "win32" }, row.unit.step as (typeof STEP_IDS)[number]) !== null;
    assert.equal(gated, !row.unit.windows, `${row.id}: ${row.unit.step} on Windows`);
  }
});

test("a program that is off is named by its MCP step, its rules step and its unit step in a dry run", {
  skip: MADE_UP_MACOS,
}, async (t: TestContext) => {
  guardRealEnvironment(t);
  for (const row of clients.CLIENTS) {
    const others = HARNESSES.filter((id) => id !== row.id).join(",");
    const machine = fakeMachine(t);
    const dry = await installJson(machine.host({ env: { AGENT_WHISKER_AGENTS: others } }), ["--dry-run"]);
    const saying = dry.steps.filter((step) => step.detail.includes(`${row.name} is off for agent-whisker`));
    const ids = saying.map((step) => step.id);
    const expected = [
      `mcp-${row.id}`,
      ...(stepIds.includes(`rules-${row.id}`) ? [`rules-${row.id}`] : []),
      row.unit.step,
    ];
    for (const id of expected) assert.ok(ids.includes(id), `${row.id} off: ${id} is not among [${ids.join(", ")}]`);
  }
});

// ---------------------------------------------------------------------------------------------------------------
// Part 2: the removed parallel lists do not come back.

interface Source {
  /** Path with forward slashes, relative to the repository. */
  readonly path: string;
  readonly text: string;
}

function walk(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? walk(path) : [path];
  });
}

function cliSources(): Source[] {
  return walk(join(root, "packages/cli/src"))
    .filter((file) => /\.(?:ts|js|mjs|cjs)$/.test(file))
    .map((file) => ({ path: relative(root, file).split(sep).join("/"), text: readFileSync(file, "utf8") }));
}

const REMOVED_IDENTIFIERS: readonly string[] = [
  "CLAUDE_PROGRAM",
  "CODEX_PROGRAM",
  "AGY_PROGRAM",
  "RULE_UNITS",
  "UNIT_NAMES",
  "UNIT_SOURCE",
  "NAMESPACED_SEARCH",
];
const DISPLAY_NAMES: readonly string[] = ["Claude Code", "Codex", "Antigravity", "DeepSeek Harness"];
const PROGRAM_IDS: readonly string[] = HARNESSES;
// The unit steps doctor.ts and hook.ts take from the row. steps.ts and remove.ts (STEP_IDS, STEPS, REMOVE_ORDER,
// planOf) keep theirs because their order is not the table's; that exemption is the list of files scanned below.
const UNIT_STEP_FILES: readonly string[] = ["doctor.ts", "hook.ts"];
const UNIT_STEP_LITERAL = /["'`](?:claude-plugin|codex-plugin|antigravity-plugin|dsh-plugin|pi-package)["'`]/;
// `mcp__${SERVER_NAME}__`: the tool prefix a program puts before the server's tools.
const TOOL_PREFIX = /mcp__\$\{/;

/** Whether a line is a comment line, as architecture.test.ts counts one. */
const isComment = (line: string) => /^\s*(?:\/\/|\/?\*)/.test(line);

// A whole string literal: the same quote on both sides, so "Codex's" in a template is not one.
const quoted = (word: string) => new RegExp(`(["'\`])${word}\\1`);

/** Violations as `file:line: kind: what`, over the code lines of each source. */
function tableViolations(sources: readonly Source[]): string[] {
  const out: string[] = [];
  for (const { path, text } of sources) {
    const base = path.split("/").at(-1) ?? path;
    const inTable = path.endsWith("install/clients.ts");
    text.split("\n").forEach((line, index) => {
      if (isComment(line)) return;
      const at = `${path}:${index + 1}`;
      for (const name of REMOVED_IDENTIFIERS)
        if (new RegExp(`\\b${name}\\b`).test(line)) out.push(`${at}: identifier: ${name}`);
      for (const name of DISPLAY_NAMES) if (quoted(name).test(line)) out.push(`${at}: display name: "${name}"`);
      for (const id of PROGRAM_IDS) if (quoted(`mcp-${id}`).test(line)) out.push(`${at}: step literal: "mcp-${id}"`);
      if (!inTable) {
        if (quoted("agy").test(line)) out.push(`${at}: program literal: "agy"`);
        if (TOOL_PREFIX.test(line)) out.push(`${at}: tool prefix: mcp__\${`);
      }
      const compared = new RegExp(`\\bid\\s*[!=]==\\s*["'\`](${PROGRAM_IDS.join("|")})["'\`]`).exec(line);
      if (compared !== null) out.push(`${at}: id comparison: ${compared[0]}`);
      if (UNIT_STEP_FILES.includes(base) && UNIT_STEP_LITERAL.test(line))
        out.push(`${at}: unit step literal: ${UNIT_STEP_LITERAL.exec(line)?.[0]}`);
    });
  }
  return out;
}

test("the CLI's sources hold none of the removed lists", () => {
  const sources = cliSources();
  assert.ok(sources.length > 20, `only ${sources.length} files seen`);
  assert.deepEqual(tableViolations(sources), []);
});

test("table rule: each kind of violation fires, and comments, the table's own file and steps.ts's ids are left alone", () => {
  const found = (path: string, text: string) => tableViolations([{ path, text }]).map((v) => v.split(": ")[1]);
  const at = "packages/cli/src/install/steps.ts";
  const PREFIX_CODE = "`mcp__$" + "{SERVER_NAME}__`";
  assert.deepEqual(found(at, "const RULE_UNITS = {};\nexport { AGY_PROGRAM };"), ["identifier", "identifier"]);
  for (const name of REMOVED_IDENTIFIERS) assert.deepEqual(found(at, `use(${name});`), ["identifier"], name);
  for (const name of DISPLAY_NAMES) assert.deepEqual(found(at, `const n = "${name}";`), ["display name"], name);
  for (const id of PROGRAM_IDS) assert.deepEqual(found(at, `const s = "mcp-${id}";`), ["step literal"], id);
  assert.deepEqual(found(at, 'const p = "agy";'), ["program literal"]);
  assert.deepEqual(found(at, `const t = ${PREFIX_CODE};`), ["tool prefix"]);
  for (const id of PROGRAM_IDS) {
    assert.deepEqual(found(at, `if (row.id === "${id}") go();`), ["id comparison"], id);
    assert.deepEqual(found(at, `if (id !== '${id}') go();`), ["id comparison"], id);
  }
  for (const file of UNIT_STEP_FILES)
    for (const step of ["claude-plugin", "codex-plugin", "antigravity-plugin", "dsh-plugin", "pi-package"])
      assert.deepEqual(found(`packages/cli/src/commands/${file}`, `const s = "${step}";`), ["unit step literal"], step);
  // Left alone: comments; the table's own file for "agy" and the tool prefix; unit steps outside doctor and hook;
  // PI_PROGRAM; an id compared with something else; another word that holds a program's name.
  assert.deepEqual(
    tableViolations([
      { path: at, text: '// "Codex" and RULE_UNITS and "mcp-pi"\n * "agy", id === "dsh"\n/* UNIT_NAMES */' },
      { path: "packages/cli/src/install/clients.ts", text: `const a = "agy";\nconst t = ${PREFIX_CODE};` },
      { path: at, text: 'const ids = ["codex-plugin", "pi-package"];' },
      { path: "packages/cli/src/install/external.ts", text: 'export const PI_PROGRAM = "pi";' },
      { path: at, text: 'if (id === other) go();\nconst w = "Codex CLI";\nconst x = "mcp-magpie";' },
    ]),
    [],
  );
});
