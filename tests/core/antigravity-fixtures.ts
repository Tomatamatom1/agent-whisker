// Writes made-up Antigravity databases at test time, laid out as the client lays out an install: one SQLite database
// per conversation (<install>/conversations/<uuid>.db) with protobuf step payloads, and the install's
// conversation_summaries.db. Field numbers are those packages/core/src/antigravity.ts reads; every text is
// invented. No binary fixture is kept in the repository. Not a test file.
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

/** A protobuf message to encode: fields in order, a number as a varint, text and bytes and messages length-delimited. */
export type Proto = readonly (readonly [number, number | string | Uint8Array | Proto])[];

/** The wire bytes of message. */
export function encode(message: Proto): Uint8Array {
  const parts: number[] = [];
  const varint = (value: number): void => {
    let rest = value;
    while (rest >= 0x80) {
      parts.push((rest % 0x80) | 0x80);
      rest = Math.floor(rest / 0x80);
    }
    parts.push(rest);
  };
  for (const [field, value] of message) {
    if (typeof value === "number") {
      varint(field * 8);
      varint(value);
      continue;
    }
    const bytes =
      typeof value === "string" ? new TextEncoder().encode(value) : value instanceof Uint8Array ? value : encode(value);
    varint(field * 8 + 2);
    varint(bytes.length);
    // A loop, since a spread of a long field's bytes overflows the call stack.
    for (const byte of bytes) parts.push(byte);
  }
  return Uint8Array.from(parts);
}

/** One row of a conversation's steps table. */
export type Step = { type: number; status: number; payload: Uint8Array | null; error?: Uint8Array; format?: number };

/** A tool call as the step header (5.4) carries it: call id, tool name and its arguments as JSON. */
export type Call = { id: string; name: string; args?: string };

/** The step header (field 5): its time (5.1, seconds and nanoseconds) and a tool step's call (5.4), fields as given. */
function header(ms: number, call?: Partial<Call>): readonly [number, Proto] {
  const time: Proto = [
    [1, Math.floor(ms / 1000)],
    [2, (ms % 1000) * 1_000_000],
  ];
  const fields: [number, Proto][] = [[1, time]];
  if (call !== undefined) {
    const parts: [number, string][] = [];
    if (call.id !== undefined) parts.push([1, call.id]);
    if (call.name !== undefined) parts.push([2, call.name]);
    if (call.args !== undefined) parts.push([3, call.args]);
    fields.push([4, parts]);
  }
  return [5, fields];
}

/** A step payload: the fields every step has (1 and 4, numbers whose meaning is not read), the header and a body. */
function payload(ms: number, body: Proto, call?: Partial<Call>): Uint8Array {
  return encode([[1, 7], [4, 1], header(ms, call), ...body]);
}

/**
 * A user step (type 14). Its text goes to 19.3.1 and 19.2 (both, as the client usually writes them), only to one of
 * them, or with `reduced` only to 19.3.1 at status 5, as the client leaves a step it reduced.
 */
export function userStep(ms: number, text: string, where: "both" | "19.2" | "19.3.1" = "both", status = 3): Step {
  const body: [number, string | Proto][] = [];
  if (where !== "19.3.1") body.push([2, where === "both" ? `${text} (as typed)` : text]);
  if (where !== "19.2") body.push([3, [[1, text]]]);
  return { type: 14, status, payload: payload(ms, [[19, body]]) };
}

/** A user step as the client leaves it after reducing it: status 5, the text at 19.3.1 only, a shorter payload. */
export function reducedUserStep(ms: number, text: string): Step {
  return userStep(ms, text, "19.3.1", 5);
}

/**
 * An assistant step (type 15): the reply at 20.1 (and again at 20.8), reasoning at 20.3, and the calls it declares at
 * 20.7. Reduced (status 5), it keeps only the reply.
 */
