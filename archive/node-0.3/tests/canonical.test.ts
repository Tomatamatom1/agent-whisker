import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { join, posix, sep } from "node:path";
import { test } from "node:test";
import { type Expression, parse } from "@babel/parser";
import { exportedNames, nameOf, nodesOf, type Statement } from "../scripts/syntax.ts";

const root = join(import.meta.dirname, "..");
const isPackage = (path: string) => path.startsWith("packages/");
const isSurface = (path: string) => /^packages\/(?:core|mcp|cli|service)\/src\//u.test(path);
function resolveModule(path: string, spec: string) {
  if (spec.startsWith("./") || spec.startsWith("../")) return posix.join(posix.dirname(path), spec);
  if (/^@agent-whisker\/[\w-]+$/u.test(spec)) return `packages/${spec.split("/")[1]}/src/index.ts`;
  return null;
}

const metadata = new Set([
  "start",
  "end",
  "loc",
  "extra",
  "typeAnnotation",
  "returnType",
  "typeParameters",
  "leadingComments",
  "innerComments",
  "trailingComments",
]);
function implementations(body: Statement[]) {
  const found: { name: string; key: string }[] = [];
  type FunctionLike =
    | Extract<Expression, { type: "FunctionExpression" | "ArrowFunctionExpression" }>
    | Extract<Statement, { type: "FunctionDeclaration" }>
    | Extract<
        Extract<Statement, { type: "ClassDeclaration" }>["body"]["body"][number],
        { type: "ClassMethod" | "ClassPrivateMethod" }
      >;
  function add(name: string, fn: FunctionLike) {
    const structure = JSON.stringify([fn.async, fn.generator, fn.body], (key, value: unknown) =>
      metadata.has(key) ? undefined : value,
    );
    found.push({ name, key: `${name}\0${structure}` });
  }
  for (const stmt of body) {
    const decl =
      stmt.type === "ExportNamedDeclaration" || stmt.type === "ExportDefaultDeclaration" ? stmt.declaration : stmt;
    if (decl?.type === "FunctionDeclaration") add(decl.id?.name ?? "default", decl);
    if (
      stmt.type === "ExportDefaultDeclaration" &&
      (decl?.type === "ArrowFunctionExpression" || decl?.type === "FunctionExpression")
    )
      add("default", decl);
    if (decl?.type === "VariableDeclaration")
      for (const { id, init } of decl.declarations) {
        if (
          id.type === "Identifier" &&
          (init?.type === "ArrowFunctionExpression" || init?.type === "FunctionExpression")
        )
          add(id.name, init);
      }
    if (decl?.type === "ClassDeclaration")
      for (const method of decl.body.body) {
        if (method.type !== "ClassMethod" && method.type !== "ClassPrivateMethod") continue;
        const key = method.key;
        if (key.type === "PrivateName") add(`#${key.id.name}`, method);
        else if (key.type === "StringLiteral" || (key.type === "Identifier" && !method.computed))
          add(nameOf(key), method);
      }
  }
  return found;
}

