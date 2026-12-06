import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  copyFileSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { isErrno } from "./db.ts";
import { answerText, displayUrl } from "./endpoint.ts";
import { invalidArgument, StoreError } from "./errors.ts";
import { checkNotExcluded } from "./exclude.ts";
import { type Host, RUN_NOT_STARTED_CODE } from "./host.ts";
import type { Tier } from "./ids.ts";
import { type DocumentSource, onDiskPath } from "./sources.ts";
import type { Store } from "./store.ts";
import { isPlainObject } from "./validation.ts";

/** Bytes of one extraction answer read at most, as for the reranking gateway (rerank.ts): a longer body fails the call. */
const ANSWER_MAX_BYTES = 1_048_576;

export const EXTRACT_ENV = {
  enabled: "AGENT_WHISKER_EXTRACT",
  url: "AGENT_WHISKER_EXTRACT_URL",
  model: "AGENT_WHISKER_EXTRACT_MODEL",
  key: "AGENT_WHISKER_EXTRACT_KEY",
} as const;
export const EXTRACT_MAX_MEDIA = 4;
export const EXTRACT_MAX_ITEM_BYTES = 4 * 1024 * 1024;
export const EXTRACT_MAX_TOTAL_BYTES = 8 * 1024 * 1024;

type ExtractHost = Pick<Host, "env" | "fetch" | "homeDir"> & Partial<Pick<Host, "run">>;
type Options = {
  fields: Record<string, unknown>;
  state?: string | undefined;
  sourceOnly?: boolean | undefined;
  referenceDate?: string | undefined;
  pages?: readonly number[] | undefined;
  url?: string | undefined;
  model?: string | undefined;
  key?: string | undefined;
  timeoutMs?: number | undefined;
};
type Media = { content_type: string; base64: string };
type ExtractReply = Record<string, unknown> & { answers: Record<string, Record<string, unknown>> };
type Probe =
  | { state: "off" | "not-configured" }
  | { state: "ok"; ms: number; url: string; model: string }
  | { state: "failed"; reason: string; url: string; model: string };

function off(env: Host["env"]): boolean {
  return /^(off|0|false|no)$/i.test(env[EXTRACT_ENV.enabled]?.trim() ?? "");
}

export function extractConfigured(env: Host["env"]): boolean {
  return !off(env) && Boolean(env[EXTRACT_ENV.url]?.trim());
}

/**
 * Whether url is an http or https address whose host is loopback as rerank.ts's isLoopback counts it: localhost,
 * any address in 127.0.0.0/8, or [::1]. Pure; an unparseable URL is not loopback.
 */
