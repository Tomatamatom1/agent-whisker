// Picks the key storage for the platform and converts between the stored text and what it keeps: the rerank gateway
// key (any string, with the origin it is sent to). The file implementation checks permissions on read and write;
// messages and logs must never leak a key.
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

/**
 * Key storage. All three methods are synchronous and throw on failure (the Keychain implementation throws
 * CliError with code KeyStore).
 * - get(account): the stored string, or null when there is none.
 * - set(account, secret): stores it, overwriting any existing value.
 * - delete(account): deletes it; a missing entry is not an error.
 */
export type KeyStore = {
  get(account: string): string | null; // null when absent
  set(account: string, secret: string): void; // overwrites an existing value
  delete(account: string): void; // a missing entry is not an error
};

/** Environment variable selecting the file implementation: `AGENT_WHISKER_KEYSTORE=file:<absolute path>`. */
export const KEYSTORE_ENV = "AGENT_WHISKER_KEYSTORE";

/** Value prefix selecting the file implementation. Case-sensitive. */
const FILE_KEYSTORE_PREFIX = "file:";

/** Keychain service name (`-s`). */
const KEYCHAIN_SERVICE = "agent-whisker";

/** Program run by the Keychain implementation: an absolute path, not looked up on PATH, so a same-named program on PATH cannot obtain the key. */
const SECURITY_PATH = "/usr/bin/security";

/** Exit code of `security find-generic-password` and `delete-generic-password` when the item is missing (errSecItemNotFound): 44. */
const SECURITY_NOT_FOUND = 44;

/**
 * Exit code of `security` when the login Keychain would have to ask the user and this session lets macOS ask nothing
 * (errSecInteractionNotAllowed): 36. A process whose launchd session is Background (`launchctl managername`), as under
 * ssh or a terminal server, gets it.
 */
const SECURITY_NO_INTERACTION = 36;

/**
 * What works instead of the Keychain where it answers SECURITY_NO_INTERACTION: the file implementation, which the
 * launcher then selects for every process it starts. A process picks its key store once, when it starts, so one
 * already running keeps asking the Keychain until it is started again.
 */
const FILE_KEYSTORE_INSTEAD = `macOS cannot ask the user to let this session use the login Keychain (user interaction is not allowed here, as in a session started by ssh or a terminal server); keep the key in a file key store instead (plain text in a folder only you can read; every session uses it from its next start): read -rs key && ${RERANK_ENV.key}="$key" ${KEYSTORE_ENV}="${FILE_KEYSTORE_PREFIX}<absolute folder>" agent-whisker install --apply wrapper; unset key`;

/**
 * Characters allowed in an account name: starts with a letter or digit, then letters, digits, `:`, `.`, `_` and `-`,
 * at most 128 characters.
 * Why restricted: the Keychain implementation splices the account name into the command line `security -i` reads,
 * where spaces, quotes or newlines would change its meaning (a newline starts a second command); the file
 * implementation turns it into a file name, where `/` and names starting with `.` (`..`) would escape the directory.
 * The account name in use (rerank-key) fits.
 */
const ACCOUNT = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/;

/** Characters allowed in a stored string: base64url, 1 to 512 of them. Same reason as ACCOUNT: it is also spliced into the `security -i` line. */
const SECRET = /^[A-Za-z0-9_-]{1,512}$/;

/** File-name suffix for each account in the file implementation. Temporary files start with `.` and do not end with it, so they never collide with key files. */
const KEY_FILE_SUFFIX = ".key";

/** Required permissions for the file implementation's directory and key files: owner-only (directory 0700, file 0600). */
const KEY_DIR_MODE = 0o700;
const KEY_FILE_MODE = 0o600;

/**
 * Which storage this device and platform use:
 * 1. AGENT_WHISKER_KEYSTORE set (non-empty): `file:<absolute path>` selects the file implementation with that
 *    directory; anything else (a relative path, another form) a store whose every call throws CliError (code KeyStore)
 *    naming the setting, so a search sends no key and says it could not read one, doctor's rerank row and install say
 *    why, and no gateway answers 401 instead. A mistake does not fall back to the Keychain: whoever sets this variable
 *    does not want the key in the Keychain (tests, Linux), and silently switching would defy that.
 * 2. Unset (or empty, treated as unset like AGENT_WHISKER_HOME) and host.platform is darwin: the Keychain implementation.
 * 3. Otherwise (Linux and Windows have no default key store): null: no key can be kept, and install says so when a rerank key is to be kept.
 * Reads only host.env and host.platform; runs no programs and touches no files (the file implementation's directory
 * is created on the first set). Does not throw.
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

/** The path when AGENT_WHISKER_KEYSTORE is `file:<absolute path>`, otherwise null. */
export function fileKeyStoreDir(value: string): string | null {
  if (!value.startsWith(FILE_KEYSTORE_PREFIX)) return null;
  const dir = value.slice(FILE_KEYSTORE_PREFIX.length);
  return dir !== "" && !dir.includes("\u0000") && isAbsolute(dir) ? dir : null;
}

