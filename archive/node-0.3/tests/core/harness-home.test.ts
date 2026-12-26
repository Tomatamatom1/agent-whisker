// Contract tests for harnessHome: the directory an agent program's own variable names, read as that program reads
// it, and sessionRoots built on it. Every directory here is made up; nothing on disk is touched.
import assert from "node:assert/strict";
import { posix, win32 } from "node:path";
import { test } from "node:test";
import { harnessHome, sessionRoots } from "../../packages/core/src/index.ts";

type Platform = "darwin" | "win32";
type Cell = { program: string; value: string | undefined; path?: string; known: boolean; label: string };

const HOMES: Record<Platform, string> = { darwin: "/Users/made", win32: "C:\\Users\\made" };
const VARIABLES: Record<string, string | null> = {
  codex: "CODEX_HOME",
  pi: "PI_CODING_AGENT_DIR",
  dsh: "DSH_HOME",
  claude: "CLAUDE_CONFIG_DIR",
  antigravity: null,
};
/** The leaf of each program's session directory below its home (the session rows'). */
const LEAVES: Record<string, string> = {
  claude: "projects",
  codex: "sessions",
  pi: "sessions",
  dsh: "sessions",
  antigravity: "",
};
const DEFAULTS: Record<string, string[]> = {
  codex: [".codex"],
  pi: [".pi", "agent"],
  dsh: [".dsh"],
  claude: [".claude"],
  antigravity: [".gemini"],
};

/** The cells the contract's table determines, per platform. A cell without `path` has only `known` asserted. */
function cells(platform: Platform): Cell[] {
  const mod = platform === "win32" ? win32 : posix;
  const home = HOMES[platform];
  const under = (...parts: string[]) => mod.join(home, ...parts);
  const abs = platform === "win32" ? "D:\\abs\\dir" : "/abs/dir";
  const out: Cell[] = [];
  for (const program of ["codex", "pi", "dsh", "claude"]) {
    out.push(
      { program, value: undefined, path: under(...(DEFAULTS[program] ?? [])), known: true, label: "unset" },
      { program, value: "", path: under(...(DEFAULTS[program] ?? [])), known: true, label: "empty" },
      { program, value: abs, path: abs, known: true, label: "absolute" },
      { program, value: "rel/x", path: mod.resolve(home, "rel/x"), known: false, label: "relative" },
    );
  }
  out.push({ program: "dsh", value: "   ", path: under(".dsh"), known: true, label: "blank" });
  // `~` and `~/x`: Codex does not expand them (a relative value, collected as before); the others do.
  out.push(
    { program: "codex", value: "~", path: home, known: false, label: "~" },
    { program: "codex", value: "~/x", path: under("x"), known: false, label: "~/x" },
    { program: "codex", value: "~\\x", path: mod.resolve(home, "~\\x"), known: false, label: "~\\x" },
  );
  for (const program of ["pi", "dsh", "claude"]) {
    out.push(
      { program, value: "~", path: home, known: true, label: "~" },
      { program, value: "~/x", path: under("x"), known: true, label: "~/x" },
    );
  }
  // `~\x`: dsh on every system; pi on Windows. (Claude's, and pi's on POSIX, are not given by the contract.)
  out.push({ program: "dsh", value: "~\\x", path: under("x"), known: true, label: "~\\x" });
  if (platform === "win32") out.push({ program: "pi", value: "~\\x", path: under("x"), known: true, label: "~\\x" });
  // A file:// URL: pi reads it on every system; Codex and dsh do not read it as one.
  const url = platform === "win32" ? "file:///D:/pi" : "file:///abs/pi";
  out.push(
    { program: "pi", value: url, path: platform === "win32" ? "D:\\pi" : "/abs/pi", known: true, label: "file URL" },
    { program: "codex", value: url, known: false, label: "file URL" },
    { program: "dsh", value: url, known: false, label: "file URL" },
  );
  if (platform === "darwin") {
    // A rooted POSIX path is absolute for every program; the Windows drive forms do not apply.
    for (const value of ["/c/x", "/mnt/c/x", "/cygdrive/c/x"]) {
      for (const program of ["codex", "pi", "dsh"])
        out.push({ program, value, path: value, known: true, label: value });
    }
  } else {
    for (const [value, drive] of [
      ["/c/x", "C:\\x"],
      ["/mnt/c/x", "C:\\x"],
      ["/cygdrive/c/x", "C:\\x"],
    ] as const) {
      out.push({ program: "pi", value, path: drive, known: true, label: value });
    }
    // Codex and dsh do not read the drive forms, and a value rooted without a drive is absolute to all three: each is
    // kept as given, not put on the home directory's drive. pi does not read a drive form that holds a backslash.
    for (const value of ["/c/x", "/mnt/c/x", "/cygdrive/c/x", "\\rooted"]) {
      for (const program of ["codex", "dsh"]) out.push({ program, value, path: value, known: true, label: value });
    }
    out.push(
      { program: "pi", value: "\\rooted", path: "\\rooted", known: true, label: "\\rooted" },
      { program: "pi", value: "/c/x\\y", path: "/c/x\\y", known: true, label: "a drive form with a backslash" },
    );
  }
  // An absolute value with `..` is kept as given: after a symbolic link the file system, not the text, says which
  // directory it names.
  const dotted = platform === "win32" ? "D:\\abs\\link\\..\\dir" : "/abs/link/../dir";
  for (const program of ["codex", "pi", "dsh", "claude"]) {
    out.push({ program, value: dotted, path: dotted, known: true, label: "absolute with .." });
  }
  return out;
}