export function isLoopbackExtractUrl(url: string): boolean {
  try {
    const { protocol, hostname } = new URL(url);
    return (
      (protocol === "http:" || protocol === "https:") &&
      (hostname === "localhost" || hostname === "[::1]" || hostname === "::1" || /^127\.\d+\.\d+\.\d+$/u.test(hostname))
    );
  } catch {
    return false;
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return (
    isPlainObject(value) && (Object.getPrototypeOf(value) === null || Object.getPrototypeOf(value) === Object.prototype)
  );
}

export function validateExtractFields(
  fields: unknown,
  options: { sourceOnly?: boolean | undefined } = {},
): Record<string, unknown> {
  function mapping(value: unknown, depth: number): Record<string, unknown> {
    if (!record(value) || !Object.keys(value).length) throw invalidArgument("fields must be a non-empty plain object");
    return Object.fromEntries(
      Object.entries(value).map(([name, spec]) => {
        if (name.length < 1 || name.length > 128) throw invalidArgument("field names must have 1 to 128 characters");
        return [name, field(spec, depth)];
      }),
    );
  }
  function field(spec: unknown, depth: number): Record<string, unknown> {
    if (depth > 64 || !record(spec))
      throw invalidArgument("each field must be a plain schema object nested at most 64 levels");
    if (spec.source_only !== undefined && typeof spec.source_only !== "boolean")
      throw invalidArgument("source_only must be a boolean");
    switch (spec.type) {
      case "object":
        return { ...spec, fields: mapping(spec.fields, depth + 1) };
      case "list":
        return { ...spec, item: field(spec.item, depth + 1) };
      case "enum":
        if (
          !Array.isArray(spec.options) ||
          !spec.options.length ||
          !spec.options.every((item) => typeof item === "string" && item.length > 0)
        )
          throw invalidArgument("enum requires a non-empty array of string options");
        break;
      case "text":
      case "number":
      case "date":
      case "time":
        break;
      default:
        throw invalidArgument("field type must be text, number, date, time, enum, object, or list");
    }
    return options.sourceOnly && spec.source_only === undefined ? { ...spec, source_only: true } : { ...spec };
  }
  return mapping(fields, 0);
}

function checkedPages(pages: readonly number[]): readonly number[] {
  if (
    !Array.isArray(pages) ||
    pages.length < 1 ||
    pages.length > EXTRACT_MAX_MEDIA ||
    !Array.from(pages).every((page) => Number.isSafeInteger(page) && page > 0)
  ) {
    throw invalidArgument("pages must contain 1 to 4 positive 1-based page numbers");
  }
  return pages;
}

function pdfRun(host: Partial<Pick<Host, "run">>, args: string[]) {
  const result = host.run?.("qpdf", args, { timeoutMs: 30_000 });
  if (!result || result.code === RUN_NOT_STARTED_CODE || result.code === 127)
    throw new StoreError("NotAvailable", "PDF extraction requires qpdf");
  if (result.code !== 0 && result.code !== 3)
    throw new StoreError("ConvertFailed", "qpdf could not read the PDF or select those pages; check the page range");
  return result;
}

function temporary<T>(work: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "agent-whisker-extract-"));
  try {
    return work(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function checkSize(size: number): void {
  if (size > EXTRACT_MAX_ITEM_BYTES)
    throw invalidArgument("an extraction item exceeds 4 MiB; select fewer pages or a smaller file");
}

function itemBytes(path: string): Buffer {
  checkSize(statSync(path).size);
  const bytes = readFileSync(path);
  checkSize(bytes.byteLength);
  return bytes;
}

export function slicePdfPages(host: Pick<Host, "run">, pdfPath: string, pages: readonly number[]): Uint8Array {
  checkedPages(pages);
  return temporary((dir) => {
    const out = join(dir, "pages.pdf");
    pdfRun(host, ["--empty", "--pages", pdfPath, pages.join(","), "--", out]);
    if (!statSync(out, { throwIfNoEntry: false })?.isFile())
      throw new StoreError("ConvertFailed", "qpdf produced no PDF");
    const bytes = itemBytes(out);
    if (!bytes.subarray(0, 5).equals(Buffer.from("%PDF-")))
      throw new StoreError("ConvertFailed", "qpdf produced an invalid PDF");
    return bytes;
  });
}

function defaultPages(count: number): number[] {
  if (count > EXTRACT_MAX_MEDIA)
    throw invalidArgument(
      `PDF has ${count} pages; Clairic accepts at most 4 pages per request; specify pages (1 to 4 selections)`,
      { pageCount: count, maxPages: EXTRACT_MAX_MEDIA },
    );
  return Array.from({ length: count }, (_, index) => index + 1);
}

function pdfCount(host: ExtractHost, path: string): number {
  const count = Number(pdfRun(host, ["--show-npages", path]).stdout.trim());
  if (!Number.isSafeInteger(count) || count < 1)
    throw new StoreError("ConvertFailed", "qpdf could not count PDF pages; specify pages");
  return count;
}

function endpoint(env: Host["env"], input: Options) {
  const configured = env[EXTRACT_ENV.url]?.trim();
  const rawUrl = input.url?.trim() ?? configured;
  if (off(env) || !rawUrl)
    throw new StoreError("NotAvailable", `extraction is off or not configured; set ${EXTRACT_ENV.url} to enable it`);
  const url = URL.parse(rawUrl);
  if (!url || !["http:", "https:"].includes(url.protocol))
    throw invalidArgument("the extraction endpoint must be an HTTP(S) URL");
  url.hash = "";
  const key =
    input.key ??
    (!input.url || !configured || URL.parse(configured)?.origin === url.origin ? env[EXTRACT_ENV.key] : undefined);
  return { url: url.href, key, model: input.model?.trim() ?? env[EXTRACT_ENV.model]?.trim() };
}

function request(host: ExtractHost, input: Options) {
  const target = endpoint(host.env, input);
  const fields = validateExtractFields(input.fields, { sourceOnly: input.sourceOnly });
  if (input.pages !== undefined) checkedPages(input.pages);
  const date = input.referenceDate;
  if (
    date !== undefined &&
    (!/^\d{4}-\d{2}-\d{2}$/.test(date) || new Date(`${date}T00:00:00Z`).toJSON()?.slice(0, 10) !== date)
  )
    throw invalidArgument("reference_date must be a valid YYYY-MM-DD date");
  const timeout = input.timeoutMs ?? 60_000;
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 2_147_483_647)
    throw invalidArgument("timeoutMs must be a positive 32-bit integer");
  const documents: Media[] = [],
    images: Media[] = [],
    texts: string[] = [];
  let total = 0,
    count = 0;
  function reserve(bytes: number) {
    checkSize(bytes);
    total += bytes;
    if (total > EXTRACT_MAX_TOTAL_BYTES) throw invalidArgument("extraction inputs exceed 8 MiB in total");
  }
  function media(slots: number) {
    count += slots;
    if (count > EXTRACT_MAX_MEDIA) throw invalidArgument("Clairic accepts at most 4 PDF pages and images in total");
  }
  if (input.state) {
    reserve(Buffer.byteLength(input.state));
    texts.push(input.state);
  }
  return {
    target,
    text(value: string) {
      reserve(Buffer.byteLength(value));
      texts.push(value);
    },
    image(path: string, mime: string) {
      media(1);
      const bytes = itemBytes(path);
      reserve(bytes.byteLength);
      images.push({ content_type: mime, base64: bytes.toString("base64") });
    },
    pdf(path: string, selected: readonly number[]) {
      media(selected.length);
      if (!host.run) throw new StoreError("NotAvailable", "PDF extraction requires qpdf");
      const bytes = slicePdfPages({ run: host.run }, path, selected);
      reserve(bytes.byteLength);
      documents.push({ content_type: "application/pdf", base64: Buffer.from(bytes).toString("base64") });
    },
    async send(): Promise<ExtractReply> {
      const state = texts.join("\n\n");
      if (!count && !state.trim()) throw invalidArgument("supply a document, image, or non-empty state for extraction");
      const payload = {
        ...(target.model && { model: target.model }),
        fields,
        ...(state && { state }),
        ...(date && { reference_date: date }),
        ...(images.length && { images }),
        ...(documents.length && { documents }),
      };
      const controller = new AbortController();
      const deadline = setTimeout(() => controller.abort(), timeout);
      let status: number | undefined;
      try {
        const exchange = async () => {
          const init = {
            method: "POST",
            headers: {
              "content-type": "application/json",
              ...(target.key && { authorization: `Bearer ${target.key}` }),
            },
            body: JSON.stringify(payload),
            signal: controller.signal,
            redirect: "manual",
          } as const;
          const response = await host.fetch(target.url, init);
          if (response.status !== 200) {
            status = response.status;
            throw new Error();
          }
          const data: unknown = JSON.parse((await answerText(response.body, ANSWER_MAX_BYTES)) ?? "");
          if (!record(data) || !record(data.answers)) throw new Error();
          const answers: Record<string, Record<string, unknown>> = Object.fromEntries(
            Object.entries(data.answers).map(([name, answer]) => {
              if (!record(answer)) throw new Error();
              return [name, answer];
            }),
          );
          if (!Object.keys(fields).every((name) => Object.hasOwn(answers, name))) throw new Error();
          return { ...data, answers };
        };
        return await Promise.race([
          exchange(),
          new Promise<never>((_, reject) =>
            controller.signal.addEventListener("abort", () => reject(new Error()), { once: true }),
          ),
        ]);
      } catch {
        if (status !== undefined && Number.isSafeInteger(status))
          throw new StoreError("NotAvailable", `extraction endpoint answered HTTP ${status}`);
        throw new StoreError(
          "NotAvailable",
          controller.signal.aborted
            ? `extraction timed out after ${timeout} ms`
            : "extraction endpoint is unreachable or returned an invalid answer",
        );
      } finally {
        clearTimeout(deadline);
      }
    },
  };
}

function localFile(path: string): string | null {
  let current = path;
  while (true) {
    try {
      checkNotExcluded(current);
      const real = onDiskPath(current);
      checkNotExcluded(real);
      return current === path && statSync(real).isFile() ? real : null;
    } catch (error) {
      if (!isErrno(error, "ENOENT") && !isErrno(error, "ENOTDIR")) throw error;
      const parent = dirname(current);
      if (parent === current) return null;
      current = parent;
    }
  }
}

const IMAGE_MIME: ReadonlyMap<string, string> = new Map([
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".webp", "image/webp"],
]);