export function assistantStep(
  ms: number,
  parts: { reply?: string; reasoning?: string; calls?: readonly Call[] },
  status = 3,
): Step {
  const body: [number, string | Proto][] = [];
  if (parts.reply !== undefined) body.push([1, parts.reply]);
  if (status !== 5 && parts.reasoning !== undefined) body.push([3, parts.reasoning]);
  if (status !== 5) {
    for (const call of parts.calls ?? []) {
      body.push([
        7,
        [
          [1, call.id],
          [2, call.name],
          [3, call.args ?? "{}"],
        ],
      ]);
    }
  }
  if (parts.reply !== undefined) body.push([8, parts.reply]);
  return { type: 15, status, payload: payload(ms, [[20, body]]) };
}

/**
 * Where each tool step type keeps its output, as a message to put in the payload around text. Type 9 lists a
 * directory: a message per line of text at 15.3 with its name at 1 and, as the client's entries have, a number at 2 or
 * 4 (here 2 for a name ending in "/"); the number 4096 at 4 makes the entry's bytes invalid UTF-8.
 */
const OUTPUT: Readonly<Record<number, (text: string) => readonly (readonly [number, Proto])[]>> = {
  132: (text) => [[140, [[2, [[1, text]]]]]],
  8: (text) => [[14, [[4, text]]]],
  7: (text) => [
    [
      13,
      [
        [3, `1 match: ${text}`],
        [4, [[3, text]]],
      ],
    ],
  ],
  21: (text) => [[28, [[21, [[1, text]]]]]],
  5: (text) => [[10, [[1, [[2, [[1, text]]]]]]]],
  9: (text) => [
    [15, text.split("\n").map((name): [number, Proto] => [3, [[1, name], name.endsWith("/") ? [2, 1] : [4, 4096]]])],
  ],
  // A web search: a short text at 42.1 (the query, which the reader does not read) and the result at 42.5.
  33: (text) => [
    [
      42,
      [
        [1, "a query the reader does not read"],
        [5, text],
      ],
    ],
  ],
};

/**
 * The body field of a tool step without its output: one the reader skips (17, 28, 127), or for 33 the message its
 * output is in, without the output, as a reduced step keeps it.
 */
const NO_OUTPUT_FIELD: Readonly<Record<number, number>> = { 17: 25, 28: 36, 33: 42, 127: 150 };

/**
 * A tool step of type with its call in the header and its output at the type's path, or, failed, status 7 with
 * error_details (short text in field 2, long text in field 3). Reduced (status 5), it keeps the tool's name only:
 * no arguments, no output.
 */
export function toolStep(
  ms: number,
  type: number,
  call: Call,
  output?: string,
  options: { status?: number; error?: { short: string; long: string } } = {},
): Step {
  const status = options.status ?? (options.error === undefined ? 3 : 7);
  const reduced = status === 5;
  const shown: Call = reduced ? { id: call.id, name: call.name } : call;
  const body =
    reduced || output === undefined
      ? [[NO_OUTPUT_FIELD[type] ?? 140, [[9, 1]]] as const]
      : (OUTPUT[type]?.(output) ?? [[NO_OUTPUT_FIELD[type] ?? 99, [[1, output]]] as const]);
  const step: Step = { type, status, payload: payload(ms, body, shown) };
  if (options.error !== undefined) {
    step.error = encode([
      [1, "TOOL_ERROR"],
      [2, options.error.short],
      [3, options.error.long],
      [4, 2],
    ]);
  }
  return step;
}

/** A finished step of type whose payload is the header (its time and the call fields given) and body: any layout. */
export function rawStep(ms: number, type: number, body: Proto, call?: Partial<Call>): Step {
  return { type, status: 3, payload: payload(ms, body, call) };
}

/** A step of type 23, which repeats an earlier user input at 30.19. */
export function repeatStep(ms: number, text: string): Step {
  return { type: 23, status: 3, payload: payload(ms, [[30, [[19, text]]]]) };
}

/** A step of a type the reader does not map, with a text field of its own (types 98 and 101). */
export function otherStep(ms: number, type: number, text: string): Step {
  return { type, status: 3, payload: payload(ms, [[114, [[1, text]]]]) };
}

/**
 * An injected step (type 101): the text the model is shown at 114.1 and the kind of injection at 114.3 (none for a
 * step the client emptied or a system notice, which name no kind). A reduced step (status 5) keeps its header alone.
 */
