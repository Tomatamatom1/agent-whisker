// Messages and logs must never carry a key.
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  type Stats,
  statSync,
  unlinkSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";
import {
  atomicTempTarget,
  envValue,
  fsyncDir,
  type Host,
  isErrno,
  RERANK_ENV,
  writeFileAtomic,
} from "@agent-whisker/core";
import { CliError } from "./command.ts";
import { shellLine } from "./install/external.ts";

/** Synchronous; each method throws on failure. */
export type KeyStore = {
  get(account: string): string | null;
  set(account: string, secret: string): void;
  delete(account: string): void; // a missing entry is not an error
};

/** `AGENT_WHISKER_KEYSTORE=file:<absolute path>` selects the file implementation. */
export const KEYSTORE_ENV = "AGENT_WHISKER_KEYSTORE";

const FILE_KEYSTORE_PREFIX = "file:";

const KEYCHAIN_SERVICE = "agent-whisker";

/** An absolute path, so a same-named program on PATH cannot obtain the key. */
const SECURITY_PATH = "/usr/bin/security";

/** errSecItemNotFound, from `find-generic-password` and `delete-generic-password`. */
const SECURITY_NOT_FOUND = 44;

/**
 * errSecInteractionNotAllowed: the login Keychain would have to ask the user and this session lets macOS ask nothing.
 * A process whose launchd session is Background (`launchctl managername`), as under ssh or a terminal server, gets it.
 */
const SECURITY_NO_INTERACTION = 36;

/**
 * A process picks its key store once, when it starts, so one already running keeps asking the Keychain until it is
 * started again.
 */
const FILE_KEYSTORE_INSTEAD = `macOS cannot ask the user to let this session use the login Keychain (user interaction is not allowed here, as in a session started by ssh or a terminal server); keep the key in a file key store instead (plain text in a folder only you can read; every session uses it from its next start): read -rs key && ${RERANK_ENV.key}="$key" ${KEYSTORE_ENV}="${FILE_KEYSTORE_PREFIX}<absolute folder>" agent-whisker install --apply wrapper; unset key`;

/**
 * The Keychain implementation splices the account name into the line `security -i` reads, where spaces, quotes or
 * newlines would change its meaning (a newline starts a second command); the file implementation turns it into a file
 * name, where `/` and names starting with `.` (`..`) would escape the directory.
 */
const ACCOUNT = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/;

/** Same reason as ACCOUNT: it is also spliced into the `security -i` line. */
const SECRET = /^[A-Za-z0-9_-]{1,512}$/;

/** Temporary files start with `.` and do not end with it, so they never collide with key files. */
const KEY_FILE_SUFFIX = ".key";

const KEY_DIR_MODE = 0o700;
const KEY_FILE_MODE = 0o600;

/**
 * A malformed AGENT_WHISKER_KEYSTORE gives a store whose every call throws, so a search says it could not read a key
 * rather than a gateway answering 401. It never falls back to the Keychain: whoever sets this variable does not want
 * the key there, and silently switching would defy that.
 */
export function keyStoreFor(host: Host): KeyStore | null {
  const configured = host.env[KEYSTORE_ENV];
  if (configured !== undefined && configured !== "") {
    const dir = fileKeyStoreDir(configured);
    if (dir !== null) return fileKeyStore(dir, host);
    const refuse = (): never => {
      throw new CliError("KeyStore", `${KEYSTORE_ENV} must be file:<absolute path>, so no rerank key is read or kept`);
    };
    return { get: refuse, set: refuse, delete: refuse };
  }
  return host.platform === "darwin" ? keychainKeyStore(host) : null;
}

export function fileKeyStoreDir(value: string): string | null {
  if (!value.startsWith(FILE_KEYSTORE_PREFIX)) return null;
  const dir = value.slice(FILE_KEYSTORE_PREFIX.length);
  return dir !== "" && !dir.includes("\u0000") && isAbsolute(dir) ? dir : null;
}

const RERANK_KEY_ACCOUNT = "rerank-key";

/** 384 bytes are 512 base64url characters, the most a stored string holds. */
const RERANK_KEY_MAX_BYTES = 384;

