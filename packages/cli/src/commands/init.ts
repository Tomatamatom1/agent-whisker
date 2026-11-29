// Initialises the data directory and touches nothing outside it: no key store, no Keychain.
// An existing directory is checked read-only first; content not created by this tool is never overwritten.
//
// Steps: (1) an existing data directory is already initialised; (2) otherwise home must be absent or empty; (3) pick
// the device id; (4) create the data directory; (5) print the result.
import { randomBytes } from "node:crypto";
import { opendirSync, statSync } from "node:fs";
import { initStore, isErrno, openStore, type Store, StoreError, type StoreIdentity } from "@agent-whisker/core";
import {
  CliError,
  type Command,
  type CommandContext,
  EXIT,
  parseCommandArgs,
  UsageError,
  writeResult,
} from "../command.ts";
import { fileKeyStoreDir, KEYSTORE_ENV } from "../keystore.ts";

/** The device id format. */
const DEVICE_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** The device id's host part when the host name yields no valid one. */
const FALLBACK_DEVICE_ID = "device";

/** The characters of a minted device id's suffix: RFC 4648 base32 in lower case. */
const SUFFIX_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

/** The length of a minted device id's suffix. */
const SUFFIX_LENGTH = 6;

/** The longest host part of a minted device id: 56 characters, a `-` and the suffix make at most 63. */
const HOST_PART_MAX = 56;

/** The `init` entry in the command table. */
export const initCommand: Command = {
  name: "init",
  summary: "Create the data directory",
  usage: "agent-whisker init [--device-id <id>]",
  needsStore: false,
  checksIntegrity: true,
  run(ctx) {
    const { values } = parseCommandArgs(ctx.args, { "device-id": { type: "string" } }, { min: 0, max: 0 });
    const given = values["device-id"];
    if (given !== undefined && !DEVICE_ID.test(given)) {
      throw new UsageError("--device-id must be 1 to 63 of a-z 0-9 -, starting with a letter or digit");
    }
    // Steps 1 to 4. The device id for step 3 is --device-id when given, otherwise minted from the host name.
    const { created, identity } = runInit(ctx.home, given ?? mintDeviceId(ctx.host.hostname));

    // Step 5 (and step 1's "already initialised").
    report(ctx, created, identity);
    return EXIT.ok;
  },
};

/**
 * The data directory as steps 1 and 2 see it (inspectInit's result):
 * - ready: a data directory (init says "already initialised" and changes nothing).
 * - absent: does not exist, or is an empty directory (init creates it).
 * - not-empty: exists and is neither a data directory nor empty (init reports NotEmpty).
 */
type InitState = { status: "ready"; identity: StoreIdentity } | { status: "absent" } | { status: "not-empty" };

/**
 * The read-only judgement of init's steps 1 and 2. It is also the check of install's `init` step (the data directory
 * is initialised). home is the data directory (resolveHome's result).
 * Throws openStore's errors other than NotAStore (MaintenanceInProgress, Corrupt, StoreTooNew, …) unchanged, and
 * stat's file-system errors other than ENOENT.
 * Side effects: only opens and closes the data directory (measured to leave every file byte-identical). A missing data
 * directory is not created.
 */
export function inspectInit(home: string): InitState {
  // Step 1.
  const existing = existingIdentity(home);
  if (existing !== null) return { status: "ready", identity: existing };
  // Step 2.
  return { status: absentOrEmptyDirectory(home) ? "absent" : "not-empty" };
}

/**
 * init's steps 1 to 4, without printing. Both the init command and the action of install's `init` step call it.
 * home is the data directory; deviceId is the device id from step 3 (format already checked by the caller), used
 * only when creating.
 * Returns created false when it was already initialised (nothing changed), true when created now; identity is the
 * data directory's identity.
 * Throws CliError NotEmpty (step 2); StoreError (from opening the data directory or initStore).
 * Side effects when creating: creates the data directory (step 4) and nothing outside it.
 */
export function runInit(home: string, deviceId: string): { created: boolean; identity: StoreIdentity } {
  // Steps 1 and 2.
  const state = inspectInit(home);
  if (state.status === "ready") return { created: false, identity: state.identity };
  if (state.status === "not-empty") {
    throw new CliError("NotEmpty", `${home} exists and is neither an agent-whisker data directory nor empty`);
  }

  // Step 4.
  initStore({ home, deviceId });
  return { created: true, identity: withOpenStore(home, (store) => store.identity()) };
}

