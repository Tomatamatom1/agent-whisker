// The semantic stage's five settings (AGENT_WHISKER_EMBED_URL, _MODEL, _LOCAL and the two templates) travel in the
// launcher as the rerank ones do, in both launcher shapes, with the runtime environment taking precedence; a later
// install without them keeps them. The two templates are free text (braces, a pipe, a colon, a quote, CJK) and come
// back from both launchers as they went in; an embedding URL that is plain http to another machine is a warning of
// the wrapper step. The launcher is readable by every local user, so an embedding URL with a user name, a password or a credential
// in its query is refused as a rerank URL is, with the one difference that the stage sends no key: the refusal says to
// use an address that needs none. A launcher that already carries such a query is left as it is and doctor warns of it,
// without the value. Every URL and value here is made up.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { CARRIED, wrapperContent } from "../../packages/cli/src/install/wrapper.ts";
import { readWrapper } from "../../packages/cli/src/launcher.ts";
import { fakeHost } from "../helpers/fake-host.ts";
import { memoryKeyStore, tempRoot } from "./cli-helpers.ts";
import {
  type FakeMachine,
  fakeMachine,
  installJson,
  launcherOf,
  MADE_UP_MACOS,
  machineCli,
  windowsHost,
} from "./fake-machine.ts";

const EMBED = {
  AGENT_WHISKER_EMBED_URL: "http://127.0.0.1:18400/v1/embeddings",
  AGENT_WHISKER_EMBED_MODEL: "granite-embedding-97m-multilingual-r2",
  AGENT_WHISKER_EMBED_LOCAL: "on",
};
const SECRET = "made-up-embed-secret";

/** The parameter names that carry a credential, as the rerank test lists them. */
const CREDENTIAL_NAMES = [
  "key",
  "api_key",
  "apikey",
  "api-key",
  "token",
  "access_token",
  "secret",
  "password",
  "sig",
  "signature",
  "auth",
];

test("the launcher carries the embedding settings after the extraction ones, and runtime values win", {
  skip: MADE_UP_MACOS,
}, (t) => {
  assert.deepEqual(CARRIED.slice(9, 15), [
    "AGENT_WHISKER_EXTRACT_MODEL",
    "AGENT_WHISKER_EMBED_URL",
    "AGENT_WHISKER_EMBED_MODEL",
    "AGENT_WHISKER_EMBED_LOCAL",
    "AGENT_WHISKER_EMBED_QUERY_TEMPLATE",
    "AGENT_WHISKER_EMBED_PASSAGE_TEMPLATE",
  ]);
  const wrapper = wrapperContent(fakeHost({ homeDir: "/unused", env: EMBED }), "/unused/.agent-whisker");
  const path = join(tempRoot(t), "agent-whisker");
  writeFileSync(path, wrapper);
  assert.deepEqual(readWrapper(path)?.values, EMBED);
  const assignments = wrapper.split('exec "')[0] ?? "";
  const probe = (env: Record<string, string>, test: string) =>
    spawnSync("/bin/sh", ["-c", `${assignments}\n${test}`], { env, timeout: 5000 }).status;
  assert.equal(
    probe(
      {},
      `[ "$AGENT_WHISKER_EMBED_URL" = ${EMBED.AGENT_WHISKER_EMBED_URL} ] && [ "$AGENT_WHISKER_EMBED_LOCAL" = on ]`,
    ),
    0,
  );
  assert.equal(probe({ AGENT_WHISKER_EMBED_MODEL: "runtime" }, '[ "$AGENT_WHISKER_EMBED_MODEL" = runtime ]'), 0);
  assert.equal(probe({ AGENT_WHISKER_EMBED_LOCAL: "" }, '[ -z "$AGENT_WHISKER_EMBED_LOCAL" ]'), 0);
  // A launcher of an environment that sets none of them has no line for them.
  assert.equal(wrapperContent(fakeHost({ homeDir: "/unused" }), "/unused/.agent-whisker").includes("EMBED"), false);
});

