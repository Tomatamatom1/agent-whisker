import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { fileAt } from "../cli/cli-helpers.ts";
import { library, startServer, withStore } from "./mcp-helpers.ts";

type Answer = {
  hits?: { text?: string }[];
  documents?: { doc: string }[];
  usage?: string[];
  note?: string;
  complete?: boolean;
};

test("keyword coverage describes a single returned passage before clipping", async (t) => {
  const lib = library(t);
  withStore(lib.home, (store) => {
    for (const [i, text] of [
      "# Orchard\n\nA zebra and the sound of a trombone in an apple orchard.",
      "# Tickets\n\nInvoice for photography and photosynthesis. A zebrafish.",
      "# 设计\n\n独立设计和信息系统。公理和其他知识。",
      "# 物理\n\n能量子系统还在充电。",
      "# 笔记\n\n关于合并报表和流程。",
      "# 公理笔记\n\n完整提到了猫咪互动、动作控制和视线追踪。",
      `# Ocean\n\nThe naïve reader sees the focus_mode control. ${"paper ".repeat(40)}apricot.`,
    ].entries()) {
      const path = fileAt(join(lib.root, `topic-${i}.md`), text);
      store.ingestFile({ path, scope: "user", tier: "open" }, { homeDir: lib.root });
    }
    store.syncIndex();
  });
  const server = startServer(t, lib.host(lib.elsewhere));
  await server.initialize();
  const search = async (query: string, max_excerpt_bytes?: number) => {
    const response = await server.call("library_search", { query, rerank: false, max_excerpt_bytes });
    assert.equal(response.isError, false, response.text);
    return response.value as Answer;
  };
  for (const cap of [undefined, 0, 12, 120]) {
    const weak = await search("zebra trombone photosynthesis invoice", cap);
    assert.ok(weak.hits?.length);
    assert.match(weak.usage?.join(" ") ?? "", /2 of 4/);
    assert.doesNotMatch(weak.usage?.join(" ") ?? "", /missing/i);
    assert.match((await search("zebra trombone dragonfruit", cap)).usage?.join(" ") ?? "", /dragonfruit/);
    assert.match((await search("公理设计", cap)).usage?.join(" ") ?? "", /公理设计/);
    assert.match((await search("什么是公理设计？", cap)).usage?.join(" ") ?? "", /公理设计/);
    assert.match((await search("公理设计 独立公理 信息公理", cap)).usage?.join(" ") ?? "", /0 of 3/);
    for (const query of [
      "zebra trombone",
      "猫咪互动",
      "“量子”",
      "什么是合并报表",
      "合并报表是什么",
      "合并报表的流程",
      "猫咪互动 动作控制 视线追踪",
      "NAIVE focusMode apricot",
      "猫咪互动 zebra",
      '"a zebra"',
    ]) {
      const hit = await search(query, cap);
      assert.ok(hit.hits?.length, query);
      assert.equal(hit.usage, undefined, query);
    }
  }
});

test("document grouping tells a full candidate window from an exhausted search", async (t) => {
  const lib = library(t);
  withStore(lib.home, (store) => {
    for (const [n, term] of [
      [50, "orchid"],
      [62, "chestnut"],
      [202, "tangerine"],
    ] as const) {
      const text = Array.from({ length: n }, (_, i) => `## Entry ${i}\n\n${term} specimen number ${i}.`).join("\n\n");
      const path = fileAt(join(lib.root, `${term}.md`), text);
      store.ingestFile({ path, scope: "user", tier: "open" }, { homeDir: lib.root });
    }
    store.syncIndex();
  });
  const server = startServer(t, lib.host(lib.elsewhere));
  await server.initialize();
  const search = async (query: string, deep = false, limit = 20) => {
    const result = await server.call("library_search", { query, group: "document", rerank: false, deep, limit });
    assert.equal(result.isError, false, result.text);
    const a = result.value as Answer;
    assert.equal(a.documents?.length, 1);
    return a;
  };
  const shorter = await search("chestnut");
  assert.equal(shorter.complete, false);
  assert.match(shorter.note ?? "", /more .*match/i);
  assert.match(shorter.note ?? "", /deep: true/);
  for (const full of [await search("orchid"), await search("chestnut", true), await search("chestnut", false, 1)]) {
    assert.equal(full.complete, undefined);
    assert.equal(full.note, undefined);
  }
  const stillShort = await search("tangerine", true);
  assert.equal(stillShort.complete, false);
  assert.doesNotMatch(stillShort.note ?? "", /deep: true/);
  assert.match(stillShort.note ?? "", /library_grep/);
});