export async function extractFromFiles(
  host: ExtractHost & Pick<Host, "cwd">,
  input: Options & { paths: readonly string[] },
): Promise<ExtractReply> {
  const files = input.paths.map((given) => {
    const path = localFile(resolve(host.cwd, given));
    if (!path) throw new StoreError("MissingSource", "an extraction input file does not exist");
    return { path, ext: extname(given).toLowerCase() };
  });
  if (input.pages && files.filter(({ ext }) => ext === ".pdf").length !== 1)
    throw invalidArgument("pages requires exactly one PDF input");
  const extraction = request(host, input);
  for (const { path, ext } of files) {
    const mime = IMAGE_MIME.get(ext);
    if (mime) extraction.image(path, mime);
    else if (ext === ".pdf") extraction.pdf(path, input.pages ?? defaultPages(pdfCount(host, path)));
    else if (ext === ".md" || ext === ".txt") {
      extraction.text(itemBytes(path).toString("utf8"));
    } else throw new StoreError("UnsupportedFormat", "extract accepts PDF, PNG, JPEG, WebP, Markdown and text files");
  }
  return extraction.send();
}

function libraryPath(source: DocumentSource, home: string): string | null {
  const paths = source.locations.filter(({ device }) => device === source.device).map(({ path }) => path);
  for (const root of source.roots) {
    const path = resolve(root, source.source);
    const sub = relative(root, path);
    if (sub && !sub.startsWith("..") && !isAbsolute(sub)) paths.push(path);
  }
  for (const path of paths) {
    const absolute = path.startsWith("~/") ? join(home, path.slice(2)) : path;
    if (!isAbsolute(absolute)) continue;
    const found = localFile(absolute);
    if (found) return found;
  }
  return null;
}

