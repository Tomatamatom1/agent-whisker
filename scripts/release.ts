import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const hostFiles = [
  "packages/claude-plugin/.claude-plugin/plugin.json",
  "packages/claude-plugin/.codex-plugin/plugin.json",
  "packages/antigravity-plugin/plugin.json",
];
const herdr = "packages/herdr-plugin/herdr-plugin.toml";
const read = (dir: string, path: string): string => readFileSync(join(dir, path), "utf8");
const git = (dir: string, ...args: string[]): string =>
  execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trimEnd();
const number = "(0|[1-9][0-9]*)";
const identifier = "(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)";
const semver = new RegExp(
  `^${number}\\.${number}\\.${number}(?:-(${identifier}(?:\\.${identifier})*))?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$`,
);

function parts(version: string) {
  const match = semver.exec(version);
  if (!match || match[0] !== version) throw new Error(`invalid SemVer: ${version}`);
  return { core: match.slice(1, 4).map(BigInt), pre: match[4]?.split(".") };
}

export function compare(left: string, right: string): number {
  const first = parts(left),
    second = parts(right);
  for (const [index, value] of first.core.entries()) {
    const other = second.core[index] as bigint;
    if (value !== other) return value > other ? 1 : -1;
  }
  if (!first.pre || !second.pre) return Number(!first.pre) - Number(!second.pre);
  for (const [index, value] of first.pre.entries()) {
    const other = second.pre[index];
    if (other === undefined) return 1;
    if (value === other) continue;
    const numeric = /^\d+$/u;
    if (numeric.test(value) && numeric.test(other)) return BigInt(value) > BigInt(other) ? 1 : -1;
    if (numeric.test(value) !== numeric.test(other)) return numeric.test(value) ? -1 : 1;
    return value > other ? 1 : -1;
  }
  return first.pre.length - second.pre.length;
}

function latestTag(dir: string): string | undefined {
  return git(dir, "tag", "--merged", "HEAD", "--list", "v*")
    .split("\n")
    .filter((tag) => semver.test(tag.slice(1)))
    .sort((left, right) => compare(right.slice(1), left.slice(1)))[0];
}

export function releaseVersions(dir: string) {
  const manifestVersion = (file: string): string => JSON.parse(read(dir, file)).version;
  const workspace = manifestVersion("package.json"),
    plugins = manifestVersion(hostFiles[0] as string);
  parts(workspace);
  parts(plugins);
  const manifests = git(dir, "ls-files", "-z", "--", ":(glob)packages/*/package.json").split("\0").filter(Boolean);
  if (!manifests.length) throw new Error("no tracked workspaces");
  for (const file of [...manifests, ...hostFiles]) {
    if (manifestVersion(file) !== (hostFiles.includes(file) ? plugins : workspace))
      throw new Error(`version mismatch: ${file}`);
  }
  return { workspace, plugins, manifests: ["package.json", ...manifests] };
}

function clean(dir: string) {
  const status = git(dir, "status", "--porcelain=v1", "--untracked-files=normal");
  if (status) throw new Error(`dirty worktree; commit or set aside changes first:\n${status}`);
}

export function status(dir: string): string {
  const { workspace, plugins } = releaseVersions(dir),
    tag = latestTag(dir);
  return [
    `Workspace: ${workspace} | Host plugins: ${plugins}`,
    git(dir, "status", "--short", "--branch"),
    `Latest reachable tag: ${tag ?? "(none)"}`,
    `Commits since ${tag ?? "the beginning"}:`,
    git(dir, "log", "--oneline", tag ? `${tag}..HEAD` : "HEAD") || "(none)",
    ...(tag ? [git(dir, "diff", "--stat", tag, "HEAD")].filter(Boolean) : []),
  ].join("\n");
}

