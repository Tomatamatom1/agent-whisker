// The copies of core's Windows launch rule held to the shared table. The pi extension, the dsh plugin and taskstate
// cannot import core, so each carries a copy of findProgram and windowsInvocation (packages/core/src/host.ts); every copy
// is run here against tests/fixtures/windows-commands.json and against core itself on a made-up PATH, PATHEXT and
// directory listing, so a copy that drifts fails. Nothing starts a process: the rule is a function of those values.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type TestContext, test } from "node:test";
// @ts-expect-error Standalone JavaScript plugin; the shared cases exercise its contract below.
import { gitBash, windowsLaunch as taskstateCopy } from "../packages/claude-plugin/bin/windows-launch.mjs";
import { windowsInvocation } from "../packages/core/src/host.ts";
// @ts-expect-error DSH loads this entry as plain JavaScript, without declarations.
import { createPlugin, windowsLaunch as dshCopy } from "../packages/dsh-plugin/index.js";
import { createExtension, windowsLaunch as piCopy } from "../packages/pi-extension/src/extension.ts";

type Env = Record<string, string | undefined>;
type ListDir = (dir: string) => readonly string[] | null;
type Plan = { file: string; args: string[]; verbatim: boolean } | { refused: string } | null;
type Copy = (command: string, args: readonly string[], env: Env, listDir: ListDir) => Plan;
type Case = { name: string; program: string; args: string[]; line?: string; refusedArgument?: number };

const CASES: Case[] = JSON.parse(fs.readFileSync(new URL("fixtures/windows-commands.json", import.meta.url), "utf8"));
const FOLDERS: Record<string, string[]> = {
  "C:\\npm": ["Pi.CMD", "pi", "pi.ps1", "tool.exe", "tool.cmd", "run.bat", "notes.txt"],
  "C:\\sys": ["git.exe", "Tool.COM"],
};
const listDir: ListDir = (dir) => FOLDERS[dir] ?? null;

const copies: Record<string, Copy> = {
  "the pi extension": piCopy,
  "the dsh plugin": dshCopy,
  taskstate: taskstateCopy,
};

for (const [unit, copy] of Object.entries(copies)) {
  test(`${unit} starts a program on Windows as core does: every case of the shared table, and the lookup`, () => {
    for (const item of CASES) {
      const plan = copy(item.program, item.args, { PATH: "C:\\npm" }, listDir);
      if (item.refusedArgument === undefined) {
        assert.deepEqual(
          plan,
          { file: "cmd.exe", args: ["/d", "/v:off", "/s", "/c", `"${item.line}"`], verbatim: true },
          item.name,
        );
      } else {
        assert.ok(plan !== null && "refused" in plan, item.name);
        assert.match(
          plan.refused,
          item.refusedArgument === 0 ? /program path/ : new RegExp(`argument ${item.refusedArgument}\\b`),
        );
        const value = item.refusedArgument === 0 ? item.program : item.args[item.refusedArgument - 1];
        assert.ok(!plan.refused.includes(value ?? ""), `${item.name}: the reason never carries the value`);
      }
    }
    // By name, the copy answers exactly what core answers (the file found, the arguments, a refusal, nothing found).
    const searches: Env[] = [
      { Path: 'C:\\gone;;"C:\\npm";C:\\sys', PathExt: ".EXE;.CMD" },
      { PATH: "C:\\npm" },
      { PATH: "C:\\sys" },
      {},
    ];
    for (const env of searches) {
      for (const name of ["pi", "PI", "tool", "tool.cmd", "git", "run", "notes.txt", "missing", "C:\\x\\pi.cmd"]) {
        for (const args of [["a b"], ["%x"], ['a"b'], []]) {
          assert.deepEqual(
            copy(name, args, env, listDir),
            windowsInvocation(name, args, { platform: "win32", env, listDir }),
            `${name} ${JSON.stringify(args)} in ${JSON.stringify(env)}`,
          );
        }
      }
    }
  });
}

test("taskstate finds Git Bash as pi does: Program Files, then beside git.exe, then bash.exe on the PATH", () => {
  const folders: Record<string, string[]> = { "D:\\tools\\Git\\cmd": ["git.exe"], "E:\\bin": ["bash.exe"] };
  const list: ListDir = (dir) => folders[dir] ?? null;
  const env = { PATH: "D:\\tools\\Git\\cmd;E:\\bin", ProgramFiles: "C:\\Program Files" };
  const all = new Set(["C:\\Program Files\\Git\\bin\\bash.exe", "D:\\tools\\Git\\bin\\bash.exe", "E:\\bin\\bash.exe"]);
  const has =
    (...files: string[]) =>
    (file: string) =>
      files.some((name) => name === file) && all.has(file);
  assert.equal(gitBash(env, has(...all), list), "C:\\Program Files\\Git\\bin\\bash.exe");
  assert.equal(
    gitBash(env, has("D:\\tools\\Git\\bin\\bash.exe", "E:\\bin\\bash.exe"), list),
    "D:\\tools\\Git\\bin\\bash.exe",
  );
  assert.equal(gitBash(env, has("E:\\bin\\bash.exe"), list), "E:\\bin\\bash.exe");
  assert.equal(gitBash(env, has(), list), null, "no Git Bash: nothing, and no other shell is tried");
});