function analyze(path: string, source: string) {
  const ast = parse(source, {
    sourceType: "module",
    plugins: ["typescript"],
    attachComment: false,
    sourceFilename: path,
  }).program;
  const names = new Set<string>(),
    stars: string[] = [],
    uses = new Map<string, Set<string>>();
  const namespaces = new Map<string, { target: string; members: Set<Extract<Expression, { type: "Identifier" }>> }>();
  function use(spec: string, ...requested: string[]) {
    const target = resolveModule(path, spec);
    if (!target) return null;
    const set = uses.get(target) ?? new Set<string>();
    for (const name of requested) set.add(name);
    uses.set(target, set);
    return target;
  }
  for (const stmt of ast.body) {
    for (const name of exportedNames(stmt)) names.add(name);
    if (stmt.type === "ExportNamedDeclaration") {
      for (const item of stmt.specifiers) {
        if (stmt.source) use(stmt.source.value, item.type === "ExportSpecifier" ? nameOf(item.local) : "*");
      }
      if (stmt.source) use(stmt.source.value);
    }
    if (stmt.type === "ExportAllDeclaration") {
      const target = use(stmt.source.value);
      if (target) stars.push(target);
    }
    if (stmt.type === "ImportDeclaration") {
      const target = use(stmt.source.value);
      if (!target) continue;
      for (const item of stmt.specifiers) {
        if (item.type === "ImportNamespaceSpecifier")
          namespaces.set(item.local.name, { target, members: new Set([item.local]) });
        else use(stmt.source.value, item.type === "ImportDefaultSpecifier" ? "default" : nameOf(item.imported));
      }
    }
  }
  const staticTargets = [...uses.keys()];
  for (const node of nodesOf(
    ast,
    "ImportExpression",
    "TSImportType",
    "MemberExpression",
    "OptionalMemberExpression",
    "TSQualifiedName",
  )) {
    if (node.type === "ImportExpression" || node.type === "TSImportType") {
      if (node.source.type === "StringLiteral") use(node.source.value, "*");
      continue;
    }
    const object = node.type === "TSQualifiedName" ? node.left : node.object;
    const key =
      node.type === "TSQualifiedName"
        ? node.right.name
        : node.property.type === "StringLiteral"
          ? node.property.value
          : !node.computed && node.property.type === "Identifier"
            ? node.property.name
            : null;
    if (object.type !== "Identifier") continue;
    const ns = namespaces.get(object.name);
    if (ns) {
      ns.members.add(object);
      uses.get(ns.target)?.add(key ?? "*");
    }
  }
  if (namespaces.size)
    for (const id of nodesOf(ast, "Identifier")) {
      const ns = namespaces.get(id.name);
      if (ns && !ns.members.has(id)) uses.get(ns.target)?.add("*");
    }
  return { path, names, stars, uses, staticTargets, functions: isPackage(path) ? implementations(ast.body) : [] };
}
type Source = ReturnType<typeof analyze>;
const sources = globSync(
  ["{packages,tests,scripts,evals}/**/*.{ts,js,mjs,cjs}", "packages/claude-plugin/bin/taskstate"],
  { cwd: root, exclude: ["**/node_modules"] },
).map((file) => analyze(file.split(sep).join("/"), readFileSync(join(root, file), "utf8")));

function duplicates(sources: Source[]) {
  const groups = new Map<string, { name: string; paths: Set<string> }>();
  for (const { path, functions } of sources)
    for (const { key, name } of functions) {
      const group = groups.get(key) ?? { name, paths: new Set<string>() };
      group.paths.add(path);
      groups.set(key, group);
    }
  return [...groups.values()]
    .filter((group) => group.paths.size > 1)
    .map(({ name, paths }) => `${name}: ${[...paths].sort().join(", ")}`)
    .sort();
}
const DUPLICATE_ALLOWED = [
  "counted: packages/cli/src/command.ts, packages/mcp/src/tools/text.ts",
  "windowsLaunch: packages/claude-plugin/bin/windows-launch.mjs, packages/dsh-plugin/index.js, packages/pi-extension/src/extension.ts",
];
test("same-named implementations in different files match only the known copies", () => {
  assert.deepEqual(duplicates(sources), DUPLICATE_ALLOWED);
});
test("duplicate bodies ignore layout, comments and types, not literal contents", () => {
  const left = analyze("packages/a.ts", `export function run(){return 'x y'}; class Example { copy(){ return 1; } }`);
  const right = analyze(
    "packages/b.ts",
    `function run() { /* layout */ return "xy"; } class Other { copy(): number {return 1} }`,
  );
  assert.deepEqual(duplicates([left, right]), ["copy: packages/a.ts, packages/b.ts"]);
});

