// Tests MCP concurrent writes and read-only tool isolation using synthetic databases and deadline-bounded children.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { configureConnection } from "../../packages/core/src/db.ts";
import { openStore } from "../../packages/core/src/index.ts";
import { JOURNAL_SCHEMA } from "../../packages/core/src/schema.ts";
import { nudgeService, type ServiceState } from "../../packages/service/src/index.ts";
import { fileAt } from "../cli/cli-helpers.ts";
import { assertJournalIntegrity } from "../core/evidence-helpers.ts";
import { assertIndexMatchesState } from "../core/index-helpers.ts";
import { allRows, type JournalRow } from "../core/journal-helpers.ts";
import { fakeHost } from "../helpers/fake-host.ts";
import {
  type CallRecord,
  callTool,
  type McpProcess,
  type ServiceProcess,
  type ServiceRead,
  scene,
  startMcp,
  startService,
  waitUntil,
} from "./concurrency-helpers.ts";
import { assertAllProtocol, within, withStore } from "./mcp-helpers.ts";

/** Why the tests named with it are skipped on Windows. */
const KILL_RUNS_NO_HANDLER =
  process.platform === "win32" && "on Windows kill() ends a process at once, so no SIGTERM or SIGINT handler runs";

/** Number of MCP processes: three. */
const MCP_PROCESSES = 3;
/** Eight batches of five documents: 40 total. */
const BATCHES = 8;
const BATCH_SIZE = 5;
/** Project name expected in search/catalog project.name. */
const PROJECT_NAME = "concurrency";
/** Three words shared by every document. */
const SHARED_WORDS = ["lantern", "harbor", "meadow"] as const;

/** Service nudge polling interval: 25 ms; the CLI's fixed 2000 ms is too slow for batches only tens of milliseconds apart. */
const SERVICE_TICK_MS = 25;
/** Service idle interval: 600 s, unreachable in this test; work runs only at startup and after nudges, with probes before nudges. */
const SERVICE_IDLE_MS = 600_000;
/** Service child's own 75-second exit limit, beyond the test limit but below the 90-second SIGKILL deadline. */
const SERVICE_LIFETIME_MS = 75_000;

/**
 * tools/call response deadline: 20 s; normal calls take milliseconds.
 * Worst-case search waits for state.db/index.db during catch-up and state.db again during reads,
 * each with a 5000 ms busy timeout. Exhaustion returns Busy/isError rather than hanging.
 * No response by 20 s means failure, with received protocol messages attached.
 */
const CALL_DEADLINE_MS = 20_000;
/** Each service-start, inter-batch-call, and journal-tail catch-up wait allows 20 s; normally under one second. */
const START_DEADLINE_MS = 20_000;
const GAP_DEADLINE_MS = 20_000;
const CATCH_UP_DEADLINE_MS = 20_000;
/** Exit deadline after closing stdin or sending SIGTERM: 10 s. */
const EXIT_DEADLINE_MS = 10_000;

/** Calls each MCP process completes before ingestion starts. */
const WARMUP_CALLS = 2;
/** Minimum additional calls each MCP process completes between batches. */
const CALLS_BETWEEN_BATCHES = 2;
/** Additional calls per worker after ingestion finishes. */
const CALLS_AFTER_INGEST = 6;
/**
 * Require at least 20 calls per MCP process; scheduling guarantees at least 2 + 8 × 2 + 6 = 24 plus probes.
 * A no-lock-error assertion must be backed by substantial query traffic.
 */
const MIN_CALLS_PER_PROCESS = 20;
/** Bounded worker-loop iterations; normally tens to hundreds per process. */
const MAX_CALLS_PER_PROCESS = 2_000;

/** Total test limit: 60 s; normally completes within 20 s. */
const TEST_TIMEOUT_MS = 60_000;

/** One document to ingest. */
type Doc = {
  /** Zero-based ingestion position; docs[0..k) are the first k ingested documents. */
  n: number;
  batch: number;
  /** Word unique to this document. */
  word: string;
  docId: string;
  version: string;
};

/** Planned worker/probe call plus fields needed to check its expected result. */
type Plan = {
  kind: "shared" | "unique" | "read" | "catalog" | "probe";
  tool: CallRecord["tool"];
  args: Record<string, unknown>;
  /** Target document for unique/read/probe calls. */
  target: Doc | null;
};