test("install --apply wrapper carries the embedding settings in both launcher shapes, keeps them, and replaces them when set", async (t) => {
  const shapes = [
    ["POSIX", (machine: FakeMachine, env: Record<string, string>) => machine.host({ env }), "agent-whisker"],
    [
      "Windows",
      (machine: FakeMachine, env: Record<string, string>) => windowsHost(machine, { env }),
      "agent-whisker.mjs",
    ],
  ] as const;
  for (const [shape, hostOf, file] of shapes) {
    if (shape === "POSIX" && MADE_UP_MACOS) continue;
    const machine = fakeMachine(t);
    const launcher = join(machine.homeDir, ".local", "bin", file);
    const embedValues = () =>
      Object.fromEntries(
        Object.entries(readWrapper(launcher)?.values ?? {}).filter(([name]) => name.startsWith("AGENT_WHISKER_EMBED")),
      );
    const first = await installJson(hostOf(machine, EMBED), ["--apply", "wrapper"]);
    assert.equal(first.byId.wrapper?.status, "applied", `${shape}: ${first.byId.wrapper?.detail}`);
    assert.deepEqual(embedValues(), EMBED, shape);

    const kept = await installJson(hostOf(machine, {}), []);
    assert.equal(kept.byId.wrapper?.status, "ok", `${shape}: ${kept.byId.wrapper?.detail}`);
    assert.match(
      kept.byId.wrapper?.detail ?? "",
      /keeps AGENT_WHISKER_EMBED_URL, AGENT_WHISKER_EMBED_MODEL and AGENT_WHISKER_EMBED_LOCAL from the launcher/,
      shape,
    );
    const later = await installJson(hostOf(machine, {}), ["--apply", "wrapper"]);
    assert.equal(later.byId.wrapper?.status, "ok", `${shape}: a later install without them changes nothing`);
    assert.deepEqual(embedValues(), EMBED, `${shape}: a later install without them keeps them`);

    const second = { ...EMBED, AGENT_WHISKER_EMBED_MODEL: "other-embedder", AGENT_WHISKER_EMBED_LOCAL: "" };
    const replaced = await installJson(hostOf(machine, second), ["--apply", "wrapper"]);
    assert.equal(replaced.byId.wrapper?.status, "applied", `${shape}: ${replaced.byId.wrapper?.detail}`);
    assert.deepEqual(embedValues(), second, `${shape}: set values replace the kept ones, an empty one included`);
  }
});

test("install refuses an embedding URL with a user name, a password or a credential in its query, and names an address that needs none", async (t) => {
  const refusal = (what: string) =>
    new RegExp(
      `AGENT_WHISKER_EMBED_URL carries ${what}.*refused: set AGENT_WHISKER_EMBED_URL to the address without .*the semantic stage sends no key, so use an address that needs none$`,
    );
  const cases: [string, RegExp][] = [
    [`https://someone:${SECRET}@embed.test/v1/embeddings`, refusal("a user name or password")],
    [`https://${SECRET}@embed.test/v1/embeddings`, refusal("a user name or password")],
    ...CREDENTIAL_NAMES.flatMap((name): [string, RegExp][] => [
      [
        `https://embed.test/v1/embeddings?${name}=${SECRET}`,
        refusal(`a credential in its query \\(the parameter ${name}\\)`),
      ],
      [
        `https://embed.test/v1/embeddings?model=x&${name.toUpperCase()}=${SECRET}`,
        refusal("a credential in its query"),
      ],
    ]),
  ];
  for (const [url, detail] of cases) {
    const machine = fakeMachine(t);
    const host = machine.host({ env: { ...EMBED, AGENT_WHISKER_EMBED_URL: url } });
    const refused = await installJson(host, ["--apply", "wrapper"], { keyStore: memoryKeyStore() });
    const step = refused.byId.wrapper;
    assert.equal(step?.status, "failed", `${url.replace(SECRET, "…")}: ${step?.detail}`);
    assert.match(step?.detail ?? "", detail);
    assert.equal(refused.result.stdout.includes(SECRET), false, "the credential is shown");
    assert.equal(existsSync(launcherOf(machine.homeDir)), false, "a launcher was written");
  }
  // A rerank URL's refusal keeps its own words: it names the key the key store keeps.
  const machine = fakeMachine(t);
  const rerank = machine.host({ env: { AGENT_WHISKER_RERANK_URL: `https://rerank.test/v1?token=${SECRET}` } });
  const refused = await installJson(rerank, ["--apply", "wrapper"], { keyStore: memoryKeyStore() });
  assert.match(
    refused.byId.wrapper?.detail ?? "",
    /give the key in AGENT_WHISKER_RERANK_KEY, which install keeps in the key store/,
  );
  assert.doesNotMatch(refused.byId.wrapper?.detail ?? "", /semantic stage/);
});