test("taskstate never takes Windows' own bash.exe for Git Bash: System32's and the WindowsApps alias start WSL", () => {
  const apps = "C:\\Users\\me\\AppData\\Local\\Microsoft\\WindowsApps";
  const folders: Record<string, string[]> = {
    "d:\\winnt\\system32": ["bash.exe"],
    [apps.toLowerCase()]: ["bash.exe"],
    "e:\\bin": ["bash.exe"],
    "f:\\git\\mingw64\\bin": ["git.exe"],
  };
  // The file system does not tell a name's case apart, and neither does this one.
  const list: ListDir = (dir) => folders[dir.replace(/[\\/]+$/, "").toLowerCase()] ?? null;
  const outsideProgramFiles = (file: string) => !file.startsWith("C:\\Program Files\\");
  const root = { ProgramFiles: "C:\\Program Files", SystemRoot: "D:\\WinNT" };
  // A machine with WSL and no Git for Windows has no Git Bash, however the folder is written in the PATH and whatever
  // the case of the variable that names the Windows folder.
  for (const first of ["D:\\WinNT\\System32", "d:\\winnt\\system32\\", "D:/WinNT/System32", apps]) {
    assert.equal(gitBash({ ...root, PATH: first }, outsideProgramFiles, list), null, first);
    const capitals = { PROGRAMFILES: "C:\\Program Files", SYSTEMROOT: "D:\\WinNT", PATH: first };
    assert.equal(gitBash(capitals, outsideProgramFiles, list), null, `${first}, names in capitals`);
  }
  // Windows' folders are passed over, so a bash.exe after them on the PATH is still found; one in a folder whose name
  // only starts like the Windows folder's is not Windows' own.
  const after = { ...root, PATH: `D:\\WinNT\\System32;${apps};E:\\bin` };
  assert.equal(gitBash(after, outsideProgramFiles, list), "E:\\bin\\bash.exe");
  folders["d:\\winnt-tools"] = ["bash.exe"];
  assert.equal(
    gitBash({ ...root, PATH: "D:\\WinNT-tools;E:\\bin" }, outsideProgramFiles, list),
    "D:\\WinNT-tools\\bash.exe",
  );
  // Without the variable the Windows folder is C:\Windows.
  folders["c:\\windows\\system32"] = ["bash.exe"];
  assert.equal(gitBash({ PATH: "C:\\WINDOWS\\system32" }, outsideProgramFiles, list), null);
  // Inside Git Bash the PATH finds git.exe in mingw64\bin: the root's bin is two folders up.
  const inside = { ...root, PATH: "F:\\Git\\mingw64\\bin;D:\\WinNT\\System32" };
  assert.equal(
    gitBash(inside, (file: string) => file === "F:\\Git\\bin\\bash.exe", list),
    "F:\\Git\\bin\\bash.exe",
  );
  // Program Files' still comes first.
  assert.equal(
    gitBash(after, () => true, list),
    "C:\\Program Files\\Git\\bin\\bash.exe",
  );
});

// What a made-up machine cannot show: a real .cmd launcher found by its bare name and started by each copy's own spawn.
const WINDOWS_ONLY = { skip: process.platform !== "win32" && "Windows only" };

/** A temporary folder with an `agent-whisker.cmd` that appends its arguments to log.txt; returns the folder and a reader. */
function launcherDir(t: TestContext): { dir: string; env: NodeJS.ProcessEnv; log: () => string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "windows-launch-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "agent-whisker.cmd"), '@echo %* >> "%~dp0log.txt"\r\n');
  const log = () =>
    fs.existsSync(path.join(dir, "log.txt")) ? fs.readFileSync(path.join(dir, "log.txt"), "utf8") : "";
  return { dir, env: { ...process.env, PATH: `${dir};${process.env.PATH ?? ""}` }, log };
}
async function until(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!check()) {
    assert.ok(Date.now() < deadline, "the launcher was not started in time");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

test("on Windows, the pi extension's nudge starts a .cmd launcher by its bare name", WINDOWS_ONLY, async (t) => {
  const { env, log } = launcherDir(t);
  const handlers = new Map<string, () => Promise<void>>();
  const pi = {
    registerCommand: () => {},
    registerTool: () => {},
    sendMessage: () => {},
    on: (event: string, handler: () => Promise<void>) => handlers.set(event, handler),
  };
  const limits = { check: 5000, command: 5000, hook: 5000, wait: 5000, stop: 1000 };
  createExtension({ launcher: "agent-whisker", taskstate: "taskstate", env, limits })(pi as never);
  await handlers.get("agent_settled")?.();
  await until(() => log().includes("nudge"));
});

test("on Windows, the dsh plugin's nudge starts a .cmd launcher by its bare name", WINDOWS_ONLY, async (t) => {
  const { env, log } = launcherDir(t);
  const listeners = new Map<string, (payload: object) => void>();
  const ctx = {
    on: (event: string, l: (payload: object) => void) => listeners.set(event, l),
    inject: () => {},
    get: () => {},
  };
  createPlugin({ launcher: "agent-whisker", taskstate: "taskstate", env, limits: { hook: 5000 } })(ctx);
  listeners.get("agent/status")?.({ agent: { session: { header: { id: "session-1" } } }, status: "idle" });
  await until(() => log().includes("nudge"));
});