/**
 * First byte of a key kept with its origin. 0xFF never occurs in UTF-8, so a key kept in the earlier form (the
 * base64url of the key's UTF-8 bytes alone) never reads as this form, and a version that writes only the earlier form
 * reads this one as a text it did not write and sends no key.
 */
const ORIGIN_MARK = 0xff;

/**
 * A key is sent only to the origin it was kept for. origin is null for a key kept in the earlier form, without an
 * address: such a key is sent nowhere.
 */
export type KeptRerankKey = { key: string; origin: string | null };

export function rerankOrigin(url: string | undefined): string | null {
  if (url === undefined || !URL.canParse(url)) return null;
  const parsed = new URL(url);
  return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.origin : null;
}

/**
 * Encoded as base64url because a stored string is spliced into the line `security -i` reads, which whitespace splits
 * and a newline ends, and `security find-generic-password -w` prints a value that is not plain text as hex. Callers
 * read it back before relying on it.
 */
export function setRerankKey(store: KeyStore, key: string, origin: string): void {
  const bytes = Buffer.from(key, "utf8");
  const head = Buffer.from(`${origin}\n`, "utf8");
  const most = RERANK_KEY_MAX_BYTES - 1 - head.byteLength;
  if (bytes.byteLength === 0 || bytes.byteLength > most) {
    throw new CliError("KeyStore", `a rerank key for ${origin} is 1 to ${most} bytes`);
  }
  store.set(RERANK_KEY_ACCOUNT, Buffer.concat([Buffer.of(ORIGIN_MARK), head, bytes]).toString("base64url"));
}

/** A stored string of neither form throws without the stored text. */
export function getRerankKey(store: KeyStore): KeptRerankKey | null {
  const stored = store.get(RERANK_KEY_ACCOUNT);
  if (stored === null) return null;
  const bytes = Buffer.from(stored, "base64url");
  const malformed = new CliError("KeyStore", "the kept rerank key is not in the form agent-whisker writes");
  if (bytes.toString("base64url") !== stored) throw malformed;
  const textOf = (part: Buffer): string => {
    const text = part.toString("utf8");
    if (part.byteLength === 0 || !Buffer.from(text, "utf8").equals(part)) throw malformed;
    return text;
  };
  if (bytes[0] !== ORIGIN_MARK) return { key: textOf(bytes), origin: null };
  const end = bytes.indexOf("\n");
  const origin = end < 0 ? "" : bytes.subarray(1, end).toString("utf8");
  if (rerankOrigin(origin) !== origin) throw malformed;
  return { key: textOf(bytes.subarray(end + 1)), origin };
}

/** Without echo or shell history. */
const GIVE_KEY = `read -rs key && ${RERANK_ENV.key}="$key" agent-whisker install --apply wrapper; unset key`;

/** Names origins only, never a path, query, user name or the key. */
export function keptKeyText(kept: KeptRerankKey | null, url: string | undefined): string {
  const origin = rerankOrigin(url);
  if (kept === null || origin === null || kept.origin === origin) return "";
  return kept.origin === null
    ? `the rerank key in the key store has no address kept with it (an earlier version kept it), so it is not sent; give it again with: ${GIVE_KEY}`
    : `the rerank key in the key store is kept for ${kept.origin}, so it is not sent to ${origin}; give the key for that address with: ${GIVE_KEY}`;
}

/**
 * How long a failed read of the rerank key is answered from memory before the key store is asked again. A read runs
 * /usr/bin/security synchronously, about 9 ms and up to Host.run's 20 seconds
 * when it hangs, holding an MCP server's other calls meanwhile: once a minute bounds that cost while the failure
 * lasts, and a key store unlocked meanwhile is used within a minute.
 */
const RERANK_KEY_RETRY_MS = 60_000;

/**
 * What it read is kept for the rest of the process. A thrown error is thrown again for RERANK_KEY_RETRY_MS, then the
 * key store is read again.
 */
