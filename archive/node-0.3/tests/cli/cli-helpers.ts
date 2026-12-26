// Helpers shared by the test files under tests/cli; not a test file itself (its name does not end in .test.ts).
// They make temporary directories (tempRoot), call the CLI (cli, assertExit, jsonOf), fake the key store
// (memoryKeyStore) and `/usr/bin/security` (securityTable, fakeKeychain), snapshot directory trees (snapshotTree), build files and fake repositories (dirAt, fileAt,
// makeRepo) and check confinement (hostTracker, assertConfined).
//
// Tests may write only inside the system temp directory and must delete what they wrote, so the fakeHost home, the
// data directory and any key file go under tempRoot. Nothing touches the real environment: fakeHost's env is empty
// by default (no AGENT_WHISKER_HOME or AGENT_WHISKER_KEYSTORE); tests always give runCli a fake keyStore, or let
// keyStoreFor resolve to fakeHost's command table or a file in the temp directory; and assertConfined, called at the
// end of every fakeHost test, checks that the data directory is inside the temp directory and that every command
// host.run was called with is in the test's command table.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import type { TestContext } from "node:test";
import { type KeyStore, type RunCliOptions, runCli } from "../../packages/cli/src/index.ts";
import { resolveHome } from "../../packages/core/src/index.ts";
import { removeLast } from "../core/store-helpers.ts";
import {
  type FakeCall,
  type FakeCommand,
  type FakeHost,
  type FakeHostOptions,
  fakeHost,
} from "../helpers/fake-host.ts";

/**
 * Creates a temporary directory (under os.tmpdir(), real path resolved) and removes it entirely when the test ends,
 * pass or fail. The real path matters because the macOS temp directory is under /var/folders and /var is a symlink
 * to /private/var, while resolveProject, addProject and ingest source resolution all work on real paths; expected
 * values in tests use real paths too, so both sides match. The removal runs after the test's other after hooks
 * (removeLast), so a store or server they close is closed first.
 */
export function tempRoot(t: TestContext): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "agent-whisker-cli-")));
  removeLast(t, () => rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 }));
  return dir;
}

/** Result of cli: the exit code and the text this call newly wrote to host.stdout and host.stderr (concatenated). */
export type CliResult = { code: number; stdout: string; stderr: string };

/** Calls runCli(argv, host, options) once and returns only the output written by this call, so one host can be reused across calls. */
export async function cli(host: FakeHost, argv: readonly string[], options?: RunCliOptions): Promise<CliResult> {
  const outBefore = host.stdout.length;
  const errBefore = host.stderr.length;
  const code = await runCli(argv, host, options);
  return { code, stdout: host.stdout.slice(outBefore).join(""), stderr: host.stderr.slice(errBefore).join("") };
}

/** Asserts the exit code of a cli call; on mismatch prints the output too, so it is clear which kind of failure occurred. */
export function assertExit(result: CliResult, code: number, what: string): void {
  assert.equal(
    result.code,
    code,
    `${what}: exit ${result.code}, expected ${code}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`,
  );
}

/**
 * Output of --json: exactly one line, an object whose first key is `schema` 1, parsed and returned without that key,
 * so a test compares the fields it is about.
 */
export function jsonOf(result: CliResult): unknown {
  assert.match(result.stdout, /^[^\n]+\n$/, `expected one line of JSON, got: ${result.stdout}`);
  const { schema, ...fields } = JSON.parse(result.stdout);
  assert.equal(schema, 1, `expected schema 1 first, got: ${result.stdout}`);
  assert.equal(Object.keys(JSON.parse(result.stdout))[0], "schema");
  return fields;
}

/** One call recorded by memoryKeyStore. */
export type KeyStoreCall = { op: "get" | "set" | "delete"; account: string; secret?: string };

/** memoryKeyStore hooks, called first on set and get: throwing simulates that step failing; a string or null returned from get replaces the real value. */
export type MemoryKeyStoreHooks = {
  onSet?: (account: string, secret: string) => void;
  onGet?: (account: string, stored: string | null) => string | null | undefined;
};

/** In-memory fake KeyStore: entries holds what is stored now, calls records every call in order. */
export type MemoryKeyStore = KeyStore & { readonly entries: Map<string, string>; readonly calls: KeyStoreCall[] };

/**
 * An in-memory KeyStore with the specified interface: get returns null when absent, set overwrites, and deleting a
 * missing entry is not an error. hooks.onSet runs before storing and nothing is stored if it throws; hooks.onGet runs
 * on get, and if it returns undefined the stored value is returned as usual, otherwise its value is returned. With
 * the recorded calls, a test can fail one chosen step and check the order of steps (init.test.ts checks that the
 * private key is stored before the directory is created).
 */