/** Completed call record plus document counts at request send and response receipt. */
type Done = { plan: Plan; record: CallRecord; knownAtSend: number; knownAtAnswer: number };

/** Search-result fields inspected by the test. */
type SearchValue = {
  project: { id: string; name: string | null } | null;
  stale: boolean;
  hits: { doc: string; text: string }[];
};

/** Document n's unique word: quill plus two letters (quillaa, quillab, …); unicode61 treats it as one distinct token. */
function uniqueWord(n: number): string {
  return `quill${String.fromCharCode(97 + Math.floor(n / 26))}${String.fromCharCode(97 + (n % 26))}`;
}

/** Filler words make roughly a dozen few-hundred-byte chunks per document, keeping index transactions measurable; none are shared or quill-prefixed. */
const FILLER_WORDS = ["river", "stone", "copper", "willow", "signal", "amber", "falcon", "orchard", "pillar", "tundra"];

/** Eight filler sections of 90 words each, roughly 6 KB total; CHUNK_MAX_BYTES=2000 yields one chunk per section. */
const FILLER_SECTIONS = 8;
const FILLER_WORDS_PER_SECTION = 90;

/**
 * Document n: first section has three shared words; FILLER_SECTIONS vary by n and section number;
 * final section alone has the unique word, so a hit for it must contain it (checked by resultProblems).
 */
function noteText(n: number, word: string): string {
  const lines = [
    `# Note ${n}`,
    "",
    "## Shared",
    "",
    `The ${SHARED_WORDS[0]} by the ${SHARED_WORDS[1]} lights the ${SHARED_WORDS[2]} path for note ${n}.`,
    "",
  ];
  for (let section = 0; section < FILLER_SECTIONS; section++) {
    const words = Array.from(
      { length: FILLER_WORDS_PER_SECTION },
      (_, k) => FILLER_WORDS[(n + section * 3 + k * 7) % FILLER_WORDS.length] as string,
    );
    lines.push(`## Part ${section + 1}`, "", `${words.join(" ")}.`, "");
  }
  lines.push("## Own", "", `Only this note mentions ${word}; no other note has that word.`, "");
  return lines.join("\n");
}

/**
 * Worker call i for mcpIndex: every tenth call at position 9 is catalog, position 4 is read if documents exist;
 * other odd calls search an ingested document's unique word, even calls search shared words, sometimes using
 * two subqueries to exercise fusion. Rotate documents by i/process so workers choose different targets.
 */
function planCall(mcpIndex: number, i: number, docs: readonly Doc[]): Plan {
  const known = docs.length;
  if (i % 10 === 9) return { kind: "catalog", tool: "library_catalog", args: {}, target: null };
  if (i % 10 === 4 && known > 0) {
    const target = docs[(i + mcpIndex) % known] as Doc;
    // 65536 bytes exceeds a roughly 6 KB document, reading through the unique word in its final section.
    return { kind: "read", tool: "library_read", args: { doc: target.docId, max_bytes: 65536 }, target };
  }
  if (i % 2 === 1 && known > 0) {
    const target = docs[(i * 7 + mcpIndex * 3) % known] as Doc;
    return { kind: "unique", tool: "library_search", args: { queries: [target.word] }, target };
  }
  const word = SHARED_WORDS[(i + mcpIndex) % SHARED_WORDS.length] as string;
  const queries = i % 4 === 0 ? [word, `${SHARED_WORDS[1]} ${SHARED_WORDS[2]}`] : [word];
  return { kind: "shared", tool: "library_search", args: { queries }, target: null };
}

/** Reads every journal row with an independent read-only connection, bypassing the code under test. */
function journalRows(home: string): JournalRow[] {
  const db = new DatabaseSync(join(home, "truth", "journal.db"), { readOnly: true, timeout: 5000 });
  try {
    return allRows(db);
  } finally {
    db.close();
  }
}

/** Reads the service's run/service.json. */
function serviceState(home: string): ServiceState {
  return JSON.parse(readFileSync(join(home, "run", "service.json"), "utf8")) as ServiceState;
}