export function injectedStep(ms: number, kind: string | null, text: string, status = 3): Step {
  const body: [number, string][] = status === 5 ? [] : [[1, text]];
  if (kind !== null) body.push([3, kind]);
  return { type: 101, status, payload: payload(ms, [[114, body]]) };
}

/** The steps table and the other tables a conversation database has. */
const CONVERSATION_SCHEMA = `
  CREATE TABLE steps(idx integer primary key, step_type integer, status integer, has_subtrajectory,
    metadata blob, error_details blob, permissions blob, task_details blob, render_info blob, step_payload blob,
    step_format integer);
  CREATE TABLE trajectory_meta(trajectory_id text primary key, cascade_id text, trajectory_type integer, source integer);
  CREATE TABLE parent_references(idx, data blob);`;

/**
 * Write a conversation database at path in WAL mode with steps as rows idx 0, 1, …, and close it (SQLite then
 * checkpoints and removes the -wal and -shm, as the client leaves a conversation it closed).
 */
export function writeConversation(path: string, steps: readonly Step[]): void {
  mkdirSync(dirname(path), { recursive: true });
  using db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode=WAL");
  db.exec(CONVERSATION_SCHEMA);
  appendSteps(db, steps, 0);
}

/** Insert steps as rows from idx first on, through an open connection. */
export function appendSteps(db: DatabaseSync, steps: readonly Step[], first: number): void {
  const insert = db.prepare(
    "INSERT INTO steps(idx, step_type, status, error_details, step_payload, step_format) VALUES (?, ?, ?, ?, ?, ?)",
  );
  steps.forEach((step, i) => {
    insert.run(first + i, step.type, step.status, step.error ?? null, step.payload, step.format ?? 0);
  });
}

/** Replace the rows at idx with steps, as the client does when it reduces finished steps in place. */
export function rewriteSteps(path: string, from: number, steps: readonly Step[]): void {
  using db = new DatabaseSync(path);
  const update = db.prepare(
    "UPDATE steps SET step_type = ?, status = ?, error_details = ?, step_payload = ?, step_format = ? WHERE idx = ?",
  );
  steps.forEach((step, i) => {
    update.run(step.type, step.status, step.error ?? null, step.payload, step.format ?? 0, from + i);
  });
}

/** Append steps after the last row of the conversation at path. */
export function addSteps(path: string, steps: readonly Step[]): void {
  using db = new DatabaseSync(path);
  const next = Number(db.prepare("SELECT coalesce(max(idx) + 1, 0) AS n FROM steps").get()?.n ?? 0);
  appendSteps(db, steps, next);
}

/** One conversation's row in the install's summary database; a field left out is empty, as the client leaves it. */
export type Summary = { id: string; title?: string; workspace?: string; parent?: string; agent?: string };

/** Write (or rewrite) an install's conversation_summaries.db with rows, in WAL mode. */
export function writeSummaries(install: string, rows: readonly Summary[]): void {
  mkdirSync(install, { recursive: true });
  using db = new DatabaseSync(join(install, "conversation_summaries.db"));
  db.exec("PRAGMA journal_mode=WAL");
  db.exec(`CREATE TABLE IF NOT EXISTS conversation_summaries(conversation_id text primary key, title text,
    preview text, step_count integer, last_modified_time integer, workspace_uris text, status integer,
    source integer, project_id text, agent_name text, parent_conversation_id text, nesting_depth integer,
    raw_summary blob)`);
  db.exec("DELETE FROM conversation_summaries");
  const insert = db.prepare(`INSERT INTO conversation_summaries(conversation_id, title, preview, workspace_uris,
    agent_name, parent_conversation_id, nesting_depth) VALUES (?, ?, ?, ?, ?, ?, ?)`);
  for (const row of rows) {
    insert.run(
      row.id,
      row.title ?? "",
      "a preview the reader does not use",
      row.workspace === undefined ? "[]" : JSON.stringify([row.workspace]),
      row.agent ?? "",
      row.parent ?? "",
      row.parent === undefined ? 0 : 1,
    );
  }
}
