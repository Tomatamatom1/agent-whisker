// Generates the repository's SVG architecture diagrams (`docs/images/*.svg`) using a single-ink visual grammar and
// light/dark CSS custom-property palette (`--fig-ink`, `--fig-muted`, `--fig-line`, `@media (prefers-color-scheme: dark)`).
// With `--check`, verifies without writing that every SVG in `docs/images/` matches what this script produces.
//
// usage: node scripts/figures.ts [--check]
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const IMAGES_DIR = join(ROOT, "docs", "images");
const SELF_PATH = resolve(import.meta.filename);

const ROLES: readonly { role: string; light: string; dark: string }[] = [
  { role: "ink", light: "#171b22", dark: "#e4e8ee" },
  { role: "muted", light: "#5d6675", dark: "#9ba5b3" },
  { role: "line", light: "#8a93a0", dark: "#8a93a0" },
];

function styleBlock(): string {
  const fontSans =
    "'IBM Plex Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";
  const light = ROLES.flatMap(({ role, light: v }) => [
    `.fig-f-${role}{fill:var(--fig-${role},${v})}`,
    `.fig-s-${role}{stroke:var(--fig-${role},${v})}`,
  ]).join("");
  const dark = ROLES.flatMap(({ role, dark: v }) => [
    `.fig-f-${role}{fill:var(--fig-${role},${v})}`,
    `.fig-s-${role}{stroke:var(--fig-${role},${v})}`,
  ]).join("");
  const base = [
    `.fig{font-family:${fontSans};font-size:13px}`,
    ".fig-title{font-size:13.5px;font-weight:600}",
    ".fig-small{font-size:11.5px}",
    ".fig-box{fill-opacity:0.08;stroke-width:1.4}",
    ".fig-frame{fill:none;stroke-width:1.4;stroke-dasharray:5 4}",
    ".fig-flow{fill:none;stroke-width:1.4}",
    ".fig-dash{stroke-dasharray:5 4}",
  ].join("");
  return `<style>${base}${light}@media (prefers-color-scheme:dark){${dark}}</style>`;
}

