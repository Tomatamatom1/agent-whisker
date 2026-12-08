import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { promptPointer } from "../../packages/cli/src/pointer.ts";
import { type Harness, openStore, type SessionRoots, type Store, sessionRoots } from "../../packages/core/src/index.ts";
import { fakeHost } from "../helpers/fake-host.ts";
import { writeClaude } from "../helpers/session-writers.ts";
import { startServer } from "../mcp/mcp-helpers.ts";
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

/** An ISO time on a fixed day, minute minutes after 09:00 UTC. */
const time = (minute: number): string => new Date(Date.UTC(2026, 2, 3, 9, minute)).toISOString();

/** A world of count main sessions about other files of the same tree, so its directory words are common. */
function commonTree(t: TestContext, count: number) {
  const w = world(t);
  for (let i = 0; i < count; i++) {
    claudeSession(w, {
      native: `tree-${i}`,
      cwd: w.work,
      title: `Refactor packages/core/src/other${i}.ts for the copper kettle`,
      entries: 1,
      start: time(i),
    });
  }
  return w;
}

/** promptPointer on store for prompt, as the hook asks it in a session of its own; said lists pairs already said. */
function askPointer(store: Store, cwd: string, prompt: string, said: readonly (readonly [string, string])[] = []) {
  return promptPointer(
    store,
    { cwd, nativeId: "current", event: "prompt", call: "search", harness: "claude", prompt },
    { said, overdue: () => false },
  );
}

/** A Windows path, written as a person types it; JSON tool arguments hold it with every backslash doubled. */
const WINDOWS_VECTORS = "C:\\repo\\packages\\core\\src\\vectors.ts";

/** A session whose only mention of a file is path, the file_path of a tool call's structured arguments. */
function toolOnly(roots: SessionRoots, cwd: string, id: string, title: string, path: string, minute: number): void {
  writeClaude(roots, {
    id,
    cwd,
    steps: [
      { time: time(minute), say: "user", text: title },
      { time: time(minute + 1), tool: "Edit", input: { file_path: path, old_string: "a", new_string: "b" } },
      { time: time(minute + 2), say: "assistant", text: "Done." },
    ],
  });
}

test("an absolute path opening a prompt is a path, not a slash command, and /commands stay silent", (t) => {
  const w = commonTree(t, 20);
  writeClaude(sessionRoots({}, w.homeDir), {
    id: "nginx-edit",
    cwd: w.work,
    steps: [
      { time: time(40), say: "user", text: "Raise the worker count." },
      { time: time(41), tool: "Edit", input: { file_path: "/etc/nginx/nginx.conf", old_string: "1", new_string: "4" } },
      { time: time(42), say: "assistant", text: "Raised." },
    ],
  });
  sync(w);
  const store = openStore({ home: w.store, check: false, yieldCheck: false });
  t.after(() => store.close());
  const answer = askPointer(store, w.work, "/etc/nginx/nginx.conf 为什么 502");
  assert.ok(answer !== null, "a prompt that opens with an absolute path gets its pointer");
  assert.match(answer.line, /nginx/);
  for (const prompt of [
    "/compact",
    "/compact nginx.conf etc nginx",
    "/review /etc/nginx/nginx.conf",
    "/plan nginx etc",
  ])
    assert.equal(askPointer(store, w.work, prompt), null, prompt);
});

test("a type's generic arguments in a prompt stay words of it", (t) => {
  const w = commonTree(t, 20);
  claudeSession(w, { native: "quokka", cwd: w.work, title: "quokka String serializer", entries: 1, start: time(50) });
  sync(w);
  const store = openStore({ home: w.store, check: false, yieldCheck: false });
  t.after(() => store.close());
  assert.deepEqual(askPointer(store, w.work, "please explain Vec<String> in quokka")?.pair, ["String", "quokka"]);
  assert.deepEqual(askPointer(store, w.work, "why does Result<String> break the quokka")?.pair, ["String", "quokka"]);
  // Markup is still left out: a tag with its closing tag, and one that opens the prompt.
  assert.equal(askPointer(store, w.work, "<String>quokka</String> explain"), null);
});