/** Short call description for failure messages. */
function where(record: CallRecord): string {
  return `mcp ${record.process} ${record.id} ${record.tool} ${JSON.stringify(record.args)}`;
}

/**
 * Returns parsed JSON for a successful call, only after the no-lock-error assertion.
 * Misuse fails with the call's identity rather than an opaque TypeError later.
 */
function resultOf(record: CallRecord): Record<string, unknown> {
  const outcome = record.outcome;
  assert.ok(outcome !== null && !outcome.isError, `${where(record)} has a result`);
  return outcome.value as Record<string, unknown>;
}

/**
 * Returns problems in a successful call result; [] means valid. Requires no isError/protocol error,
 * checked first by the no-lock-error assertion. docs contains all 40 documents in ingestion order.
 */
function resultProblems(done: Done, docs: readonly Doc[], projectId: string): string[] {
  const { plan, record, knownAtSend, knownAtAnswer } = done;
  const value = resultOf(record);
  const problems: string[] = [];
  const at = where(record);
  const answeredIds = new Set(docs.slice(0, knownAtAnswer).map((doc) => doc.docId));
  const project = { id: projectId, name: PROJECT_NAME };
  if (plan.tool === "library_search") {
    const found = value as unknown as SearchValue;
    if (JSON.stringify(found.project) !== JSON.stringify(project))
      problems.push(`${at}: project ${JSON.stringify(found.project)}`);
    for (const hit of found.hits) {
      if (!answeredIds.has(hit.doc))
        problems.push(`${at}: a hit on ${hit.doc}, which was not ingested before the answer`);
    }
    const target = plan.target;
    if (target !== null) {
      const others = found.hits.filter((hit) => hit.doc !== target.docId).map((hit) => hit.doc);
      if (others.length > 0) problems.push(`${at}: ${target.word} also hit ${JSON.stringify(others)}`);
      const hit = found.hits.some((h) => h.doc === target.docId);
      if (!found.stale && !hit)
        problems.push(`${at}: stale is false but ${target.docId} (${target.word}) was not found`);
      if (plan.kind === "probe" && (found.stale || !hit)) {
        problems.push(`${at}: the probe for ${target.word} got stale ${found.stale}, found ${hit}`);
      }
      if (hit && !found.hits.every((h) => h.text.includes(target.word))) {
        problems.push(`${at}: a hit for ${target.word} does not hold the word`);
      }
    }
  } else if (plan.tool === "library_read") {
    const target = plan.target as Doc;
    if (value.doc !== target.docId) problems.push(`${at}: read returned ${String(value.doc)}`);
    if (value.version !== target.version) problems.push(`${at}: read returned version ${String(value.version)}`);
    if ("next" in value) problems.push(`${at}: read did not return the whole document`);
    if (typeof value.text !== "string" || !value.text.includes(target.word))
      problems.push(`${at}: read text lacks ${target.word}`);
  } else {
    if (JSON.stringify(value.project) !== JSON.stringify(project))
      problems.push(`${at}: project ${JSON.stringify(value.project)}`);
    const listed = new Set((value.documents as { doc: string }[]).map((entry) => entry.doc));
    for (const doc of docs.slice(0, knownAtSend)) {
      if (!listed.has(doc.docId)) problems.push(`${at}: catalog misses ${doc.docId}, ingested before the request`);
    }
    for (const doc of listed) if (!answeredIds.has(doc)) problems.push(`${at}: catalog lists ${doc}, not yet ingested`);
    if ("next" in value) problems.push(`${at}: catalog has a next page with at most 40 documents`);
  }
  return problems;
}