/**
 * The roots sessionRoots gave before harnessHome existed, for values whose directory harnessHome keeps as given: they
 * are normalised and put on the home directory's drive, as collection always read them. pi's drive form with a
 * backslash is the one cell that changed on purpose (pi leaves it, so collection does too).
 */
const ROOTS_BEFORE: Record<Platform, [string, string, string, string][]> = {
  darwin: [
    ["codex", "CODEX_HOME", "/abs/link/../dir", "/abs/dir/sessions"],
    ["dsh", "DSH_HOME", "/abs/link/../dir", "/abs/dir/sessions"],
    ["pi", "PI_CODING_AGENT_DIR", "/abs/link/../dir", "/abs/dir/sessions"],
    ["pi", "PI_CODING_AGENT_SESSION_DIR", "/abs/link/../dir", "/abs/dir"],
    ["claude", "CLAUDE_CONFIG_DIR", "/abs/link/../dir", "/abs/dir/projects"],
    ["codex", "CODEX_HOME", "/abs//dir/", "/abs/dir/sessions"],
    ["pi", "PI_CODING_AGENT_SESSION_DIR", "/abs//dir/", "/abs/dir"],
  ],
  win32: [
    ["codex", "CODEX_HOME", "/c/x", "C:\\c\\x\\sessions"],
    ["dsh", "DSH_HOME", "/c/x", "C:\\c\\x\\sessions"],
    ["codex", "CODEX_HOME", "/mnt/c/x", "C:\\mnt\\c\\x\\sessions"],
    ["dsh", "DSH_HOME", "/cygdrive/c/x", "C:\\cygdrive\\c\\x\\sessions"],
    ["codex", "CODEX_HOME", "\\rooted", "C:\\rooted\\sessions"],
    ["dsh", "DSH_HOME", "\\rooted", "C:\\rooted\\sessions"],
    ["pi", "PI_CODING_AGENT_DIR", "\\rooted", "C:\\rooted\\sessions"],
    ["pi", "PI_CODING_AGENT_SESSION_DIR", "\\rooted", "C:\\rooted"],
    ["pi", "PI_CODING_AGENT_DIR", "/c/x", "C:\\x\\sessions"],
    ["codex", "CODEX_HOME", "D:\\abs\\link\\..\\dir", "D:\\abs\\dir\\sessions"],
    ["pi", "PI_CODING_AGENT_SESSION_DIR", "D:\\abs\\link\\..\\dir", "D:\\abs\\dir"],
    // Changed on purpose: before, collection read it as the drive form `C:\\x\\y`.
    ["pi", "PI_CODING_AGENT_DIR", "/c/x\\y", "C:\\c\\x\\y\\sessions"],
  ],
};