// The asking session (askPointer's nativeId, current) names the file too, last of all: it is no earlier session, so
// neither the count nor the printed call holds it. The call, parsed from the line and sent as it stands to MCP
// session_search, finds the earlier session that edited the file and neither the backup's nor the asking session.
test("a prompt naming a file an earlier main session touched points to it when no word pair does", async (t) => {
  const w = commonTree(t, 30);
  const roots = sessionRoots({}, w.homeDir);
  writeClaude(roots, {
    id: "current",
    cwd: w.work,
    steps: [
      { time: time(50), say: "user", text: "Edit the module once more." },
      {
        time: time(51),
        tool: "Edit",
        input: { file_path: "/Users/me/repo/packages/core/src/vectors.ts", old_string: "b", new_string: "c" },
      },
      { time: time(52), say: "assistant", text: "Edited." },
    ],
  });
  // Near misses: each holds every word of packages/core/src/vectors.ts, but names another file.
  writeClaude(roots, {
    id: "near-bak",
    cwd: w.work,
    steps: [
      { time: time(40), say: "user", text: "Keep a backup." },
      {
        time: time(41),
        tool: "Edit",
        input: { file_path: "/Users/me/repo/packages/core/src/vectors.ts.bak", old_string: "a", new_string: "b" },
      },
      { time: time(42), say: "assistant", text: "Kept." },
    ],
  });
  writeClaude(roots, {
    id: "near-prefix",
    cwd: w.work,
    steps: [
      { time: time(43), say: "user", text: "Tidy packages/core/src/my-vectors.ts first." },
      { time: time(44), say: "assistant", text: "Tidied." },
    ],
  });
  sync(w);
  const path = "packages/core/src/vectors.ts";
  const early = openStore({ home: w.store, check: false, yieldCheck: false });
  try {
    assert.equal(
      askPointer(early, w.work, `fix ${path}`),
      null,
      "a session naming only vectors.ts.bak or my-vectors.ts is no precedent for vectors.ts",
    );
  } finally {
    early.close();
  }
  writeClaude(roots, {
    id: "precedent",
    cwd: w.work,
    steps: [
      { time: time(45), say: "user", text: "Tidy the module." },
      {
        time: time(46),
        tool: "Edit",
        input: { file_path: "/Users/me/repo/packages/core/src/vectors.ts", old_string: "a", new_string: "b" },
      },
      { time: time(47), say: "assistant", text: "Done." },
    ],
  });
  sync(w);
  const store = openStore({ home: w.store, check: false, yieldCheck: false });
  t.after(() => store.close());
  const answer = askPointer(store, w.work, `fix ${path}`);
  assert.ok(answer !== null, "the file's earlier session is pointed to");
  assert.deepEqual(answer.pair, [path, path]);
  assert.match(
    answer.line,
    /^agent-whisker has 1 earlier session referencing "packages\/core\/src\/vectors\.ts" \(latest match: \d{4}-\d{2}-\d{2}\)\. Search: search \{"queries":\["packages\/core\/src\/vectors\.ts"\],"file":"packages\/core\/src\/vectors\.ts","role":"all","except_session":"current"\}$/,
  );
  const printed = /\. Search: search (\{.*\})$/u.exec(answer.line)?.[1];
  assert.ok(printed !== undefined, `the line ends with the call's arguments: ${answer.line}`);
  const client = startServer(
    t,
    fakeHost({ homeDir: w.homeDir, cwd: w.work, env: { AGENT_WHISKER_HOME: w.store, AGENT_WHISKER_RERANK: "off" } }),
  );
  await client.initialize();
  const outcome = await client.call("session_search", JSON.parse(printed) as Record<string, unknown>);
  assert.equal(outcome.isError, false, outcome.text);
  const found = outcome.value as { sessions: { session: string; title: string }[]; hits: { session: string }[] };
  assert.deepEqual(
    found.sessions.map((session) => session.title),
    ["Tidy the module."],
    `only the earlier session that edited the file answers: ${outcome.text}`,
  );
  const target = found.sessions[0]?.session;
  assert.ok(found.hits.length > 0, "the earlier session's entries are hits");
  assert.ok(
    found.hits.every((hit) => hit.session === target),
    "no hit comes from the backup's session or the asking one",
  );
  await client.end();
  assert.deepEqual(
    askPointer(store, w.work, `please fix ${path}:37 now`)?.pair,
    [path, path],
    "a line number is no part",
  );
  assert.equal(askPointer(store, w.work, `fix ${path}`, [[path, path]]), null, "a file already said is not said again");
  assert.equal(askPointer(store, w.work, "fix packages/core/src/nowhere.ts"), null, "a file no session names");
  assert.equal(askPointer(store, w.work, "see https://example.com/packages/core/src/vectors.ts"), null, "a URL");
});

test("a prompt's path points to a session that named it only as a Windows path in tool arguments", (t) => {
  const w = commonTree(t, 30);
  const roots = sessionRoots({}, w.homeDir);
  toolOnly(roots, w.work, "win-bak", "Keep a backup.", `${WINDOWS_VECTORS}.bak`, 40);
  toolOnly(roots, w.work, "win-prefix", "Tidy the other module.", "C:\\repo\\packages\\core\\src\\my-vectors.ts", 43);
  sync(w);
  const path = "packages/core/src/vectors.ts";
  const early = openStore({ home: w.store, check: false, yieldCheck: false });
  try {
    assert.equal(
      askPointer(early, w.work, `fix ${path}`),
      null,
      "tool calls naming only vectors.ts.bak or my-vectors.ts are no precedent for vectors.ts",
    );
  } finally {
    early.close();
  }
  toolOnly(roots, w.work, "win-target", "Tidy the Windows module.", WINDOWS_VECTORS, 46);
  sync(w);
  const store = openStore({ home: w.store, check: false, yieldCheck: false });
  t.after(() => store.close());
  const answer = askPointer(store, w.work, `fix ${path}`);
  assert.ok(answer !== null, "the session that edited C:\\repo\\packages\\core\\src\\vectors.ts is pointed to");
  assert.deepEqual(answer.pair, [path, path]);
  assert.match(answer.line, /^agent-whisker has 1 earlier session referencing "packages\/core\/src\/vectors\.ts" /);
  assert.deepEqual(
    askPointer(store, w.work, "fix packages\\core\\src\\vectors.ts")?.pair,
    [path, path],
    "a prompt's relative Windows path is read with slashes",
  );
  const drive = "C:/repo/packages/core/src/vectors.ts";
  assert.deepEqual(
    askPointer(store, w.work, `fix ${WINDOWS_VECTORS} now`)?.pair,
    [drive, drive],
    "a prompt's drive path is read with slashes",
  );
});
