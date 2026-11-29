// Document ingestion: extracts a file, computes the location it is recorded at, stores its blobs, then decides which
// document the file belongs to and appends the events that say so. Reading a document back is library-read.ts's.
// A document id is fixed at creation and the file's place lives in doc.locate / doc.unlocate. Deciding runs in phases:
// one state read of the candidates, checks of their locations on disk outside any transaction (a slow volume must not
// hold the write lock), then the write transaction, repeated when the journal moved in between. Encoding and hash
// rules must not change.

import { closeSync, fstatSync, openSync, readSync, realpathSync, type Stats, statSync } from "node:fs";
import { dirname, parse, relative, resolve, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { appendInTx, type WriteTx, withStoreWriteTx } from "./append.ts";
import { getBlob, hasBlob, putBlob } from "./blobs.ts";
import type { CallContext } from "./context.ts";
import { crashPoint } from "./crashpoints.ts";
import { readDeviceId } from "./db.ts";
import { inferDocKind } from "./doc-kind.ts";
import { docVersion, sha256, toHex } from "./encoding.ts";
import { invalidEvent, StoreError } from "./errors.ts";
import { checkNotExcluded } from "./exclude.ts";
import {
  checkSource,
  chooseTitle,
  MAX_CONVERTED_SOURCE_FILE_BYTES,
  MAX_PDF_SOURCE_BYTES,
  MAX_SOURCE_FILE_BYTES,
  parseOutline,
  sourceStem,
} from "./extract.ts";
import { extractFile, extractorFor } from "./extractors.ts";
import type { Host } from "./host.ts";
import {
  checkActor,
  checkDocId,
  checkEntry,
  checkScope,
  checkString,
  checkTier,
  docId,
  MAX_STRING_BYTES,
  newDocId,
  type Tier,
  tierOfId,
} from "./ids.ts";
import { encodeJson, PAYLOAD_MAX_BYTES } from "./json.ts";
import { storeResolveProject } from "./project.ts";
import {
  type CurrentLocation,
  currentLocationsQuery,
  DOC_KINDS,
  type DocKind,
  foldPath,
  type LocationHolder,
  locationHoldersQuery,
} from "./reducers/library.ts";
import { readCursor } from "./replay.ts";
import { type Here, locationHere, type PathStat, projectRoots, statPath } from "./sources.ts";
import { readState, readStateInWriteTx } from "./state.ts";
import { checkKnownFields, isPlainObject } from "./validation.ts";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Input to store.ingestFile. Only these eight fields are allowed; extra ones raise InvalidEvent. */
export type IngestFileInput = {
  /** The document's scope: `user`, `agent:<agent name>` or `project:<project id>`. Fixed with the document. */
  scope: string;
  /** The document's tier: open, personal or sensitive. Part of the document id (its tier letter) and of every event. */
  tier: Tier;
  /**
   * Path of the local file to ingest (absolute, or relative to the process's current directory). Must refer to a
   * regular file (symlinks are followed to the end). Its bytes are read from here and its extension chooses the
   * extractor (extractors.ts's table, case-insensitive); its real path gives the location the document is recorded
   * at (locateFile).
   */
  path: string;
  /** note, paper, web or skill. When omitted, inferred from the location's label and extracted text; an explicit value wins. Written into doc.put. */
  docKind?: DocKind;
  /**
   * Title. When omitted, the extractor row's default-title rule: `first-heading` (Markdown and plain text) takes the
   * text of the outline's first level-1 heading, or without one the part of the location's label after its last `/`;
   * `file-stem` (PDF and docx) takes that name without extension. An empty string counts as given.
   */
  title?: string;
  /**
   * The document the file belongs to, `d<tier letter>_…`, when the person says so (`ingest --doc`): it must exist in
   * this scope and tier and have no file here other than this one. Without it the identity rules choose.
   */
  docId?: string;
  /** actor: `human`, `agent:<agent name>` or `system:<task name>`. Default human. Written into every appended event; plays no part in deciding what to append. */
  actor?: string;
  /** entry: `[a-z][a-z0-9-]{0,30}`. Default cli. Written into every appended event; plays no part in deciding what to append. */
  entry?: string;
};

/**
 * What an ingest did to the file's document: added, a new document; moved, it received doc.locate of the file's
 * location and doc.unlocate of at least one of its own locations; updated, it received any other event; unchanged,
 * nothing was appended for it (another document may still have given up the file's location).
 */
export type IngestStatus = "added" | "moved" | "updated" | "unchanged";

/** Result of store.ingestFile. */
export type IngestFileResult = {
  /**
   * Document id, `d<tier letter>_…`: the existing document the identity rules chose, or the new document's first id
   * (the hash of scope, tier and path for a project file when unused, otherwise random).
   */
  docId: string;
  /** The document version: 64 lowercase hex characters computed from the source, text and outline hashes and the extractor name. */
  version: string;
  /** See IngestStatus. */
  status: IngestStatus;
  /** Whether the document is removed (document remove). Ingest never restores it. */
  removed: boolean;
  /** The document's label after this ingest, as catalog and search show it (the source field). */
  label: string;
};

/** What ingestFile uses of the caller's Host: run for converters, homeDir for locations outside a project. */
export type IngestHost = Partial<Pick<Host, "run" | "homeDir">>;

// ---------------------------------------------------------------------------
// ingestFile
// ---------------------------------------------------------------------------

/**
 * store.ingestFile(input, host) on a handle: records the file at input.path, at its location L, in the document the
 * identity rules choose, in four phases:
 * 1. Prepare: check, locate and hash the file; reuse or extract its text and outline; title, kind and version.
 * 2. Read the journal position P and the candidates in one state read (readCandidates).
 * 3. Check the candidates' locations here, outside any transaction (checkLocation).
 * 4. In the write transaction, repeat from phase 2 if the journal moved; else choose (decide) and append (appendFor).
 * input.path is made absolute once (path.resolve against the process's current directory, which takes `..` lexically),
 * and that one path is checked, located, read and handed to the converters.
 * Every check is done before anything is written (input, extension, exclusion marker, location, file size and read,
 * UTF-8 or conversion, outline section count, whether the doc.put payload encodes), so when any of these errors is
 * reported the journal and blob store are unchanged.
 * All events have this scope and tier, stream library, and actor and entry from the input.
 *
 * Parameters: ctx comes from StoreHandle.run, and its journal connection must not be in a transaction; input see
 * IngestFileInput; host is the caller's Host: run is needed by rows with programs (converters can wait the row's
 * deadline, 120 seconds, for each program, before any transaction opens), homeDir by every scope other than a project.
 * Returns an IngestFileResult.
 * Throws:
 * - InvalidEvent: input breaks the rules (not an object, extra fields, invalid scope, tier, docKind, title, docId,
 *   actor, entry or path); path is not a regular file; the file is not inside a registered project of a project
 *   scope, or its path there breaks checkSource's rules; its location is longer than 1024 UTF-8 bytes (details
 *   { bytes, limit }) or breaks the general string rules; the file exceeds 256 MiB for PDF or 64 MiB otherwise;
 *   the doc.put payload exceeds 1 MiB; the docId document has a live or unknown location here other than L that
 *   does not resolve to the file (details { docId, device, path }).
 * - Excluded: the file's directory, or one of its ancestors, holds an entry named .agent-whisker-exclude, on the path
 *   as given or on its real path (checkNotExcluded). Checked after the extension and before the file is opened.
 * - NoSuchDocument: docId names no document of this scope and tier (details { docId, scope, tier }).
 * - NotAvailable: a scope other than a project without host.homeDir; an external program needed for conversion is
 *   missing, or the caller gave no host.run for it.
 * - UnsupportedFormat: an extension no extractor row claims (today .md, .markdown, .txt, .pdf and .docx);
 *   Markdown (including docx output) with more than 100 000 headings.
 * - NotUtf8: a Markdown or plain-text file's bytes are not valid UTF-8.
 * - ConvertFailed: an external program timed out, exited non-zero or exceeded the output cap. NoTextLayer: no text
 *   could be extracted from a PDF. See convert.ts's extract functions.
 * - Corrupt: journal.db has no meta.device_id.
 * - File-system errors propagate as is (ENOENT, EACCES, ...) when resolving or reading the file or the home
 *   directory: those files are the user's, not the store's.
 * - StorageFailed: the store's blob directory could not be written (putBlob; earlier blobs may already be stored by
 *   then), details { file, sqlite } naming the path under truth/blobs and the errno code.
 * - Busy: waited over 5000 milliseconds for a lock, or the journal moved between phases 2 and 4 three times
 *   (retryable, and a retry is a fresh ingest that reuses already-stored blobs).
 * - InternalError: a projector precondition was broken (a core bug).
 * When the transaction rolls back nothing remains in the journal; stored blobs stay as unreferenced garbage; the
 * projection catch-up was committed to state.db separately and is not affected by the rollback (state.ts's
 * readStateInWriteTx).
 * Side effects: looks up the exclusion marker in the file-system root and each directory down to the file's, then at
 * the path itself, before it resolves the path; reads the file at path and stats and resolves the candidates'
 * locations; resolves the project of a project-scope file (a state read); for uncached PDF and docx starts converters
 * via host.run (all exited on return); writes at most two blobs; commits events.
 */
export function storeIngestFile(ctx: CallContext, input: IngestFileInput, host?: IngestHost): IngestFileResult {
  const {
    scope,
    tier,
    path: givenPath,
    docKind: givenKind,
    title: givenTitle,
    docId: given,
    actor,
    entry,
  } = checkIngestInput(input);
  // One absolute path for the check, the location, the read and the converters: resolve takes `link/..` lexically and
  // the operating system physically, so checking one string and opening another could read a file the check never
  // cleared.
  const path = resolve(givenPath);
  // The extension, the exclusion marker and the location are checked before the file is read, so a file that cannot
  // be ingested is rejected without reading or converting it. The extension needs no file system, so an unsupported
  // name is UnsupportedFormat even when the file is absent; the marker is checked before anything opens the file.
  const spec = extractorFor(path);
  checkNotExcluded(path);
  const device = readDeviceId(ctx.journal);
  const file = locateFile(ctx, scope, path, host?.homeDir, device);
  const sourceLimit = spec.extensions.includes(".pdf") ? MAX_PDF_SOURCE_BYTES : MAX_SOURCE_FILE_BYTES;
  const limits = spec.programs.length > 0 ? [MAX_CONVERTED_SOURCE_FILE_BYTES, sourceLimit] : [sourceLimit];
  const raw = readSourceFile(path, limits);
  const sourceHash = toHex(sha256(raw));
  const run = host?.run;
  const cached =
    spec.programs.length > 0 && run !== undefined ? cachedConversion(ctx, scope, sourceHash, spec.name) : null;
  const extraction = cached ?? extractFile(spec, path, raw, run === undefined ? undefined : { run });
  const title =
    spec.title === "file-stem" && givenTitle === undefined
      ? sourceStem(file.label)
      : chooseTitle(givenTitle, extraction.outline, file.label);
  const docKind = givenKind ?? inferDocKind(file.label, extraction.text);
  const put = { docKind, title };
  encodeJson(put, PAYLOAD_MAX_BYTES);

  const blobs = ctx.paths.blobs;
  const textHash = putBlob(blobs, extraction.textBytes, ctx.observers?.host);
  const outlineHash = putBlob(blobs, extraction.outlineBytes, ctx.observers?.host);
  crashPoint("file.blobs-stored");
  ctx.observers?.ingestFile?.afterBlobsStored?.();
  const version = docVersion(sourceHash, textHash, outlineHash, extraction.extractor);
  const plan: Plan = {
    scope,
    tier,
    given,
    file,
    blank: /^\p{White_Space}*$/u.test(extraction.text),
    put,
    version,
    versionPayload: {
      version,
      sourceHash,
      textHash,
      outlineHash,
      extractor: extraction.extractor,
      bytes: extraction.textBytes.byteLength,
    },
    requires: [textHash, outlineHash],
    actor,
    entry,
  };

  for (let attempt = 1; attempt <= INGEST_ATTEMPTS; attempt++) {
    const read = readState(ctx, (db) => readCandidates(db, plan, sourceHash, device));
    const roots = projectRoots(file.root, read.aliases);
    const checks = new Map<CurrentLocation, Check>();
    for (const doc of read.docs.values()) {
      for (const location of doc.locations) {
        const check = checkLocation(location, { device, home: file.home, roots }, file);
        if (check !== null) checks.set(location, check);
      }
    }
    try {
      const result = withStoreWriteTx(
        ctx,
        (tx) => {
          if (readStateInWriteTx(tx, ctx, positionOf) !== read.position) throw new PositionMoved();
          return appendFor(tx, plan, read, checks, decide(plan, read, checks));
        },
        {
          beforeCommit: () => {
            crashPoint("file.appended");
            ctx.observers?.ingestFile?.beforeCommit?.();
          },
        },
      );
      crashPoint("file.committed");
      return result;
    } catch (error) {
      if (!(error instanceof PositionMoved)) throw error;
    }
  }
  throw new StoreError("Busy", "other writers kept changing the library while the file was ingested; try again", {
    details: { attempts: INGEST_ATTEMPTS },
  });
}

function cachedConversion(ctx: CallContext, scope: string, sourceHash: string, extractor: string) {
  const row = readState(ctx, (db) =>
    db
      .prepare(
        `SELECT text_hash, outline_hash FROM versions
         WHERE max_tier = 'sensitive' AND scope = ? AND source_hash = ? AND extractor = ? ORDER BY seq DESC LIMIT 1`,
      )
      .get(scope, sourceHash, extractor),
  );
  if (!row) return null;
  const dir = ctx.paths.blobs;
  const textHash = String(row.text_hash);
  const outlineHash = String(row.outline_hash);
  if (!hasBlob(dir, textHash) || !hasBlob(dir, outlineHash)) return null;
  const textBytes = getBlob(dir, textHash);
  const outlineBytes = getBlob(dir, outlineHash);
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  return {
    extractor,
    textBytes,
    outlineBytes,
    text: decoder.decode(textBytes),
    outline: parseOutline(decoder.decode(outlineBytes)),
  };
}

/** How many times phases 2 to 4 run before ingest gives up with Busy. */
const INGEST_ATTEMPTS = 3;

/** Thrown inside the write transaction when the journal position is no longer the one phase 2 read: roll back, repeat. */
class PositionMoved extends Error {}

/** Result of checkIngestInput: defaults filled in; title and docId are undefined when not given. */
type CheckedIngestInput = {
  scope: string;
  tier: Tier;
  path: string;
  docKind: DocKind | undefined;
  title: string | undefined;
  docId: string | undefined;
  actor: string;
  entry: string;
};

const INGEST_FIELDS: ReadonlySet<string> = new Set([
  "scope",
  "tier",
  "path",
  "docKind",
  "title",
  "docId",
  "actor",
  "entry",
]);

/**
 * Checks ingestFile's input and returns a copy with defaults filled in (each field is read once; only the copy is
 * used afterwards). Does not touch the file system.
 * "Not given" means the field is absent or undefined; null counts as given and fails as the wrong type.
 * Throws InvalidEvent when it is not a plain object; has fields beyond the eight (source among them: a location is
 * computed, never given); scope, tier, actor, entry or a given docId are invalid; docKind is not one of the four kinds;
 * title is given but not a string or contains a lone surrogate; or path is not a non-empty string or contains U+0000
 * (Node's file functions throw their own error for U+0000, so it is turned into InvalidEvent first).
 */
function checkIngestInput(input: unknown): CheckedIngestInput {
  if (!isPlainObject(input)) {
    throw invalidEvent("the ingestFile input must be an object");
  }
  checkKnownFields(input, INGEST_FIELDS, "the ingestFile input");
  const fields = input as Record<string, unknown>;
  const scope = checkScope(fields.scope);
  const tier = checkTier(fields.tier);
  const path = fields.path;
  if (typeof path !== "string" || path === "" || path.includes("\u0000")) {
    throw invalidEvent("path must be a non-empty string without U+0000");
  }
  const docKind = fields.docKind;
  if (docKind !== undefined && (typeof docKind !== "string" || !(DOC_KINDS as readonly string[]).includes(docKind))) {
    throw invalidEvent(`docKind must be one of ${DOC_KINDS.join(", ")}`);
  }
  const title = fields.title;
  if (title !== undefined && (typeof title !== "string" || !title.isWellFormed())) {
    throw invalidEvent("title must be a well-formed string");
  }
  return {
    scope,
    tier,
    path,
    docKind: docKind as DocKind | undefined,
    title,
    docId: fields.docId === undefined ? undefined : checkDocId(fields.docId),
    actor: checkActor(fields.actor === undefined ? "human" : fields.actor),
    entry: checkEntry(fields.entry === undefined ? "cli" : fields.entry),
  };
}

/**
 * Where the file is: its location as doc.locate stores it (volume absent for a project path) and its label, plus
 * what checking other locations against it needs: its real path f and the real path of the home directory (other
 * scopes) or of the project root it was found under (project scopes); the other one is null.
 */
type FileLocation = {
  device: string;
  path: string;
  volume?: string;
  label: string;
  real: string;
  home: string | null;
  root: string | null;
};

/**
 * The location the file at path is recorded at, computed here rather than by the caller so that every caller
 * stores the form the library reducer accepts. f is the file's real path from realpathSync.native, which on macOS
 * gives the on-disk case and spelling.
 * - Project scope: the project that resolveProject finds for f's folder (in the sensitive view, so any registration
 *   counts) must be the scope's project; the path is f relative to that root's realpathSync.native, with /
 *   separators, in Unicode NFC (git checks out NFC names while a macOS app may create NFD ones, and one spelling per
 *   file keeps every checkout on the same location), under checkSource's rules. Device "", no volume.
 * - Other scopes: device, this store's device id; the path is `~/` and f relative to the home directory's
 *   realpathSync.native when f is under it (the account name stays out of stored events), otherwise f itself;
 *   the volume root (volumeRoot) written the same way, `~` for the home directory itself. No normalisation, which
 *   would merge distinct files on case-sensitive volumes.
 * The label is the path without a leading `~/`. Throws InvalidEvent for a file outside the scope's project, a path
 * longer than 1024 UTF-8 bytes (message `the file's location is <n> bytes in UTF-8; the limit is 1024`, details
 * { bytes, limit }), or one that breaks checkSource's rules or the general string rules; NotAvailable when homeDir is
 * needed and absent. File-system errors (ENOENT, EACCES, ...) propagate. Reads the file system and, for a project
 * scope, state (resolveProject's projection catch-up); writes no journal event.
 */
function locateFile(
  ctx: CallContext,
  scope: string,
  path: string,
  homeDir: string | undefined,
  device: string,
): FileLocation {
  const real = realpathSync.native(path);
  if (scope.startsWith("project:")) {
    const project = storeResolveProject(ctx, { cwd: dirname(real), maxTier: "sensitive" });
    if (project?.scope !== scope) {
      throw new StoreError("InvalidEvent", `the file is not inside a registered directory of ${scope}`, {
        details: { scope, found: project?.scope ?? null },
      });
    }
    const root = realpathSync.native(project.root);
    const inProject = checkSource(checkLength(relative(root, real).split(sep).join("/").normalize("NFC")));
    return { device: "", path: inProject, label: inProject, real, home: null, root };
  }
  if (homeDir === undefined) {
    throw new StoreError(
      "NotAvailable",
      "a file outside a project is located relative to the home directory, and the caller gave none",
    );
  }
  const home = realpathSync.native(homeDir);
  const located = checkString(checkLength(fromHome(home, real)), "the file's location");
  return {
    device,
    path: located,
    volume: fromHome(home, volumeRoot(real)),
    label: located.startsWith("~/") ? located.slice(2) : located,
    real,
    home,
    root: null,
  };
}

/** A location's path as it will be stored, if it fits the 1024-byte limit of a stored string; InvalidEvent otherwise. */
function checkLength(path: string): string {
  const bytes = Buffer.byteLength(path, "utf8");
  if (bytes <= MAX_STRING_BYTES) return path;
  throw new StoreError(
    "InvalidEvent",
    `the file's location is ${bytes} bytes in UTF-8; the limit is ${MAX_STRING_BYTES}`,
    {
      details: { bytes, limit: MAX_STRING_BYTES },
    },
  );
}

/** path written relative to the real home directory home: `~` for home itself, `~/…` with / separators under it, otherwise unchanged. */
function fromHome(home: string, path: string): string {
  if (path === home) return "~";
  if (!path.startsWith(`${home}${sep}`)) return path;
  return `~/${path
    .slice(home.length + 1)
    .split(sep)
    .join("/")}`;
}

/**
 * The volume root of the file at the real path real. On POSIX, the directory reached from the file's folder by
 * moving to the parent for as long as st_dev stays the same (at most /): an unplugged disk or unmounted share later
 * leaves that directory absent or on another device, which tells a gone file from an unreachable one. On Windows, the
 * drive or share root (`X:\` or `\\server\share\`). File-system errors propagate.
 */
function volumeRoot(real: string): string {
  if (process.platform === "win32") return parse(real).root;
  let dir = dirname(real);
  const dev = statSync(dir, { bigint: true }).dev;
  // Each step shortens dir, so the loop ends at / at the latest.
  for (
    let parent = dirname(dir);
    parent !== dir && statSync(parent, { bigint: true }).dev === dev;
    parent = dirname(dir)
  ) {
    dir = parent;
  }
  return dir;
}

/**
 * Step 1's "read the file's bytes": a synchronous read with a cap.
 *
 * 1. stat (following symlinks): not a regular file raises InvalidEvent; exceeding a source limit raises InvalidEvent
 *    without reading the contents (this check comes before the UTF-8 check).
 *    stat comes before open so a FIFO is never opened: opening a FIFO waits until someone writes to it.
 * 2. Open, then fstat and repeat both checks, guarding against the file being replaced between stat and open.
 * 3. Read as many bytes as fstat reported. Each pass must read at least one byte or the loop stops (the file
 *    shrank after fstat; only what was read is returned), so the loop runs at most size passes; bytes appended
 *    after fstat are not read. What is read is a snapshot of that moment; a file being rewritten may be read half
 *    new and half old, which is the caller's concern.
 * Returns a newly allocated Uint8Array. Throws InvalidEvent; file-system errors propagate as is (ENOENT, EACCES,
 * EISDIR, ...). Always closes the file it opened.
 */
function readSourceFile(path: string, limits: readonly number[]): Uint8Array {
  checkSourceStats(statSync(path), limits);
  const fd = openSync(path, "r");
  try {
    const size = checkSourceStats(fstatSync(fd), limits);
    const bytes = new Uint8Array(size);
    let offset = 0;
    while (offset < size) {
      const read = readSync(fd, bytes, offset, size - offset, offset);
      if (read <= 0) break;
      offset += read;
    }
    return offset === size ? bytes : bytes.slice(0, offset);
  } finally {
    closeSync(fd);
  }
}

/** readSourceFile's two checks: a regular file within its source limits. Returns its length in bytes. Throws InvalidEvent. */
function checkSourceStats(stats: Stats, limits: readonly number[]): number {
  if (!stats.isFile()) throw invalidEvent("path must name a regular file");
  for (const limit of limits) {
    if (stats.size > limit) throw invalidEvent(`the file is larger than ${limit} bytes`, { bytes: stats.size });
  }
  return stats.size;
}

/** What phase 1 prepared for phases 2 to 4: the input, the file's location, and the payloads to append. */
type Plan = {
  scope: string;
  tier: Tier;
  given: string | undefined;
  file: FileLocation;
  /** Whether the extracted text is empty or only Unicode White_Space, which says little about which file it was. */
  blank: boolean;
  put: { docKind: DocKind; title: string };
  version: string;
  versionPayload: Record<string, unknown>;
  requires: string[];
  actor: string;
  entry: string;
};

/** A document the rules may choose: its documents row in the sensitive view and its current locations. */
type Candidate = {
  docId: string;
  docKind: string;
  title: string;
  currentVersion: string | null;
  label: string;
  removed: boolean;
  locations: CurrentLocation[];
};

/** What phase 2 reads in one state read. */
type StateRead = {
  /** The journal position (the highest seq) the projection was caught up to (positionOf). */
  position: string;
  /**
   * Every candidate by id: the docId document, the holders of the location, the documents with a current location of
   * the same fold (another spelling of it), and the documents in sameBytes.
   */
  docs: Map<string, Candidate>;
  /** The documents holding the location (locationHoldersQuery): rule 2's target first, the others in id order. */
  holders: LocationHolder[];
  /** C: the documents whose current version's source hash is the file's, in id order. */
  sameBytes: string[];
  /** This device's path aliases of the scope's project (none for other scopes): the roots a project path has here. */
  aliases: string[];
  /** A new document's id. */
  firstId: string;
};

/**
 * Phase 2, in the state read of the projector: the journal position and the candidates of the three rules, read in
 * the sensitive view, of plan's scope and tier, removed ones included; another spelling of the location is found
 * through the locations_fold index. device is this store's device id. Read-only.
 */
function readCandidates(db: DatabaseSync, plan: Plan, sourceHash: string, device: string): StateRead {
  const { scope, tier, file } = plan;
  const row = (id: string) =>
    db
      .prepare(
        `SELECT doc_kind, title, current_version, source, deleted FROM documents
          WHERE max_tier = 'sensitive' AND scope = ? AND doc_id = ?`,
      )
      .get(scope, id);
  const holders = locationHoldersQuery(db, { scope, tier, device: file.device, path: file.path });
  const sameBytes = db
    .prepare(
      `SELECT DISTINCT v.doc_id FROM versions v
         JOIN documents d ON d.max_tier = v.max_tier AND d.scope = v.scope AND d.doc_id = v.doc_id
                         AND d.current_version = v.version
        WHERE v.max_tier = 'sensitive' AND v.scope = ? AND v.source_hash = ? AND d.tier = ? ORDER BY v.doc_id`,
    )
    .all(scope, sourceHash, tier)
    .map((r) => String(r.doc_id));
  const spelled = db
    .prepare(
      `SELECT DISTINCT doc_id FROM locations
        WHERE max_tier = 'sensitive' AND device = ? AND scope = ? AND path_fold = ? AND until_seq IS NULL`,
    )
    .all(file.device, scope, foldPath(file.path))
    .map((r) => String(r.doc_id));
  const docs = new Map<string, Candidate>();
  for (const id of new Set([
    ...(plan.given === undefined ? [] : [plan.given]),
    ...holders.map((h) => h.docId),
    ...spelled,
    ...sameBytes,
  ])) {
    const found = row(id);
    if (found === undefined || tierOfId(id) !== tier) continue;
    docs.set(id, {
      docId: id,
      docKind: String(found.doc_kind),
      title: String(found.title),
      currentVersion: found.current_version === null ? null : String(found.current_version),
      label: String(found.source),
      removed: Number(found.deleted) === 1,
      locations: currentLocationsQuery(db, scope, id),
    });
  }
  const aliases =
    file.root === null
      ? []
      : db
          .prepare(
            `SELECT value FROM project_aliases
        WHERE max_tier = 'sensitive' AND scope = ? AND type = 'path' AND device_id = ? ORDER BY value`,
          )
          .all(scope, device)
          .map((r) => String(r.value));
  const hashed = file.root === null ? null : docId(scope, tier, file.path);
  return {
    position: positionOf(db),
    docs,
    holders,
    sameBytes,
    aliases,
    firstId: hashed !== null && row(hashed) === undefined ? hashed : newDocId(tier),
  };
}

/**
 * The journal position state.db's cursor was caught up to: its seq, as text ("undefined" when there is no cursor,
 * which cannot happen after a projection). db is state.db in the projector's transaction.
 */
function positionOf(db: DatabaseSync): string {
  return String(readCursor(db)?.seq);
}

/**
 * What checking a location here found (see checkLocation): its status, as "Checking a location here" defines it; its
 * status under the root of the file being ingested alone (local; the same as status outside a project); and whether
 * its stored path, under that root for a project path, resolves to the file itself.
 */
type Check = { status: Status; local: Status; resolves: boolean };

/** live: a regular file is there. gone: nothing is there and the volume or every root is present. unknown: neither. */
type Status = "live" | "gone" | "unknown";

/**
 * Phase 3 for one location: null when it cannot be checked here (another device's, or a project path without a root
 * here; locationHere). Otherwise stat (following symlinks) its full paths: live when one is a regular file; gone when
 * every one fails with ENOENT or ENOTDIR and the location's volume root or every root is present; unknown otherwise,
 * which counts as live, so an unplugged disk or an unreadable folder never moves or closes anything. local is the same
 * judgement under the file's own root only (here.roots[0]), so a file moved in one checkout of a project is not held
 * back by another checkout here. resolves when the first full path's realpathSync.native is the file's real path:
 * another spelling of the file's own name on a case- or normalisation-insensitive file system, or a symlink to it.
 * Reads the file system only.
 */
function checkLocation(location: CurrentLocation, here: Here, file: FileLocation): Check | null {
  const found = locationHere(location, here);
  if (found === null) return null;
  const { paths, present } = found;
  const stats = paths.map((path) => statPath(path));
  const statusOf = (of: PathStat[], isPresent: () => boolean): Status => {
    if (of.some((stat) => typeof stat === "object")) return "live";
    return of.every((stat) => stat === "missing") && isPresent() ? "gone" : "unknown";
  };
  const status = statusOf(stats, present);
  const local = location.device === "" ? statusOf(stats.slice(0, 1), () => true) : status;
  return { status, local, resolves: paths[0] !== undefined && realPath(paths[0]) === file.real };
}

/** realpathSync.native of path, or null when it fails. */
function realPath(path: string): string | null {
  try {
    return realpathSync.native(path);
  } catch {
    return null;
  }
}

/** Which document the file goes to (null: a new one), and whether its locations that resolve to the file are respelled. */
type Decision = { target: Candidate | null; respell: boolean };

/**
 * Phase 4's choice, by the first rule that applies (see storeIngestFile), from phase 2's read and phase 3's checks.
 * Throws NoSuchDocument when plan.given names no candidate, and InvalidEvent when that document has a live or unknown
 * location here other than the file's that does not resolve to the file. Pure.
 */
function decide(plan: Plan, read: StateRead, checks: ReadonlyMap<CurrentLocation, Check>): Decision {
  const { file } = plan;
  if (plan.given !== undefined) {
    const target = read.docs.get(plan.given);
    if (target === undefined) {
      throw new StoreError("NoSuchDocument", `no document ${plan.given} in ${plan.scope} at tier ${plan.tier}`, {
        details: { docId: plan.given, scope: plan.scope, tier: plan.tier },
      });
    }
    const kept = target.locations.find((l) => {
      const check = checks.get(l);
      return !isAt(l, file) && check !== undefined && !check.resolves && check.status !== "gone";
    });
    if (kept !== undefined) {
      throw new StoreError(
        "InvalidEvent",
        `document ${plan.given} still has a file here at ${kept.path}; only a document whose files here are gone takes another`,
        { details: { docId: plan.given, device: kept.device, path: kept.path } },
      );
    }
    return { target, respell: true };
  }
  const holder = read.holders[0];
  if (holder !== undefined) return { target: read.docs.get(holder.docId) ?? null, respell: false };
  const fold = foldPath(file.path);
  let spelled: { doc: Candidate; location: CurrentLocation } | null = null;
  for (const doc of read.docs.values()) {
    for (const l of doc.locations) {
      if (l.device !== file.device || foldPath(l.path) !== fold || checks.get(l)?.resolves !== true) continue;
      if (spelled === null || l.first < spelled.location.first) spelled = { doc, location: l };
    }
  }
  if (spelled !== null) return { target: spelled.doc, respell: true };
  const sameBytes = read.sameBytes.flatMap((id) => read.docs.get(id) ?? []);
  const local = (doc: Candidate) => doc.locations.flatMap((l) => checks.get(l)?.local ?? []);
  let moved = sameBytes.filter((doc) => local(doc).includes("gone") && local(doc).every((s) => s === "gone"));
  const gone = (doc: Candidate) => doc.locations.filter((l) => checks.get(l)?.local === "gone");
  const at = segments(file.path);
  if (plan.blank || sameBytes.length > 1) {
    const near = (path: string[]) =>
      [1, 2].some((n) => path.length >= n && at.length >= n && path.at(-n) === at.at(-n));
    moved = moved.filter((doc) => gone(doc).some((l) => near(segments(l.path))));
  }
  if (moved.length > 1) {
    const run = (doc: Candidate) => Math.max(...gone(doc).map((l) => trailingRun(segments(l.path), at)));
    const longest = Math.max(...moved.map(run));
    moved = moved.filter((doc) => run(doc) === longest);
  }
  return { target: moved.length === 1 ? (moved[0] ?? null) : null, respell: false };
}

/** Whether location is the file's location (same device and path, byte for byte). */
function isAt(location: { device: string; path: string }, file: FileLocation): boolean {
  return location.device === file.device && location.path === file.path;
}

/**
 * A path's segments: its parts between /, and also between \ in the Windows forms (`X:\…`, `\\server\share\…`); the
 * `~` of `~/…` and empty parts are not segments.
 */
function segments(path: string): string[] {
  const rest = path.startsWith("~/") ? path.slice(2) : path;
  return rest.split(/^(?:[A-Za-z]:[\\/]|\\\\)/.test(rest) ? /[\\/]/ : "/").filter((s) => s !== "");
}

/** How many trailing segments a and b share. */
function trailingRun(a: string[], b: string[]): number {
  let n = 0;
  while (n < a.length && n < b.length && a[a.length - 1 - n] === b[b.length - 1 - n]) n++;
  return n;
}

/**
 * Phase 4's appends in the write transaction tx, in the order storeIngestFile gives, and the result. Every
 * doc.unlocate closes the open doc.locate events of its location that phase 2 read. The label returned is the one
 * the reducer computes from the events: the file's when it was located now, otherwise that of the target's remaining
 * current location here whose doc.locate came last. Throws what appendInTx throws (InvalidEvent).
 */
function appendFor(
  tx: WriteTx,
  plan: Plan,
  read: StateRead,
  checks: ReadonlyMap<CurrentLocation, Check>,
  decision: Decision,
): IngestFileResult {
  const { scope, tier, file, version } = plan;
  const target = decision.target;
  const id = target?.docId ?? read.firstId;
  const location = { device: file.device, path: file.path };
  const append = (subject: string, kind: string, payload: Record<string, unknown>, requires: string[] = []) =>
    appendInTx(tx, {
      scope,
      tier,
      stream: "library",
      subject,
      actor: plan.actor,
      entry: plan.entry,
      kind,
      payload,
      requires,
    });
  const locate = () =>
    append(id, "doc.locate", file.volume === undefined ? { location } : { location, volume: file.volume });
  if (target === null) {
    append(id, "doc.put", plan.put);
    locate();
    append(id, "doc.version", plan.versionPayload, plan.requires);
    return { docId: id, version, status: "added", removed: false, label: file.label };
  }
  for (const other of read.holders) {
    if (other.docId !== id) append(other.docId, "doc.unlocate", { location, closes: other.opened });
  }
  const events: string[] = [];
  if (target.docKind !== plan.put.docKind || target.title !== plan.put.title) {
    append(id, "doc.put", plan.put);
    events.push("put");
  }
  // currentLocationsQuery gives them in byte order of (device, path).
  const closing = target.locations.filter((l) => {
    const check = checks.get(l);
    return !isAt(l, file) && (check?.status === "gone" || (decision.respell && check?.resolves === true));
  });
  for (const l of closing) {
    append(id, "doc.unlocate", { location: { device: l.device, path: l.path }, closes: l.opened });
    events.push("unlocate");
  }
  const located = !target.locations.some((l) => isAt(l, file));
  if (located) {
    locate();
    events.push("locate");
  }
  if (target.currentVersion !== version) {
    append(id, "doc.version", plan.versionPayload, plan.requires);
    events.push("version");
  }
  let label = file.label;
  if (!located) {
    const remaining = target.locations.filter(
      (l) => !closing.includes(l) && (l.device === "" || l.device === file.device),
    );
    const last = remaining.reduce<CurrentLocation | null>(
      (best, l) => (best === null || l.last > best.last ? l : best),
      null,
    );
    label = last === null ? target.label : last.path.startsWith("~/") ? last.path.slice(2) : last.path;
  }
  const status = located && events.includes("unlocate") ? "moved" : events.length > 0 ? "updated" : "unchanged";
  return { docId: id, version, status, removed: target.removed, label };
}