/** Account of the rerank gateway key in storage. */
const RERANK_KEY_ACCOUNT = "rerank-key";

/** The most bytes a kept rerank key takes with its origin: 384 bytes are 512 base64url characters, the most a stored string holds. */
const RERANK_KEY_MAX_BYTES = 384;

/**
 * First byte of a key kept with its origin. 0xFF never occurs in UTF-8, so a key kept in the earlier form (the
 * base64url of the key's UTF-8 bytes alone) never reads as this form, and a version that writes only the earlier form
 * reads this one as a text it did not write and sends no key.
 */
const ORIGIN_MARK = 0xff;

/**
 * A kept rerank key: the key, and the origin (scheme, host and port, as rerankOrigin gives it) of the rerank URL it was
 * kept for, which is the only address it is sent to. origin is null for a key kept in the earlier form, without an
 * address: such a key is sent nowhere, since the address it was given for is not known.
 */
export type KeptRerankKey = { key: string; origin: string | null };

/**
 * The origin a kept key is bound to: URL's origin for an http or https URL (scheme and host lowercased, a default port
 * left out), otherwise null (undefined, unparseable, another scheme). Pure.
 */
export function rerankOrigin(url: string | undefined): string | null {
  if (url === undefined || !URL.canParse(url)) return null;
  const parsed = new URL(url);
  return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.origin : null;
}

/**
 * Keeps key (any non-empty string) as the rerank gateway key for origin (rerankOrigin's result), overwriting the one
 * kept: stored as the unpadded base64url of ORIGIN_MARK, the origin, a newline (never in an origin) and the key, in
 * UTF-8, at most RERANK_KEY_MAX_BYTES bytes together. Why encoded: a stored string is spliced into the line
 * `security -i` reads, which whitespace splits and a newline ends, and `security find-generic-password -w` prints a
 * value that is not plain text as hex; a key may hold any of these. Throws CliError (code KeyStore), without the key,
 * for an empty or longer key, and whatever store.set throws. Callers read it back (getRerankKey) before relying on it.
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

/**
 * The rerank gateway key kept by setRerankKey with its origin, one kept in the earlier form with origin null, or null
 * when none is kept. Throws CliError (code KeyStore), without the stored text, when the stored string is neither form
 * (not canonical base64url; marked but without a canonical http or https origin, a newline and a non-empty UTF-8 key;
 * unmarked but not UTF-8), and whatever store.get throws.
 */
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

/** The command the texts give for keeping a rerank key for the address now configured, without echo or shell history. */
const GIVE_KEY = `read -rs key && ${RERANK_ENV.key}="$key" agent-whisker install --apply wrapper; unset key`;