export function memoryKeyStore(hooks: MemoryKeyStoreHooks = {}): MemoryKeyStore {
  const entries = new Map<string, string>();
  const calls: KeyStoreCall[] = [];
  return {
    entries,
    calls,
    get(account) {
      calls.push({ op: "get", account });
      const stored = entries.get(account) ?? null;
      const replaced = hooks.onGet?.(account, stored);
      return replaced === undefined ? stored : replaced;
    },
    set(account, secret) {
      calls.push({ op: "set", account, secret });
      hooks.onSet?.(account, secret);
      entries.set(account, secret);
    },
    delete(account) {
      calls.push({ op: "delete", account });
      entries.delete(account);
    },
  };
}

/**
 * A command table that simulates /usr/bin/security. fakeHost looks up keys by the full command line, but the account
 * name is unknown until init generates the private key, so this uses a Proxy: every key starting with
 * `/usr/bin/security ` is "in the table" and respond answers for that call. fakeHost checks keys with Object.hasOwn,
 * which the Proxy's getOwnPropertyDescriptor answers.
 */
export function securityTable(
  respond: (call: FakeCall) => { code?: number | null; stdout?: string },
): Record<string, FakeCommand> {
  const handler: FakeCommand = (call) => respond(call);
  return new Proxy({} as Record<string, FakeCommand>, {
    getOwnPropertyDescriptor: (_target, key) =>
      typeof key === "string" && key.startsWith("/usr/bin/security ")
        ? { value: handler, configurable: true, enumerable: true, writable: false }
        : undefined,
    get: (_target, key) => (typeof key === "string" && key.startsWith("/usr/bin/security ") ? handler : undefined),
  });
}

/**
 * A fake keychain that behaves like security's three commands: entries are kept in items, and an unknown account exits
 * with 44. Like the real `security -i`, it splits the line it reads on whitespace, so a stored value with a space in it
 * does not come back whole.
 */
export function fakeKeychain(): { items: Map<string, string>; table: Record<string, FakeCommand> } {
  const items = new Map<string, string>();
  const table = securityTable((call) => {
    const args = call.args;
    if (args.length === 1 && args[0] === "-i") {
      // security -i reads one command line from stdin.
      const match = /^add-generic-password -U -s agent-whisker -a (\S+) -w (\S+)\n$/.exec(call.input ?? "");
      if (match === null) return { code: 1 };
      items.set(match[1] ?? "", match[2] ?? "");
      return { code: 0 };
    }
    const [verb, s, service, a, account, w] = args;
    if (verb === "find-generic-password" && s === "-s" && service === "agent-whisker" && a === "-a" && w === "-w") {
      const secret = items.get(account ?? "");
      return secret === undefined ? { code: 44 } : { code: 0, stdout: `${secret}\n` };
    }
    if (
      verb === "delete-generic-password" &&
      s === "-s" &&
      service === "agent-whisker" &&
      a === "-a" &&
      args.length === 5
    ) {
      return items.delete(account ?? "") ? { code: 0 } : { code: 44 };
    }
    return { code: 2 };
  });
  return { items, table };
}

/** Depth and entry limits for snapshotTree: test directories are small, so exceeding them means the test is wrong. */
const SNAPSHOT_MAX_DEPTH = 32;
const SNAPSHOT_MAX_ENTRIES = 100_000;

/**
 * The full contents of a directory tree: keys are paths relative to dir (separated by `/`), values are `dir`,
 * `file <sha256> <mode>` or `link <target>`. An empty Map when dir does not exist. Symlinks are not followed. Two
 * deepEqual snapshots mean no file in the tree was added, removed or changed (permissions included).
 */
export function snapshotTree(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  let stats: ReturnType<typeof lstatSync>;
  try {
    stats = lstatSync(dir);
  } catch {
    return out;
  }
  if (!stats.isDirectory()) {
    out.set(".", `not-a-directory ${stats.mode.toString(8)}`);
    return out;
  }
  const walk = (current: string, depth: number): void => {
    assert.ok(depth <= SNAPSHOT_MAX_DEPTH, `snapshotTree: ${current} is too deep`);
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      assert.ok(out.size < SNAPSHOT_MAX_ENTRIES, "snapshotTree: too many entries");
      const path = join(current, entry.name);
      const key = relative(dir, path).split(sep).join("/");
      if (entry.isSymbolicLink()) out.set(key, `link ${readlinkSync(path)}`);
      else if (entry.isDirectory()) {
        out.set(key, `dir ${(lstatSync(path).mode & 0o777).toString(8)}`);
        walk(path, depth + 1);
      } else {
        const hash = createHash("sha256").update(readFileSync(path)).digest("hex");
        out.set(key, `file ${hash} ${(lstatSync(path).mode & 0o777).toString(8)}`);
      }
    }
  };
  walk(dir, 0);
  return out;
}

