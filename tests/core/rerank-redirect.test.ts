// A reranker that answers with a redirect, against two stub servers on 127.0.0.1 and the real Host's fetch: the
// redirect is not followed, so the question and passages go to the configured address only, and the search answers in
// lexical order with a reason that names the status and nothing of the address the redirect names. Every text and key
// is made up; no request leaves 127.0.0.1.
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { type TestContext, test } from "node:test";
import { systemHost } from "../../packages/core/src/host.ts";
import { finishLibrarySearch, probeRerank, startLibrarySearch } from "../../packages/core/src/rerank.ts";
import { fakeHost } from "../helpers/fake-host.ts";
import { ingestScoped, setupSearch } from "./search-helpers.ts";

/** A made-up secret in the query string of the address the redirect names; no answer may show it. */
const TARGET_SECRET = "made-up-target-secret";

/** A request a stub received: its method, path, authorization header and body. */
type Received = { method: string; path: string; authorization: string | undefined; body: string };

/** A stub on 127.0.0.1 that records every request and answers it with reply's status, headers and body. */
async function stub(
  t: TestContext,
  reply: (request: Received) => { status: number; headers?: Record<string, string>; body?: string },
): Promise<{ origin: string; received: Received[] }> {
  const received: Received[] = [];
  const server: Server = createServer((request: IncomingMessage, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => {
      body += chunk;
    });
    request.on("end", () => {
      const seen = {
        method: request.method ?? "",
        path: request.url ?? "",
        authorization: request.headers.authorization,
        body,
      };
      received.push(seen);
      const answer = reply(seen);
      response.writeHead(answer.status, { "content-type": "application/json", ...answer.headers });
      response.end(answer.body ?? "");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, received };
}

/** A valid answer of either format for the request it is given, every passage scored 0.9; `{}` for no body. */
function validAnswer(request: Received): string {
  if (request.body === "") return "{}";
  const parsed = JSON.parse(request.body) as { documents?: unknown[]; questions?: Record<string, object> };
  if (Array.isArray(parsed.documents)) {
    return JSON.stringify({ results: parsed.documents.map((_, index) => ({ index, relevance_score: 0.9 })) });
  }
  return JSON.stringify({
    answers: Object.fromEntries(Object.keys(parsed.questions ?? {}).map((key) => [key, { noul: 0.9 }])),
  });
}

test("a reranker's redirect is not followed and the search answers in lexical order", async (t) => {
  const { dir, store } = setupSearch(t);
  for (let i = 0; i < 6; i++) ingestScoped(store, dir, `lamp${i}`, `# Lamp ${i}\n\nlantern marker${i}\n`);
  const fetch = systemHost().fetch;
  const elsewhere = await stub(t, (request) => ({ status: 200, body: validAnswer(request) }));
  for (const path of ["/v1/rerank", "/v1/systemone"]) {
    for (const status of [307, 308, 301, 302, 303]) {
      const configured = await stub(t, () => ({
        status,
        headers: { location: `${elsewhere.origin}${path}?api_key=${TARGET_SECRET}` },
      }));
      const host = fakeHost({
        homeDir: dir,
        env: {
          AGENT_WHISKER_RERANK_URL: `${configured.origin}${path}`,
          AGENT_WHISKER_RERANK_MODEL: "test/model",
          AGENT_WHISKER_RERANK_KEY: "made-up-key",
        },
        fetch,
      });
      const query = { scopes: ["user"], maxTier: "personal", queries: ["lantern"] } as const;
      const result = await finishLibrarySearch(startLibrarySearch(store, query, host.env), host);
      const where = `${path}, HTTP ${status}`;
      assert.equal(elsewhere.received.length, 0, `${where}: nothing reaches the address the redirect names`);
      assert.equal(configured.received.length, 1, `${where}: the first answer stops the rerank`);
      assert.equal(configured.received[0]?.method, "POST");
      assert.deepEqual(result.rerank, {
        applied: false,
        reason: `the gateway answered a redirect (HTTP ${status}), which is not followed; set AGENT_WHISKER_RERANK_URL to the final address`,
      });
      assert.equal(JSON.stringify(result).includes(TARGET_SECRET), false, where);

      const probe = await probeRerank(host);
      assert.equal(probe.state, "failed", where);
      assert.ok(probe.state === "failed" && probe.reason.includes(`redirect (HTTP ${status})`), where);
      assert.equal(JSON.stringify(probe).includes(TARGET_SECRET), false, where);
      assert.equal(elsewhere.received.length, 0, `${where}: the doctor probe does not follow it either`);
    }
  }
});
