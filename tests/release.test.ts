import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs, { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import { bump, compare, releaseVersions, status, verifyAuthors } from "../scripts/release.ts";

const { parse } = createRequire(new URL("../packages/cli/package.json", import.meta.url))("yaml");
const workflow = (name: string) =>
  parse(readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), "utf8"));

const hosts = [
  "packages/claude-plugin/.claude-plugin/plugin.json",
  "packages/claude-plugin/.codex-plugin/plugin.json",
  "packages/antigravity-plugin/plugin.json",
];
const toml = "packages/herdr-plugin/herdr-plugin.toml";
const expectedAuthor = "Tomatamatom1 <Tomatamatom1@users.noreply.github.com>";

function repo(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "release-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "core.hooksPath=disabled",
        "-c",
        "core.autocrlf=false",
        "-c",
        "commit.gpgSign=false",
        "-c",
        "user.name=Tomatamatom1",
        "-c",
        "user.email=Tomatamatom1@users.noreply.github.com",
        ...args,
      ],
      {
        cwd: dir,
        encoding: "utf8",
        env: { ...process.env, GIT_CONFIG_GLOBAL: join(dir, "no-global-config"), GIT_CONFIG_NOSYSTEM: "1" },
      },
    ).trim();
  const write = (file: string, text: string) => {
    mkdirSync(join(dir, dirname(file)), { recursive: true });
    writeFileSync(join(dir, file), text);
  };
  const read = (file: string) => readFileSync(join(dir, file), "utf8");
  const commit = (message: string, author = expectedAuthor) => {
    git("add", ".");
    git("commit", "--allow-empty", `--author=${author}`, "-qm", message);
  };
  git("init", "-qb", "main");
  for (const file of ["package.json", "packages/herdr-plugin/package.json", ...hosts])
    write(file, `{\n  "version": "${hosts.includes(file) ? "7.8.9" : "2.3.4"}"\n}\n`);
  write(toml, 'version = "2.3.4"\nmin_herdr_version = "1.0.0"\n');
  write("README.md", "The current release is `2.3.4`. Historically `1.0.0`.\n");
  write("README.zh-CN.md", "当前版本为 `2.3.4`，历史版本 `1.0.0`。\n");
  commit("fixture");
  const base = git("rev-parse", "HEAD");
  return { dir, git, read, write, commit, base };
}

test("the shipped workspace and host manifests agree on valid SemVer versions", () => {
  releaseVersions(join(import.meta.dirname, ".."));
});

test("release status and a workspace-only bump preserve historical text, host and minimum versions", (t) => {
  const { dir, git, read } = repo(t);
  assert.match(status(dir), /2\.3\.4.*7\.8\.9[\s\S]*main[\s\S]*\(none\)[\s\S]*fixture/);
  assert.equal(bump(dir, "2.10.0-rc.1").length, 5);
  assert.equal(JSON.parse(read("packages/herdr-plugin/package.json")).version, "2.10.0-rc.1");
  assert.equal(read(toml), 'version = "2.10.0-rc.1"\nmin_herdr_version = "1.0.0"\n');
  assert.match(read("README.zh-CN.md"), /`2\.10\.0-rc\.1`.*`1\.0\.0`/);
  assert.match(read("README.md"), /`2\.10\.0-rc\.1`.*`1\.0\.0`/);
  for (const file of hosts) assert.equal(JSON.parse(read(file)).version, "7.8.9");
  assert.match(git("status", "--porcelain"), /README/);
});

test("host payload changes bump the independent patch, explicit versions advance all three hosts", (t) => {
  const { dir, base, commit, write, read } = repo(t);
  write("packages/antigravity-plugin/hooks/run", "changed");
  commit("change shipped hook");
  bump(dir, "2.4.0", undefined, base);
  for (const file of hosts) assert.equal(JSON.parse(read(file)).version, "7.8.10");
  commit("release");
  bump(dir, "2.4.1", "8.0.0");
  for (const file of hosts) assert.equal(JSON.parse(read(file)).version, "8.0.0");
});