/** Creates a directory (with parents) and returns its path. */
export function dirAt(...parts: string[]): string {
  const path = join(...parts);
  mkdirSync(path, { recursive: true });
  return path;
}

/** Writes a file (creating parent directories) and returns its path. */
export function fileAt(path: string, content: string): string {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content);
  return path;
}

/**
 * The first steps of a test over a few notes, on a CLI (run) whose data directory is not a store yet: `init` (with
 * deviceId when given), one file <name>.md under <homeDir>/notes for each of notes, `ingest notes` and, unless indexed
 * is false, `index`. Each step must exit 0.
 */
export async function initWithNotes(
  run: (argv: readonly string[]) => Promise<CliResult>,
  homeDir: string,
  notes: Readonly<Record<string, string>>,
  options: { deviceId?: string; indexed?: boolean } = {},
): Promise<void> {
  const init = options.deviceId === undefined ? ["init"] : ["init", "--device-id", options.deviceId];
  assertExit(await run(init), 0, "init");
  for (const [name, text] of Object.entries(notes)) fileAt(join(homeDir, "notes", `${name}.md`), text);
  assertExit(await run(["ingest", "notes"]), 0, "ingest");
  if (options.indexed !== false) assertExit(await run(["index"]), 0, "index");
}

/**
 * Builds a fake repository in dir: the dir/.git/ directory and its config, with a [remote "origin"] section when url
 * is given. Returns dir. Does not run git: core's resolveProject and addProject read this file directly (as in
 * tests/core/project.test.ts).
 */
export function makeRepo(dir: string, url?: string): string {
  dirAt(dir, ".git");
  const core = "[core]\n\trepositoryformatversion = 0\n\tbare = false\n";
  const remote =
    url === undefined ? "" : `[remote "origin"]\n\turl = ${url}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`;
  writeFileSync(join(dir, ".git", "config"), `${core}${remote}`);
  return dir;
}

/**
 * Every fakeHost created in one test: host(options) creates one and records it; assertAll(options) calls
 * assertConfined on each. Tests call assertAll at the end so that no host is missed when a test creates several
 * (one per hostname, for example).
 */
export function hostTracker(root: string): {
  host(options: FakeHostOptions): FakeHost;
  assertAll(options?: { extraPaths?: readonly string[]; allowedCommands?: readonly string[] }): void;
} {
  const hosts: FakeHost[] = [];
  return {
    host(options) {
      const made = fakeHost(options);
      hosts.push(made);
      return made;
    },
    assertAll(options = {}) {
      assert.ok(hosts.length > 0, "no host was made");
      for (const made of hosts) assertConfined(made, root, options);
    },
  };
}

/**
 * Called at the end of every fakeHost test, which must also prove that no file was written outside the temporary home:
 * - the data directory (resolveHome(host.env, host.homeDir)) is under root;
 * - every extraPaths entry (such as the key file's directory) is under root;
 * - every command host.run was called with is in allowed (keys are prefixes of [command, ...args].join(" ")).
 *   allowed is empty by default: no command should be called at all.
 * Commands outside the table only get 127 from fakeHost and never really run; this asserts they were not called at all.
 */
export function assertConfined(
  host: FakeHost,
  root: string,
  options: { extraPaths?: readonly string[]; allowedCommands?: readonly string[] } = {},
): void {
  const inside = (path: string) => path === root || path.startsWith(`${root}${sep}`);
  const home = resolveHome(host.env, host.homeDir);
  assert.ok(inside(home), `the data directory ${home} is outside ${root}`);
  assert.ok(inside(host.homeDir), `the home directory ${host.homeDir} is outside ${root}`);
  for (const path of options.extraPaths ?? []) assert.ok(inside(path), `${path} is outside ${root}`);
  const allowed = options.allowedCommands ?? [];
  for (const call of host.calls) {
    const line = [call.command, ...call.args].join(" ");
    assert.ok(
      allowed.some((prefix) => line === prefix || line.startsWith(`${prefix} `)),
      `a command outside the table was called: ${call.command} (${call.args.length} arguments)`,
    );
  }
}
