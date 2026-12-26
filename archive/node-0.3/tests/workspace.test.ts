import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, globSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import { parse } from "@babel/parser";
import { exportedNames, nodesOf } from "../scripts/syntax.ts";

const root = join(import.meta.dirname, "..");
const packagesDir = join(root, "packages");
const scope = "@agent-whisker/";

// The allowed dependency edges, and only these. A new package must be added deliberately to this table and to
// docs/architecture.md. Do not create empty packages ahead of stages that have not started: a package such as
// sync is created by the stage that writes it.
const allowed: Record<string, readonly string[]> = {
  core: [],
  mcp: ["core"],
  service: ["core"],
  cli: ["core", "service", "mcp"],
  "pi-extension": [],
  "herdr-plugin": [],
  "claude-plugin": [],
  "antigravity-plugin": [],
  "dsh-plugin": [],
};

// Packages that hold no TypeScript entry but files another program loads, each by the manifest that program reads.
const MANIFEST_PACKAGES: Readonly<Record<string, string>> = {
  "herdr-plugin": "herdr-plugin.toml",
  "claude-plugin": join(".claude-plugin", "plugin.json"),
  "antigravity-plugin": "plugin.json",
  "dsh-plugin": "index.js",
};

const ROOT_ENTRIES: ReadonlySet<string> = new Set([
  ".claude-plugin",
  ".git",
  ".gitattributes",
  ".github",
  ".gitignore",
  ".node-version",
  "AGENTS.md",
  "Cargo.toml",
  "Cargo.lock",
  "crates",
  "LICENSE",
  "SECURITY.md",
  "README.md",
  "README.zh-CN.md",
  "biome.json",
  "docs",
  "evals",
  "package.json",
  "packages",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "scripts",
  "tests",
  "tsconfig.json",
]);

function strays(entries: readonly { name: string; directory: boolean }[], ignore: string): string[] {
  const rules = ignore
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line !== "" && !line.startsWith("#"))
    .map((line) => {
      const negated = line.startsWith("!");
      let pattern = negated ? line.slice(1) : line;
      const directory = pattern.endsWith("/");
      pattern = pattern.replace(/\/$/, "").replace(/^(\/|\*\*\/)/, "");
      const glob = pattern
        .replace(/[.+^${}()|[\]\\]/g, "\\$&")
        .replaceAll("*", "[^/]*")
        .replaceAll("?", "[^/]");
      return { negated, directory, match: pattern.includes("/") ? null : new RegExp(`^${glob}$`) };
    });
  const ignored = (entry: { name: string; directory: boolean }) =>
    rules.reduce(
      (now, rule) => (rule.match?.test(entry.name) && (!rule.directory || entry.directory) ? !rule.negated : now),
      false,
    );
  return entries
    .filter((entry) => !ROOT_ENTRIES.has(entry.name) && !ignored(entry))
    .map((entry) => entry.name)
    .sort();
}

type Manifest = { name?: string; dependencies?: Record<string, string>; exports?: Record<string, string> };

function manifest(name: string): Manifest {
  return JSON.parse(readFileSync(join(packagesDir, name, "package.json"), "utf8")) as Manifest;
}

const typescriptFiles = (dir: string) =>
  existsSync(dir) ? globSync("**/*.ts", { cwd: dir }).map((file) => join(dir, file)) : [];
const program = (source: string) =>
  parse(source, {
    sourceType: "module",
    plugins: ["typescript"],
    createParenthesizedExpressions: true,
    attachComment: false,
  }).program;
function isPlaceholderEntry(source: string) {
  return program(source).body.every(
    (stmt) =>
      stmt.type === "EmptyStatement" ||
      (stmt.type === "ExportNamedDeclaration" && !stmt.declaration && !stmt.source && stmt.specifiers.length === 0),
  );
}
function castsThroughUnknown(source: string) {
  for (const cast of nodesOf(program(source), "TSAsExpression")) {
    let inner = cast.expression;
    while (inner.type === "ParenthesizedExpression") inner = inner.expression;
    if (inner.type === "TSAsExpression" && inner.typeAnnotation.type === "TSUnknownKeyword") return true;
  }
  return false;
}
function exportsTestHooks(source: string) {
  return program(source)
    .body.flatMap(exportedNames)
    .some((name) => name.endsWith("TestHooks"));
}

test("syntax gates distinguish actual bindings and casts from comments, aliases and examples", () => {
  assert.ok(isPlaceholderEntry("/* hi */ export {};"));
  assert.ok(!isPlaceholderEntry(`export * from './api.ts'`));
  assert.ok(castsThroughUnknown(`const text = 'https://example'; const bad = ((text as unknown)) as T`));
  assert.ok(!castsThroughUnknown("const sample = `v as unknown as T`; const value = obj as unknown"));
  for (const code of [
    "export const first=0, myTestHooks={}",
    "export const {source: [myTestHooks]} = values",
    "export type MyTestHooks = {}",
    "export {x as myTestHooks} from 'mod'",
    "export * as myTestHooks from 'mod'",
  ])
    assert.ok(exportsTestHooks(code), code);
  assert.ok(!exportsTestHooks("export {myTestHooks as safe} from 'mod'; 'export const badTestHooks = {}'"));
});

test("package sources never export test hook bindings", () => {
  const offenders = names.flatMap((name) =>
    typescriptFiles(join(packagesDir, name, "src"))
      .filter((file) => exportsTestHooks(readFileSync(file, "utf8")))
      .map((file) => relative(root, file)),
  );
  assert.deepEqual(offenders, [], "inject values through function options or Host instead of exporting test hooks");
});

