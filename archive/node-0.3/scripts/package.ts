// The npm package of the whole tool: `pack` builds it from this checkout's tracked files,
// `check` installs a tarball into a made-up prefix and home and runs it there against the checkout.
// Node refuses TypeScript under node_modules, so the CLI and the workspaces it depends on ship as JavaScript made by
// Node's own type stripper, every other tracked file under packages/ as it is; names and the version come from the
// manifests and constants, so a rename changes nothing here. Only the ignored release directory is used in the checkout; nothing reads the
// person's npm configuration, store or home, and nothing contacts a registry.
//
// usage: node scripts/package.ts pack [directory] | check [tarball] (default: dist/release at the workspace version)
import assert from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { findPackageJSON, stripTypeScriptTypes } from "node:module";
import { tmpdir, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { parse } from "@babel/parser";
import { LAUNCHER_NAME } from "../packages/cli/src/install/external.ts";
import { moduleLiterals } from "./syntax.ts";

/** The systems npm installs the package on (the manifest's `os`). */
const PLATFORMS = ["darwin", "linux", "win32"] as const;

const ROOT = resolve(import.meta.dirname, "..");
/** The CLI's workspace, whose dependencies on other workspaces decide what is converted. */
const CLI_DIR = "packages/cli";
/** The CLI's entry, as the launcher and npm's bin run it in the package. */
const ENTRY = `${CLI_DIR}/src/main.js`;
const TASKSTATE = "packages/claude-plugin/bin/taskstate";
/** Files outside packages/ that the package holds. */
const ROOT_FILES = [".claude-plugin/marketplace.json", "README.md", "README.zh-CN.md", "LICENSE"];
/** Deadline for each child: npm, the command, a server. */
const CHILD_MS = 60_000;

type Manifest = Record<string, unknown>;

function manifestAt(path: string): Manifest {
  const value: unknown = JSON.parse(readFileSync(path, "utf8"));
  assert.ok(typeof value === "object" && value !== null && !Array.isArray(value), `${path} is not a JSON object`);
  return value as Manifest;
}

function text(manifest: Manifest, key: string, where: string): string {
  const value = manifest[key];
  assert.equal(typeof value, "string", `${where} has no ${key}`);
  return value as string;
}

/** The checkout's tracked files, as repository-relative paths with `/`. */
function trackedFiles(): string[] {
  const listed = spawnSync("git", ["-C", ROOT, "ls-files", "-z"], { encoding: "utf8", timeout: CHILD_MS });
  assert.equal(listed.status, 0, `git ls-files failed: ${listed.stderr}`);
  return listed.stdout.split("\0").filter((file) => file !== "");
}

/**
 * The workspaces by name (`@scope/name` → `packages/<dir>`), and those converted to JavaScript: the CLI's and the ones
 * it depends on, directly or not.
 */
function workspaces(): { dirs: Map<string, string>; converted: string[] } {
  const dirs = new Map<string, string>();
  const deps = new Map<string, string[]>();
  for (const dir of readdirSync(join(ROOT, "packages"))) {
    const path = join(ROOT, "packages", dir, "package.json");
    if (!existsSync(path)) continue;
    const manifest = manifestAt(path);
    const name = text(manifest, "name", path);
    dirs.set(name, `packages/${dir}`);
    deps.set(`packages/${dir}`, Object.keys((manifest.dependencies as Manifest | undefined) ?? {}));
  }
  const converted = new Set<string>();
  const visit = (dir: string): void => {
    if (converted.has(dir)) return;
    converted.add(dir);
    for (const name of deps.get(dir) ?? []) {
      const found = dirs.get(name);
      if (found !== undefined) visit(found);
    }
  };
  visit(CLI_DIR);
  return { dirs, converted: [...converted].sort() };
}

/** The TypeScript files converted to JavaScript: each converted workspace's src/. */
function convertedFiles(files: readonly string[], converted: readonly string[]): string[] {
  return files.filter((file) => file.endsWith(".ts") && converted.some((dir) => file.startsWith(`${dir}/src/`)));
}

export function toJavaScript(
  file: string,
  source: string,
  names: ReadonlyMap<string, string>,
  targets: ReadonlySet<string>,
  json = new Set<string>(),
): string {
  let js = stripTypeScriptTypes(source);
  const dir = posix.dirname(file);
  const program = parse(js, { sourceType: "module", plugins: ["typescript"], attachComment: false }).program;
  const literals = [...moduleLiterals(program)].sort((left, right) => right.start - left.start);
  for (const { value: spec, start, end } of literals) {
    let rewritten: string;
    if (spec.startsWith("./") || spec.startsWith("../")) {
      const target = posix.join(dir, spec);
      if (spec.endsWith(".json")) json.add(target);
      if (!spec.endsWith(".ts")) continue;
      assert.ok(targets.has(target), `${file}: ${spec} names ${target}, which is not converted`);
      rewritten = `${spec.slice(0, -3)}.js`;
    } else {
      const ws = names.get(spec);
      if (!ws) {
        assert.ok(
          ![...names.keys()].some((name) => name.startsWith("@") && spec.startsWith(`${name.split("/")[0]}/`)),
          `${file}: ${spec} is no workspace`,
        );
        continue;
      }
      assert.ok(targets.has(`${ws}/src/index.ts`), `${file}: ${spec} has no converted entry`);
      const path = posix.relative(dir, `${ws}/src/index.js`);
      rewritten = path.startsWith("../") ? path : `./${path}`;
    }
    const breaks = js.slice(start, end).match(/\r\n|[\r\n\u2028\u2029]/gu) ?? [];
    js =
      js.slice(0, start) +
      JSON.stringify(rewritten).slice(0, -1) +
      breaks.map((line) => `\\${line}`).join("") +
      '"' +
      js.slice(end);
  }
  return js;
}

export function bundleExternalDependencies(
  stage: string,
  dirs: ReadonlyMap<string, string>,
  converted: readonly string[],
  root = ROOT,
): Record<string, string> {
  const direct = new Map<string, string>();
  const versions: Record<string, string> = {};
  const dependencies = (dir: string) =>
    (manifestAt(join(dir, "package.json")).dependencies ?? {}) as Record<string, string>;
  for (const ws of converted) {
    for (const [name, wanted] of Object.entries(dependencies(join(root, ws)))) {
      if (dirs.has(name)) continue;
      const source = realpathSync(join(root, ws, "node_modules", name));
      const version = text(manifestAt(join(source, "package.json")), "version", name);
      assert.equal(version, wanted, `${ws}: installed ${name}@${version}, expected ${wanted}`);
      if (direct.has(name)) assert.equal(versions[name], version, `conflicting direct versions of ${name}`);
      direct.set(name, source);
      versions[name] = version;
    }
  }
  const nonNodeJieba = new Set(["bundler", "deno", "web"]);
  const copy = (pkgName: string, source: string, dest: string, visible: ReadonlyMap<string, string>) => {
    cpSync(source, join(stage, dest), {
      recursive: true,
      filter: (path) => {
        if (basename(path) === "node_modules") return false;
        if (pkgName === "jieba-wasm" && basename(dirname(path)) === "pkg" && nonNodeJieba.has(basename(path))) {
          return false;
        }
        return true;
      },
    });
    const children = new Map<string, string>();
    for (const name of Object.keys(dependencies(source))) {
      const manifest = findPackageJSON(name, pathToFileURL(join(source, "package.json")));
      assert.ok(manifest, `${source}: cannot resolve dependency ${name}`);
      const actual = realpathSync(dirname(manifest));
      if (visible.get(name) !== actual) children.set(name, actual);
    }
    const next = new Map([...visible, ...children]);
    for (const [name, actual] of children) copy(name, actual, posix.join(dest, "node_modules", name), next);
  };
  for (const [name, source] of direct) copy(name, source, posix.join("node_modules", name), direct);
  return versions;
}

/** The npm that came with this Node: its npm-cli.js, run on process.execPath (no shell, no PATH lookup). */
function npmCli(): string {
  const bin = dirname(process.execPath);
  const candidates = [
    join(bin, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
    join(bin, "node_modules", "npm", "bin", "npm-cli.js"),
  ];
  const found = candidates.find((path) => existsSync(path));
  assert.ok(found !== undefined, `no npm beside ${process.execPath}`);
  return found;
}

/**
 * Runs npm with a made-up home, cache and user and global configuration under work, offline, from work, with no
 * inherited npm setting (pnpm sets npm_config_* for its scripts): it reads nothing of the person's npm.
 */
function npm(work: string, args: readonly string[]): string {
  // The switches go in the environment: given as flags, npm 11.20 took about five seconds longer per command here.
  const env: Record<string, string> = {
    HOME: join(work, "npm-home"),
    PATH: dirname(process.execPath),
    ...windowsEnv(join(work, "npm-home")),
    npm_config_offline: "true",
    npm_config_update_notifier: "false",
    npm_config_audit: "false",
    npm_config_fund: "false",
    ...(process.env.TMPDIR === undefined ? {} : { TMPDIR: process.env.TMPDIR }),
  };
  mkdirSync(env.HOME ?? "", { recursive: true });
  const config = [
    `--userconfig=${join(work, "npmrc")}`,
    `--globalconfig=${join(work, "npmrc-global")}`,
    `--cache=${join(work, "npm-cache")}`,
    "--offline",
  ];
  const ran = spawnSync(process.execPath, [npmCli(), ...args, ...config], {
    cwd: work,
    env,
    encoding: "utf8",
    timeout: CHILD_MS,
    killSignal: "SIGKILL",
  });
  assert.equal(ran.status, 0, `npm ${args.join(" ")} failed: ${ran.stderr}${ran.error?.message ?? ""}`);
  return ran.stdout;
}

/** What Node and npm need on Windows in place of HOME: a made-up profile, and the system folder Node itself reads. */
function windowsEnv(home: string): NodeJS.ProcessEnv {
  if (process.platform !== "win32") return {};
  const system = process.env.SystemRoot ?? process.env.SYSTEMROOT;
  return {
    USERPROFILE: home,
    APPDATA: join(home, "AppData", "Roaming"),
    LOCALAPPDATA: join(home, "AppData", "Local"),
    ...(system === undefined ? {} : { SystemRoot: system }),
    ...(process.env.TEMP === undefined ? {} : { TEMP: process.env.TEMP, TMP: process.env.TEMP }),
  };
}

/** A new directory under os.tmpdir(), its real path. */
function scratch(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

export function packDestination(checkout: string, out: string): string {
  const canonical = (path: string): string =>
    existsSync(path) || dirname(path) === path ? realpathSync(path) : join(canonical(dirname(path)), basename(path));
  const target = canonical(resolve(out)),
    diff = relative(realpathSync(checkout), target);
  assert.ok(
    diff === join("dist", "release") ||
      diff.startsWith(`dist${sep}release${sep}`) ||
      diff === ".." ||
      diff.startsWith(`..${sep}`) ||
      isAbsolute(diff),
    `refused: ${target} is inside the checkout`,
  );
  return target;
}

/**
 * Builds the package into a staging tree under os.tmpdir() and packs it into out (created when absent).
 * Refuses, before writing the tarball, a tree whose converted workspaces do not carry the root's version, a
 * source toJavaScript refuses, a JSON import of a file the package lacks, an entry without npm's first line, and a
 * tarball whose files are not the staged ones. Returns the tarball's path, sizes and file count, and the JSON files the
 * modules import.
 */
export function pack(out: string): {
  tarball: string;
  size: number;
  unpackedSize: number;
  files: number;
  jsonImports: string[];
} {
  const target = packDestination(ROOT, out);
  const root = manifestAt(join(ROOT, "package.json"));
  const name = text(root, "name", "package.json");
  const version = text(root, "version", "package.json");
  const { dirs, converted } = workspaces();
  for (const dir of converted) {
    const own = text(manifestAt(join(ROOT, dir, "package.json")), "version", `${dir}/package.json`);
    assert.equal(own, version, `refused: ${dir}/package.json has version ${own}, the root ${version}`);
  }
  const files = trackedFiles();
  const sources = convertedFiles(files, converted);
  const targets = new Set(sources);
  const work = scratch("agent-whisker-pack-");
  const stage = join(work, "package");
  try {
    const json = new Set<string>();
    for (const file of files.filter((path) => path.startsWith("packages/") || ROOT_FILES.includes(path))) {
      if (file === "packages/core/export-native.ts") continue;
      const from = join(ROOT, file);
      const into = targets.has(file) ? file.replace(/\.ts$/, ".js") : file;
      const to = join(stage, into);
      mkdirSync(dirname(to), { recursive: true });
      if (targets.has(file)) {
        const js = toJavaScript(file, readFileSync(from, "utf8"), dirs, targets, json);
        writeFileSync(to, js);
      } else copyFileSync(from, to);
      chmodSync(to, statSync(from).mode & 0o777);
    }
    assert.ok(
      readFileSync(join(stage, ENTRY), "utf8").startsWith("#!/usr/bin/env node\n"),
      `refused: ${ENTRY} lacks npm's first line`,
    );
    const dependencies = bundleExternalDependencies(stage, dirs, converted);
    const manifest: Manifest = {
      name,
      version,
      dependencies,
      bundleDependencies: Object.keys(dependencies),
      description: root.description,
      license: root.license,
      ...(root.homepage === undefined ? {} : { homepage: root.homepage }),
      ...(root.bugs === undefined ? {} : { bugs: root.bugs }),
      ...(root.keywords === undefined ? {} : { keywords: root.keywords }),
      ...(root.repository === undefined ? {} : { repository: root.repository }),
      type: "module",
      bin: { [LAUNCHER_NAME]: ENTRY, taskstate: TASKSTATE },
      files: ["packages/", ".claude-plugin/"],
      engines: root.engines,
      os: [...PLATFORMS],
      ...(root.pi === undefined ? {} : { pi: root.pi }),
    };
    writeFileSync(join(stage, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    const staged = readdirSync(stage, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => relative(stage, join(entry.parentPath, entry.name)).split(sep).join("/"));
    for (const imported of json)
      assert.ok(staged.includes(imported), `refused: a module imports ${imported}, which the package lacks`);
    mkdirSync(target, { recursive: true });
    const [packed] = JSON.parse(npm(work, ["pack", stage, `--pack-destination=${target}`, "--json"])) as {
      filename: string;
      size: number;
      unpackedSize: number;
      files: { path: string }[];
    }[];
    assert.ok(packed !== undefined, "npm pack printed nothing");
    assert.deepEqual(
      packed.files.map((entry) => entry.path).sort(),
      staged.sort(),
      "the tarball holds exactly the staged files",
    );
    return {
      tarball: join(target, packed.filename),
      size: packed.size,
      unpackedSize: packed.unpackedSize,
      files: packed.files.length,
      jsonImports: [...json].sort(),
    };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** One MCP session over stdio: initialize, the initialized notification, tools/list; the two answer lines as sent. */
async function mcpLines(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<{ initialize: string; tools: string }> {
  const child: ChildProcess = spawn(command, args, { env, stdio: ["pipe", "pipe", "pipe"] });
  const deadline = setTimeout(() => child.kill("SIGKILL"), CHILD_MS);
  const answers = new Map<number, string>();
  let buffer = "";
  let stderr = "";
  const send = (message: unknown): void => {
    child.stdin?.write(`${JSON.stringify(message)}\n`);
  };
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  child.stdout?.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
      const line = buffer.slice(0, at);
      buffer = buffer.slice(at + 1);
      const id = (JSON.parse(line) as { id?: unknown }).id;
      if (typeof id === "number") answers.set(id, line);
      if (id === 1) {
        send({ jsonrpc: "2.0", method: "notifications/initialized" });
        send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
      }
      if (id === 2) child.stdin?.end();
    }
  });
  const exited = new Promise<number | null>((done) => child.on("close", (code) => done(code)));
  send({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "package-check", version: "0" } },
  });
  const code = await exited;
  clearTimeout(deadline);
  const initialize = answers.get(1);
  const tools = answers.get(2);
  assert.ok(code === 0 && initialize !== undefined && tools !== undefined, `${command} mcp exited ${code}: ${stderr}`);
  return { initialize, tools };
}

/**
 * The stub programs install --dry-run asks as Node scripts, and the made-up login shell that finds only them; on
 * Windows the programs are `.cmd` shims beside their scripts, found by install's own lookup, and the shell is unused.
 */
function stubMachine(work: string, home: string): string {
  const dir = join(work, "stubs");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), '{"type":"commonjs"}');
  const absent = { code: 1, out: "", err: "" };
  const answers: Record<string, Record<string, { code: number; out: string; err: string }>> = {
    claude: {
      "--version": { code: 0, out: "2.1.332 (Claude Code)\n", err: "" },
      "mcp get agent-whisker": { ...absent, err: 'No MCP server named "agent-whisker".\n' },
      "plugin list --json": { code: 0, out: "[]\n", err: "" },
    },
    codex: {
      "--version": { code: 0, out: "codex-cli 0.172.0\n", err: "" },
      "mcp get agent-whisker --json": { ...absent, err: "Error: No MCP server named 'agent-whisker' found.\n" },
      "plugin list --json": { code: 0, out: '{"installed":[]}\n', err: "" },
      "plugin marketplace list --json": { code: 0, out: '{"marketplaces":[]}\n', err: "" },
    },
    pi: {
      "--version": { code: 0, out: "1.6.1\n", err: "" },
      "list --no-approve": { code: 0, out: "No packages installed.\n", err: "" },
    },
    agy: {
      "--version": { code: 0, out: "1.5.18\n", err: "" },
      "mcp list": { code: 0, out: "No MCP servers configured.\n", err: "" },
      "plugin list --json": { code: 0, out: "[]\n", err: "" },
    },
    herdr: {
      "--version": { code: 0, out: "herdr 0.9.5\n", err: "" },
      "integration status": { code: 0, out: "pi: not installed (/made-up/pi.ts)\n", err: "" },
      "plugin list": { code: 0, out: "No plugins installed.\n", err: "" },
    },
  };
  writeFileSync(join(dir, "answers.json"), JSON.stringify(answers));
  const head = `#!${process.execPath}\nconst fs = require("node:fs");\nconst path = require("node:path");\n`;
  const program = `${head}const name = path.basename(process.argv[1], ".js");
const asked = process.argv.slice(2).join(" ");
const answer = JSON.parse(fs.readFileSync(path.join(__dirname, "answers.json"), "utf8"))[name]?.[asked];
if (answer === undefined) { process.stderr.write("stub " + name + ": unrecognised: " + asked + "\\n"); process.exit(2); }
process.stdout.write(answer.out); process.stderr.write(answer.err); process.exit(answer.code);
`;
  for (const name of Object.keys(answers)) {
    writeFileSync(join(dir, process.platform === "win32" ? `${name}.js` : name), program, { mode: 0o755 });
    // On Windows a program found by PATHEXT is a `.cmd` shim, as npm writes them; `node` is on the PATH the test gives.
    if (process.platform === "win32") writeFileSync(join(dir, `${name}.cmd`), `@node "%~dp0${name}.js" %*\r\n`);
  }
  // The login shell: `command -v node && node -v` gives this Node; `command -v <name>` a stub, else the launcher when
  // install wrote it, else nothing.
  const shell = `${head}const script = (process.argv[3] ?? "").split("; ").pop().replace(/ \\|\\| exit 1$/, "");
process.stdout.write("welcome\\nagent-whisker:lookup\\n");
if (script === "command -v node && node -v") { process.stdout.write(${JSON.stringify(process.execPath)} + "\\nv" + process.versions.node + "\\n"); process.exit(0); }
const asked = /^command -v ([a-z-]+)$/.exec(script);
if (asked === null) { process.stderr.write("stub shell: unrecognised: " + script + "\\n"); process.exit(2); }
for (const where of [path.join(${JSON.stringify(dir)}, asked[1]), path.join(${JSON.stringify(home)}, ".local", "bin", asked[1])]) {
  if (asked[1] !== "answers.json" && fs.existsSync(where)) { process.stdout.write(where + "\\n"); process.exit(0); }
}
process.exit(1);
`;
  writeFileSync(join(dir, "shell"), shell, { mode: 0o755 });
  return join(dir, "shell");
}

/** Runs a command with env and a deadline; returns its exit code, stdout and stderr. */
function run(command: string, args: readonly string[], env: NodeJS.ProcessEnv, verbatim = false) {
  const ran = spawnSync(command, args, {
    env,
    encoding: "utf8",
    timeout: CHILD_MS,
    killSignal: "SIGKILL",
    windowsVerbatimArguments: verbatim,
  });
  return { code: ran.status, stdout: ran.stdout, stderr: ran.stderr };
}

/**
 * Installs tarball with npm into a made-up prefix, loads its converted modules and bundled dependencies, and runs
 * `version`, `init`, MCP initialize and tools/list byte for byte the
 * checkout's, an ingest and a search of a made-up note, and on macOS and Windows `install --dry-run` with stub programs
 * (macOS: every unit path under the installed package; Windows, which has fewer unit steps: the marketplace path and
 * the four MCP entries naming the launcher's `.mjs`), `install --apply wrapper` in the made-up home, whose launcher
 * must run the package (Windows: through its `.cmd` and the `.mjs` with Node), and `install --dry-run --remove all`,
 * whose note must name the package as its manifest does; on other systems install's refusal. Windows also checks npm's three shims and stops the service an MCP server started. Every store, home and
 * prefix lies in a new directory under os.tmpdir(), removed afterwards. Throws at the first difference.
 */
export async function check(tarball: string): Promise<Record<string, unknown>> {
  const work = scratch("agent-whisker-package-");
  let stopService = (): void => {};
  try {
    const home = join(work, "home");
    const store = join(work, "store");
    const real = join(userInfo().homedir, ".agent-whisker");
    assert.ok(store.startsWith(realpathSync(tmpdir()) + sep) && store !== real, `refused: ${store}`);
    mkdirSync(home, { recursive: true });
    const prefix = join(work, "prefix");
    npm(work, ["install", "--global", `--prefix=${prefix}`, resolve(tarball)]);
    const rootManifest = manifestAt(join(ROOT, "package.json"));
    const name = text(rootManifest, "name", "package.json");
    const version = text(rootManifest, "version", "package.json");
    const installed = join(npm(work, ["root", "--global", `--prefix=${prefix}`]).trim(), name);
    const manifest = manifestAt(join(installed, "package.json"));
    assert.equal(manifest.version, version, "the installed package's version is the root manifest's");
    const windows = process.platform === "win32";
    if (windows) {
      // npm's layout on Windows: executables go "directly into {prefix}", as a script, a `.cmd` and a `.ps1`.
      for (const shim of [LAUNCHER_NAME, "taskstate"].flatMap((bin) => [bin, `${bin}.cmd`, `${bin}.ps1`]))
        assert.ok(existsSync(join(prefix, shim)), `npm wrote no ${shim} into ${prefix}`);
    } else {
      // npm's layout on Unix: "executables are linked into {prefix}/bin".
      for (const [bin, target] of [
        [LAUNCHER_NAME, ENTRY],
        ["taskstate", TASKSTATE],
      ] as const) {
        const link = join(prefix, "bin", bin);
        assert.equal(realpathSync(link), realpathSync(join(installed, target)), `${link} links the entry`);
        assert.ok(statSync(link).mode & 0o111, `${bin} is executable`);
      }
    }

    const { converted } = workspaces();
    const modules = convertedFiles(trackedFiles(), converted).filter((file) => !file.endsWith("/src/main.ts"));
    const dependencies = manifest.dependencies as Record<string, string>;
    for (const [dep, expected] of Object.entries(dependencies)) {
      assert.equal(manifestAt(join(installed, "node_modules", dep, "package.json")).version, expected, dep);
    }

    const env: NodeJS.ProcessEnv = {
      HOME: home,
      PATH: dirname(process.execPath),
      ...windowsEnv(home),
      AGENT_WHISKER_HOME: store,
      AGENT_WHISKER_KEYSTORE: `file:${join(work, "keys")}`,
      AGENT_WHISKER_RERANK: "off",
      ...(process.env.TMPDIR === undefined ? {} : { TMPDIR: process.env.TMPDIR }),
    };
    const entry = join(installed, ENTRY);
    const preload = `import { registerHooks } from "node:module";
      Object.defineProperty(process.versions, "node", { value: "20.19.0" });
      Object.defineProperty(process, "version", { value: "v20.19.0" });
      registerHooks({ resolve(spec, ctx, next) {
        if (spec === "node:sqlite") throw Error("early sqlite import");
        return next(spec, ctx);
      } });`;
    const unsupported = run(
      process.execPath,
      ["--import", `data:text/javascript,${encodeURIComponent(preload)}`, entry, "version"],
      env,
    );
    assert.equal(unsupported.code, 1);
    assert.match(unsupported.stderr, /requires Node .*running v20\.19\.0/);
    assert.doesNotMatch(unsupported.stderr, /early sqlite import|ERR_UNKNOWN_BUILTIN_MODULE/);
    const imports = [...Object.keys(dependencies), ...modules.map((file) => `./${file.slice(0, -3)}.js`)];
    const probe = spawnSync(process.execPath, ["--input-type=module", "-"], {
      cwd: installed,
      env,
      encoding: "utf8",
      timeout: CHILD_MS,
      input: `for (const spec of ${JSON.stringify(imports)}) await import(spec);`,
    });
    assert.equal(probe.status, 0, probe.stderr || probe.error?.message || "installed module probe failed");
    const taskstate = run(process.execPath, [join(installed, TASKSTATE), "--help"], env);
    assert.equal(taskstate.code, 0, taskstate.stderr);
    assert.match(taskstate.stdout, /^taskstate:/);
    // On Windows an MCP server starts the service, a process of the made-up home that would keep its folder.
    if (windows) stopService = () => void run(process.execPath, [entry, "service", "uninstall"], env);
    const cli = (...args: string[]) => run(process.execPath, [entry, ...args], env);
    const shown = cli("version", "--json");
    assert.equal(shown.code, 0, shown.stderr);
    assert.deepEqual(JSON.parse(shown.stdout), { schema: 1, version, node: process.versions.node });
    const init = cli("init");
    assert.equal(init.code, 0, init.stderr);
    const fromPackage = await mcpLines(process.execPath, [entry, "mcp"], env);
    const fromCheckout = await mcpLines(process.execPath, [join(ROOT, CLI_DIR, "src", "main.ts"), "mcp"], env);
    assert.equal(fromPackage.tools, fromCheckout.tools, "tools/list is the checkout's, byte for byte");
    assert.equal(fromPackage.initialize, fromCheckout.initialize, "initialize is the checkout's, byte for byte");
    const notes = join(work, "notes");
    mkdirSync(notes);
    writeFileSync(
      join(notes, "heron.md"),
      "# Heron migration\n\nThe made-up heron flies south with the zebrafinch.\n白鹭与斑胸草雀在湿地迁徙。\n",
    );
    const ingested = cli("ingest", notes);
    assert.equal(ingested.code, 0, ingested.stderr);
    for (const term of ["zebrafinch", "斑胸草雀"]) {
      const found = cli("search", term, "--json");
      assert.equal(found.code, 0, found.stderr);
      const hits = (JSON.parse(found.stdout) as { hits: { title?: string }[] }).hits;
      assert.equal(hits[0]?.title, "Heron migration", found.stdout);
    }

    const summary: Record<string, unknown> = {
      node: process.versions.node,
      installed,
      dependencies,
      modules: modules.length,
      toolsBytes: Buffer.byteLength(fromPackage.tools),
    };
    if (process.platform !== "darwin" && !windows) {
      const refused = cli("install", "--dry-run");
      assert.equal(refused.code, 1, refused.stdout);
      assert.match(refused.stderr, /install is only available on macOS and Windows/);
      return { ...summary, install: "refused off macOS" };
    }
    const shell = stubMachine(work, home);
    const machine: NodeJS.ProcessEnv = { ...env, AGENT_WHISKER_SHELL: shell };
    // Windows finds the stubs by PATH and PATHEXT: the stubs, then Node and the system folders cmd.exe is in.
    if (windows) machine.PATH = [join(work, "stubs"), env.PATH, join(machine.SystemRoot ?? "", "System32")].join(";");
    const dry = run(process.execPath, [entry, "install", "--dry-run", "--json"], machine);
    assert.equal(dry.code, 0, dry.stderr);
    const commands = (JSON.parse(dry.stdout) as { steps: { commands: string[][] }[] }).steps.flatMap(
      (step) => step.commands,
    );
    const planned = commands.flat().filter((word) => word.startsWith(installed));
    // Windows has no pi, Antigravity-by-path or Herdr step yet, and its MCP entries name the launcher's `.mjs`.
    for (const path of windows
      ? [installed]
      : [
          installed,
          join(installed, "packages", "pi-extension"),
          join(installed, "packages", "antigravity-plugin"),
          join(installed, "packages", "herdr-plugin"),
        ]) {
      assert.ok(planned.includes(path), `install plans no command on ${path}: ${JSON.stringify(commands)}`);
    }
    const entries = commands.filter((words) => words[1] === "mcp" && words[2] === "add");
    if (windows) {
      assert.equal(entries.length, 4, JSON.stringify(commands));
      for (const words of entries)
        assert.deepEqual(words.slice(-2), [join(home, ".local", "bin", `${LAUNCHER_NAME}.mjs`), "mcp"]);
    }
    for (const path of planned) assert.ok(existsSync(path), `install names ${path}, which the package lacks`);
    const wrote = run(process.execPath, [entry, "install", "--apply", "wrapper"], machine);
    assert.equal(wrote.code, 0, wrote.stdout + wrote.stderr);
    const bin = join(home, ".local", "bin");
    // Windows: the settings file names the package's entry and Node; a person runs the `.cmd` beside it, a client Node.
    const launcher = join(bin, windows ? `${LAUNCHER_NAME}.mjs` : LAUNCHER_NAME);
    const runs = windows ? `const entry = ${JSON.stringify(entry)};` : ` "${entry}" "$@"`;
    assert.ok(readFileSync(launcher, "utf8").includes(runs), "the launcher runs the package's entry");
    const bare = { HOME: home, PATH: "", ...windowsEnv(home) };
    const through = windows
      ? run(
          process.env.ComSpec ?? "cmd.exe",
          ["/d", "/s", "/c", `""${join(bin, `${LAUNCHER_NAME}.cmd`)}" version --json"`],
          bare,
          true,
        )
      : run(launcher, ["version", "--json"], bare);
    assert.equal(JSON.parse(through.stdout).version, version, through.stderr);
    const launched = await mcpLines(windows ? process.execPath : launcher, windows ? [launcher, "mcp"] : ["mcp"], {
      ...bare,
      AGENT_WHISKER_HOME: store,
    });
    assert.equal(launched.tools, fromCheckout.tools, "tools/list through the launcher is the checkout's");
    // The removal note names the package by the generated manifest's name (remove.ts imports the root manifest).
    const removal = run(process.execPath, [entry, "install", "--dry-run", "--remove", "all", "--json"], machine);
    const said = (JSON.parse(removal.stdout) as { notes?: string[] }).notes ?? [];
    const named = `To remove ${LAUNCHER_NAME} itself: npm rm -g ${text(manifest, "name", "the package's manifest")}`;
    assert.ok(said.includes(named), `install --remove all names no ${named}: ${removal.stdout}${removal.stderr}`);
    return { ...summary, planned: [...new Set(planned)].length, launcher: "runs the package", removal: named };
  } finally {
    stopService();
    rmSync(work, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === import.meta.filename) {
  const [command, argument] = process.argv.slice(2);
  if ((command !== "pack" && command !== "check") || process.argv.length > 4) {
    process.stderr.write("usage: node scripts/package.ts pack [directory] | check [tarball]\n");
    process.exitCode = 2;
  } else {
    try {
      const out = join(ROOT, "dist", "release");
      const manifest = manifestAt(join(ROOT, "package.json"));
      const result =
        command === "pack"
          ? pack(argument ?? out)
          : await check(argument ?? join(out, `${manifest.name}-${manifest.version}.tgz`));
      process.stdout.write(`${JSON.stringify(result)}\n`);
    } catch (error) {
      process.stderr.write(`package ${command}: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    }
  }
}