test("an embedding URL without a credential passes, and one a launcher already carries with a credential is kept and warned of", {
  skip: MADE_UP_MACOS,
}, async (t) => {
  for (const query of ["", "?api-version=2", "?model=x&api-version=2"]) {
    const machine = fakeMachine(t);
    const url = `https://embed.test/v1/embeddings${query}`;
    const host = machine.host({ env: { ...EMBED, AGENT_WHISKER_EMBED_URL: url, AGENT_WHISKER_EMBED_LOCAL: "" } });
    const applied = await installJson(host, ["--apply", "wrapper"], { keyStore: memoryKeyStore() });
    assert.equal(applied.byId.wrapper?.status, "applied", `${query}: ${applied.byId.wrapper?.detail}`);
    assert.ok(readFileSync(launcherOf(machine.homeDir), "utf8").includes(url));
  }

  // A launcher exactly as install writes it, written for a harmless query, then the carried query changed in place.
  const machine = fakeMachine(t);
  const path = launcherOf(machine.homeDir);
  const store = memoryKeyStore();
  const first = machine.host({ env: { ...EMBED, AGENT_WHISKER_EMBED_URL: "https://embed.test/v1?api-version=2" } });
  assert.equal((await installJson(first, ["--apply", "wrapper"], { keyStore: store })).byId.wrapper?.status, "applied");
  const harmless = readFileSync(path, "utf8");
  const own = harmless.replace("api-version=2", `token=${SECRET}`);
  assert.notEqual(own, harmless);
  writeFileSync(path, own, { mode: 0o755 });

  for (const args of [[], ["--apply", "wrapper"]]) {
    const result = await installJson(machine.host(), args, { keyStore: store });
    assert.notEqual(result.byId.wrapper?.status, "failed", result.byId.wrapper?.detail ?? "");
    assert.equal(result.result.stdout.includes(SECRET), false);
  }
  assert.equal(readFileSync(path, "utf8"), own, "the launcher is kept as it is");

  const doctor = await machineCli(machine.host(), ["doctor", "--json"], { keyStore: store });
  const checks = JSON.parse(doctor.stdout).checks as { id: string; status: string; detail: string }[];
  const wrapper = checks.find((check) => check.id === "wrapper");
  assert.equal(wrapper?.status, "warn", wrapper?.detail ?? "no wrapper row");
  assert.match(
    wrapper?.detail ?? "",
    /carries an embedding URL with a credential in its query \(the parameter token\), which every local user can read; set AGENT_WHISKER_EMBED_URL to the address without that parameter; the semantic stage sends no key, so use an address that needs none, when you run agent-whisker install --apply wrapper/,
  );
  assert.equal(doctor.stdout.includes(SECRET), false, "--json shows the value");
  const text = await machineCli(machine.host(), ["doctor"], { keyStore: store });
  assert.equal(text.stdout.includes(SECRET) || text.stderr.includes(SECRET), false, "text shows the value");
});

/** A query template of the characters a shell or a replace would trip over, one of them shaped like a parameter expansion. */
const ODD_QUERY = ['it\'s a $& {text} \\ "query" 中文 ', "$", "{HOME} `x`"].join("");

/** EmbeddingGemma-2's two templates, as its model card gives them. */
const GEMMA = {
  AGENT_WHISKER_EMBED_QUERY_TEMPLATE: "task: search result | query: {text}",
  AGENT_WHISKER_EMBED_PASSAGE_TEMPLATE: "title: {title} | text: {text}",
};

test("the launcher writes and reads back the two templates, whatever they hold, in both launcher shapes", async (t) => {
  const odd = {
    AGENT_WHISKER_EMBED_QUERY_TEMPLATE: ODD_QUERY,
    AGENT_WHISKER_EMBED_PASSAGE_TEMPLATE: "{{title}} | {text} | $1 }{",
  };
  const shapes = [
    ["POSIX", (machine: FakeMachine, env: Record<string, string>) => machine.host({ env }), "agent-whisker"],
    [
      "Windows",
      (machine: FakeMachine, env: Record<string, string>) => windowsHost(machine, { env }),
      "agent-whisker.mjs",
    ],
  ] as const;
  for (const [shape, hostOf, file] of shapes) {
    if (shape === "POSIX" && MADE_UP_MACOS) continue;
    for (const templates of [GEMMA, odd]) {
      const machine = fakeMachine(t);
      const launcher = join(machine.homeDir, ".local", "bin", file);
      const wanted = { ...EMBED, ...templates };
      const applied = await installJson(hostOf(machine, wanted), ["--apply", "wrapper"]);
      assert.equal(applied.byId.wrapper?.status, "applied", `${shape}: ${applied.byId.wrapper?.detail}`);
      const embedValues = () =>
        Object.fromEntries(
          Object.entries(readWrapper(launcher)?.values ?? {}).filter(([name]) =>
            name.startsWith("AGENT_WHISKER_EMBED"),
          ),
        );
      assert.deepEqual(embedValues(), wanted, `${shape}: the values read back are the ones written`);
      const kept = await installJson(hostOf(machine, {}), []);
      assert.equal(kept.byId.wrapper?.status, "ok", `${shape}: ${kept.byId.wrapper?.detail}`);
      assert.match(
        kept.byId.wrapper?.detail ?? "",
        /keeps AGENT_WHISKER_EMBED_URL, AGENT_WHISKER_EMBED_MODEL, AGENT_WHISKER_EMBED_LOCAL, AGENT_WHISKER_EMBED_QUERY_TEMPLATE and AGENT_WHISKER_EMBED_PASSAGE_TEMPLATE from the launcher/,
        shape,
      );
      const replaced = await installJson(
        hostOf(machine, { ...wanted, AGENT_WHISKER_EMBED_PASSAGE_TEMPLATE: "passage: {text}" }),
        ["--apply", "wrapper"],
      );
      assert.equal(replaced.byId.wrapper?.status, "applied", `${shape}: ${replaced.byId.wrapper?.detail}`);
      assert.equal(readWrapper(launcher)?.values.AGENT_WHISKER_EMBED_PASSAGE_TEMPLATE, "passage: {text}", shape);
      assert.equal(
        readWrapper(launcher)?.values.AGENT_WHISKER_EMBED_QUERY_TEMPLATE,
        templates.AGENT_WHISKER_EMBED_QUERY_TEMPLATE,
        `${shape}: the other template stays`,
      );
    }
  }
});