test("MCP processes and the service search and index while events are appended, losing none and reporting no lock error", {
  skip: KILL_RUNS_NO_HANDLER,
  timeout: TEST_TIMEOUT_MS,
}, async (t: TestContext) => {
  const testStarted = performance.now();
  const s = scene(t);

  // Set up the project and initial state.
  const projectId = withStore(
    s.home,
    (store) => store.addProject({ root: s.projectDir, name: PROJECT_NAME, actor: "human", entry: "test" }).projectId,
  );
  const scope = `project:${projectId}`;
  const before = journalRows(s.home);

  // Start the service and three MCP processes.
  const service: ServiceProcess = await startService(
    s,
    { tickMs: SERVICE_TICK_MS, idleMs: SERVICE_IDLE_MS, lifetimeMs: SERVICE_LIFETIME_MS },
    START_DEADLINE_MS,
  );
  assert.equal(serviceState(s.home).pid, service.proc.pid, "the service child holds the service lock");
  const mcps: McpProcess[] = await Promise.all(Array.from({ length: MCP_PROCESSES }, (_, i) => startMcp(s, i)));

  // Worker loops read docs/ingestDone before each request; ingestion below updates both.
  const docs: Doc[] = [];
  const completed: Done[] = [];
  const failures: Error[] = [];
  let ingestDone = false;
  let stopped = false;
  const firstFailure = (): string | null => (failures.length === 0 ? null : (failures[0] as Error).message);

  /** Sends a planned call on mcp, awaits its bounded response, and records it in completed. */
  const perform = async (mcp: McpProcess, plan: Plan): Promise<Done> => {
    const knownAtSend = docs.length;
    const record = await callTool(mcp, plan.tool, plan.args, CALL_DEADLINE_MS);
    const done: Done = { plan, record, knownAtSend, knownAtAnswer: docs.length };
    completed.push(done);
    return done;
  };

  /** Sequential MCP worker: runs through ingestion plus CALLS_AFTER_INGEST calls, capped by MAX_CALLS_PER_PROCESS. */
  const work = async (mcp: McpProcess): Promise<void> => {
    let afterIngest = 0;
    for (let i = 0; i < MAX_CALLS_PER_PROCESS && !stopped; i++) {
      if (ingestDone) {
        if (afterIngest >= CALLS_AFTER_INGEST) return;
        afterIngest++;
      }
      await perform(mcp, planCall(mcp.index, i, docs));
    }
  };
  // Catch early: record worker failures so the main flow fails at its next wait rather than exhausting its own deadline.
  const workers = mcps.map((mcp) =>
    work(mcp).catch((error: unknown) => {
      failures.push(error as Error);
    }),
  );
  const host = fakeHost({ homeDir: s.homeDir, now: Date.now });
  const probes: Done[] = [];
  let ingestMs = 0;
  // On main-flow failure stop issuing requests; cleanup kills children and outstanding calls eventually time out.
  try {
    const callsDescription = () => `calls so far: ${mcps.map((m) => m.calls.length).join(", ")}`;
    await waitUntil(() => mcps.every((m) => m.calls.length >= WARMUP_CALLS), GAP_DEADLINE_MS, "the warm-up calls", {
      describe: callsDescription,
      abort: firstFailure,
    });

    // Ingest documents.
    for (let batch = 0; batch < BATCHES; batch++) {
      // Alternate interleaved even batches and contiguous odd batches.
      const interleaved = batch % 2 === 0;
      const store = openStore({ home: s.home, check: false, yieldCheck: false });
      try {
        for (let k = 0; k < BATCH_SIZE; k++) {
          const n = batch * BATCH_SIZE + k;
          const word = uniqueWord(n);
          const source = `docs/note-${String(n).padStart(2, "0")}.md`;
          const path = fileAt(join(s.projectDir, source), noteText(n, word));
          const started = performance.now();
          const result = store.ingestFile({
            path,
            scope,
            tier: "open",
            docKind: "note",
            actor: "human",
            entry: "test",
          });
          ingestMs += performance.now() - started;
          assert.equal(result.status, "added", `${source} appended its events`);
          docs.push({ n, batch, word, docId: result.docId, version: result.version });
          if (interleaved) await yieldToEventLoop();
        }
      } finally {
        store.close();
      }
      // Probe the batch's final document: before nudging for interleaved batches, after nudging for contiguous batches to race catch-up.
      const last = docs.at(-1) as Doc;
      const probeMcp = mcps[batch % MCP_PROCESSES] as McpProcess;
      if (!interleaved) assert.equal(nudgeService(host), true, "nudged the service");
      probes.push(
        await perform(probeMcp, {
          kind: "probe",
          tool: "library_search",
          args: { queries: [last.word] },
          target: last,
        }),
      );
      if (interleaved) assert.equal(nudgeService(host), true, "nudged the service");
      const marks = mcps.map((m) => m.calls.length);
      await waitUntil(
        () => mcps.every((m, i) => m.calls.length >= (marks[i] as number) + CALLS_BETWEEN_BATCHES),
        GAP_DEADLINE_MS,
        `calls after batch ${batch}`,
        { describe: callsDescription, abort: firstFailure },
      );
    }
    ingestDone = true;
    await Promise.all(workers);
  } finally {
    stopped = true;
  }
  if (failures.length > 0) throw failures[0];

  // Wait for the service to reach the journal tail, then stop every child.
  const after = journalRows(s.home);
  const lastSeq = Math.max(...after.map((row) => row.seq));
  await waitUntil(
    () => service.reads().some((read) => read.seq >= lastSeq),
    CATCH_UP_DEADLINE_MS,
    `the service to read seq ${lastSeq}`,
    { describe: () => `reads: ${JSON.stringify(service.reads())}; stderr: ${service.stderr()}` },
  );
  for (const mcp of mcps) mcp.proc.stdin?.end();
  const mcpExits = await within(
    Promise.all(mcps.map((m) => m.exited)),
    EXIT_DEADLINE_MS,
    "the mcp processes to exit after their input closed",
  );
  service.proc.kill("SIGTERM");
  const serviceExit = await within(service.exited, EXIT_DEADLINE_MS, "the service to exit after SIGTERM");

  // Check child exits and output.
  for (const [i, exit] of mcpExits.entries()) {
    const mcp = mcps[i] as McpProcess;
    assert.deepEqual(exit, { code: 0, signal: null }, `mcp ${i} exits 0 after its input closed: ${mcp.stderr()}`);
    assertAllProtocol(mcp.client);
    assert.ok(!mcp.stderr().includes("internal error"), `mcp ${i} logged an internal error: ${mcp.stderr()}`);
  }
  assert.deepEqual(serviceExit, { code: 0, signal: null }, `the service exits 0 after SIGTERM: ${service.stderr()}`);
  assert.ok(service.lines.includes("outcome stopped"), `the service stopped: ${JSON.stringify(service.lines)}`);
  for (const line of service.lines) {
    assert.match(
      line,
      /^(running|outcome stopped|task|(read|register) \d+ \d+)$/,
      "the service child printed only its own lines",
    );
  }

  // No lock errors.
  const errors = completed
    .filter((done) => done.record.protocolError !== null || done.record.outcome?.isError === true)
    .map((done) => `${where(done.record)}: ${done.record.protocolError ?? done.record.outcome?.text}`);
  assert.deepEqual(
    errors,
    [],
    "no tool call answered with isError (Busy, MaintenanceInProgress, Corrupt, …) or a protocol error",
  );
  const state = serviceState(s.home);
  assert.equal(state.pid, service.proc.pid);
  assert.equal(state.lastError, null, `the service's last round failed: ${JSON.stringify(state.lastError)}`);
  assert.ok(!service.stderr().includes("round failed"), `a service round failed: ${service.stderr()}`);
  assert.ok(!service.stderr().includes("crashed"), `the service crashed: ${service.stderr()}`);
  assert.ok(service.stderr().includes("service started"), service.stderr());
  assert.ok(service.stderr().includes("service stopped"), service.stderr());
  for (const mcp of mcps) {
    assert.ok(
      mcp.calls.length >= MIN_CALLS_PER_PROCESS,
      `mcp ${mcp.index} completed only ${mcp.calls.length} calls (at least ${MIN_CALLS_PER_PROCESS})`,
    );
  }
  // Results may be incomplete when stale, but never incorrect.
  assert.deepEqual(
    completed.flatMap((done) => resultProblems(done, docs, projectId)),
    [],
    "every answer is right for the moment it was asked",
  );

  // No events lost.
  assert.deepEqual(after.slice(0, before.length), before, "the rows before the run are unchanged");
  const added = after.slice(before.length);
  assert.equal(added.length, docs.length * 3, "three events per document and nothing else");
  const lastSeqOf = new Map<string, number>();
  for (const doc of docs) {
    const own = added.filter((row) => row.subject === doc.docId);
    assert.deepEqual(
      own.map((row) => row.kind).sort(),
      ["doc.locate", "doc.put", "doc.version"],
      `the events of ${doc.docId}`,
    );
    const versionRow = own.find((row) => row.kind === "doc.version") as JournalRow;
    assert.equal(JSON.parse(versionRow.payload ?? "null").version, doc.version, `the version of ${doc.docId}`);
    lastSeqOf.set(doc.docId, Math.max(...own.map((row) => row.seq)));
  }
  const journal = new DatabaseSync(join(s.home, "truth", "journal.db"), { readOnly: true, timeout: 5000 });
  try {
    configureConnection(journal, JOURNAL_SCHEMA);
    assertJournalIntegrity(journal);
  } finally {
    journal.close();
  }

  // Final index consistency and retrievability; default check=true also integrity-checks all three databases.
  const finalStore = openStore({ home: s.home, yieldCheck: false });
  try {
    finalStore.syncIndex();
    const dump = assertIndexMatchesState(s.home, "after every process stopped");
    assert.deepEqual(
      dump.docs.map((row) => row.doc_id).sort(),
      docs.map((doc) => doc.docId).sort(),
      "the index holds the 40 documents",
    );
    assert.deepEqual(
      dump.docs.filter((row) => row.status !== "indexed"),
      [],
      "no document failed",
    );
    for (const doc of docs) {
      const found = finalStore.search({ scopes: [scope, "user"], maxTier: "personal", queries: [doc.word] });
      assert.equal(found.stale, false, `the final search for ${doc.word} is not stale`);
      assert.deepEqual([...new Set(found.hits.map((hit) => hit.docId))], [doc.docId], `${doc.word} finds ${doc.docId}`);
    }
  } finally {
    finalStore.close();
  }

  // Probe answers must precede the service's first snapshot containing the probed document.
  const reads = service.reads();
  assert.ok(reads.length >= 2, `the service ran at start and after a nudge: ${JSON.stringify(reads)}`);
  assert.ok(
    reads.every((read, i) => i === 0 || read.seq >= (reads[i - 1] as ServiceRead).seq),
    "the seq read never went back",
  );
  const ahead = probes.filter((probe) => {
    const target = probe.plan.target as Doc;
    const seq = lastSeqOf.get(target.docId) as number;
    const seen = reads.find((read) => read.seq >= seq);
    return seen === undefined || seen.atMs > probe.record.answeredMs;
  });
  assert.ok(
    ahead.length >= 1,
    `at least one probe found its document before the service had read it: ${JSON.stringify(
      probes.map((p) => ({ word: p.plan.target?.word, answeredMs: p.record.answeredMs })),
    )}; reads ${JSON.stringify(reads)}`,
  );

  // Per-run diagnostic counts.
  for (const mcp of mcps) {
    const searches = mcp.calls.filter((call) => call.tool === "library_search");
    const stale = searches.filter((call) => (resultOf(call) as unknown as SearchValue).stale).length;
    t.diagnostic(
      `mcp ${mcp.index}: ${mcp.calls.length} calls (${searches.length} search, stale ${stale}; ` +
        `${mcp.calls.filter((c) => c.tool === "library_read").length} read; ${mcp.calls.filter((c) => c.tool === "library_catalog").length} catalog)`,
    );
  }
  const missedWhileStale = completed.filter(
    (done) =>
      done.plan.target !== null &&
      done.record.tool === "library_search" &&
      !(resultOf(done.record) as unknown as SearchValue).hits.some((hit) => hit.doc === done.plan.target?.docId),
  ).length;
  t.diagnostic(`unique-word searches that missed their document while stale: ${missedWhileStale}`);
  t.diagnostic(
    `service: ${reads.length} rounds (seq read: ${reads.map((read) => read.seq).join(", ")}); ` +
      `last result ${JSON.stringify(state.lastResult)}`,
  );
  const registered = service.registrations();
  t.diagnostic(
    `service index work: ${registered.length} registered syncs (seq ${registered.map((r) => r.seq).join(", ")}), ` +
      `${service.tasks()} document transactions`,
  );
  t.diagnostic(`probes found before the service read them: ${ahead.length} of ${probes.length}`);
  t.diagnostic(
    `ingest: ${docs.length} documents in ${Math.round(ingestMs)} ms of ingestFile; ` +
      `test body ${Math.round(performance.now() - testStarted)} ms`,
  );
});
