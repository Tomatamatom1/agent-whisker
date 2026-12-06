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
  // A `<` that opens no closed tag is ordinary text, and an id-like tag without its closing tag hides nothing.
  for (const prompt of [
    "why does session_read <id> fail for the cobalt lantern session",
    "the loop stops when i<n over the cobalt lantern table",
  ])
    assert.deepEqual(pair(prompt), ["cobalt", "lantern"], prompt);
});

test("a document or worker brief with a strong opening pair stays silent at the UTF-8 length boundary", (t) => {
  const { pair } = history(t, ["cobalt lantern"]);
  const opening = "Please check the cobalt lantern.";
  const full = opening + "界".repeat(Math.floor((800 - opening.length) / 3));
  const edge = full.padEnd(full.length + 800 - Buffer.byteLength(full), ".");
  assert.equal(Buffer.byteLength(edge), 800);
  assert.ok(pair(edge));
  assert.equal(pair(`${edge}!`), null);
  assert.equal(
    pair(`${opening}\n# Worker instructions\n${"Inspect this fixture before proceeding.\n".repeat(80)}`),
    null,
  );
});

test("a rare topic word and a Chinese function word still do not make a topic pair", (t) => {
  const groups = {
    // The dictionary's part of speech: adverb, pronoun, numeral, set phrase.
    closed: ["究竟", "已经", "特别", "比较", "一定", "大概", "那么", "几次", "是不是"],
    // Words the dictionary lacks, which the HMM fused from a function character and what follows it.
    fused: ["这版", "你查", "又些", "不太"],
    reduplicated: ["妹妹", "问问"],
  };
  const fillers = Object.values(groups).flat();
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
    // Tagged a verb or a name by the dictionary, and still a topic.
    ["缓存", "配置"],
    ["并发", "死锁"],
    ["索引", "检索"],
    ["张量", "量化"],
  ];
  // Only the named pair occurs in each entry; independent prompts have fresh line budgets.
  const { pair } = history(t, [...pairs.map((words) => words.join(" ")), ...Array<string>(40).fill("copper kettle")]);
  for (const words of pairs) assert.deepEqual(new Set(pair(`请问 ${words.join(" ")} 呢`)), new Set(words));
});

test("Chinese fillers rare in a mostly English history make no topic pair, while technical pairs still do", (t) => {
  const fillers = "特别 比较 一定 基本 无法 全部 一共 有点 不太 老是 问下 感觉";
  const english = Array.from(
    { length: 58 },
    (_, i) => `review the ${["parser", "migration", "fixture", "launcher"][i % 4]} step ${i}`,
  );
  // The fillers occur together only in two earlier entries, so each one is as rare as a topic word here.
  const { pair } = history(t, [...english, fillers, `${fillers} 说明`, "缓存 索引", "并发 死锁"]);
  for (const prompt of [
    "这个方案特别比较有点麻烦",
    "我觉得无法一定全部基本",
    "这个有点不太对劲 基本无法感觉",
    "老是问下一共特别",
  ]) {
    assert.equal(pair(prompt), null, prompt);
  }
  assert.deepEqual(new Set(pair("请问 缓存 索引 呢")), new Set(["缓存", "索引"]));
  assert.deepEqual(new Set(pair("并发 死锁 怎么查")), new Set(["并发", "死锁"]));
});
