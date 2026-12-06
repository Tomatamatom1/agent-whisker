// The interface's state, and the shapes of the --json answers it reads. Answers are checked field by field when they
// arrive (shape.ts); every string in them has had its control characters replaced (sanitizeDeep), so nothing drawn
// can be a terminal escape.
import type { Glyphs } from "./glyphs.ts";
import type { Lang, Key as TextKey } from "./i18n.ts";
import type { Paint } from "./term/screen.ts";
import { sanitize } from "./term/width.ts";
import type { Input, Viewport } from "./ui/widgets.ts";

export const PAGES = ["tasks", "library", "sessions", "agents", "doctor"] as const;
export type PageId = (typeof PAGES)[number];

/** A taskstate run as `show --json` gives it. */
type RunJson = {
  id: string;
  exit: number;
  expectFail: boolean;
  ok: boolean;
  command: string;
  commit: string | null;
  dirty: boolean;
  at: string | null;
  session: string | null;
  agent: string | null;
  log: string | null;
  targets: string[];
};
type ConclusionJson = {
  id: string;
  verdict: "met" | "not-met" | "not-verified";
  basis: string[];
  notCovered: string | null;
  at: string | null;
  session: string | null;
  agent: string | null;
  stale: boolean;
  selfReview: boolean;
};
export type ExpectationJson = {
  id: string;
  core: boolean;
  text: string;
  runs: RunJson[];
  passing: string[];
  usable: string[];
  seenRed: string[];
  changed: Record<string, string[]>;
  failed: Record<string, string[]>;
  reasons: string[];
  canBeMet: boolean;
  conclusion: ConclusionJson | null;
};
type TaskJson = {
  id: string;
  goal: string;
  state: "open" | "parked" | "held" | "closed";
  at: string | null;
  last: string | null;
  cwd: string | null;
  sessions: string[];
};
export type TaskListItem = TaskJson & {
  expectations: {
    id: string;
    core: boolean;
    verdict: ConclusionJson["verdict"] | null;
    stale: boolean;
    usable: number;
  }[];
  gaps: number;
};
export type ShowJson = {
  task: TaskJson;
  expectations: ExpectationJson[];
  claims: {
    id: string;
    for: string | null;
    text: string;
    at: string | null;
    session: string | null;
    agent: string | null;
  }[];
  gaps: { id: string; text: string; check: string | null; at: string | null; session: string | null }[];
};

export type DocJson = {
  docId: string;
  scope: string;
  tier: "open" | "personal" | "sensitive";
  docKind: string;
  title: string;
  source: string;
  bytes: number;
  excluded?: boolean;
};

export type SessionJson = {
  session: string;
  harness: string;
  cwd: string;
  title: string;
  firstMs: number | null;
  lastMs: number | null;
  entries: number;
  sourceGone?: boolean;
  excerpt?: string;
  at?: number;
  role?: string;
  /** The origin of the matching entry, when no person typed it (a notice, a message, a marker). */
  origin?: string;
  /** The start of the session's latest request, on a listing without a query, when its title does not begin with it. */
  recent?: string;
};
/** One hit of a session group in `sessions search <query> --group session`'s answer. */
export type SessionHitJson = { excerpt: string; role: string; origin?: string; at: number };
/** A session item of `sessions read`'s answer; origin on an entry no person typed (a notice, a message, a marker). */
export type SessionItemJson = {
  at: number;
  role: string;
  origin?: string;
  timeMs: number | null;
  text: string;
  cut?: boolean;
};

export type CheckJson = {
  id: string;
  status: "ok" | "warn" | "fail" | "pending" | string;
  detail: string;
  commands?: string[][];
};

/** A write the confirmation bar offers: what it says, the command, and how it may be confirmed. */
export type Confirm = {
  title: string;
  /** "cli": agent-whisker argv; "taskstate": taskstate argv. The bar shows exactly this argv. */
  runner: "cli" | "taskstate";
  argv: string[];
  /** Only `y` confirms (a write that cannot be undone); Enter does nothing. */
  yOnly: boolean;
  /** A flag the space bar adds or removes, shown as a checkbox line. */
  toggle?: { label: string; flag: string; on: boolean };
  /** A tier that must be chosen (o or p) before y works; its flag goes after the argv. */
  tier?: { chosen: "open" | "personal" | null };
  /** What the inverse write is, for `u` (library writes), as an argv of the same runner. */
  undo?: string[];
  /** The page to read again after the write. */
  page: PageId;
  /** What the status line says when it is done. */
  doneText: string;
};