test("dirty trees, invalid or non-increasing versions and stale bilingual anchors change nothing", (t) => {
  const { dir, git, write, commit } = repo(t);
  for (const value of ["2.3.4", "2.3.3", "2.03.5", "2.3.5-01", "2.4.0+build", "v2.4.0"])
    assert.throws(() => bump(dir, value));
  assert.throws(() => bump(dir, "3.0.0", "7.0.0"));
  assert.equal(git("status", "--porcelain"), "");
  write("note", "not staged");
  assert.throws(() => bump(dir, "4.0.0"), /dirty/);
  git("add", "note");
  assert.throws(() => bump(dir, "4.0.0"), /dirty/);
  write("README.zh-CN.md", "当前版本为 `1.0.0`。\n");
  commit("stale line");
  assert.throws(() => bump(dir, "4.0.0"), /README.zh-CN/);
  assert.equal(git("status", "--porcelain"), "");
  assert.ok(compare("2.3.4-rc.10", "2.3.4-rc.2") > 0);
  assert.ok(compare("2.3.4-rc.10", "2.3.4") < 0);
});

test("a write failure after the first replacement restores the whole release", (t) => {
  const { dir, git } = repo(t);
  const rename = fs.renameSync;
  const failOnce = t.mock.method(fs, "renameSync", (from: string, to: string) => {
    if (to === join(dir, "packages/herdr-plugin/package.json")) throw new Error("simulated locked manifest");
    rename(from, to);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => bump(dir, "3.0.0"), /simulated locked manifest/);
  } finally {
    failOnce.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(git("status", "--porcelain"), "");
});

test("author and trailer checks cover all outgoing commits but not origin history", (t) => {
  const { dir, git, commit } = repo(t);
  commit("old", "Previous Contributor <previous@example.invalid>");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  commit("one");
  commit("two");
  verifyAuthors(dir);
  commit("three\n\nCo-authored-by: Other <other@example.invalid>");
  commit("four");
  assert.throws(() => verifyAuthors(dir), /author\/trailers/);
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  commit("five", "Unexpected <other@example.invalid>");
  assert.throws(() => verifyAuthors(dir), /Unexpected/);
});

test("the npm environment depends on reusable CI; release write permission comes only after publication", () => {
  const { jobs } = workflow("release");
  assert.equal(jobs.ci.uses, "./.github/workflows/ci.yml");
  assert.equal(jobs.ci.with.full, true);
  assert.deepEqual(jobs.publish.needs, ["ci"]);
  assert.equal(jobs.publish.if, undefined);
  assert.equal(jobs.publish.environment, "npm");
  assert.equal(jobs.publish.permissions.contents, "read");
  assert.equal(jobs["github-release"].needs, "publish");
  assert.deepEqual(jobs["github-release"].permissions, { contents: "write" });
  const ci = workflow("ci");
  assert.ok(ci.on.workflow_call.inputs.full);
  assert.equal(ci.jobs["check-windows"]["runs-on"], "windows-latest");
  assert.equal(ci.jobs["check-macos"]["runs-on"], "macos-latest");
});

test("the actual release step promotes a newer stable tag, never a backport or preview; lookup failure stops it", () => {
  const body: string = workflow("release").jobs["github-release"].steps[0].run;
  const stub =
    'gh() { if [[ "$1" == api ]]; then printf "%s\\n" "$PUBLISHED"; return "$API_STATUS"; fi; printf "%s\\n" "$@"; }';
  for (const [tag, latest, apiStatus] of [
    ["v2.10.0", true, 0],
    ["v2.8.1", false, 0],
    ["v3.0.0-rc.1", false, 1],
    ["v3.0.0", false, 1],
  ] as const) {
    const result = spawnSync("bash", ["-c", `${stub}\n${body}`], {
      encoding: "utf8",
      env: {
        ...process.env,
        BASH_ENV: "",
        GH_REPO: "fixture/repo",
        GITHUB_REF_NAME: tag,
        API_STATUS: String(apiStatus),
        PUBLISHED: "v2.9.0\nv1.12.0",
      },
    });
    const preview = tag.includes("-");
    assert.equal(result.status, preview ? 0 : apiStatus, result.stderr || String(result.error));
    if (result.status !== 0) assert.equal(result.stdout, "");
    else
      assert.deepEqual(result.stdout.trim().split(/\r?\n/), [
        "release",
        "create",
        tag,
        "--verify-tag",
        "--generate-notes",
        ...(preview ? ["--prerelease"] : []),
        `--latest=${latest}`,
      ]);
  }
});
