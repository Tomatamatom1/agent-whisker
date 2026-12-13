// Document ingestion. A document id is fixed at creation and the file's place lives in doc.locate / doc.unlocate.
// Candidates' locations are checked on disk outside any transaction, because a slow volume must not hold the write
// lock. Retry from the state read if the journal moved.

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
import { extractFile, extractorFor, reuseConversion } from "./extractors.ts";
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

export function validOcrLang(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z][a-zA-Z0-9_]{0,31}(?:\+[a-zA-Z][a-zA-Z0-9_]{0,31}){0,7}$/u.test(value);
}

export type IngestFileInput = {
  scope: string;
  tier: Tier;
  /** Its real path gives the location the document is recorded at. */
  path: string;
  docKind?: DocKind;
  ocr?: boolean;
  ocrLang?: string;
  refresh?: boolean;
  /** An empty string counts as given. */
  title?: string;
  /** `ingest --doc`: it must exist in this scope and tier and have no file here other than this one. */
  docId?: string;
  /** Written into every event; plays no part in deciding what to append. */
  actor?: string;
  entry?: string;
};

/**
 * moved: the document received doc.locate of the file's location and doc.unlocate of one of its own. unchanged:
 * nothing was appended for it, though another document may still have given up the file's location.
 */
export type IngestStatus = "added" | "moved" | "updated" | "unchanged";

export type IngestFileResult = {
  docId: string;
  version: string;
  status: IngestStatus;
  /** Ingest never restores a removed document. */
  removed: boolean;
  label: string;
};

export type IngestHost = Partial<Pick<Host, "run" | "homeDir" | "env">>;

/**
 * Every check is done before anything is written, so a refused file leaves the journal and blob store unchanged.
 * Converters can wait their row's deadline (120 s) per program, before any transaction opens. Busy after the journal
 * moved three times is retryable, and a retry reuses the blobs already stored. On rollback stored blobs stay as
 * unreferenced garbage, and the projection catch-up stays committed to state.db.
 */