for (const platform of ["darwin", "win32"] as const) {
  const home = HOMES[platform];
  const mod = platform === "win32" ? win32 : posix;

  test(`harnessHome on ${platform}: each cell of the programs' table`, () => {
    for (const cell of cells(platform)) {
      const variable = VARIABLES[cell.program];
      const env: Record<string, string> = {};
      if (variable != null && cell.value !== undefined) env[variable] = cell.value;
      const got = harnessHome(cell.program as never, env, home, platform);
      const name = `${cell.program} ${platform} ${cell.label} (${JSON.stringify(cell.value)})`;
      assert.equal(got.known, cell.known, `${name}: known`);
      if (cell.path !== undefined) assert.equal(got.path, cell.path, `${name}: path`);
    }
  });

  test(`antigravity on ${platform} has no variable: ~/.gemini whatever the environment holds`, () => {
    const expected = mod.join(home, ".gemini");
    assert.deepEqual(harnessHome("antigravity" as never, {}, home, platform), { path: expected, known: true });
    assert.deepEqual(
      harnessHome("antigravity" as never, { GEMINI_HOME: "/elsewhere", HOME: "/other" }, home, platform),
      {
        path: expected,
        known: true,
      },
    );
  });

  test(`sessionRoots on ${platform} is harnessHome's directory and the row's leaf wherever it is known`, () => {
    for (const cell of cells(platform)) {
      const variable = VARIABLES[cell.program];
      const env: Record<string, string> = {};
      if (variable != null && cell.value !== undefined) env[variable] = cell.value;
      const home$ = harnessHome(cell.program as never, env, home, platform);
      if (!home$.known) continue;
      const roots = sessionRoots(env, home, platform) as Record<string, string>;
      const leaf = LEAVES[cell.program] ?? "";
      // The normalisation is sessionRoots' own: harnessHome keeps an absolute value as given.
      const directory = mod.resolve(home, home$.path);
      assert.equal(
        roots[cell.program],
        leaf === "" ? directory : mod.join(directory, leaf),
        `${cell.program} ${platform} ${cell.label}`,
      );
    }
  });

  test(`sessionRoots on ${platform} gives the roots it gave before for values harnessHome keeps as given`, () => {
    for (const [program, variable, value, root] of ROOTS_BEFORE[platform]) {
      const roots = sessionRoots({ [variable]: value }, home, platform) as Record<string, string>;
      assert.equal(roots[program], root, `${variable}=${JSON.stringify(value)}`);
    }
  });

  test(`sessionRoots on ${platform}: a program without a known home still collects under the home directory`, () => {
    const roots = sessionRoots({ CODEX_HOME: "rel/x", DSH_HOME: "rel/y" }, home, platform) as Record<string, string>;
    assert.equal(roots.codex, mod.join(mod.resolve(home, "rel/x"), "sessions"));
    assert.equal(roots.dsh, mod.join(mod.resolve(home, "rel/y"), "sessions"));
  });

  test(`pi's session directory variable wins on ${platform} and is read by pi's rules`, () => {
    const piCells = cells(platform).filter(
      (cell) => cell.program === "pi" && cell.value !== undefined && cell.value !== "" && cell.known,
    );
    assert.ok(piCells.length > 0);
    for (const cell of piCells) {
      const value = cell.value as string;
      const winning = sessionRoots(
        { PI_CODING_AGENT_SESSION_DIR: value, PI_CODING_AGENT_DIR: "/elsewhere" },
        home,
        platform,
      ) as Record<string, string>;
      // The session directory is the directory itself, with no leaf, normalised by sessionRoots.
      const directory = mod.resolve(home, harnessHome("pi", { PI_CODING_AGENT_DIR: value }, home, platform).path);
      assert.equal(winning.pi, directory, cell.label);
      assert.equal(winning.pi, mod.resolve(home, cell.path ?? ""), cell.label);
    }
    // An empty session variable is unset: the directory variable and the leaf apply.
    const fallback = sessionRoots(
      { PI_CODING_AGENT_SESSION_DIR: "", PI_CODING_AGENT_DIR: "/elsewhere" },
      home,
      platform,
    ) as Record<string, string>;
    assert.equal(
      fallback.pi,
      mod.join(
        mod.resolve(home, harnessHome("pi", { PI_CODING_AGENT_DIR: "/elsewhere" }, home, platform).path),
        "sessions",
      ),
    );
  });
}
