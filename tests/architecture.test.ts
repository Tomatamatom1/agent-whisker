import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { join, posix, sep } from "node:path";
import { test } from "node:test";
import { type Expression, parse } from "@babel/parser";
import { SESSION_SOURCES } from "../packages/core/src/session-files.ts";
import { TOOL_DEFINITIONS } from "../packages/mcp/src/tools/definitions.ts";
import { moduleLiterals, nameOf, nodesOf } from "../scripts/syntax.ts";

const root = join(import.meta.dirname, "..");
const scope = "@agent-whisker/";
const taskstate = "packages/claude-plugin/bin/taskstate";
const hostPackages = new Set(["core", "cli", "mcp", "service"]);
const read = (path: string) => readFileSync(join(root, path), "utf8");
const files = (patterns: string[]) =>
  globSync(patterns, { cwd: root, exclude: ["**/node_modules"] })
    .map((path) => path.split(sep).join("/"))
    .sort();
const program = (source: string, path = "fixture.ts") =>
  parse(source, { sourceType: "module", plugins: ["typescript"], attachComment: false, sourceFilename: path }).program;

function declaredDependencies(): Record<string, string[]> {
  return Object.fromEntries(
    files(["packages/*/package.json"]).map((path) => {
      const manifest = JSON.parse(read(path)) as Record<string, Record<string, string>>;
      return [
        posix.basename(posix.dirname(path)),
        ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"].flatMap((kind) =>
          Object.keys(manifest[kind] ?? {}),
        ),
      ];
    }),
  );
}

const HOST_MODULES: Record<string, string[]> = { "herdr-plugin": ["gpui-base", "gpui-kit", "herdr"] };
function allowedImport(file: string, pkg: string, spec: string, declared: readonly string[]) {
  if (spec.startsWith("node:")) return isBuiltin(spec);
  if (spec.startsWith("./") || spec.startsWith("../")) {
    const resolved = posix.join(posix.dirname(file), spec);
    return resolved === `packages/${pkg}` || resolved.startsWith(`packages/${pkg}/`);
  }
  if (spec.startsWith(scope)) return spec.split("/").length === 2 && declared.includes(spec);
  const name = spec
    .split("/")
    .slice(0, spec.startsWith("@") ? 2 : 1)
    .join("/");
  return declared.includes(name) || !!HOST_MODULES[pkg]?.includes(spec);
}

const ENVIRONMENT_ALLOWED = {
  "packages/core/src/host.ts": ["homedir", "node:child_process", "process.env"],
  "packages/core/src/crashpoints.ts": ["process.env", "process.exit"],
};
const CORE_PLATFORM_READS = {
  "packages/core/src/atomic-file.ts": 2,
  "packages/core/src/blobs.ts": 1,
  "packages/core/src/db.ts": 2,
  "packages/core/src/host.ts": 2,
  "packages/core/src/ingest-file.ts": 1,
  "packages/core/src/library-filters.ts": 1,
  "packages/core/src/session-files.ts": 2,
  "packages/core/src/sources.ts": 1,
};
const HOME_VARIABLES = new Set<string>(
  SESSION_SOURCES.flatMap(({ root }) =>
    [root.variable, "directory" in root ? root.directory : null].filter((name) => name != null),
  ),
);
type Member = Extract<Expression, { type: "MemberExpression" | "OptionalMemberExpression" }>;
function property(node: Member) {
  if (node.property.type === "StringLiteral") return node.property.value;
  return !node.computed && node.property.type === "Identifier" ? node.property.name : undefined;
}
function isProcess(node: Member["object"]) {
  return (
    (node.type === "Identifier" && node.name === "process") ||
    ((node.type === "MemberExpression" || node.type === "OptionalMemberExpression") &&
      property(node) === "process" &&
      node.object.type === "Identifier" &&
      node.object.name === "globalThis")
  );
}