test("a POSIX launcher hands a process the two templates exactly, and the runtime environment wins", {
  skip: MADE_UP_MACOS,
}, (t) => {
  const odd = ODD_QUERY;
  const wrapper = wrapperContent(
    fakeHost({ homeDir: "/unused", env: { ...EMBED, ...GEMMA, AGENT_WHISKER_EMBED_QUERY_TEMPLATE: odd } }),
    "/unused/.agent-whisker",
  );
  const assignments = wrapper.split('exec "')[0] ?? "";
  const print = (env: Record<string, string>) =>
    spawnSync(
      "/bin/sh",
      [
        "-c",
        `${assignments}\nprintf '%s\\n%s' "$AGENT_WHISKER_EMBED_QUERY_TEMPLATE" "$AGENT_WHISKER_EMBED_PASSAGE_TEMPLATE"`,
      ],
      { env, timeout: 5000, encoding: "utf8" },
    ).stdout;
  assert.equal(print({}), `${odd}\n${GEMMA.AGENT_WHISKER_EMBED_PASSAGE_TEMPLATE}`);
  assert.equal(print({ AGENT_WHISKER_EMBED_PASSAGE_TEMPLATE: "runtime: {text}" }), `${odd}\nruntime: {text}`);
  void t;
});

test("the wrapper step warns of an embedding URL that is plain http to another machine, and not of loopback or https", {
  skip: MADE_UP_MACOS,
}, async (t) => {
  const warning =
    "the embedding address http://192.168.1.20:8080 is plain http to another machine, so queries and document text travel unencrypted; an https or loopback address avoids that";
  const machine = fakeMachine(t);
  const lan = {
    ...EMBED,
    AGENT_WHISKER_EMBED_LOCAL: "",
    AGENT_WHISKER_EMBED_URL: "http://192.168.1.20:8080/v1/embeddings",
  };
  const pending = await installJson(machine.host({ env: lan }), [], { keyStore: memoryKeyStore() });
  assert.ok(pending.byId.wrapper?.detail.includes(warning), pending.byId.wrapper?.detail ?? "");
  const applied = await installJson(machine.host({ env: lan }), ["--apply", "wrapper"], { keyStore: memoryKeyStore() });
  assert.equal(applied.byId.wrapper?.status, "applied", applied.byId.wrapper?.detail ?? "");
  // A later install that does not set it sees the URL the launcher carries, and says so too.
  const later = await installJson(machine.host({ env: {} }), [], { keyStore: memoryKeyStore() });
  assert.equal(later.byId.wrapper?.status, "ok", later.byId.wrapper?.detail ?? "");
  assert.ok(later.byId.wrapper?.detail.includes(warning), later.byId.wrapper?.detail ?? "");
  for (const url of [
    "http://127.0.0.1:18400/v1/embeddings",
    "http://localhost:18400/v1",
    "https://embed.test/v1/embeddings",
  ]) {
    const fine = fakeMachine(t);
    const result = await installJson(
      fine.host({ env: { ...EMBED, AGENT_WHISKER_EMBED_LOCAL: "", AGENT_WHISKER_EMBED_URL: url } }),
      [],
      {
        keyStore: memoryKeyStore(),
      },
    );
    assert.doesNotMatch(result.byId.wrapper?.detail ?? "", /plain http/, url);
  }
});
