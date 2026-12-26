// Offline transfer from an existing 0.3 store. Nothing here ships in the native binary.
import { closeSync, fsyncSync, openSync, unlinkSync, writeSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { acquireSharedLock, lockLayout } from "./src/barrier.ts";
import { getBlob } from "./src/blobs.ts";
import { checkIdentity, peekKeptSessionsDb, readDeviceId, readJournalId, requireLayout, storePaths } from "./src/db.ts";
import { systemHost } from "./src/host.ts";
import { JOURNAL_SCHEMA, readIdentity, STATE_SCHEMA } from "./src/schema.ts";
import { AGENTS_ENV, agentsSetting } from "./src/session-files.ts";
import { hasLinks, READ_FROM, SHOWN_ENTRY, shownOriginSql, shownSql } from "./src/sessions.ts";

const [from, output, mode, ...extra] = process.argv.slice(2);
if (!from || !output || extra.length || (mode && mode !== "--file-hashes"))
  throw new Error("usage: node packages/core/export-native.ts <old-store> <new-file> [--file-hashes]");
const hashesOnly = mode === "--file-hashes";
const host = systemHost();
const agents = agentsSetting(host.env[AGENTS_ENV]);
if (!agents.ok) throw new Error(agents.why);
const paths = storePaths(resolve(from));
requireLayout(paths, [
  ...lockLayout(paths),
  { path: paths.journal, kind: "file" },
  { path: paths.state, kind: "file" },
]);
const lock = acquireSharedLock(paths);
const handles: DatabaseSync[] = [];
let fd: number | undefined;
let completed = false;
let records = 0;
function send(value: unknown) {
  if (fd === undefined) throw new Error("output is not open");
  const line = Buffer.from(`${JSON.stringify(value)}\n`);
  for (let at = 0; at < line.length; ) at += writeSync(fd, line, at, line.length - at);
}
try {
  const journal = new DatabaseSync(paths.journal, { readOnly: true });
  handles.push(journal);
  const state = new DatabaseSync(paths.state, { readOnly: true });
  handles.push(state);
  journal.exec("BEGIN");
  state.exec("BEGIN");
  checkIdentity(readIdentity(journal), JOURNAL_SCHEMA);
  checkIdentity(readIdentity(state), STATE_SCHEMA);
  const cursor = state.prepare("SELECT seq,journal_id FROM cursor").get();
  const seq = journal.prepare("SELECT coalesce(max(seq),0) AS seq FROM events").get()?.seq;
  if (!cursor ? seq !== 0 : cursor.seq !== seq || cursor.journal_id !== readJournalId(journal))
    throw new Error("projection is out of date. Run status in the old checkout before exporting");
  const kept = hashesOnly ? null : peekKeptSessionsDb(paths.keptSessions, { check: true });
  if (kept) {
    handles.push(kept);
    kept.exec("BEGIN");
  }
  fd = openSync(output, "wx", 0o600);
  send({ type: hashesOnly ? "hashes" : "whisker", format: 1 });
  const roots = new Map<string, string>();
  const owners = new Set<string>();
  for (const r of state
    .prepare(
      "SELECT a.scope,a.value,p.name FROM project_aliases a JOIN projects p USING(scope,max_tier) WHERE a.max_tier='personal' AND type='path' AND device_id=? AND removed=0 ORDER BY seq DESC",
    )
    .iterate(readDeviceId(journal))) {
    const root = String(r.value);
    if (!isAbsolute(root) || owners.has(root)) continue;
    owners.add(root);
    if (roots.has(String(r.scope))) continue;
    roots.set(String(r.scope), root);
    if (!hashesOnly) send({ type: "project", root, name: r.name });
  }
  const docs = state.prepare(
    "SELECT d.doc_id,d.scope,d.source,d.title,d.doc_kind,v.version,v.source_hash,v.text_hash,v.at_ms FROM documents d JOIN versions v USING(max_tier,scope,doc_id) WHERE d.max_tier='personal' AND d.deleted=0 AND d.current_version=v.version AND d.tier IN ('open','personal') ORDER BY d.scope,d.doc_id",
  );
  let skipped = 0;
  for (const d of docs.iterate()) {
    const scope = d.scope === "user" ? "user" : roots.get(String(d.scope));
    if (!scope) {
      skipped++;
      continue;
    }
    if (hashesOnly) {
      send({ type: "hash", id: d.doc_id, version: d.version, digest: d.source_hash });
      records++;
      continue;
    }
    const source = String(d.source);
    const path = isAbsolute(source) ? source : join(scope === "user" ? host.homeDir : scope, source);
    const text = new TextDecoder("utf-8", { fatal: true }).decode(getBlob(paths.blobs, String(d.text_hash)));
    if (!text) {
      skipped++;
      continue;
    }
    send({
      type: "document",
      id: d.doc_id,
      scope,
      path,
      kind: d.doc_kind,
      title: d.title,
      version: d.version,
      digest: d.source_hash,
      time: d.at_ms,
      text,
    });
    records++;
  }
  if (kept) {
    const links = hasLinks(kept);
    const scanned = kept.prepare(
      "SELECT id,path,size,mtime_us FROM files s WHERE gone_ms IS NULL AND harness <> 'antigravity'" +
        shownSql(agents.off),
    );
    for (const row of scanned.iterate()) {
      send({ type: "observed", ...row });
    }
    const sessions = kept.prepare(
      "SELECT s.session_key,s.id,s.harness,s.native_id,s.cwd,s.title,s.subagent,s.first_ms,s.last_ms," +
        (links ? "l.parent_native_id,l.agent_id" : "NULL as parent_native_id,NULL as agent_id") +
        " FROM sessions s " +
        (links ? "LEFT JOIN session_links l USING(id) " : "") +
        "WHERE 1=1" +
        shownSql(agents.off) +
        " ORDER BY s.session_key",
    );
    const entries = kept.prepare(
      "SELECT e.ordinal,e.role,e.ts_ms,e.text,e.cut," +
        shownOriginSql(kept, "main") +
        " AS origin " +
        READ_FROM +
        " WHERE e.session_key=? AND " +
        SHOWN_ENTRY +
        " ORDER BY e.ordinal",
    );
    for (const row of kept.prepare("SELECT id,native_id FROM forgotten").iterate()) {
      send({ type: "forgotten", id: row.id, harness: String(row.id).split("-")[0], native: row.native_id ?? "" });
    }
    for (const s of sessions.iterate()) {
      send({
        type: "session",
        id: s.id,
        harness: s.harness,
        native: s.agent_id || s.native_id || s.id,
        cwd: s.cwd,
        title: s.title,
        child: s.subagent === 1,
        parent: s.parent_native_id ?? "",
        first: s.first_ms,
        last: s.last_ms,
      });
      let count = 0;
      for (const e of entries.iterate(s.session_key as number)) {
        const origin = e.origin === "result-error" ? "failed" : (e.origin ?? (e.role === "tool" ? "call" : ""));
        send({ type: "entry", at: e.ordinal, role: e.role, time: e.ts_ms, text: e.text, clipped: e.cut === 1, origin });
        count++;
      }
      send({ type: "end", count });
      records++;
    }
  }
  send({ type: "complete", records });
  fsyncSync(fd);
  completed = true;
  host.err(
    "Exported " +
      records +
      " records. Skipped " +
      skipped +
      " empty documents or documents with no local project root.\n",
  );
} finally {
  for (const db of handles) db.close();
  lock.release();
  if (fd !== undefined) {
    closeSync(fd);
    if (!completed) unlinkSync(output);
  }
}