/**
 * Mints the device id of a new store: `<host>-<suffix>`. A location records the device id of the machine its file is
 * on, so two machines should not share one, and two machines can share a host name, so the host name alone is not
 * enough; the host part only makes the id readable.
 * - `<host>`: deviceIdFromHostname(hostname), cut to 56 characters and stripped of trailing `-`.
 * - `<suffix>`: 6 characters of `abcdefghijklmnopqrstuvwxyz234567` (RFC 4648 base32, lower case), each the low five
 *   bits of one byte from random (256 is a multiple of 32, so each character is uniform).
 * Parameters: hostname is the host name (Host.hostname); random(size) returns size random bytes, node:crypto's
 * randomBytes by default (tests pass fixed bytes).
 * Returns an id that matches DEVICE_ID, at most 63 characters. Throws Error when random returns fewer than 6 bytes.
 * No side effects beyond calling random.
 */
export function mintDeviceId(hostname: string, random: (size: number) => Uint8Array = randomBytes): string {
  const host = deviceIdFromHostname(hostname).slice(0, HOST_PART_MAX).replace(/-+$/, "");
  const bytes = random(SUFFIX_LENGTH);
  if (bytes.length < SUFFIX_LENGTH) throw new Error(`mintDeviceId needs ${SUFFIX_LENGTH} random bytes`);
  let suffix = "";
  for (let i = 0; i < SUFFIX_LENGTH; i++) suffix += SUFFIX_ALPHABET[(bytes[i] as number) & 31];
  return `${host}-${suffix}`;
}

/**
 * Derives a device id's host part from the host name, in this order: lowercase; replace every character outside
 * `[a-z0-9-]` (counted by code point, so a surrogate pair is one character) with `-`; trim `-` from both ends; truncate
 * to 63 characters; if the result is not a valid device id (which can only mean empty), use `device`.
 * Examples: `MacBook-Pro.local` → `macbook-pro-local`; `***` → `device`. No side effects.
 */
function deviceIdFromHostname(hostname: string): string {
  let id = "";
  for (const char of hostname.toLowerCase()) id += /^[a-z0-9-]$/.test(char) ? char : "-";
  id = id.replace(/^-+/, "").replace(/-+$/, "").slice(0, 63);
  return DEVICE_ID.test(id) ? id : FALLBACK_DEVICE_ID;
}

/**
 * Step 1: returns home's identity when it is a data directory, or null when openStore reports NotAStore; other errors
 * propagate unchanged. Closes the store right after opening it.
 */
function existingIdentity(home: string): StoreIdentity | null {
  try {
    return withOpenStore(home, (store) => store.identity());
  } catch (error) {
    if (error instanceof StoreError && error.code === "NotAStore") return null;
    throw error;
  }
}

/**
 * Opens home, passes the handle to fn and closes it afterwards. yieldCheck is false: init runs to completion and needs
 * no yield timer. check keeps its default (quick_check runs): init's checksIntegrity is true, so a damaged data
 * directory is reported rather than called initialised. install's init step reaches here through inspectInit and
 * runInit, so it is checked the same way.
 */
function withOpenStore<T>(home: string, fn: (store: Store) => T): T {
  const store = openStore({ home, yieldCheck: false });
  try {
    return fn(store);
  } finally {
    store.close();
  }
}

/**
 * Step 2: whether home does not exist or is an empty directory (symlinks followed). Reads only up to the first entry,
 * so a large directory is never read in full. Other stat errors (permission denied, …) propagate unchanged.
 */
function absentOrEmptyDirectory(home: string): boolean {
  let isDirectory: boolean;
  try {
    isDirectory = statSync(home).isDirectory();
  } catch (error) {
    if (isErrno(error, "ENOENT")) return true;
    throw error;
  }
  if (!isDirectory) return false;
  const dir = opendirSync(home);
  try {
    return dir.readSync() === null;
  } finally {
    dir.closeSync();
  }
}

/**
 * The error when there is no key store for the rerank key: says whether AGENT_WHISKER_KEYSTORE is wrong or this platform
 * has none yet. install's `wrapper` step uses it when a rerank key is to be kept and ctx.keyStore is null.
 */
export function noKeyStore(ctx: CommandContext): CliError {
  const configured = ctx.host.env[KEYSTORE_ENV];
  if (configured !== undefined && configured !== "" && fileKeyStoreDir(configured) === null) {
    return new CliError("NoKeyStore", `${KEYSTORE_ENV} must be file:<absolute path>; nothing was created`);
  }
  return new CliError(
    "NoKeyStore",
    `there is no key store on ${ctx.host.platform} before phase 5 (set ${KEYSTORE_ENV}=file:<absolute path> for tests); nothing was created`,
  );
}

/** Output of step 5 (and of step 1's "already initialised"). */
function report(ctx: CommandContext, created: boolean, identity: StoreIdentity): void {
  writeResult(ctx, { created, deviceId: identity.deviceId, home: ctx.home }, [
    created ? "initialised agent-whisker" : "agent-whisker is already initialised",
    `device  ${identity.deviceId}`,
    `home    ${ctx.home}`,
  ]);
}
