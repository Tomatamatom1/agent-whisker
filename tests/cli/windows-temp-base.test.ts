// Where install and doctor make their temporary folders. On Windows: TEMP, then TMP (names read in any case), then an
// absolute TMPDIR; /tmp is not a Windows fallback, so with none the steps that need a folder say so with a sentence
// naming the variables. On POSIX: an absolute TMPDIR, else /tmp. The folder is seen as the working directory of the
// commands the steps run (the folder's name starts `agent-whisker-client-`), on the made-up machines; the made-up
// Windows host takes real POSIX paths, which are what its variables hold here.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import type { FakeHost } from "../helpers/fake-host.ts";
import { fakeMachine, guardRealEnvironment, installJson, MADE_UP_MACOS, windowsHost } from "./fake-machine.ts";

const PREFIX = "agent-whisker-client-";

/** The folders (parents of the made-up temporary folders) the commands of a dry-run install were run in. */
async function bases(
  host: FakeHost,
): Promise<{ bases: Set<string>; steps: { id: string; status: string; detail: string }[] }> {
  const result = await installJson(host, ["--dry-run"]);
  const found = new Set<string>();
  for (const call of host.calls) {
    const cwd = call.cwd;
    if (cwd?.split(/[\\/]/).at(-1)?.startsWith(PREFIX)) found.add(dirname(cwd));
  }
  return { bases: found, steps: result.steps };
}

/**
 * A made-up Windows machine whose environment holds only the variables `vars` returns (it is given a function making
 * folders under the machine); TMPDIR is taken away unless `vars` sets it.
 */
function windows(t: TestContext, vars: (made: (name: string) => string, tmp: string) => Record<string, string>) {
  guardRealEnvironment(t);
  const machine = fakeMachine(t);
  const made = (name: string) => {
    const dir = join(machine.root, name);
    mkdirSync(dir, { recursive: true });
    return dir;
  };
  const env = { TMPDIR: "", ...vars(made, machine.tmp) };
  return windowsHost(machine, { env });
}

test("on Windows the temporary folder is under TEMP when it is set", async (t) => {
  let temp = "";
  const host = windows(t, (made, tmp) => {
    temp = made("temp-dir");
    return { TEMP: temp, TMP: made("tmp-dir"), TMPDIR: tmp };
  });
  assert.deepEqual([...(await bases(host)).bases], [temp], "TEMP wins over TMP and TMPDIR");
});

test("on Windows the temporary folder is under TMP when only TMP is set", async (t) => {
  let tmp = "";
  const host = windows(t, (made, dir) => {
    tmp = made("tmp-dir");
    return { TMP: tmp, TMPDIR: dir };
  });
  assert.deepEqual([...(await bases(host)).bases], [tmp], "TMP wins over TMPDIR");
});

test("on Windows the names are read in any case", async (t) => {
  for (const name of ["temp", "Temp", "tmp", "Tmp"]) {
    let dir = "";
    const host = windows(t, (made) => {
      dir = made(`${name}-dir`);
      return { [name]: dir };
    });
    assert.deepEqual([...(await bases(host)).bases], [dir], name);
  }
});

test("on Windows an absolute TMPDIR is the last resort", async (t) => {
  let tmpdir = "";
  const host = windows(t, (_made, tmp) => {
    tmpdir = tmp;
    return { TMPDIR: tmp };
  });
  assert.deepEqual([...(await bases(host)).bases], [tmpdir]);
});

test("on Windows with no variable the steps say which variables name no folder, and nothing is made under \\tmp", async (t) => {
  const listed = () =>
    existsSync("/tmp")
      ? readdirSync("/tmp")
          .filter((name) => name.startsWith(PREFIX))
          .sort()
      : [];
  const before = listed();
  for (const vars of [{}, { TMPDIR: "relative-dir" }]) {
    const host = windows(t, () => vars);
    const { bases: used, steps } = await bases(host);
    assert.deepEqual([...used], [], JSON.stringify(vars));
    // A dry run fails no step: the steps that need a folder say in their detail why they cannot look.
    const named = steps.filter((step) => /TEMP, TMP and TMPDIR name no absolute folder/.test(step.detail));
    assert.ok(named.length > 0, JSON.stringify(steps.map((step) => [step.id, step.status, step.detail])));
    for (const call of host.calls)
      assert.equal(/^([a-z]:)?[\\/]tmp([\\/]|$)/i.test(call.cwd ?? ""), false, String(call.cwd));
  }
  assert.deepEqual(listed(), before, "no folder appeared under /tmp");
});

test("on POSIX an absolute TMPDIR is used, and /tmp otherwise, as before", { skip: MADE_UP_MACOS }, async (t) => {
  const machine = fakeMachine(t);
  const used = await bases(machine.host());
  assert.deepEqual([...used.bases], [machine.tmp]);

  for (const value of [undefined, "", "relative-dir"]) {
    const host = machine.host({ env: { TMPDIR: value } as Record<string, string> });
    assert.deepEqual([...(await bases(host)).bases], ["/tmp"], String(value));
  }
});
