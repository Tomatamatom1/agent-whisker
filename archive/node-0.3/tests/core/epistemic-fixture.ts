import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { type Store, sessionRoots } from "../../packages/core/src/index.ts";
import { writeClaude } from "../helpers/session-writers.ts";
import { ingestScoped, setupSearch } from "./search-helpers.ts";

export const view = { scopes: ["user"], maxTier: "personal" } as const;
export const nativeId = "fecdd01d-0000-4000-8000-000000000001";
export const designTerms = "Concept: Axiomatic Design | 公理设计 | FR-DP independence";
export const chunkTerms = "概念：按句切块 | sentence-aware chunking";
export const why = "我们为什么没采用按句切块？后来有没有重新考虑？";
export const rejection =
  "We deferred sentence-aware chunking C1 because it split code fences. Reconsider when hybrid search lands.";
export const review = "We reconsidered C1 after hybrid search landed. The retrial still split fenced blocks.";
export const outcome = "We reaffirmed the deferral of C1 because the retest damaged 9 code blocks.";
export const noise = "./ccg_gpt-astra/wrapper_run.log";

export function dialogue(dir: string, store: Store, texts: string[], id = nativeId, cwd = dir) {
  const roots = sessionRoots({}, dir);
  const file = writeClaude(roots, {
    id,
    cwd,
    steps: texts.map((text, i) => ({
      say: "assistant",
      text,
      time: new Date(Date.UTC(2026, 3, 1, 0, i)).toISOString(),
    })),
  });
  store.syncSessions(roots);
  return { file, roots };
}

export function hardFixture(t: TestContext) {
  const env = setupSearch(t);
  const { dir, store } = env;
  const add = (name: string, text: string) => ingestScoped(store, dir, name, text).docId;
  const general = Array.from(
    { length: 210 },
    (_, i) => `按句切块。我们为什么没采用按句切块？后来有没有重新考虑？分块讨论 ${i}。`,
  );
  add("generic", general.map((s, i) => `## 方案 ${i}\n\n${s}`).join("\n\n"));
  const english = add("english", "# Axiomatic Design\n\nMapping functional requirements to design parameters.");
  const literal = add("literal", `公理设计相关的读书笔记。\n${designTerms}`);
  const choice = add(
    "choice",
    "> [!decision]\n> We rejected Axiomatic Design because two requirements remained coupled.",
  );
  const memo = add(
    "memo",
    `${chunkTerms}\n# Minutes\n\n${"background ".repeat(120)}\n${rejection}\n${"appendix ".repeat(70)}`,
  );
  const template = add("template", "### 决策记录\n| 日期 | 决策 | 理由 |\n| --- | --- | --- |\n| - | - | - |");
  const log = add("log", `${noise}\n`.repeat(40));
  const signal = add(
    "signal",
    `决策记录：保留本地索引，因为离线可用。\nFinding: ${noise} contained one retry after the worker stopped.`,
  );
  const { file, roots } = dialogue(dir, store, [
    ...general,
    "The FR-DP independence requirement was in the methods notes.",
    `前文🧪\n${"context ".repeat(130)}\n${rejection}`,
    review,
    outcome,
    "I propose adopting Axiomatic Design. Should we do that?",
    noise.repeat(40),
    `Finding: ${noise} recorded the exit code.`,
  ]);
  store.syncIndex();
  return { ...env, english, literal, choice, memo, template, log, signal, file, roots };
}

export function storage(home: string) {
  return Object.fromEntries(
    ["truth", "derived"].map((path) => {
      const base = join(home, path);
      const bytes = readdirSync(base, { recursive: true, encoding: "utf8" }).reduce((size, entry) => {
        const stat = statSync(join(base, entry));
        return size + (stat.isFile() ? stat.size : 0);
      }, 0);
      return [path, bytes];
    }),
  );
}
