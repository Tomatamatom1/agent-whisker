// Initialises the data directory and touches nothing outside it: no key store, no Keychain.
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
import { KEYSTORE_ENV } from "../keystore.ts";

const DEVICE_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;

const FALLBACK_DEVICE_ID = "device";

/** RFC 4648 base32 in lower case. */
const SUFFIX_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

const SUFFIX_LENGTH = 6;

/** 56 characters, a `-` and the suffix make at most 63. */
const HOST_PART_MAX = 56;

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
    const { created, identity } = runInit(ctx.home, given ?? mintDeviceId(ctx.host.hostname));

    report(ctx, created, identity);
    return EXIT.ok;
  },
};

/** absent: does not exist, or is an empty directory. */
type InitState = { status: "ready"; identity: StoreIdentity } | { status: "absent" } | { status: "not-empty" };

/** Read-only: opening and closing the data directory was measured to leave every file byte-identical. */
export function inspectInit(home: string): InitState {
  const existing = existingIdentity(home);
  if (existing !== null) return { status: "ready", identity: existing };
  return { status: absentOrEmptyDirectory(home) ? "absent" : "not-empty" };
}

/** deviceId's format is checked by the caller. */
export function runInit(home: string, deviceId: string): { created: boolean; identity: StoreIdentity } {
  const state = inspectInit(home);
  if (state.status === "ready") return { created: false, identity: state.identity };
  if (state.status === "not-empty") {
    throw new CliError("NotEmpty", `${home} exists and is neither an agent-whisker data directory nor empty`);
  }

  initStore({ home, deviceId });
  return { created: true, identity: withOpenStore(home, (store) => store.identity()) };
}

/**
 * `<host>-<suffix>`. A location records the device id of the machine its file is on, and two machines can share a
 * host name, so the host name alone is not enough; the host part only makes the id readable. Each suffix character is
 * the low five bits of one random byte: 256 is a multiple of 32, so each is uniform.
 */
export function mintDeviceId(hostname: string, random: (size: number) => Uint8Array = randomBytes): string {
  const host = deviceIdFromHostname(hostname).slice(0, HOST_PART_MAX).replace(/-+$/, "");
  const bytes = random(SUFFIX_LENGTH);
  if (bytes.length < SUFFIX_LENGTH) throw new Error(`mintDeviceId needs ${SUFFIX_LENGTH} random bytes`);
  let suffix = "";
  for (let i = 0; i < SUFFIX_LENGTH; i++) suffix += SUFFIX_ALPHABET[(bytes[i] as number) & 31];
  return `${host}-${suffix}`;
}

/** `MacBook-Pro.local` → `macbook-pro-local`; `***` → `device`. */
function deviceIdFromHostname(hostname: string): string {
  let id = "";
  for (const char of hostname.toLowerCase()) id += /^[a-z0-9-]$/.test(char) ? char : "-";
  id = id.replace(/^-+/, "").replace(/-+$/, "").slice(0, 63);
  return DEVICE_ID.test(id) ? id : FALLBACK_DEVICE_ID;
}

function existingIdentity(home: string): StoreIdentity | null {
  try {
    return withOpenStore(home, (store) => store.identity());
  } catch (error) {
    if (error instanceof StoreError && error.code === "NotAStore") return null;
    throw error;
  }
}

/** quick_check runs, so a damaged data directory is reported rather than called initialised. */
function withOpenStore<T>(home: string, fn: (store: Store) => T): T {
  const store = openStore({ home, yieldCheck: false });
  try {
    return fn(store);
  } finally {
    store.close();
  }
}

/** Reads only up to the first entry, so a large directory is never read in full. */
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

export function noKeyStore(ctx: CommandContext): CliError {
  return new CliError(
    "NoKeyStore",
    `there is no key store on ${ctx.host.platform} before phase 5 (set ${KEYSTORE_ENV}=file:<absolute path> for tests); nothing was created`,
  );
}

function report(ctx: CommandContext, created: boolean, identity: StoreIdentity): void {
  writeResult(ctx, { created, deviceId: identity.deviceId, home: ctx.home }, [
    created ? "initialised agent-whisker" : "agent-whisker is already initialised",
    `device  ${identity.deviceId}`,
    `home    ${ctx.home}`,
  ]);
}