/**
 * The sentence install's wrapper step and doctor's rerank row add when kept (getRerankKey's answer) is not sent to url
 * (the rerank URL in force): kept for another origin, or kept without one. "" when nothing is kept, the key is kept for
 * url's origin, or url gives no http or https origin (nothing is sent). Names origins only, never a path, query, user
 * name or the key. Pure.
 */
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
 * A reader for Host.rerankKey: its first call reads the key store (getRerankKey; null store: no key). What it read, a
 * kept key or that none is kept, is kept for the rest of the process, and each call answers with the key when it was
 * kept for url's origin (rerankOrigin), otherwise null: a key kept for another origin, or without one, is not sent. A
 * thrown error (the Keychain locked or timed out, security failing, an exposed or unreadable file, a stored text of
 * another form) is thrown again for RERANK_KEY_RETRY_MS by now's clock, and the next call after that reads the key
 * store again. Reads nothing until called.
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
 * The macOS Keychain implementation. Everything runs /usr/bin/security through host.run, never through a shell:
 * - set: `security -i`, fed one stdin line `add-generic-password -U -s agent-whisker -a <account> -w <key>`. The key is
 *   only on stdin, never in a command-line argument (`security help add-generic-password`: -w in the arguments is
 *   unsafe because other processes can see them). Interactive mode splits a line on whitespace, so the account and
 *   key are first checked against ACCOUNT and SECRET and contain no whitespace, quotes or newlines. `-U` updates an
 *   existing item (KeyStore.set's overwrite); `-w <key>` goes last, as security's help shows. Whether security exits
 *   non-zero when a command fails in interactive mode is unverified (checking would modify the Keychain), so install
 *   always reads the key back after storing it.
 * - get: `security find-generic-password -s agent-whisker -a <account> -w`. Exit 0: stdout minus one trailing newline is
 *   the key; 44: absent, returns null.
 * - delete: `security delete-generic-password -s agent-whisker -a <account>`. 0 and 44 (already absent) both succeed.
 * Any other exit code (including null: killed on timeout; 127: failed to start) throws CliError (code KeyStore) whose
 * message names only the command and exit code, and for SECURITY_NO_INTERACTION what macOS refused and the file
 * implementation that works instead, **never security's output**: get's stdout is the key, and on error interactive
 * mode may echo the line it read (key included).
 * An account or key that fails ACCOUNT or SECRET throws CliError (code KeyStore) without running anything. Timeouts
 * use Host.run's default (20 seconds): security reads items it created without a prompt, so not returning in time
 * counts as failure.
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
 * The file implementation: plaintext, for tests, Linux, and a macOS session the Keychain refuses
 * (SECURITY_NO_INTERACTION).
 *
 * - The directory dir (absolute) is created on the first set (with parents, mode 0700), then chmod 0700 (umask may
 *   have cleared owner bits). An existing directory keeps its permissions: it must be a directory with no group or
 *   other permissions (mode & 0o077 is 0), otherwise CliError (code KeyStore) is thrown. Why not chmod it for
 *   the user: the path was chosen by a person and may be a directory something else uses. Permission bits are only
 *   checked on POSIX (checksModeBits).
 * - One file per account, `<account name with : replaced by %3A>.key`, mode 0600, holding the stored string (no
 *   newline). `%` is not in the account character set, so the mapping is injective; `:` is not allowed in Windows file
 *   names. ACCOUNT requires a leading letter or digit, so a file name is never `.`, `..` or a temporary-file name
 *   (writeFileAtomic's start with `.`).
 * - set: first removes the account's temporary files a killed set left, older than a minute (removeLeftTemps); then
 *   writes the file through core's writeFileAtomic: a temporary file in the same directory (O_EXCL, exactly
 *   0600, synced after writing) renamed into place, then the directory synced; a failure before the rename deletes the
 *   temporary file. The rename is atomic: other processes read either the old or the new file. Outside Windows, a
 *   failure to open or sync the directory is still reported (thrown) even though the rename has completed.
 * - get: returns null when the file is absent (also when the directory is absent, or exposed while the file is
 *   absent: there is no key to hand over); throws CliError when it exists but is not a regular file (symlink,
 *   directory), never following a symlink elsewhere. Permissions are checked before reading, directory then key file;
 *   if either grants group or other access, CliError (code KeyStore) is thrown: the key is not read or handed over,
 *   and permissions are not fixed for the user (same reason as above). When both are exposed the directory is
 *   reported first: one place at a time, so the chmod in the message can be run as is before the next is reported.
 *   There is a window between the check and the read (as with lstat-then-read): the goal is to catch misconfigured
 *   permissions (a restored backup, a manual change), not someone changing them concurrently; only the owner and root
 *   can change this directory's permissions.
 * - delete: deletes the file, then syncs the directory (fsyncDir: not on Windows), whose failure to open or sync is
 *   thrown though the file is gone; a missing file is not an error, and nothing is synced for it.
 * - On Windows (host.platform win32; the mode bits mean nothing there) an ACL stands in for the mode: set writes the
 *   temporary file empty, gives it the user's ACL (windowsAcl.limit), and only then writes the key; the directory is
 *   limited the same way when set creates it. get reads the key file's ACL back and refuses a key whose ACL is not
 *   exactly the user's alone (windowsAcl.check). Both run System32's `icacls` and `whoami` (by absolute path) through host.run, so a missing or
 *   failing program is a CliError (code KeyStore), never a key handed over unchecked.
 * An account or key that fails ACCOUNT or SECRET throws CliError (code KeyStore). Other file-system errors propagate
 * unchanged. Runs no programs except, with a win32 host, icacls and whoami (never given the key).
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

/**
 * How old a temporary file of the file implementation must be before set takes it for one an interrupted set left: a
 * minute, far longer than a set takes, so a set in progress in another process keeps its file.
 */
const LEFT_TEMP_AGE_MS = 60_000;

/**
 * Removes from dir the temporary files of account's key file that a set killed before its rename left, each a copy of
 * a key: writeFileAtomic's (atomicTempTarget names the key file) and the name set wrote before the shared writer,
 * `.<account with : as %3A>.tmp-<16 hex characters>`. Only regular files last modified more than LEFT_TEMP_AGE_MS ago
 * go; another account's, a younger one and every other name stay. Why Date.now and not Host.now: the times compared
 * are the file system's, as checksModeBits reads the file system's platform. A file gone meanwhile is no error; any
 * other file-system error is thrown as it is (it names a path, never a key). No directory sync: the write that follows
 * syncs the directory.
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

/** The file implementation's directory: created (0700) when absent; when present, checked to be a directory usable only by its owner (on POSIX). See fileKeyStore. */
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
 * Whether the file implementation checks permission bits: on POSIX only.
 * Why not on Windows: Node simulates permission bits there from the read-only attribute (usually 0o666 or 0o444), so
 * they do not reflect who can read the file; fileKeyStore checks the ACL there instead (windowsAcl). Applying POSIX
 * rules would treat every key as exposed.
 * Why process.platform rather than host.platform: the check concerns the file system node:fs actually reads and writes
 * (file I/O does not go through Host); a fakeHost in tests can claim win32 while running on this machine's POSIX file
 * system. Read on every call, not fixed at module load.
 */
function checksModeBits(): boolean {
  return process.platform !== "win32";
}

/**
 * The error when path (the file implementation's directory or a key file; stats is its stat) grants group or others
 * any permission, otherwise null. The message gives the path, the current permission bits (three octal digits) and the
 * chmod to run (shell syntax, quoted when the path has spaces, ready to copy and run). Pure computation.
 */
function exposedError(path: string, stats: Stats, what: "directory" | "file", wanted: number): CliError | null {
  const mode = stats.mode & 0o777;
  if ((mode & 0o077) === 0) return null;
  const octal = (bits: number) => bits.toString(8).padStart(3, "0");
  return new CliError(
    "KeyStore",
    `the key ${what} ${path} has mode ${octal(mode)}, so others can reach the key in it; only its owner may use it: ${shellLine(["chmod", octal(wanted), path])}`,
  );
}

/** The ACL half of the file implementation on Windows (see fileKeyStore). */
type WindowsAcl = { limit(path: string, folder?: true): void; check(file: string): void };

/**
 * SDDL spells the local machine's built-in Administrator (`-500`) as `LA` and built-in Guest (`-501`) as `LG`
 * (`ConvertSecurityDescriptorToStringSecurityDescriptorW`), while `whoami /user` prints the numeric SID.
 */
const sddlPrincipals = (sid: string): readonly string[] =>
  /^S-1-5-21-\d+-\d+-\d+-500$/.test(sid) ? [sid, "LA"] : /^S-1-5-21-\d+-\d+-\d+-501$/.test(sid) ? [sid, "LG"] : [sid];

/**
 * The only DACL a key file may have: protected from inheritance (`P`, with or without the `AI` auto-inherited flag),
 * one allow entry giving the user (by SID or its local SDDL alias) full control.
 * `icacls <file> /reset`, then `icacls <file> /inheritance:r /grant:r *<SID>:F` makes it.
 */
const isUserOnlyAcl = (dacl: string, sid: string): boolean =>
  sddlPrincipals(sid).some((who) => dacl === `D:PAI(A;;FA;;;${who})` || dacl === `D:P(A;;FA;;;${who})`);

/**
 * Sets and checks Windows ACLs with `icacls` and `whoami /user`, run through host.run. The SID is asked once per store.
 * Errors name the command and its exit code only: neither program's output goes into a message, and the key is never
 * in an argument. Check reads the ACL with `icacls <file> /save <temp>` (UTF-16 without a byte order mark: the file name, then the SDDL),
 * the temp file being next to the key file and removed at once.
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