const directories = readdirSync(packagesDir, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort();
const names = Object.keys(allowed).sort();

test("the repository root holds nothing but the project's own files", () => {
  // Experiments, mutation runs and downloads belong in a temporary directory outside the repository (os.tmpdir()
  // or the session's scratch directory). This uses readdir rather than git because git does not report empty
  // directories.
  const entries = readdirSync(root, { withFileTypes: true }).map((entry) => ({
    name: entry.name,
    directory: entry.isDirectory(),
  }));
  assert.deepEqual(
    strays(entries, readFileSync(join(root, ".gitignore"), "utf8")),
    [],
    "the repository root has entries that do not belong to the project; delete them, or add the name to ROOT_ENTRIES on purpose",
  );
});

test("no CLAUDE file stops Claude Code from loading AGENTS.md", () => {
  // Claude Code loads AGENTS.md only when the project has no CLAUDE file, and each of these replaces it, ignored or
  // not. Include per-user instructions, such as pstack's model sheet, from ~/.claude/CLAUDE.md instead.
  assert.deepEqual(
    ["CLAUDE.md", "CLAUDE.local.md", join(".claude", "CLAUDE.md")].filter((path) => existsSync(join(root, path))),
    [],
    "delete these: Claude Code stops loading AGENTS.md while any of them exists",
  );
});

test("a stray in the root is reported unless .gitignore ignores it", () => {
  const ignore = "# made up\nnode_modules/\ndist/\n*.db\n!keep.db\n.env*\n/build\n**/.cache\npackages/x/made.ts\n";
  const entries = [
    ["README.md", false],
    ["node_modules", true],
    ["dist", false],
    ["store.db", false],
    ["keep.db", false],
    [".env.local", false],
    ["build", true],
    [".cache", true],
    ["made.ts", false],
    ["mutants-1", true],
  ] as const;
  assert.deepEqual(
    strays(
      entries.map(([name, directory]) => ({ name, directory })),
      ignore,
    ),
    ["dist", "keep.db", "made.ts", "mutants-1"],
  );
});

const DESIGN_NOTES = ["docs", "specs", ""].join("/");
/** A dated record: a Markdown file directly under docs/ whose name ends in its date. */
const DATED_RECORD = /^docs\/[^/]+-\d{4}-\d{2}-\d{2}\.md$/u;

test("no tracked file but the design notes and the dated records names the design notes' folder", () => {
  const offenders = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" })
    .split("\0")
    .filter((path) => path !== "" && !path.startsWith(DESIGN_NOTES) && !DATED_RECORD.test(path))
    .filter((path) => existsSync(join(root, path)) && readFileSync(join(root, path)).includes(DESIGN_NOTES));
  assert.deepEqual(
    offenders,
    [],
    `these files name ${DESIGN_NOTES}, which is not published: say in the file what its reader needs, without the path`,
  );
});

test("packages are exactly the ones docs/architecture.md describes", () => {
  // After a package is deleted, git removes only its tracked files; the ignored node_modules stays behind, so the
  // directory remains. Such a directory has to be removed by hand.
  assert.deepEqual(
    directories,
    names,
    "packages/ holds a directory that is not a package (a removed package leaves its ignored node_modules behind: delete the directory), or a package is missing",
  );
  const doc = readFileSync(join(root, "docs", "architecture.md"), "utf8");
  for (const name of names) assert.ok(doc.includes(`\`${name}\``), `docs/architecture.md does not mention ${name}`);
});

test("each package is named after its directory and has a README", () => {
  for (const name of names) {
    assert.equal(manifest(name).name, `${scope}${name}`);
    assert.ok(existsSync(join(packagesDir, name, "README.md")), `${name} has no README.md`);
  }
});

test("packages depend on each other only in the allowed direction", () => {
  for (const name of names) {
    const internal = Object.keys(manifest(name).dependencies ?? {})
      .filter((dependency) => dependency.startsWith(scope))
      .map((dependency) => dependency.slice(scope.length))
      .sort();
    assert.deepEqual(internal, [...(allowed[name] ?? [])].sort(), `${name} has unexpected workspace dependencies`);
  }
});

test("core's only runtime dependency is the CJK tokenizer", () => {
  assert.deepEqual(Object.keys(manifest("core").dependencies ?? {}), ["jieba-wasm"]);
});

test("code packages expose exactly one entry, src/index.ts", () => {
  for (const name of names) {
    const loaded = MANIFEST_PACKAGES[name];
    if (loaded !== undefined) {
      assert.ok(existsSync(join(packagesDir, name, loaded)), `${name} has no ${loaded}`);
      continue;
    }
    assert.deepEqual(manifest(name).exports, { ".": "./src/index.ts" });
    assert.ok(existsSync(join(packagesDir, name, "src", "index.ts")), `${name} has no src/index.ts`);
  }
});

test("no package is an empty placeholder, and package sources never cast through unknown", () => {
  for (const name of names) {
    if (MANIFEST_PACKAGES[name] !== undefined) continue;
    // An entry that is only `export {}` is an empty package: it takes a place in the dependency graph yet provides
    // nothing.
    const entry = readFileSync(join(packagesDir, name, "src", "index.ts"), "utf8");
    assert.equal(isPlaceholderEntry(entry), false, `${name} is an empty placeholder: its entry exports nothing`);
    // A cast through unknown once appeared on a write path. To turn unknown into a concrete type, write a real check
    // function.
    const offenders = typescriptFiles(join(packagesDir, name, "src"))
      .filter((file) => castsThroughUnknown(readFileSync(file, "utf8")))
      .map((file) => relative(root, file));
    assert.deepEqual(offenders, [], "these files cast through unknown");
  }
});