function matchesVersion(path: string, expected: string): boolean {
  const hash = createHash("sha256"),
    buffer = Buffer.alloc(64 * 1024),
    fd = openSync(path, "r");
  try {
    for (let length = readSync(fd, buffer); length; length = readSync(fd, buffer))
      hash.update(buffer.subarray(0, length));
    return hash.digest("hex") === expected;
  } finally {
    closeSync(fd);
  }
}

export async function extractFromLibrary(
  store: Store,
  host: ExtractHost,
  input: Options & {
    scopes: readonly string[];
    maxTier: Tier;
    docId: string;
    section?: number | undefined;
    chunk?: number | undefined;
  },
): Promise<ExtractReply> {
  const extraction = request(host, input);
  const { scopes, maxTier, docId, section, chunk, pages } = input;
  if ([pages, section, chunk].filter((part) => part !== undefined).length > 1)
    throw invalidArgument("choose just one of pages, section, or chunk");
  for (const selector of [section, chunk]) {
    if (selector !== undefined && (!Number.isSafeInteger(selector) || selector < 0))
      throw invalidArgument("section and chunk must be non-negative integers");
  }
  const effectiveTier = isLoopbackExtractUrl(extraction.target.url) ? maxTier : "open";
  const lookup = (tier: Tier) => {
    for (const scope of scopes) {
      const doc = store.state.document({ scope, maxTier: tier, docId });
      if (doc && !doc.deleted && doc.currentVersion) return doc;
    }
    return null;
  };
  const doc = lookup(effectiveTier);
  if (!doc?.currentVersion) {
    if (effectiveTier !== maxTier && lookup(maxTier))
      throw invalidArgument(
        "non-open documents cannot be sent to a remote extraction endpoint; use a local loopback Clairic server or an open-tier document",
      );
    throw new StoreError("NoSuchDocument", "no such document in the current scopes and tier");
  }
  const view = { scopes: [doc.scope], maxTier: effectiveTier };
  const version = doc.currentVersion;
  const metadata = doc.versions.find((entry) => entry.version === version);
  const [source] = store.documentSources({ ...view, docs: [{ scope: doc.scope, docId, version }] });
  const path = source && libraryPath(source, host.homeDir);
  const pdf = extname(doc.source).toLowerCase() === ".pdf" || metadata?.extractor.startsWith("pdf-");
  if (!pdf && pages) throw invalidArgument("pages requires a PDF document");
  const stored = () =>
    store.readSection({
      ...view,
      docId,
      version,
      ...(section === undefined ? {} : { section }),
      ...(chunk === undefined ? {} : { chunk }),
      maxBytes: EXTRACT_MAX_ITEM_BYTES,
    });
  if (pdf && path) {
    if (section !== undefined || chunk !== undefined) throw invalidArgument("select PDF pages, not a section or chunk");
    let selected = pages;
    if (!selected) {
      const part = stored();
      const feeds = part.text.split("\f").length - 1;
      if (feeds > 0 && !part.more) selected = defaultPages(feeds + Number(!part.text.endsWith("\f")));
    }
    temporary((dir) => {
      const snapshot = join(dir, "source.pdf");
      try {
        copyFileSync(path, snapshot, constants.COPYFILE_FICLONE);
      } catch (error) {
        if (isErrno(error, "ENOENT")) throw new StoreError("MissingSource", "the source PDF is no longer on disk");
        throw error;
      }
      if (!metadata || !matchesVersion(snapshot, metadata.sourceHash))
        throw new StoreError(
          "MissingSource",
          "the on-disk PDF no longer matches the library version; re-ingest it before visual extraction",
        );
      extraction.pdf(snapshot, selected ?? defaultPages(pdfCount(host, snapshot)));
    });
  } else {
    if (pdf && (input.sourceOnly || pages))
      throw new StoreError(
        "MissingSource",
        "the source PDF is gone; visual or source-only extraction requires the original file",
      );
    const part = stored();
    if (part.more) throw invalidArgument("stored text exceeds the extraction limit; select a section or chunk");
    extraction.text(part.text);
  }
  return extraction.send();
}

