import fs from "node:fs";
import { win32 } from "node:path";

/**
 * How to start a program on Windows, a copy of core's findProgram and windowsInvocation (packages/core/src/host.ts),
 * which this file cannot import; tests/fixtures/windows-commands.json is run against every copy, so none drifts. The
 * name is looked up in PATH and PATHEXT as cmd.exe does. A `.cmd` or `.bat` runs as `cmd.exe /d /v:off /s /c ""<program>"
 * "<arg>" ..."`, built verbatim; a program or argument holding `"`, `%` or a control character is refused, the reason
 * naming its position and never its value. Null: not found. No shell, and a refusal is never retried another way.
 */
export function windowsLaunch(command, args, env, listDir = readDir) {
  const get = (name) => env[Object.keys(env).find((key) => key.toUpperCase() === name) ?? name];
  let program = command;
  if (!/[\\/:]/.test(command)) {
    const exts = (get("PATHEXT") || ".COM;.EXE;.BAT;.CMD").toLowerCase().split(";").filter(Boolean);
    const lower = command.toLowerCase();
    const wanted = [...(exts.some((ext) => lower.endsWith(ext)) ? [lower] : []), ...exts.map((ext) => lower + ext)];
    program = null;
    for (const dir of (get("PATH") ?? "").split(";")) {
      const folder = dir.replace(/^"(.*)"$/, "$1");
      const names = folder === "" ? null : listDir(folder);
      const hit = names && wanted.map((name) => names.find((entry) => entry.toLowerCase() === name)).find(Boolean);
      if (hit) {
        program = win32.join(folder, hit);
        break;
      }
    }
    if (program === null) return null;
  }
  if (!/\.(cmd|bat)$/i.test(program)) return { file: program, args: [...args], verbatim: false };
  const unsafe = (part) => [...part].some((ch) => ch === '"' || ch === "%" || ch < " " || ch === "\u007f");
  const position = [program, ...args].findIndex(unsafe);
  if (position >= 0) {
    const where = position === 0 ? "the program path" : `argument ${position}`;
    return {
      refused: `${where} holds a quote, a percent sign or a control character, which cmd.exe would expand or misread`,
    };
  }
  const quoted = [program, ...args].map((part) => `"${part.replace(/(\\+)$/, "$1$1")}"`).join(" ");
  return { file: "cmd.exe", args: ["/d", "/v:off", "/s", "/c", `"${quoted}"`], verbatim: true };
}

const readDir = (dir) => {
  try {
    return fs.readdirSync(dir);
  } catch {
    return null;
  }
};

// Git Bash as pi finds it: %ProgramFiles%\Git\bin\bash.exe, then the root's bin\bash.exe beside the git.exe the lookup
// finds (Git for Windows keeps git.exe in cmd\, and in mingw64\bin\, which Git Bash puts first), then bash.exe on the
// PATH. Never Windows' own bash.exe: the one under the Windows folder and the alias in a WindowsApps folder start WSL,
// where a path of this machine means nothing; such a PATH folder is passed over, so a Git Bash after it is found.
// Variable names are read in any case. Null: none.
export function gitBash(env = process.env, exists = fs.existsSync, list = readDir) {
  const get = (name) => env[Object.keys(env).find((key) => key.toUpperCase() === name) ?? name];
  const folder = (dir) => `${win32.normalize(dir).replace(/\\+$/, "")}\\`.toLowerCase();
  const windows = folder(get("SYSTEMROOT") || "C:\\Windows");
  const elsewhere = (dir) =>
    folder(dir).startsWith(windows) || folder(dir).includes("\\windowsapps\\") ? null : list(dir);
  const git = windowsLaunch("git", [], env, list);
  const beside = git?.file ? win32.dirname(git.file) : null;
  const found = [
    win32.join(get("PROGRAMFILES") || "C:\\Program Files", "Git", "bin", "bash.exe"),
    beside && win32.join(beside, "..", "bin", "bash.exe"),
    beside && win32.join(beside, "..", "..", "bin", "bash.exe"),
    windowsLaunch("bash.exe", [], env, elsewhere)?.file,
  ];
  return found.find((candidate) => candidate && exists(candidate)) ?? null;
}