function deadExports(sources: Source[]) {
  const exported = new Map(sources.map((source) => [source.path, new Set(source.names)]));
  let changed: boolean;
  do {
    changed = false;
    for (const { path, stars } of sources) {
      const names = exported.get(path);
      if (!names) continue;
      for (const target of stars)
        for (const name of exported.get(target) ?? [])
          if (name !== "default" && !names.has(name)) {
            names.add(name);
            changed = true;
          }
    }
  } while (changed);
  const used = new Map<string, Set<string>>();
  for (const { path, stars, uses } of sources)
    for (const [target, requested] of uses) {
      if (path === target || !isSurface(target)) continue;
      if (target.endsWith("/src/index.ts") && path.startsWith(`${posix.dirname(target)}/`)) continue;
      const taken = used.get(target) ?? new Set<string>();
      if (stars.includes(target))
        for (const name of exported.get(target) ?? []) if (name !== "default") taken.add(name);
      for (const name of requested) taken.add(name);
      used.set(target, taken);
    }
  return [...exported]
    .filter(([path]) => isSurface(path))
    .flatMap(([path, names]) =>
      [...names]
        .filter((name) => !used.get(path)?.has("*") && !used.get(path)?.has(name))
        .map((name) => `${path}: ${name}`),
    )
    .sort();
}
const DEAD_ALLOWED: string[] = [];
test("package exports have consumers; public entries need callers outside their own source tree", () => {
  assert.deepEqual(deadExports(sources), DEAD_ALLOWED);
});
test("dead exports follow named, namespace, dynamic and transitive star imports but stars exclude default", () => {
  const base = "packages/core/src/";
  const graph = [
    analyze(`${base}index.ts`, `export * from './mid.ts'`),
    analyze(`${base}mid.ts`, `export * from './other.ts'`),
    analyze(`${base}other.ts`, `export * from './leaf.ts'`),
    analyze(
      `${base}leaf.ts`,
      `export {original as renamed} from './dynamic.ts'; export interface Shape {} export type Kind = 2; export class Gone {} export default 1;`,
    ),
    analyze(`${base}dynamic.ts`, `export const original = 1, extra = 0;`),
    analyze(`${base}local.ts`, `import {Gone} from './index.ts'`),
    analyze(
      "tests/use.ts",
      `import * as ns from '@agent-whisker/core'; type T = ns.Shape; ns['renamed']; import type {Kind as K} from '@agent-whisker/core'; import('../${base}dynamic.ts');`,
    ),
  ];
  assert.deepEqual(deadExports(graph), [`${base}index.ts: Gone`, `${base}leaf.ts: default`]);
});

function cycles(sources: Source[]) {
  const graph = new Map(sources.map((source) => [source.path, source.staticTargets]));
  const indices = new Map<string, number>(),
    stack: string[] = [],
    active = new Set<string>(),
    result: string[][] = [];
  const visit = (path: string): number => {
    const index = indices.size;
    let low = index;
    indices.set(path, index);
    stack.push(path);
    active.add(path);
    for (const next of graph.get(path) ?? []) {
      if (!graph.has(next)) continue;
      const known = indices.get(next);
      if (known === undefined) low = Math.min(low, visit(next));
      else if (active.has(next)) low = Math.min(low, known);
    }
    if (low === index) {
      const component = stack.splice(stack.lastIndexOf(path));
      for (const member of component) active.delete(member);
      if (component.length > 1 || graph.get(path)?.includes(path)) result.push(component.sort());
    }
    return low;
  };
  for (const path of graph.keys()) if (!indices.has(path)) visit(path);
  return result.sort();
}
const CORE_CYCLE_ALLOWED = [["packages/core/src/encoding.ts", "packages/core/src/ids.ts"]];
test("core's static imports, including type imports, form only the known encoding/ids component", () => {
  assert.deepEqual(
    cycles(sources.filter((source) => source.path.startsWith("packages/core/src/"))),
    CORE_CYCLE_ALLOWED,
  );
});
test("cycles include type imports, re-exports and side effects, not string literals or lazy imports", () => {
  assert.deepEqual(
    cycles([
      analyze("a.ts", `import type {B} from './b.ts'`),
      analyze("b.ts", `export type {C as B} from './c.ts'`),
      analyze("c.ts", `import './a.ts'; export type C = number`),
      analyze("d.ts", `import('./d.ts'); 'import "./d.ts"'`),
    ]),
    [["a.ts", "b.ts", "c.ts"]],
  );
});