export function bump(dir: string, next: string, override?: string, base = latestTag(dir)): string[] {
  clean(dir);
  const { workspace, plugins, manifests } = releaseVersions(dir);
  if (compare(next, workspace) <= 0) throw new Error(`workspace version must advance from ${workspace}`);
  if (next.includes("+")) throw new Error("npm release versions cannot retain SemVer build metadata");
  const changed =
    base &&
    git(
      dir,
      "diff",
      "--name-only",
      "-z",
      base,
      "HEAD",
      "--",
      ".claude-plugin",
      "packages/claude-plugin",
      "packages/antigravity-plugin",
    );
  const [major, minor, patch] = parts(plugins).core;
  const hostVersion = override ?? (changed ? `${major}.${minor}.${(patch as bigint) + 1n}` : undefined);
  if (hostVersion !== undefined && compare(hostVersion, plugins) <= 0)
    throw new Error(`host version must advance from ${plugins}`);

  const changes = new Map<string, string>();
  function replace(file: string, anchor: RegExp, expected: string, replacement: string) {
    const before = read(dir, file),
      matches = [...before.matchAll(anchor)];
    if (matches.length !== 1 || matches[0]?.[2] !== expected)
      throw new Error(`missing, duplicate or stale release version: ${file}`);
    changes.set(
      file,
      before.replace(anchor, (_all, prefix: string) => prefix + replacement),
    );
  }
  const json = /^(\s*"version"\s*:\s*")([^"\n]+)(?=")/gm;
  for (const file of manifests) replace(file, json, workspace, next);
  replace(herdr, /^(version\s*=\s*")([^"\n]+)(?=")/gm, workspace, next);
  replace("README.md", /^(The current release is `)([^`\n]+)(?=`)/gm, workspace, next);
  replace("README.zh-CN.md", /^(当前版本为 `)([^`\n]+)(?=`)/gm, workspace, next);
  if (hostVersion) for (const file of hostFiles) replace(file, json, plugins, hostVersion);

  const stage = mkdtempSync(join(dir, ".release-"));
  const files = [...changes.keys()];
  let installed = 0;
  try {
    for (const [index, file] of files.entries()) {
      const original = join(stage, `${index}.old`),
        updated = join(stage, String(index));
      copyFileSync(join(dir, file), original);
      copyFileSync(original, updated);
      writeFileSync(updated, changes.get(file) as string);
    }
    for (const [index, file] of files.entries()) {
      renameSync(join(stage, String(index)), join(dir, file));
      installed++;
    }
  } catch (error) {
    for (let index = installed - 1; index >= 0; index--)
      renameSync(join(stage, `${index}.old`), join(dir, files[index] as string));
    rmSync(stage, { recursive: true, force: true });
    throw error;
  }
  rmSync(stage, { recursive: true, force: true });
  return files;
}

export function verifyAuthors(dir: string): void {
  const commits = git(dir, "log", "-z", "--format=%h%x00%an <%ae>%x00%B", "HEAD", "--not", "--remotes=origin").split(
    "\0",
  );
  for (let index = 0; index < commits.length - 1; index += 3) {
    const [sha, author, body] = commits.slice(index, index + 3);
    if (author !== "Tomatamatom1 <Tomatamatom1@users.noreply.github.com>" || /^Co-Authored-By:/im.test(body ?? ""))
      throw new Error(`check author/trailers of outgoing commit ${sha}: ${author}`);
  }
}

function preflight() {
  clean(root);
  verifyAuthors(root);
  const { workspace } = releaseVersions(root);
  const run = (command: string, ...args: string[]) => execFileSync(command, args, { cwd: root, stdio: "inherit" });
  if (process.platform === "win32") run("cmd.exe", "/d", "/c", "pnpm run check");
  else run("pnpm", "run", "check");
  run(process.execPath, "scripts/code-map.ts", "--check");
  for (const action of ["pack", "check"]) run(process.execPath, "scripts/package.ts", action);
  if (spawnSync("docker", ["info"], { stdio: "ignore", timeout: 5_000 }).status !== 0) {
    console.log("Docker unavailable; optional Linux container smoke skipped.");
  } else {
    const image = `node:${read(root, ".node-version").trim()}-bookworm-slim`;
    console.log(
      `Optional Linux smoke (from repo root): docker run --rm -v "./dist/release:/artifacts:ro" ${image} sh -ec 'npm install --offline --prefix /tmp/aw /artifacts/agent-whisker-${workspace}.tgz && /tmp/aw/node_modules/.bin/agent-whisker version --json'`,
    );
  }
}

if (import.meta.main) {
  try {
    const [command, ...args] = process.argv.slice(2);
    if (command === "status" && !args.length) console.log(status(root));
    else if (command === "preflight" && !args.length) preflight();
    else if (command === "bump" && args[0] && (args.length === 1 || (args.length === 3 && args[1] === "--plugins")))
      console.log(bump(root, args[0], args[2]).join("\n"));
    else throw new Error("usage: node scripts/release.ts status | bump <version> [--plugins <version>] | preflight");
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