/** The argv a confirmation runs: its argv, the toggle's flag when on, the chosen tier. Shown and run from this one value. */
export function confirmArgv(confirm: Confirm): string[] {
  return [
    ...confirm.argv,
    ...(confirm.toggle?.on ? [confirm.toggle.flag] : []),
    ...(confirm.tier?.chosen ? ["--tier", confirm.tier.chosen] : []),
  ];
}

/** One write the interface ran, for the audit printed on exit. */
type Audit = { command: string; ok: boolean };

type Status = { text: string; kind: "ok" | "fail" | "busy" | "paused" | "info" } | null;

type TasksPage = {
  list: TaskListItem[] | null;
  error: string | null;
  sel: number;
  view: Viewport;
  layer: "list" | "detail" | "expectation";
  detail: ShowJson | null;
  detailSel: number;
  detailView: Viewport;
  log: { run: string; lines: string[] } | null;
};
type LibraryPage = {
  docs: DocJson[] | null;
  hidden: DocJson[] | null;
  error: string | null;
  facet: 0 | 1 | 2 | 3;
  sel: number;
  view: Viewport;
  layer: "list" | "detail";
  last: { argv: string[]; undo: string[]; title: string } | null;
  project: string | null;
};
type SessionsPage = {
  list: SessionJson[] | null;
  error: string | null;
  harness: string | null;
  range: number;
  query: string;
  sel: number;
  view: Viewport;
  layer: "list" | "reader";
  reader: { session: SessionJson; items: SessionItemJson[]; top: number; next: string | null } | null;
  /** agent-whisker's session id → the task whose sessions name it (from taskstate list). */
  links: Record<string, string>;
};
type AgentsPage = { steps: CheckJson[] | null; error: string | null; sel: number; view: Viewport };
type DoctorPage = {
  checks: CheckJson[] | null;
  error: string | null;
  running: boolean;
  sel: number;
  view: Viewport;
};

type SearchOverlay = {
  input: Input;
  mode: "library" | "sessions";
  real: boolean;
  hits: { title: string; tier: string; text: string; source: string }[] | null;
  avoided: { removed: number; excluded: number } | null;
  sel: number;
  error: string | null;
};

export type Model = {
  page: PageId;
  cols: number;
  rows: number;
  lang: Lang;
  t: (key: TextKey, ...values: (string | number)[]) => string;
  glyphs: Glyphs;
  paint: Paint;
  homeDir: string;
  status: Status;
  confirm: Confirm | null;
  prompt: { label: string; input: Input; purpose: "add" | "query" } | null;
  help: boolean;
  search: SearchOverlay | null;
  /** Wide layout: whether the right pane has the focus. */
  right: boolean;
  /** Pages whose data changed since they were read. */
  stale: Set<PageId>;
  /** What `status --json` said: whether the store is set up, the project. */
  store: { initialised: boolean; project: string | null; documents: number } | null;
  /** taskstate's state file, from `taskstate where --json`. */
  taskstateState: string | null;
  taskstateRuns: string | null;
  audit: Audit[];
  quit: boolean;
  tasks: TasksPage;
  library: LibraryPage;
  sessions: SessionsPage;
  agents: AgentsPage;
  doctor: DoctorPage;
  /** The model paths, from the environment (only whether each is set and the endpoint's host). */
  models: { decide: string | null; extract: string | null; embed: string | null };
};

/** Every string in value with sanitize applied, at any depth: what each answer goes through before it is kept. */
export function sanitizeDeep<T>(value: T): T {
  if (typeof value === "string") return sanitize(value) as T;
  if (Array.isArray(value)) return value.map((item) => sanitizeDeep(item)) as T;
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) out[sanitize(key)] = sanitizeDeep(item);
    return out as T;
  }
  return value;
}