export async function probeExtract(host: ExtractHost & Pick<Host, "now">): Promise<Probe> {
  if (off(host.env)) return { state: "off" };
  if (!extractConfigured(host.env)) return { state: "not-configured" };
  const key = host.env[EXTRACT_ENV.key];
  const redact = (value: string) => (key ? value.replaceAll(key, "[redacted]") : value);
  const configuredModel = host.env[EXTRACT_ENV.model]?.trim();
  const shown = {
    url: redact(displayUrl(host.env[EXTRACT_ENV.url]?.trim() ?? "")),
    model: redact(configuredModel || "(server default)"),
  };
  const start = host.now();
  try {
    const result = await request(host, {
      state: "Total: $12.50",
      fields: { total: { type: "number" } },
      timeoutMs: 5_000,
    }).send();
    if (typeof result.answers.total?.value !== "number")
      throw new StoreError("NotAvailable", "the extraction probe did not return a number");
    const model =
      !configuredModel && typeof result.model === "string" && /^[\w@./-]{1,128}$/.test(result.model)
        ? redact(result.model)
        : shown.model;
    return { state: "ok", ms: Math.max(0, host.now() - start), ...shown, model };
  } catch (error) {
    return {
      state: "failed",
      reason: error instanceof StoreError ? error.message : "the extraction probe failed",
      ...shown,
    };
  }
}