export function rerankKeyReader(store: KeyStore | null, now: () => number): (url: string) => string | null {
  let read: { kept: KeptRerankKey | null } | { error: unknown; at: number } | undefined;
  return (url) => {
    if (read === undefined || ("error" in read && now() - read.at >= RERANK_KEY_RETRY_MS)) {
      try {
        read = { kept: store === null ? null : getRerankKey(store) };
      } catch (error) {
        read = { error, at: now() };
      }
    }
    if ("error" in read) throw read.error;
    const origin = rerankOrigin(url);
    return read.kept !== null && origin !== null && read.kept.origin === origin ? read.kept.key : null;
  };
}

/**
 * - set feeds the key to `security -i` on stdin, never in an argument: `security help add-generic-password` says -w in
 *   the arguments is unsafe because other processes can see them. Whether security exits non-zero when a command fails
 *   in interactive mode is unverified (checking would modify the Keychain), so install reads the key back.
 * - Errors never carry security's output: get's stdout is the key, and on error interactive mode may echo the line it
 *   read, key included.
 * - security reads items it created without a prompt, so not returning within Host.run's timeout counts as failure.
 */
export function keychainKeyStore(host: Host): KeyStore {
  const fail = (what: string, code: number | null) =>
    new CliError(
      "KeyStore",
      `${SECURITY_PATH} ${what} exited with ${code === null ? "no code (killed)" : code}${code === SECURITY_NO_INTERACTION ? `: ${FILE_KEYSTORE_INSTEAD}` : ""}`,
    );
  return {
    get(account) {
      checkAccount(account);
      const result = host.run(SECURITY_PATH, ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", account, "-w"]);
      if (result.code === 0) return result.stdout.endsWith("\n") ? result.stdout.slice(0, -1) : result.stdout;
      if (result.code === SECURITY_NOT_FOUND) return null;
      throw fail("find-generic-password", result.code);
    },
    set(account, secret) {
      checkAccount(account);
      checkSecret(secret);
      const line = `add-generic-password -U -s ${KEYCHAIN_SERVICE} -a ${account} -w ${secret}\n`;
      const result = host.run(SECURITY_PATH, ["-i"], { input: line });
      if (result.code !== 0) throw fail("-i add-generic-password", result.code);
    },
    delete(account) {
      checkAccount(account);
      const result = host.run(SECURITY_PATH, ["delete-generic-password", "-s", KEYCHAIN_SERVICE, "-a", account]);
      if (result.code !== 0 && result.code !== SECURITY_NOT_FOUND) throw fail("delete-generic-password", result.code);
    },
  };
}

/**
 * Plaintext, for tests, Linux, and a macOS session the Keychain refuses.
 *
 * - An existing directory or key file with group or other permissions is refused, never chmodded for the user: the
 *   path was chosen by a person and may be a directory something else uses. The directory is reported first, so the
 *   chmod in the message can be run as is before the next is reported. The window between check and read is
 *   accepted: the goal is to catch a restored backup or a manual change, and only the owner and root can change the
 *   directory's permissions.
 * - File names replace `:` with `%3A`: `%` is not in ACCOUNT, so the mapping is injective, and `:` is not allowed in
 *   Windows file names.
 * - On Windows the mode bits mean nothing and an ACL stands in: set limits the empty temporary file to the user before
 *   it writes the key, and get refuses a key whose ACL is not exactly the user's alone. A failing icacls or whoami is
 *   an error, never a key handed over unchecked.
 */
export function fileKeyStore(dir: string, host?: Host): KeyStore {
  const acl = host?.platform === "win32" ? windowsAcl(host, dir) : null;
  const pathOf = (account: string) => {
    checkAccount(account);
    return join(dir, `${account.replaceAll(":", "%3A")}${KEY_FILE_SUFFIX}`);
  };
  return {
    get(account) {
      const path = pathOf(account);
      let stats: ReturnType<typeof lstatSync>;
      try {
        stats = lstatSync(path);
      } catch (error) {
        if (isErrno(error, "ENOENT")) return null;
        throw error;
      }
      if (!stats.isFile()) throw new CliError("KeyStore", `${path} is not a regular file`);
      acl?.check(path);
      if (acl === null && checksModeBits()) {
        const exposed =
          exposedError(dir, statSync(dir), "directory", KEY_DIR_MODE) ??
          exposedError(path, stats, "file", KEY_FILE_MODE);
        if (exposed !== null) throw exposed;
      }
      return readFileSync(path, "utf8");
    },
    set(account, secret) {
      const path = pathOf(account);
      checkSecret(secret);
      ensurePrivateDir(dir, acl);
      removeLeftTemps(dir, account);
      writeFileAtomic(path, secret, {
        mode: KEY_FILE_MODE,
        // Limited and read back before the key is written: a list that is not exact refuses, and the key never reaches the disk.
        beforeWrite: (temp) => {
          acl?.limit(temp);
          acl?.check(temp);
        },
      });
    },
    delete(account) {
      const path = pathOf(account);
      try {
        unlinkSync(path);
      } catch (error) {
        if (!isErrno(error, "ENOENT")) throw error;
        return;
      }
      fsyncDir(dir);
    },
  };
}

/** Far longer than a set takes, so a set in progress in another process keeps its file. */
const LEFT_TEMP_AGE_MS = 60_000;

/**
 * Each temporary file a killed set left is a copy of a key. Also removes the name set wrote before the shared writer,
 * `.<account with : as %3A>.tmp-<16 hex characters>`. Date.now rather than Host.now: the times compared are the file
 * system's.
 */
function removeLeftTemps(dir: string, account: string): void {
  const stem = account.replaceAll(":", "%3A");
  const earlier = `.${stem}.tmp-`;
  const left = (name: string) =>
    atomicTempTarget(name) === `${stem}${KEY_FILE_SUFFIX}` ||
    (name.startsWith(earlier) && /^[0-9a-f]{16}$/.test(name.slice(earlier.length)));
  const before = Date.now() - LEFT_TEMP_AGE_MS;
  for (const name of readdirSync(dir)) {
    if (!left(name)) continue;
    const path = join(dir, name);
    try {
      const stats = lstatSync(path);
      if (stats.isFile() && stats.mtimeMs < before) unlinkSync(path);
    } catch (error) {
      if (!isErrno(error, "ENOENT")) throw error;
    }
  }
}

function ensurePrivateDir(dir: string, acl: WindowsAcl | null): void {
  const created = mkdirSync(dir, { recursive: true, mode: KEY_DIR_MODE });
  if (created !== undefined) {
    chmodSync(dir, KEY_DIR_MODE);
    acl?.limit(dir, true);
    return;
  }
  const stats = statSync(dir);
  if (!stats.isDirectory()) throw new CliError("KeyStore", `${dir} is not a directory`);
  const exposed = acl === null && checksModeBits() ? exposedError(dir, stats, "directory", KEY_DIR_MODE) : null;
  if (exposed !== null) throw exposed;
}

/**
 * On Windows Node simulates permission bits from the read-only attribute (usually 0o666 or 0o444), so every key would
 * look exposed. process.platform rather than host.platform: the check concerns the file system node:fs actually uses,
 * and a fakeHost in tests can claim win32 on a POSIX file system.
 */
function checksModeBits(): boolean {
  return process.platform !== "win32";
}

function exposedError(path: string, stats: Stats, what: "directory" | "file", wanted: number): CliError | null {
  const mode = stats.mode & 0o777;
  if ((mode & 0o077) === 0) return null;
  const octal = (bits: number) => bits.toString(8).padStart(3, "0");
  return new CliError(
    "KeyStore",
    `the key ${what} ${path} has mode ${octal(mode)}, so others can reach the key in it; only its owner may use it: ${shellLine(["chmod", octal(wanted), path])}`,
  );
}

type WindowsAcl = { limit(path: string, folder?: true): void; check(file: string): void };

/**
 * SDDL spells the local machine's built-in Administrator (`-500`) as `LA` and built-in Guest (`-501`) as `LG`
 * (`ConvertSecurityDescriptorToStringSecurityDescriptorW`), while `whoami /user` prints the numeric SID.
 */
const sddlPrincipals = (sid: string): readonly string[] =>
  /^S-1-5-21-\d+-\d+-\d+-500$/.test(sid) ? [sid, "LA"] : /^S-1-5-21-\d+-\d+-\d+-501$/.test(sid) ? [sid, "LG"] : [sid];

/** `icacls <file> /reset`, then `icacls <file> /inheritance:r /grant:r *<SID>:F` makes it. */
const isUserOnlyAcl = (dacl: string, sid: string): boolean =>
  sddlPrincipals(sid).some((who) => dacl === `D:PAI(A;;FA;;;${who})` || dacl === `D:P(A;;FA;;;${who})`);

/**
 * Errors name the command and its exit code only: neither program's output goes into a message. `icacls /save` writes
 * UTF-16 without a byte order mark: the file name, then the SDDL.
 */
function windowsAcl(host: Host, dir: string): WindowsAcl {
  let known: string | undefined;
  // By absolute path, as SECURITY_PATH is: Git for Windows puts its own `whoami`, which has no `/user`, ahead of
  // System32 on the PATH of a Git Bash, and a program on the PATH must not be asked about the key file either.
  // The variable's name is read in any case: a Git Bash gives it as SYSTEMROOT, and host.env is case-sensitive.
  const system32 = (name: string) => `${envValue(host.env, "SYSTEMROOT") ?? "C:\\Windows"}\\System32\\${name}.exe`;
  const sid = (): string => {
    if (known !== undefined) return known;
    const found = host.run(system32("whoami"), ["/user", "/fo", "csv", "/nh"]);
    if (found.code !== 0) throw new CliError("KeyStore", `whoami exited with ${exitText(found.code)}`);
    const match = /S-1-\d+(?:-\d+)+/.exec(found.stdout);
    if (match === null)
      throw new CliError("KeyStore", "whoami did not give the user's SID, so the key file's access cannot be checked");
    known = match[0];
    return known;
  };
  const icacls = (args: string[], what: string) => {
    const done = host.run(system32("icacls"), args);
    if (done.code !== 0) throw new CliError("KeyStore", `icacls (${what}) exited with ${exitText(done.code)}`);
  };
  return {
    // A file made in a folder whose own entry is not inherited starts with the default entries of the process token
    // (SYSTEM and Administrators among them), explicit ones that `/inheritance:r` does not remove: `/reset` first drops
    // every explicit entry, whatever the file started with. A folder the store makes gets an inherited entry ((OI)(CI)).
    limit(path, folder) {
      if (!folder) icacls([path, "/reset"], "reset the access list");
      icacls(
        [path, "/inheritance:r", "/grant:r", `*${sid()}:${folder ? "(OI)(CI)" : ""}F`],
        "limit access to the user",
      );
    },
    check(file) {
      const wanted = sid();
      const saved = join(dir, `.acl-${randomBytes(8).toString("hex")}`);
      let text = Buffer.alloc(0);
      try {
        icacls([file, "/save", saved], "read the access list");
        text = readFileSync(saved);
      } catch (error) {
        if (error instanceof CliError) throw error;
      } finally {
        rmSync(saved, { force: true });
      }
      const decoded = text.toString(text[1] === 0 ? "utf16le" : "utf8");
      // By position: the first line is the file's name, the second its list.
      const dacl = decoded.split(/\r?\n/)[1];
      if (dacl === undefined || !dacl.startsWith("D:"))
        throw new CliError("KeyStore", "icacls did not give the key file's access list, so it cannot be checked");
      if (!isUserOnlyAcl(dacl.trim(), wanted)) {
        throw new CliError(
          "KeyStore",
          `the key file ${file} lets others reach the key in it (its access list is not the user's alone); only the user may use it; run these two commands in turn: icacls "${file}" /reset, then icacls "${file}" /inheritance:r /grant:r *${wanted}:F`,
        );
      }
    },
  };
}

const exitText = (code: number | null): string =>
  code === null ? "no code (killed)" : code === 127 ? "127 (not started)" : String(code);

function checkAccount(account: string): void {
  if (typeof account !== "string" || !ACCOUNT.test(account)) {
    throw new CliError("KeyStore", "an account name is a letter or digit followed by up to 127 of A-Z a-z 0-9 : . _ -");
  }
}

function checkSecret(secret: string): void {
  if (typeof secret !== "string" || !SECRET.test(secret)) {
    throw new CliError("KeyStore", "a kept secret is 1 to 512 base64url characters");
  }
}
