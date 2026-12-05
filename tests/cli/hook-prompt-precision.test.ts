// Every rejected prompt shares words with a real entry in this temporary index.
import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { promptPointer } from "../../packages/cli/src/pointer.ts";
import { type Harness, openStore } from "../../packages/core/src/index.ts";
import { claudeSession, hook, sync, world } from "./hook-helpers.ts";

function history(t: TestContext, entries: string[]) {
  const w = world(t);
  for (const [i, title] of entries.entries()) {
    claudeSession(w, { native: `record-${i}`, cwd: w.work, title, entries: 1, start: "2026-01-01T00:00:00Z" });
  }
  sync(w);
  const store = openStore({ home: w.store, check: false, yieldCheck: false });
  t.after(() => store.close());
  function pair(prompt: string, harness: Harness = "claude") {
    return (
      promptPointer(
        store,
        { cwd: w.work, nativeId: "current", event: "prompt", call: "search", harness, prompt },
        { said: [], overdue: () => false },
      )?.pair ?? null
    );
  }
  return { w, pair };
}

test("program-generated user turns stay silent even when their body names a known topic", (t) => {
  const body = "Please find the cobalt lantern";
  const { w, pair } = history(t, ["cobalt lantern"]);
  assert.ok(pair(body));
  const notice = `  <task-notification>\n<task-id>cargo</task-id>\n<summary>${body}</summary>\n</task-notification>`;
  for (const [harness, prompt] of [
    ["claude", notice],
    ["claude", `Another Claude session sent a message:\n<agent-message>\n${body}`],
    ["claude", `This session is being continued from a previous conversation that ran out of context. ${body}`],
    ["claude", `<local-command-stdout>${body}</local-command-stdout>`],
    ["codex", `<subagent_notification>{"message":"${body}"}</subagent_notification>`],
    ["codex", `<turn_aborted>\n${body}`],
    ["codex", `<codex_internal_context>\n${body}`],
    ["dsh", `Background subagent scout finished: ${body}`],
  ] as const)
    assert.equal(pair(prompt, harness), null, harness);
  const input = { session_id: "current", cwd: w.work, hook_event_name: "UserPromptSubmit" };
  const ask = (prompt: string) =>
    hook(w, JSON.stringify({ ...input, prompt }), { extra: { AGENT_WHISKER_PROMPT_POINTER: "5000" } });
  assert.deepEqual(ask(notice), { status: 0, stdout: "", stderr: "" });
  assert.match(ask(body).stdout, /cobalt/);
});

test("markup contributes neither candidates nor a third word, including quoted and truncated attributes", (t) => {
  const { pair } = history(t, ["parcel-note aquamarine lighthouse", "cobalt lantern"]);
  assert.equal(pair('<parcel-note parcel-id="x > aquamarine lighthouse">please</parcel-note>'), null);
  assert.equal(pair("<wrapper>cobalt lantern</wrapper>"), null);
  assert.equal(pair("please find <request-id>aquamarine lighthouse</request-id>"), null);
  assert.equal(
    pair(`please ${" ".repeat(350)}<parcel-note parcel-id="aquamarine lighthouse ${"x".repeat(80)}">`),
    null,
  );
  assert.deepEqual(pair('<parcel-note parcel-id="aquamarine lighthouse">please find cobalt lantern</parcel-note>'), [
    "cobalt",
    "lantern",
  ]);
});

test("a document or worker brief with a strong opening pair stays silent at the UTF-8 length boundary", (t) => {
  const { pair } = history(t, ["cobalt lantern"]);
  const opening = "Please check the cobalt lantern.";
  const full = opening + "界".repeat(Math.floor((800 - opening.length) / 3));
  const edge = full.padEnd(full.length + 800 - Buffer.byteLength(full), ".");
  assert.equal(Buffer.byteLength(edge), 800);
  assert.ok(pair(edge));
  assert.equal(pair("Summarize using only the attached passage. Please check the cobalt lantern."), null);
  assert.ok(pair("Answer from our earlier context. Please check the cobalt lantern."));
  assert.equal(pair(`${edge}!`), null);
  assert.equal(
    pair(`${opening}\n# Worker instructions\n${"Inspect this fixture before proceeding.\n".repeat(80)}`),
    null,
  );
});

test("a rare topic word and conversational filler still do not make a topic pair", (t) => {
  const fillers = [
    "究竟",
    "最新",
    "那些",
    "已经",
    "几次",
    "我把",
    "妹妹",
    "问问",
    "改好",
    "是否",
    "是不是",
    "somebody",
    "ourselves",
    "whenever",
    "quickly",
    "already",
    "buddy",
    "check",
    "changing",
  ];
  const { pair } = history(t, [`cobalt ${fillers.join(" ")}`]);
  for (const word of fillers) assert.equal(pair(`please cobalt ${word}`), null, word);
});

test("specific Chinese, English and mixed technical pairs point to the earlier entry", (t) => {
  const pairs = [
    ["orca", "路由"],
    ["rex", "手机"],
    ["休眠", "手机"],
    ["熄屏", "rex"],
    ["会话库", "沙箱"],
    ["128k", "上下文"],
    ["无头", "浏览器"],
    ["WezTerm", "multiplexer"],
    ["动态效果", "ASCII"],
  ];
  // Only the named pair occurs in each entry; independent prompts have fresh line budgets.
  const { pair } = history(t, [...pairs.map((words) => words.join(" ")), ...Array<string>(40).fill("copper kettle")]);
  for (const words of pairs) assert.deepEqual(new Set(pair(`请问 ${words.join(" ")} 呢`)), new Set(words));
});