function inspect(source: string, path?: string) {
  const ast = program(source, path);
  const specs = [...moduleLiterals(ast, true)].map((literal) => literal.value);
  const environment = new Set<string>();
  const processKey = (key?: string) => {
    if (key === "env" || key === "exit") environment.add(`process.${key}`);
  };
  if (specs.some((spec) => spec === "node:child_process" || spec === "child_process"))
    environment.add("node:child_process");
  for (const stmt of ast.body) {
    if (stmt.type !== "ImportDeclaration" || stmt.importKind === "type") continue;
    const name = stmt.source.value.replace(/^node:/u, "");
    for (const item of stmt.specifiers) {
      if (item.type === "ImportSpecifier" && item.importKind === "type") continue;
      const imported = item.type === "ImportSpecifier" ? nameOf(item.imported) : "default";
      if (name === "process") processKey(imported === "default" ? "env" : imported);
      if (name === "os" && imported === "homedir") environment.add("homedir");
    }
  }
  let platform = 0;
  const homeVars = new Set<string>();
  for (const node of nodesOf(
    ast,
    "MemberExpression",
    "OptionalMemberExpression",
    "VariableDeclarator",
    "ImportExpression",
    "Identifier",
    "StringLiteral",
    "TemplateElement",
    "DirectiveLiteral",
  )) {
    if (node.type === "MemberExpression" || node.type === "OptionalMemberExpression") {
      const key = property(node);
      if (isProcess(node.object)) {
        processKey(key);
        if (key === "platform") platform++;
      }
      if (key === "homedir") environment.add("homedir");
    } else if (
      node.type === "VariableDeclarator" &&
      node.id.type === "ObjectPattern" &&
      node.init &&
      isProcess(node.init)
    ) {
      for (const item of node.id.properties)
        if (item.type === "ObjectProperty") {
          if (item.key.type === "Identifier" && !item.computed) processKey(item.key.name);
          if (item.key.type === "StringLiteral") processKey(item.key.value);
        }
    } else if (
      node.type === "ImportExpression" &&
      node.source.type === "StringLiteral" &&
      ["node:process", "process"].includes(node.source.value)
    ) {
      environment.add("process.env");
    } else {
      if (node.type === "Identifier" && node.name === "homedir") environment.add("homedir");
      const text =
        node.type === "Identifier"
          ? node.name
          : node.type === "StringLiteral" || node.type === "DirectiveLiteral"
            ? node.value
            : node.type === "TemplateElement"
              ? node.value.raw
              : "";
      for (const word of text.match(/\b[A-Z][A-Z_]+\b/g) ?? []) if (HOME_VARIABLES.has(word)) homeVars.add(word);
    }
  }
  return { specs, environment: [...environment].sort(), platform, homeVars: [...homeVars].sort() };
}

const sources = files(["packages/**/*.{ts,js,mjs,cjs}", taskstate]).map((path) => ({
  path,
  pkg: path.split("/")[1] ?? "",
  ...inspect(read(path), path),
}));
test("imports use builtins, package-local files, host modules or declared package entries", () => {
  const declared = declaredDependencies();
  assert.ok(sources.some((source) => source.path === taskstate));
  const bad = sources.flatMap(({ path, pkg, specs }) =>
    specs.filter((spec) => !allowedImport(path, pkg, spec, declared[pkg] ?? [])).map((spec) => `${path}: ${spec}`),
  );
  assert.deepEqual(bad, ["packages/cli/src/install/remove.ts: ../../../../package.json"]);
});
test("import gate checks declarations, re-exports, dynamic imports and require, not text", () => {
  const file = "packages/cli/src/example.ts";
  const { specs } = inspect(
    `import 'node:fs'; export {x} from './x.ts'; export * from 'yaml'; import('@agent-whisker/core'); require('lodash'); import('@agent-whisker/core/db'); require('../../core/src/db.ts'); import('node:imaginary'); 'import("ignored")';`,
  );
  assert.deepEqual(
    specs.filter((spec) => !allowedImport(file, "cli", spec, ["yaml", "@agent-whisker/core"])),
    ["lodash", "@agent-whisker/core/db", "../../core/src/db.ts", "node:imaginary"],
  );
  assert.ok(allowedImport("packages/herdr-plugin/index.js", "herdr-plugin", "herdr", []));
  assert.ok(!allowedImport(file, "cli", "yaml", []));
});