export function storeIngestFile(ctx: CallContext, input: IngestFileInput, host?: IngestHost): IngestFileResult {
  const {
    scope,
    tier,
    path: givenPath,
    ocr,
    ocrLang,
    refresh,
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
  // The extension needs no file system, so an unsupported name is UnsupportedFormat even when the file is absent; the
  // exclusion marker is checked before anything opens the file.
  const spec = extractorFor(path, ocr);
  checkNotExcluded(path);
  const device = readDeviceId(ctx.journal);
  const file = locateFile(ctx, scope, path, host?.homeDir, device);
  const sourceLimit = spec.extensions.includes(".pdf") ? MAX_PDF_SOURCE_BYTES : MAX_SOURCE_FILE_BYTES;
  const limits = spec.programs.length > 0 ? [MAX_CONVERTED_SOURCE_FILE_BYTES, sourceLimit] : [sourceLimit];
  const raw = readSourceFile(path, limits);
  const sourceHash = toHex(sha256(raw));
  const run = host?.run;
  const languageOverride = ocrLang !== undefined && spec.programs.some(({ program }) => program === "tesseract");
  const cached =
    !refresh && !languageOverride && spec.programs.length > 0 && run !== undefined
      ? reuseConversion(spec, (names) => cachedConversion(ctx, scope, sourceHash, names))
      : null;
  const extraction = cached ?? extractFile(spec, path, raw, host, ocrLang);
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

function cachedConversion(ctx: CallContext, scope: string, sourceHash: string, names: readonly string[]) {
  const row = readState(ctx, (db) =>
    db
      .prepare(
        `SELECT extractor, text_hash, outline_hash FROM versions
         WHERE max_tier = 'sensitive' AND scope = ? AND source_hash = ? AND extractor IN (${names.map(() => "?").join(",")}) ORDER BY seq DESC LIMIT 1`,
      )
      .get(scope, sourceHash, ...names),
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
    extractor: String(row.extractor),
    textBytes,
    outlineBytes,
    text: decoder.decode(textBytes),
    outline: parseOutline(decoder.decode(outlineBytes)),
  };
}

const INGEST_ATTEMPTS = 3;

class PositionMoved extends Error {}

type CheckedIngestInput = {
  scope: string;
  tier: Tier;
  path: string;
  docKind: DocKind | undefined;
  ocr: boolean;
  ocrLang: string | undefined;
  refresh: boolean;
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
  "ocr",
  "ocrLang",
  "refresh",
  "title",
  "docId",
  "actor",
  "entry",
]);

/**
 * Each field is read once; only the copy is used afterwards. null counts as given and fails as the wrong type. U+0000
 * in path is refused here because Node's file functions would throw their own error for it.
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
  const ocr = fields.ocr;
  if (ocr !== undefined && typeof ocr !== "boolean") throw invalidEvent("ocr must be a boolean");
  const ocrLang = fields.ocrLang;
  if (ocrLang !== undefined && !validOcrLang(ocrLang))
    throw invalidEvent("ocrLang must be a language list like chi_tra+eng");
  const refresh = fields.refresh;
  if (refresh !== undefined && typeof refresh !== "boolean") throw invalidEvent("refresh must be a boolean");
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
    ocr: ocr === true || ocrLang !== undefined,
    ocrLang,
    refresh: refresh === true,
    docKind: docKind as DocKind | undefined,
    title,
    docId: fields.docId === undefined ? undefined : checkDocId(fields.docId),
    actor: checkActor(fields.actor === undefined ? "human" : fields.actor),
    entry: checkEntry(fields.entry === undefined ? "cli" : fields.entry),
  };
}

/** home is set outside a project, root inside one; the other is null. */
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
 * Computed here rather than by the caller so every caller stores the form the library reducer accepts.
 * realpathSync.native gives the on-disk case and spelling on macOS.
 * - Project scope: relative to the project root, in NFC: git checks out NFC names while a macOS app may create NFD
 *   ones, and one spelling per file keeps every checkout on the same location.
 * - Other scopes: `~/…` under the home directory, so the account name stays out of stored events. No normalisation,
 *   which would merge distinct files on case-sensitive volumes.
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

function fromHome(home: string, path: string): string {
  if (path === home) return "~";
  if (!path.startsWith(`${home}${sep}`)) return path;
  return `~/${path
    .slice(home.length + 1)
    .split(sep)
    .join("/")}`;
}

/**
 * On POSIX, the highest directory on the file's st_dev: an unplugged disk or unmounted share later leaves it absent
 * or on another device, which tells a gone file from an unreachable one.
 */
function volumeRoot(real: string): string {
  if (process.platform === "win32") return parse(real).root;
  let dir = dirname(real);
  const dev = statSync(dir, { bigint: true }).dev;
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
 * stat comes before open so a FIFO is never opened: opening one waits until someone writes to it. fstat repeats the
 * checks in case the file was replaced in between. A file being rewritten may be read half new and half old.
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

function checkSourceStats(stats: Stats, limits: readonly number[]): number {
  if (!stats.isFile()) throw invalidEvent("path must name a regular file");
  for (const limit of limits) {
    if (stats.size > limit) throw invalidEvent(`the file is larger than ${limit} bytes`, { bytes: stats.size });
  }
  return stats.size;
}

type Plan = {
  scope: string;
  tier: Tier;
  given: string | undefined;
  file: FileLocation;
  /** Empty or only White_Space text says little about which file it was. */
  blank: boolean;
  put: { docKind: DocKind; title: string };
  version: string;
  versionPayload: Record<string, unknown>;
  requires: string[];
  actor: string;
  entry: string;
};

type Candidate = {
  docId: string;
  docKind: string;
  title: string;
  currentVersion: string | null;
  label: string;
  removed: boolean;
  locations: CurrentLocation[];
};

type StateRead = {
  position: string;
  docs: Map<string, Candidate>;
  /** The holder the location goes to first, the others in id order. */
  holders: LocationHolder[];
  /** Documents whose current version's source hash is the file's, in id order. */
  sameBytes: string[];
  /** The roots a project path has on this device. */
  aliases: string[];
  firstId: string;
};

/** Read in the sensitive view, removed documents included. */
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

/** A cursor always exists after a projection. */
function positionOf(db: DatabaseSync): string {
  return String(readCursor(db)?.seq);
}

type Check = { status: Status; local: Status; resolves: boolean };

/** gone: nothing is there and the volume or every root is present. unknown counts as live. */
type Status = "live" | "gone" | "unknown";

/**
 * unknown counts as live, so an unplugged disk or an unreadable folder never moves or closes anything. local judges
 * under the file's own root only, so a file moved in one checkout of a project is not held back by another checkout
 * here. resolves catches another spelling of the file's own name on a case- or normalisation-insensitive file
 * system, or a symlink to it.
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

function realPath(path: string): string | null {
  try {
    return realpathSync.native(path);
  } catch {
    return null;
  }
}

/** target null: a new document. respell: its locations that resolve to the file are closed. */
type Decision = { target: Candidate | null; respell: boolean };

/**
 * The first rule that applies: the given docId; the location's holder; a document holding another spelling that
 * resolves to the file; the one same-bytes document whose locations are all gone here. With blank text or several
 * same-bytes documents, a gone location must also share a parent or file name, and a tie goes to the longest shared
 * path tail.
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

function isAt(location: { device: string; path: string }, file: FileLocation): boolean {
  return location.device === file.device && location.path === file.path;
}

function segments(path: string): string[] {
  const rest = path.startsWith("~/") ? path.slice(2) : path;
  return rest.split(/^(?:[A-Za-z]:[\\/]|\\\\)/.test(rest) ? /[\\/]/ : "/").filter((s) => s !== "");
}

function trailingRun(a: string[], b: string[]): number {
  let n = 0;
  while (n < a.length && n < b.length && a[a.length - 1 - n] === b[b.length - 1 - n]) n++;
  return n;
}

/** The label returned must be the one the reducer computes from these events. */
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