test("another query can cover the extra match beyond a single query's window", async (t) => {
  const lib = library(t);
  withStore(lib.home, (store) => {
    const text = Array.from(
      { length: 51 },
      (_, i) => `## Entry ${i}\n\npeony ${i % 2 ? "alpha" : "beta"} specimen ${i}.`,
    ).join("\n\n");
    const path = fileAt(join(lib.root, "garden.md"), text);
    store.ingestFile({ path, scope: "user", tier: "open" }, { homeDir: lib.root });
    store.syncIndex();
  });
  const server = startServer(t, lib.host(lib.elsewhere));
  await server.initialize();
  const result = await server.call("library_search", {
    queries: ["peony", "alpha", "beta"],
    group: "document",
    rerank: false,
  });
  assert.equal(result.isError, false, result.text);
  const value = result.value as { documents: { chunks: number }[]; complete?: boolean };
  assert.equal(value.documents[0]?.chunks, 51);
  assert.equal(value.complete, undefined);
});

test("a passage window full of duplicate copies reports an overflow only when there is another match", async (t) => {
  const lib = library(t);
  withStore(lib.home, (store) => {
    for (let i = 0; i < 51; i++) {
      const text = i === 50 ? "Another orchard has an orchid." : "orchid";
      const path = fileAt(join(lib.root, `copy-${i}.md`), text);
      store.ingestFile({ path, scope: "user", tier: "open" }, { homeDir: lib.root });
    }
    store.syncIndex();
  });
  const client = startServer(t, lib.host(lib.elsewhere));
  await client.initialize();
  const search = async (deep: boolean, limit = 50) => {
    const result = await client.call("library_search", {
      query: "orchid",
      max_excerpt_bytes: 0,
      rerank: false,
      deep,
      limit,
    });
    assert.equal(result.isError, false, result.text);
    return result.value as Answer;
  };
  const short = await search(false);
  assert.equal(short.hits?.length, 1);
  assert.equal(short.complete, false);
  assert.match(short.note ?? "", /deep: true/);
  assert.equal((await search(false, 1)).note, undefined);
  const full = await search(true);
  assert.equal(full.complete, undefined);
  assert.equal(full.hits?.length, 2);
});

test("document excerpts respect both word boundaries and the byte budget", async (t) => {
  const lib = library(t);
  const source = "unmistakably longer peppermint generation orchard";
  const path = fileAt(join(lib.root, "words.md"), source);
  withStore(lib.home, (store) => {
    store.ingestFile({ path, scope: "user", tier: "open" }, { homeDir: lib.root });
    store.syncIndex();
  });
  const server = startServer(t, lib.host(lib.elsewhere));
  await server.initialize();
  for (const max_excerpt_bytes of [0, 12, 17, 23, 28, 36, 45, 52]) {
    const response = await server.call("library_search", {
      query: "peppermint",
      group: "document",
      rerank: false,
      max_excerpt_bytes,
    });
    const row = (response.value as { documents: { excerpt: string }[] }).documents[0];
    assert.ok(row);
    assert.equal("relevance" in row, false);
    assert.ok(Buffer.byteLength(row.excerpt) <= max_excerpt_bytes);
    const body = row.excerpt.replace(/^…/u, "");
    if (max_excerpt_bytes >= 13) assert.match(body, /peppermint/);
    if (!body) continue;
    assert.ok(` ${source} `.includes(` ${body} `), row.excerpt);
  }
});
