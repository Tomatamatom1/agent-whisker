// Checks the code map against an isolated fake repository; never reads reference sources or sessions on this machine.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { tempRoot } from "./cli/cli-helpers.ts";

/** Why the tests named with it are skipped on Windows. */
const SHELL_STUB = process.platform === "win32" && "the stub program is a shell script, which Windows cannot start";

function fixture(path: string, existing = true) {
  const root = mkdtempSync(join(tmpdir(), "code-map-"));
  mkdirSync(join(root, "scripts"));
  mkdirSync(join(root, "docs"));
  copyFileSync(join(import.meta.dirname, "../scripts/code-map.ts"), join(root, "scripts/code-map.ts"));
  writeFileSync(join(root, "docs/code-map.anchors.tsv"), `Test\t${path}\tneedle\tnote\n`);
  const map = `<!-- anchors:begin -->\n\n### Test\n\n| Location | What is there, and how it is used here |\n| --- | --- |\n${existing ? `| \`${path}:7\` | note |\n` : ""}\n<!-- anchors:end -->\n`;
  writeFileSync(join(root, "docs/code-map.md"), map);
  return {
    root,
    map,
    run: (...args: string[]) =>
      spawnSync(process.execPath, [join(root, "scripts/code-map.ts"), ...args], {
        encoding: "utf8",
        timeout: 10_000,
        env: { ...process.env, REFERENCE_DIR: join(root, "absent"), PI_PKG_DIR: join(root, "no-pi") },
      }),
  };
}

for (const path of ["reference/project/file.ts", "@pi/file.ts"]) {
  test(`unavailable external source reuses row: ${path}`, () => {
    const f = fixture(path);
    try {
      for (const args of [["--check"], []]) {
        const result = f.run(...args);
        assert.equal(result.status, 0, result.stderr);
        assert.match(result.stderr, /1 anchors not verified/);
        assert.equal(readFileSync(join(f.root, "docs/code-map.md"), "utf8"), f.map);
      }
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });
}

test("missing repo file remains an error", () => {
  const f = fixture("missing.ts");
  try {
    const result = f.run("--check");
    assert.equal(result.status, 1);
    assert.match(result.stderr, /missing file: missing.ts/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("unavailable external source without matching row remains an error", () => {
  const f = fixture("reference/project/file.ts", false);
  try {
    const result = f.run("--check");
    assert.equal(result.status, 1);
    assert.match(result.stderr, /no existing row/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("available reference project stays strict and resolves matching anchors", () => {
  const f = fixture("reference/project/file.ts");
  try {
    mkdirSync(join(f.root, "absent"));
    assert.equal(f.run("--check").status, 0);
    mkdirSync(join(f.root, "absent/project"));
    assert.match(f.run("--check").stderr, /missing file/);
    writeFileSync(join(f.root, "absent/project/file.ts"), "wrong\n");
    assert.match(f.run("--check").stderr, /no match/);
    writeFileSync(join(f.root, "absent/project/file.ts"), `${"\n".repeat(6)}needle\n`);
    const result = f.run("--check");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("code map discovers global pi and honors an explicit package path", { skip: SHELL_STUB }, (t) => {
  const root = tempRoot(t);
  for (const name of ["scripts", "docs", "bin", "global/@earendil-works/pi-coding-agent", "override"]) {
    mkdirSync(join(root, name), { recursive: true });
  }
  const script = join(root, "scripts/code-map.ts");
  writeFileSync(script, readFileSync(join(import.meta.dirname, "../scripts/code-map.ts")));
  writeFileSync(join(root, "docs/code-map.anchors.tsv"), "pi\t@pi/anchor.txt\t^anchor$\tfixture\n");
  writeFileSync(join(root, "docs/code-map.md"), "<!-- anchors:begin -->\n<!-- anchors:end -->\n");
  const pi = join(root, "global/@earendil-works/pi-coding-agent");
  writeFileSync(join(pi, "anchor.txt"), "anchor\n");
  writeFileSync(join(root, "override/anchor.txt"), "anchor\n");
  writeFileSync(
    join(root, "bin/npm"),
    '#!/bin/sh\n[ "$1 $2" = "root -g" ] || exit 2\nprintf "%s\\n" "$FAKE_GLOBAL"\n',
    { mode: 0o755 },
  );
  const run = (env: NodeJS.ProcessEnv) =>
    spawnSync(process.execPath, [script], {
      env,
      encoding: "utf8",
      timeout: 15_000,
      killSignal: "SIGKILL",
    });
  const discovered = run({ PATH: join(root, "bin"), FAKE_GLOBAL: join(root, "global") });
  assert.equal(discovered.status, 0, discovered.stderr);
  assert.match(discovered.stdout, /code map: wrote 1 anchors/);
  const overridden = run({ PATH: "", PI_PKG_DIR: join(root, "override") });
  assert.equal(overridden.status, 0, overridden.stderr);
  const missing = run({ PATH: "" });
  assert.equal(missing.status, 0, missing.stderr);
  assert.match(missing.stderr, /1 anchors not verified/);
  assert.match(missing.stderr, /npm discovery failed/);
  writeFileSync(join(root, "docs/code-map.md"), "<!-- anchors:begin -->\n<!-- anchors:end -->\n");
  const noPreviousRow = run({ PATH: "" });
  assert.equal(noPreviousRow.status, 1);
  assert.match(noPreviousRow.stderr, /no existing row/);
});