function esc(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

function box(x: number, y: number, w: number, h: number, kind: "box" | "frame" = "box"): string {
  if (kind === "frame") {
    return `<rect x='${x}' y='${y}' width='${w}' height='${h}' rx='5.5' class='fig-frame fig-s-line'/>`;
  }
  return `<rect x='${x}' y='${y}' width='${w}' height='${h}' rx='4' class='fig-box fig-f-line fig-s-line'/>`;
}

function label(
  x: number,
  y: number,
  text: string,
  opts: {
    tone?: "ink" | "muted";
    size?: "body" | "title" | "small";
    anchor?: "start" | "middle" | "end";
  } = {},
): string {
  const tone = opts.tone ?? "muted";
  const sizeCls = opts.size === "title" ? "fig-title " : opts.size === "small" ? "fig-small " : "";
  const anchor = opts.anchor && opts.anchor !== "start" ? ` text-anchor='${opts.anchor}'` : "";
  return `<text x='${x}' y='${y}'${anchor} class='${sizeCls}fig-f-${tone}'>${esc(text)}</text>`;
}

/**
 * Orthogonal polyline ending in a crisp filled triangle arrowhead whose tip lands at the final point.
 */
function arrow(points: readonly (readonly [number, number])[], dashed = false): string {
  if (points.length < 2) throw new Error("arrow needs at least 2 points");
  const last = points[points.length - 1];
  const prev = points[points.length - 2];
  if (last === undefined || prev === undefined) throw new Error("arrow points missing");
  const [tx, ty] = last;
  const [px, py] = prev;
  const dx = tx - px;
  const dy = ty - py;
  const len = Math.hypot(dx, dy);
  if (len < 8) throw new Error(`arrow final segment too short: ${len}`);
  const ux = dx / len;
  const uy = dy / len;
  const headLen = 8;
  const halfW = 3.8;
  const bx = tx - ux * headLen;
  const by = ty - uy * headLen;
  const sx = tx - ux * (headLen - 1);
  const sy = ty - uy * (headLen - 1);
  const shaftPts = [...points.slice(0, -1), [sx, sy] as const]
    .map(([x, y], i) => `${i === 0 ? "M" : "L"}${x} ${y}`)
    .join(" ");
  const nx = -uy * halfW;
  const ny = ux * halfW;
  const head = `M${tx} ${ty} L${(bx + nx).toFixed(2)} ${(by + ny).toFixed(2)} L${(bx - nx).toFixed(2)} ${(by - ny).toFixed(2)} Z`;
  const dashCls = dashed ? " fig-dash" : "";
  return [
    `<path d='${shaftPts}' class='fig-flow${dashCls} fig-s-line'/>`,
    `<path d='${head}' class='fig-f-line'/>`,
  ].join("");
}

function wrapSvg(
  name: string,
  width: number,
  height: number,
  title: string,
  elements: readonly string[],
  hash: string,
): string {
  const stamp = `<!-- scripts/figures.ts:${name}, sha256 ${hash} -->`;
  return [
    `<svg xmlns='http://www.w3.org/2000/svg' width='${width}' height='${height}' viewBox='0 0 ${width} ${height}' class='fig fig-f-muted' role='img' aria-label='${esc(title)}'>`,
    stamp,
    styleBlock(),
    ...elements,
    "</svg>",
    "",
  ].join("\n");
}

function howItWorksElements(): string[] {
  const out: string[] = [];

  // Left: Coding agent (abstracting individual agent hosts)
  out.push(label(22, 30, "Coding agent", { size: "title" }));
  out.push(box(12, 40, 214, 196));
  out.push(label(26, 66, "stdio MCP client"));
  out.push(label(26, 88, "queries passages, pages, turns"));
  out.push(label(26, 118, "session transcripts on disk"));
  out.push(label(26, 148, "host plugin, hooks, skills"));
  out.push(label(26, 170, "review and recall subagents"));
  out.push(label(26, 200, "no direct store access"));

  // Middle top: agent-whisker runtime
  out.push(box(304, 40, 226, 182));
  out.push(label(318, 64, "agent-whisker", { size: "title" }));
  out.push(label(318, 88, "cli, mcp, background service"));
  out.push(label(318, 110, "7 + 1 read-only MCP tools"));
  out.push(label(318, 132, "pdftotext, qpdf, pandoc"));
  out.push(label(318, 154, "node:sqlite FTS5, jieba-wasm"));
  out.push(label(318, 176, "no write tools on MCP"));
  out.push(label(318, 198, "256 MiB PDF / 64 MiB other"));

  // Middle center: Optional HTTP endpoints
  out.push(box(304, 258, 226, 62));
  out.push(label(318, 282, "Optional HTTP endpoints", { size: "title" }));
  out.push(label(318, 304, "rerank and 1-4 page extract"));

  // Middle bottom: standalone taskstate
  out.push(box(304, 342, 226, 74));
  out.push(label(318, 365, "taskstate", { size: "title" }));
  out.push(label(392, 365, "standalone CLI", { size: "small" }));
  out.push(label(318, 387, "expectations, runs, claims,"));
  out.push(label(318, 404, "post-merge review conclusions", { size: "small" }));

  // Right frame: ~/.agent-whisker
  out.push(box(596, 12, 252, 308, "frame"));
  out.push(label(610, 33, "~/.agent-whisker", { size: "title" }));

  out.push(box(610, 44, 224, 122));
  out.push(label(624, 68, "truth/", { size: "title" }));
  out.push(label(674, 68, "append-only", { size: "small" }));
  out.push(label(624, 92, "journal.db (library, registry)"));
  out.push(label(624, 114, "blobs/ (SHA-256 text, outlines)"));
  out.push(label(624, 136, "sessions.db (redacted copies)"));

  out.push(box(610, 206, 224, 100));
  out.push(label(624, 230, "derived/", { size: "title" }));
  out.push(label(690, 230, "rebuildable", { size: "small" }));
  out.push(label(624, 254, "state.db (projected catalog)"));
  out.push(label(624, 276, "index.db, sessions.db (FTS5)"));

  // Right bottom (outside ~/.agent-whisker frame): Task ledger
  out.push(box(610, 342, 224, 74));
  out.push(label(624, 365, "Task ledger (outside store)", { size: "title" }));
  out.push(label(624, 387, "state.jsonl and observed run logs"));
  out.push(label(624, 404, "~/.local/state/agent-whisker-task", { size: "small" }));

  // Flows (zero crossings)
  out.push(
    arrow([
      [226, 86],
      [302, 86],
    ]),
  );
  out.push(label(264, 78, "mcp (stdio)", { size: "small", anchor: "middle" }));

  out.push(
    arrow([
      [226, 148],
      [302, 148],
    ]),
  );
  out.push(label(264, 140, "sync, nudge", { size: "small", anchor: "middle" }));

  out.push(
    arrow(
      [
        [119, 236],
        [119, 379],
        [302, 379],
      ],
      true,
    ),
  );
  out.push(label(133, 370, "hooks and CLI calls", { size: "small" }));

  out.push(
    arrow(
      [
        [370, 222],
        [370, 256],
      ],
      true,
    ),
  );
  out.push(label(380, 244, "HTTPS / loopback", { size: "small" }));

  out.push(
    arrow([
      [530, 96],
      [608, 96],
    ]),
  );
  out.push(label(569, 88, "append", { size: "small", anchor: "middle" }));

  out.push(
    arrow([
      [530, 214],
      [608, 214],
    ]),
  );
  out.push(label(569, 206, "FTS5", { size: "small", anchor: "middle" }));

  out.push(
    arrow([
      [722, 166],
      [722, 204],
    ]),
  );
  out.push(label(732, 190, "project / repair", { size: "small" }));

  out.push(
    arrow([
      [530, 379],
      [608, 379],
    ]),
  );
  out.push(label(569, 371, "append", { size: "small", anchor: "middle" }));

  return out;
}

function packageTopologyElements(): string[] {
  const out: string[] = [];

  // Top row: Subprocess callers (abstracting individual agent hosts into one clean group)
  out.push(box(16, 16, 532, 106));
  out.push(label(32, 41, "Coding agents and host plugins", { size: "title" }));
  out.push(label(32, 65, "stdio MCP clients and 5 zero-dependency host packages:"));
  out.push(label(32, 87, "claude-plugin, pi-extension, antigravity-plugin, dsh-plugin, herdr-plugin"));
  out.push(
    label(32, 108, "loaded by the agent host; invoke agent-whisker and standalone taskstate", { size: "small" }),
  );

  out.push(box(568, 16, 276, 106));
  out.push(label(584, 41, "Service launcher", { size: "title" }));
  out.push(label(584, 65, "macOS LaunchAgent"));
  out.push(label(584, 87, "or on-demand service ensure"));
  out.push(label(584, 108, "no workspace dependency", { size: "small" }));

  // Runtime package DAG frame
  out.push(box(16, 162, 828, 266, "frame"));
  out.push(label(32, 182, "Runtime package DAG (npm tarball)", { size: "small" }));

  // Dashed subprocess arrows directly into cli
  out.push(
    arrow(
      [
        [330, 122],
        [330, 192],
      ],
      true,
    ),
  );
  out.push(label(342, 146, "mcp, hook, nudge, status, sessions wait", { size: "small" }));

  out.push(
    arrow(
      [
        [706, 122],
        [706, 192],
      ],
      true,
    ),
  );
  out.push(label(718, 146, "service run", { size: "small" }));

  // Row 2: cli
  out.push(box(32, 194, 796, 56));
  out.push(label(48, 218, "cli", { size: "title" }));
  out.push(label(82, 218, "the agent-whisker executable, installer, doctor, keystore (bundles yaml)"));
  out.push(label(48, 238, "depends on mcp, service, and core", { size: "small" }));

  // Row 3: mcp & service
  out.push(box(64, 282, 312, 58));
  out.push(label(80, 306, "mcp", { size: "title" }));
  out.push(label(122, 306, "stdio protocol and roots"));
  out.push(label(80, 327, "7 + 1 read-only retrieval tools", { size: "small" }));

  out.push(box(420, 282, 312, 58));
  out.push(label(436, 306, "service", { size: "title" }));
  out.push(label(498, 306, "background indexing and sync"));
  out.push(label(436, 327, "coordination and LaunchAgent", { size: "small" }));

  // Row 4: core
  out.push(box(64, 372, 744, 44));
  out.push(label(80, 399, "core", { size: "title" }));
  out.push(label(126, 399, "journal, SHA-256 blobs, reducers, scopes, node:sqlite FTS5, jieba-wasm, rerank, extract"));

  // Solid package.json dependency arrows (exact 5 edges allowed by tests/workspace.test.ts)
  out.push(
    arrow([
      [220, 250],
      [220, 280],
    ]),
  );
  out.push(
    arrow([
      [576, 250],
      [576, 280],
    ]),
  );
  out.push(
    arrow([
      [776, 250],
      [776, 370],
    ]),
  );
  out.push(
    arrow([
      [220, 340],
      [220, 370],
    ]),
  );
  out.push(
    arrow([
      [576, 340],
      [576, 370],
    ]),
  );

  // Legend
  out.push(
    arrow([
      [32, 450],
      [76, 450],
    ]),
  );
  out.push(label(88, 454, "package.json dependency (tests/workspace.test.ts)", { size: "small" }));

  out.push(
    arrow(
      [
        [446, 450],
        [490, 450],
      ],
      true,
    ),
  );
  out.push(label(502, 454, "spawns the agent-whisker CLI as a subprocess", { size: "small" }));

  return out;
}

const FIGURES: readonly { name: string; width: number; height: number; title: string; build: () => string[] }[] = [
  {
    name: "how-it-works",
    width: 860,
    height: 430,
    title:
      "agent-whisker runtime architecture: a coding agent queries the read-only MCP server and runs hooks against agent-whisker and standalone taskstate, writing append-only local stores",
    build: howItWorksElements,
  },
  {
    name: "package-topology",
    width: 860,
    height: 468,
    title:
      "agent-whisker nine-package workspace topology: coding agents and five zero-dependency host plugins invoke cli over the mcp, service, and core DAG",
    build: packageTopologyElements,
  },
];

export function renderFigures(): Map<string, string> {
  const selfHash = createHash("sha256").update(readFileSync(SELF_PATH)).digest("hex");
  const out = new Map<string, string>();
  for (const fig of FIGURES) {
    const elements = fig.build();
    const digest = createHash("sha256").update(selfHash).update(fig.name).update(elements.join("\n")).digest("hex");
    out.set(`${fig.name}.svg`, wrapSvg(fig.name, fig.width, fig.height, fig.title, elements, digest));
  }
  return out;
}

export function checkFigures(): string[] {
  const expected = renderFigures();
  const problems: string[] = [];
  const existing = existsSync(IMAGES_DIR)
    ? readdirSync(IMAGES_DIR)
        .filter((f) => f.endsWith(".svg"))
        .sort()
    : [];
  for (const [file, content] of expected) {
    const path = join(IMAGES_DIR, file);
    if (!existsSync(path)) problems.push(`docs/images/${file} is missing; run node scripts/figures.ts`);
    else if (readFileSync(path, "utf8") !== content)
      problems.push(`docs/images/${file} is out of date with scripts/figures.ts; run node scripts/figures.ts`);
  }
  for (const file of existing) {
    if (!expected.has(file)) problems.push(`docs/images/${file} has no definition in scripts/figures.ts`);
  }
  return problems;
}

export function writeFigures(): void {
  mkdirSync(IMAGES_DIR, { recursive: true });
  for (const [file, content] of renderFigures()) {
    writeFileSync(join(IMAGES_DIR, file), content);
  }
}

if (
  process.argv[1] !== undefined && resolve(process.argv[1]) === dirname(SELF_PATH)
    ? false
    : resolve(process.argv[1] ?? "") === SELF_PATH
) {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--check") {
    const problems = checkFigures();
    if (problems.length > 0) {
      for (const line of problems) process.stderr.write(`figures: ${line}\n`);
      process.exitCode = 1;
    }
  } else if (args.length === 0) {
    writeFigures();
  } else {
    process.stderr.write("usage: node scripts/figures.ts [--check]\n");
    process.exitCode = 2;
  }
}