test("only Host and crashpoints access the process environment, home or child processes", () => {
  assert.deepEqual(
    Object.fromEntries(
      sources
        .filter((source) => hostPackages.has(source.pkg) && source.environment.length)
        .map((source) => [source.path, source.environment]),
    ),
    ENVIRONMENT_ALLOWED,
  );
});
test("Host gate checks member access, destructuring and builtin imports, not launcher text", () => {
  for (const code of [
    "process.env",
    "globalThis.process.env",
    "const {env: settings} = process",
    "import {env as e} from 'node:process'",
    "import p from 'process'",
    "import * as p from 'node:process'",
  ])
    assert.deepEqual(inspect(code).environment, ["process.env"]);
  for (const code of ["process.exit(1)", "import {exit as quit} from 'node:process'"])
    assert.deepEqual(inspect(code).environment, ["process.exit"]);
  assert.deepEqual(inspect("import * as sys from 'node:os'; sys.homedir(); require('child_process');").environment, [
    "homedir",
    "node:child_process",
  ]);
  assert.deepEqual(inspect("import {homedir as home} from 'os'").environment, ["homedir"]);
  assert.deepEqual(
    inspect("import {argv} from 'node:process'; `process.env`; host.run(); // process.exit(1)").environment,
    [],
  );
});
test("core platform reads match the filesystem and default-platform exceptions exactly", () => {
  assert.deepEqual(
    Object.fromEntries(
      sources
        .filter((source) => source.pkg === "core" && source.platform)
        .map((source) => [source.path, source.platform]),
    ),
    CORE_PLATFORM_READS,
  );
  assert.equal(inspect("process.platform; `process.platform`; // process.platform").platform, 1);
});
test("only core and the read-only identity probe import SQLite", () => {
  const sqlite = (specs: string[]) => specs.includes("node:sqlite");
  assert.deepEqual(
    sources.filter((source) => source.pkg !== "core" && sqlite(source.specs)).map((source) => source.path),
    ["packages/service/src/files.ts"],
  );
  assert.ok(sqlite(inspect("import('node:sqlite')").specs) && !sqlite(inspect("'node:sqlite'").specs));
});
test("session root variable names come from core's rows, even in messages", () => {
  assert.deepEqual(
    sources
      .filter((source) => ["cli", "mcp", "service"].includes(source.pkg))
      .flatMap((source) => source.homeVars.map((name) => `${source.path}: ${name}`)),
    [],
  );
  assert.deepEqual(inspect("host.env.CODEX_HOME; `set DSH_HOME`; // CLAUDE_CONFIG_DIR").homeVars, [
    "CODEX_HOME",
    "DSH_HOME",
  ]);
});

const toolWords = (text: string) =>
  [...text.matchAll(/(?:\bmcp__[\w-]+?__|\b)((?:library|session)_[a-z][a-z_]*)/g)].map((match) => match[1] ?? "");
test("bare and prefixed tool names in client text name actual tools", () => {
  const names = new Set<string>(TOOL_DEFINITIONS.map((tool) => tool.name));
  const frozen = JSON.parse(read("tests/mcp/tool-definitions.json")) as { name: string }[];
  assert.deepEqual([...names].sort(), frozen.map((tool) => tool.name).sort());
  const clients = files([
    "packages/{cli/src,pi-extension,dsh-plugin,claude-plugin,antigravity-plugin}/**/*.{ts,js,mjs,json,md,toml,mdc}",
    taskstate,
  ]);
  const exceptions = new Set(["session_id", "session_shutdown", "session_start"]);
  const mentions = clients.flatMap((path) => toolWords(read(path)).map((word) => ({ path, word })));
  assert.deepEqual(
    mentions.filter(({ word }) => !names.has(word) && !exceptions.has(word)),
    [],
  );
  assert.deepEqual(new Set(mentions.filter(({ word }) => exceptions.has(word)).map(({ word }) => word)), exceptions);
  assert.deepEqual(toolWords("session_read mcp__whisker__library_typo not_session_word"), [
    "session_read",
    "library_typo",
  ]);
});
