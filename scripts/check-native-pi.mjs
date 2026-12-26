// Run pi's real QuickJS worker, tool pipeline and stdio transport with a scripted provider.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

assert(process.env.PI_PKG_DIR, "Set PI_PKG_DIR to an installed @earendil-works/pi-coding-agent directory");
const pi = resolve(process.env.PI_PKG_DIR);
const binary = resolve(process.argv[2] ?? "target/release/agent-whisker");
const original = process.cwd();
const cwd = mkdtempSync(join(tmpdir(), "whisker-pi-"));
const agentDir = join(cwd, "agent");
const run = (...args) => execFileSync(binary, args, { encoding: "utf8", cwd });
const moduleAt = (path) => import(pathToFileURL(join(pi, path)).href);

async function exercise() {
  const sdk = await moduleAt("dist/index.js");
  const ai = await moduleAt("node_modules/@earendil-works/pi-ai/dist/index.js");
  const faux = ai.fauxProvider();
  const runtime = await sdk.ModelRuntime.create({ refreshOnCreate: false, modelsPath: null });
  let session;
  try {
    runtime.registerNativeProvider(faux.provider);
    const loader = new sdk.DefaultResourceLoader({
      cwd,
      agentDir,
      extensionFactories: [sdk.createCodemodeExtension({ models: false }), sdk.createMcpExtension()],
    });
    await loader.reload();
    ({ session } = await sdk.createAgentSession({
      cwd,
      agentDir,
      modelRuntime: runtime,
      model: faux.getModel(),
      resourceLoader: loader,
      sessionManager: sdk.SessionManager.inMemory(cwd),
      settingsManager: sdk.SettingsManager.inMemory(),
    }));
    const calls = [];
    await session.bindExtensions({});
    session.subscribe((event) => {
      if (event.type === "tool_execution_start") calls.push(event);
    });
    let firstPrompt, result;
    const code = [
      'const r = await tools.mcp__agent_whisker__retrieve({query:"orbital retry timeout", max_bytes:1536})',
      'if (r.isError) throw Error(r.content[0].text)',
      'return r.structuredContent',
    ].join("\n");
    faux.setResponses([
      (ctx) => {
        firstPrompt = JSON.stringify(ctx.messages);
        return ai.fauxAssistantMessage(ai.fauxToolCall("codemode", { code }), { stopReason: "toolUse" });
      },
      (ctx) => {
        result = ctx.messages.at(-1);
        return ai.fauxAssistantMessage("Done");
      },
    ]);
    await session.prompt("Find the orbital retry timeout and any correction.");
    assert.match(firstPrompt, /tools\.mcp__agent_whisker__retrieve/);
    assert.equal(result?.isError, false, JSON.stringify(result?.content ?? session.messages.at(-1)));
    assert.deepEqual(calls.map((c) => c.toolName), ["codemode", "mcp__agent_whisker__retrieve"]);
    assert.equal(calls[1].parentToolCallId, calls[0].toolCallId);
    const [, payload, ...extra] = result.content;
    assert.equal(extra.length, 0);
    const bytes = Buffer.byteLength(payload.text);
    assert(bytes <= 1536);
    const packet = JSON.parse(payload.text);
    assert.equal(packet.coverage, "all_terms");
    assert(packet.hits.some((h) => h.doc && h.text.includes("11 seconds")));
    const history = packet.hits.find((h) => h.session);
    const turns = [history, ...(history.context ?? [])];
    assert(turns.some((t) => t.who === "assistant" && t.text.includes("45 seconds")));
    assert(turns.some((t) => t.who === "user" && t.text.includes("11 seconds")));
    const { version } = JSON.parse(readFileSync(join(pi, "package.json"), "utf8"));
    console.log(JSON.stringify({ pi: version, provider: "faux", calls: calls.map((c) => c.toolName), bytes }));
  } finally {
    await session?.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    session?.dispose();
    await runtime.dispose();
  }
}

try {
  process.chdir(cwd);
  for (const key of Object.keys(process.env)) {
    if (!["PATH", "LANG", "SystemRoot", "TMP", "TEMP", "TMPDIR"].includes(key)) delete process.env[key];
  }
  Object.assign(process.env, {
    HOME: cwd, USERPROFILE: cwd, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1",
    AGENT_WHISKER_HOME: join(cwd, "new store"),
  });
  mkdirSync(agentDir);
  const config = run("mcp", "--pi-config");
  writeFileSync(join(agentDir, "mcp.json"), config);
  run("init");
  writeFileSync("guide.md", "# Flight manual\n\nSet the orbital retry timeout to 11 seconds.");
  run("ingest", "guide.md");
  mkdirSync("logs");
  const messages = [
    ["user", "What is the orbital retry timeout?"],
    ["assistant", "The orbital retry timeout is 45 seconds."],
    ["user", "Correction, use 11 seconds."],
  ];
  writeFileSync("logs/trial.jsonl", messages.map(([role, content], i) =>
    JSON.stringify({ type: role, sessionId: "trial", timestamp: new Date(1700000000000 + i * 1000),
      cwd, message: { role, content } })).join("\n") + "\n");
  run("sessions", "sync", "--harness", "claude", "--root", "logs");
  await exercise();
} finally {
  process.chdir(original);
  rmSync(cwd, { recursive: true, force: true });
}
