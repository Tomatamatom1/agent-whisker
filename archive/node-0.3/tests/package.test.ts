import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { bundleExternalDependencies, check, pack, packDestination, toJavaScript } from "../scripts/package.ts";

const names = new Map([["@made-up/core", "packages/core"]]);
const file = "packages/cli/src/a.ts";
const targets = new Set([file, "packages/cli/src/b.ts", "packages/core/src/index.ts"]);

test("the packager rewrites only real module specifiers, without moving source lines", () => {
  const example = 'const help = `import x from "./b.ts"; from "@made-up/core"`; // import("./ghost.ts")';
  const source = [
    'import { type Host, open } from "@made-up/core";',
    "import {",
    "  type B, b",
    "} from /* comment */ './b.ts';",
    "export { b } from './b.ts'; export * from '@made-up/core';",
    "import './b.ts'; const lazy = () => import('./b.ts');",
    "import manifest from '../../../package.json' with { type: 'json' };",
    "export {default as json} from './a.json' with {type:'json'};",
    "const load = import('./b.json', {with:{type:'json'}});",
    example,
    "/* from './missing.json' */",
    "const value: number = open(b);",
    `const embedded = \`value: \${import('./b.ts')}\`;`,
    "import './\\\nb.ts';",
  ].join("\n");
  const json = new Set<string>();
  const js = toJavaScript(file, source, names, targets, json);
  assert.equal(js.split("\n").length, source.split("\n").length);
  assert.ok(js.includes(example));
  assert.equal(js.match(/"\.\.\/\.\.\/core\/src\/index\.js"/g)?.length, 2);
  assert.equal(js.match(/"\.\/b\.js"/g)?.length, 5);
  assert.ok(js.includes('import "./b.js\\\n";'));
  assert.deepEqual([...json].sort(), ["package.json", "packages/cli/src/a.json", "packages/cli/src/b.json"]);
  for (const bad of ["import './c.ts'", "import('@made-up/other')", "export * from '@made-up/core/src/db'"])
    assert.throws(() => toJavaScript(file, bad, names, targets), /not converted|no workspace/);
});

test("bundle follows each workspace's installed graph and preserves conflicting transitive versions", (t) => {
  const root = mkdtempSync(join(tmpdir(), "bundle-graph-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stage = join(root, "stage");
  const manifest = (path: string, name: string, version: string, dependencies = {}) => {
    const dir = join(root, path);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name, version, dependencies }));
    writeFileSync(join(dir, "index.js"), `module.exports = '${version}'`);
  };
  manifest("cli", "cli", "1.0.0", { core: "workspace:*", reader: "2.0.0" });
  manifest("core", "core", "1.0.0", { "@scope/writer": "1.0.0" });
  manifest("cli/node_modules/reader", "reader", "2.0.0", { shared: "^2.0.0" });
  manifest("core/node_modules/@scope/writer", "@scope/writer", "1.0.0", { shared: "^1.0.0" });
  manifest("cli/node_modules/shared", "shared", "2.1.0", { reader: "2.0.0" });
  manifest("core/node_modules/shared", "shared", "1.2.0");
  const dirs = new Map([
    ["cli", "cli"],
    ["core", "core"],
  ]);
  assert.deepEqual(bundleExternalDependencies(stage, dirs, ["cli", "core"], root), {
    reader: "2.0.0",
    "@scope/writer": "1.0.0",
  });
  for (const [parent, version] of [
    ["reader", "2.1.0"],
    ["@scope/writer", "1.2.0"],
  ] as const) {
    const path = `node_modules/${parent}/node_modules/shared/package.json`;
    assert.equal(JSON.parse(readFileSync(join(stage, path), "utf8")).version, version);
  }
  manifest("cli", "cli", "1.0.0", { reader: "1.0.0" });
  assert.throws(() => bundleExternalDependencies(stage, dirs, ["cli"], root), /installed reader@2.0.0, expected 1.0.0/);
});

test("pack refuses checkout children, including two-dot names and symlinked parents", (t) => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "pack-dest-")));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const checkout = join(tmp, "repo"),
    alias = join(tmp, "alias");
  mkdirSync(checkout);
  symlinkSync(checkout, alias, "junction");
  for (const dest of [checkout, join(checkout, "..hidden"), join(alias, "not-created")])
    assert.throws(() => packDestination(checkout, dest), /inside the checkout/);
  assert.equal(packDestination(checkout, join(tmp, "out")), join(tmp, "out"));
  const release = join(checkout, "dist", "release");
  assert.equal(packDestination(checkout, release), release);
  mkdirSync(join(checkout, "dist"));
  symlinkSync(checkout, release, "junction");
  assert.throws(() => packDestination(checkout, release), /inside the checkout/);
});

test("offline npm install loads all converted modules and runs CLI and MCP with both runtime packages", {
  timeout: 300_000,
}, async (t) => {
  const out = mkdtempSync(join(tmpdir(), "agent-whisker-pack-test-"));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  const packed = pack(out);
  assert.ok(packed.size < 5 * 1024 * 1024, `expected tarball under 5 MiB, got ${packed.size} bytes`);
  for (const imported of ["package.json", "packages/cli/package.json", "packages/mcp/package.json"])
    assert.ok(packed.jsonImports.includes(imported));
  const checked = await check(packed.tarball);
  assert.ok(Number(checked.modules) > 100);
  const runtime = (pkg: string) =>
    JSON.parse(readFileSync(join(import.meta.dirname, `../packages/${pkg}/package.json`), "utf8")).dependencies;
  assert.deepEqual(checked.dependencies, { "jieba-wasm": runtime("core")["jieba-wasm"], yaml: runtime("cli").yaml });
});
