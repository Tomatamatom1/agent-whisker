// The interface's state machine: keys and answers come in, the model changes, and view draws it. view is a pure
// function of the model (and the clock), so a test can press keys and read the screen without a terminal. Writes
// never run on a key alone: each opens the confirmation bar, whose `$ …` line is shellQuote of the very argv that y
// runs (confirmArgv), and each run is kept for the audit printed on exit.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { embedSettings } from "@agent-whisker/core";
import type { CallResult, Runner } from "./data/call.ts";
import { glyphsFor } from "./glyphs.ts";
import { langFor, translator } from "./i18n.ts";
import {
  type CheckJson,
  type Confirm,
  confirmArgv,
  type DocJson,
  type Model,
  PAGES,
  type PageId,
  type SessionHitJson,
  type SessionItemJson,
  type SessionJson,
  type ShowJson,
  sanitizeDeep,
  type TaskListItem,
} from "./model.ts";
import { documentParentDir, tilde } from "./pages/common.ts";
import { facetDocs, libraryDetailRows, libraryListRows } from "./pages/library.ts";
import { HARNESS_FILTERS, RANGES, readerRows, sessionItems, sessionListRows } from "./pages/sessions.ts";
import { agentsRows, doctorRows } from "./pages/system.ts";
import { expectationRows, latestRun, taskDetailRows, taskItems, taskListRows } from "./pages/tasks.ts";
import type { Key } from "./term/keys.ts";
import type { Row, Span } from "./term/screen.ts";
import type { Ambiguous } from "./term/width.ts";
import { displayWidth, sanitize, wrap } from "./term/width.ts";
import {
  besideRows,
  clampSelection,
  editInput,
  fitRow,
  type Hint,
  hintBar,
  inputRow,
  line,
  moveSelection,
  rule,
  shellQuote,
  wrapped,
} from "./ui/widgets.ts";

/** Below this size only a notice is drawn: 40 columns, 12 rows. */
const MIN_COLS = 40;
const MIN_ROWS = 12;
/** From this width the pages show a list and its detail side by side. */
const WIDE_COLS = 100;
/** How long the search waits after the last key before it runs: 250 ms. */
const SEARCH_DEBOUNCE_MS = 250;
/** How long a call waits for the busy frame to be drawn first: one frame and a millisecond. */
const BUSY_FRAME_MS = 17;
/** How many lines of a run's log the expectation view shows. */
const LOG_LINES = 6;
/** The taskstate verbs this interface runs: reads and handoffs only (tests/architecture.test.ts holds it to these). */
const TASKSTATE_VERBS = ["list", "show", "facts", "where", "hold", "park", "unpark", "close"] as const;

// biome-ignore lint/suspicious/noControlCharactersInRegex: colour codes in a log are removed before sanitizing.
const SGR_CODES = /\x1b\[[0-9;?]*[ -/]*[@-~]/gu;

/** A taskstate argv: one of TASKSTATE_VERBS and its arguments. The only way this interface builds one. */
export function taskstateArgv(verb: (typeof TASKSTATE_VERBS)[number], ...args: string[]): string[] {
  return [verb, ...args];
}

/**
 * The sessions of a `sessions search --group session` answer: a listing's sessions (without a query), or with a query
 * each group, its first hit's excerpt, place, role and origin as its matching text, then the sessions found by their
 * title (titled).
 */
function sessionList(json: unknown): SessionJson[] {
  const answer = json as {
    sessions?: SessionJson[];
    groups?: (SessionJson & { hits?: SessionHitJson[] })[];
    titled?: SessionJson[];
  };
  if (answer.groups === undefined) return answer.sessions ?? [];
  const groups = answer.groups.map(({ hits, ...session }): SessionJson => {
    const hit = hits?.[0];
    return hit === undefined
      ? session
      : {
          ...session,
          excerpt: hit.excerpt,
          at: hit.at,
          role: hit.role,
          ...(hit.origin === undefined ? {} : { origin: hit.origin }),
        };
  });
  return [...groups, ...(answer.titled ?? [])];
}

export type AppOptions = {
  runner: Runner;
  env: Readonly<Record<string, string | undefined>>;
  homeDir: string;
  cols: number;
  rows: number;
  ambiguous: Ambiguous;
  page: PageId;
  timers: { setTimeout(fn: () => void, ms: number): unknown; clearTimeout(handle: unknown): void };
  now: () => number;
  /** Reads a run's log (a test may fake it); default node:fs. */
  readFile?: (path: string) => string;
};

/**
 * The model paths as the environment sets them: the endpoint's host only, never a key. The embedding endpoint counts
 * only when the stage is on (embedSettings), so a setting it refuses is not shown as configured.
 */
function modelPaths(env: Readonly<Record<string, string | undefined>>): Model["models"] {
  const hostOf = (url: string | undefined, enabled: string | undefined) => {
    if (!url?.trim() || /^(off|0|false|no)$/iu.test(enabled?.trim() ?? "")) return null;
    try {
      return sanitize(new URL(url.trim()).host);
    } catch {
      return "?";
    }
  };
  const embedding = embedSettings(env);
  return {
    decide: hostOf(env.AGENT_WHISKER_RERANK_URL, env.AGENT_WHISKER_RERANK),
    extract: hostOf(env.AGENT_WHISKER_EXTRACT_URL, env.AGENT_WHISKER_EXTRACT),
    embed: embedding.state === "on" ? sanitize(new URL(embedding.url).host) : null,
  };
}

export class App {
  readonly model: Model;
  /** Called whenever the model changed and the screen should be drawn again. */
  onChange: () => void = () => {};
  /** Called on Ctrl+Z. */
  onSuspend: () => void = () => {};
  private pending = 0;
  private searchTimer: unknown = null;
  private readonly runner: Runner;
  private readonly timers: AppOptions["timers"];
  private readonly now: () => number;
  private readonly readFile: (path: string) => string;
  /** taskstate's session ids resolved to agent-whisker's (null: not found). */
  private readonly resolved = new Map<string, string | null>();
  private projectRoot: string | null = null;

  constructor(options: AppOptions) {
    this.runner = options.runner;
    this.timers = options.timers;
    this.now = options.now;
    this.readFile = options.readFile ?? ((path) => readFileSync(path, "utf8"));
    const lang = langFor(options.env);
    const view = () => ({ top: 0 });
    this.model = {
      page: options.page,
      cols: options.cols,
      rows: options.rows,
      lang,
      t: translator(lang),
      glyphs: glyphsFor(options.env),
      paint: { ambiguous: options.ambiguous, colour: !options.env.NO_COLOR },
      homeDir: options.homeDir,
      status: null,
      confirm: null,
      prompt: null,
      help: false,
      search: null,
      right: false,
      stale: new Set(),
      store: null,
      taskstateState: null,
      taskstateRuns: null,
      audit: [],
      quit: false,
      tasks: {
        list: null,
        error: null,
        sel: 0,
        view: view(),
        layer: "list",
        detail: null,
        detailSel: 0,
        detailView: view(),
        log: null,
      },
      library: {
        docs: null,
        hidden: null,
        error: null,
        facet: 0,
        sel: 0,
        view: view(),
        layer: "list",
        last: null,
        project: null,
      },
      sessions: {
        list: null,
        error: null,
        harness: null,
        range: 0,
        query: "",
        sel: 0,
        view: view(),
        layer: "list",
        reader: null,
        links: {},
      },
      agents: { steps: null, error: null, sel: 0, view: view() },
      doctor: { checks: null, error: null, running: false, sel: 0, view: view() },
      models: modelPaths(options.env),
    };
  }

  /** Ends the session's own timers (a search waiting on its debounce), so nothing runs after the terminal is restored. */
  dispose(): void {
    this.disposed = true;
    if (this.searchTimer !== null) this.timers.clearTimeout(this.searchTimer);
    this.searchTimer = null;
  }

  private disposed = false;
  /** Whether the last frame showed the whole confirmation bar; a bar that did not fit cannot be confirmed. */
  private confirmShown = true;

  /** Whether no call is running and no search is waiting: what tests wait for. */
  get idle(): boolean {
    return this.pending === 0 && this.searchTimer === null;
  }

  // ---------------------------------------------------------------------------
  // Calls
  // ---------------------------------------------------------------------------

  private async call(kind: "cli" | "taskstate", argv: string[], json = true): Promise<CallResult> {
    if (this.disposed) return { ok: false, code: "Closed", message: "the interface has ended", exit: 1 };
    this.pending++;
    // Let the busy mark be drawn before the call: most calls run synchronously and would hold the frame back.
    this.onChange();
    try {
      await new Promise((resolve) => this.timers.setTimeout(() => resolve(null), BUSY_FRAME_MS));
      if (this.disposed) return { ok: false, code: "Closed", message: "the interface has ended", exit: 1 };
      const result = kind === "cli" ? await this.runner.cli(argv) : await this.runner.taskstate(argv, json);
      if (!result.ok && (result.code === "MaintenanceInProgress" || result.code === "Busy"))
        this.model.status = { text: this.model.t("paused"), kind: "paused" };
      return result.ok ? { ...result, json: sanitizeDeep(result.json) } : sanitizeDeep(result);
    } catch (error) {
      return {
        ok: false,
        code: "Internal",
        message: sanitize(error instanceof Error ? error.message : String(error)),
        exit: 1,
      };
    } finally {
      this.pending--;
      this.onChange();
    }
  }

  /** The first reads: the store's status, where taskstate keeps its state, then the current page. */
  async start(): Promise<void> {
    await this.loadStatus();
    const where = await this.call("taskstate", taskstateArgv("where"));
    if (where.ok) {
      const json = where.json as { state?: unknown; runs?: unknown };
      this.model.taskstateState = typeof json.state === "string" ? json.state : null;
      this.model.taskstateRuns = typeof json.runs === "string" ? json.runs : null;
    }
    await this.load(this.model.page);
  }

  private async loadStatus(): Promise<void> {
    const status = await this.call("cli", ["status"]);
    if (!status.ok) return;
    const json = status.json as { initialised?: boolean; project?: { name?: string } | null };
    const initialised = json.initialised === true;
    let documents = 0;
    if (initialised) {
      const visible = await this.call("cli", ["catalog", "--limit", "1"]);
      const hidden = await this.call("cli", ["catalog", "--removed", "--limit", "1"]);
      for (const answer of [visible, hidden])
        if (answer.ok) documents += Number((answer.json as { total?: number }).total ?? 0);
    }
    this.model.store = { initialised, project: json.project?.name ?? null, documents };
  }

  /** Reads a page's data again. */
  async load(page: PageId): Promise<void> {
    this.model.stale.delete(page);
    if (page === "tasks") return this.loadTasks();
    if (page === "library") return this.loadLibrary();
    if (page === "sessions") return this.loadSessions();
    if (page === "agents") return this.loadAgents();
    return this.loadDoctor(false);
  }

  private async loadTasks(): Promise<void> {
    const page = this.model.tasks;
    const list = await this.call("taskstate", taskstateArgv("list"));
    if (!list.ok) {
      page.error = list.message;
      return;
    }
    page.error = null;
    page.list = ((list.json as { tasks?: TaskListItem[] }).tasks ?? []).filter((task) => typeof task?.id === "string");
    const items = taskItems(this.model, this.model.cols, this.now());
    page.sel = clampSelection(items, page.sel);
    await this.loadTaskDetail();
  }

  private selectedTask(): string | null {
    const items = taskItems(this.model, this.model.cols, this.now());
    return items[this.model.tasks.sel]?.key ?? null;
  }

  private async loadTaskDetail(): Promise<void> {
    const page = this.model.tasks;
    const id = this.selectedTask();
    if (id === null) {
      page.detail = null;
      return;
    }
    const show = await this.call("taskstate", taskstateArgv("show", id));
    // An answer for a task the cursor has left is dropped; the cursor's own read is on its way.
    if (this.selectedTask() !== id) return;
    if (show.ok) {
      page.detail = show.json as ShowJson;
      page.detailSel = Math.min(page.detailSel, Math.max(0, page.detail.expectations.length - 1));
    } else {
      page.detail = null;
      this.model.status = { text: this.model.t("failed", show.message), kind: "fail" };
    }
    this.loadLog();
  }

  /** The latest run's log of the selected expectation, its last lines without colour codes. */
  private loadLog(): void {
    const page = this.model.tasks;
    const run = latestRun(this.model);
    if (run === null || this.model.taskstateRuns === null || !/^R[1-9][0-9]*$/u.test(run)) {
      page.log = null;
      return;
    }
    try {
      const text = this.readFile(join(this.model.taskstateRuns, `${run}.log`)).replace(SGR_CODES, "");
      const lines = text.split("\n").filter((l, i, all) => l !== "" || i < all.length - 1);
      page.log = { run, lines: lines.slice(-LOG_LINES).map(sanitize) };
    } catch {
      page.log = { run, lines: [] };
    }
  }

  private async loadLibrary(): Promise<void> {
    const page = this.model.library;
    if (this.projectRoot === null) {
      const project = await this.call("cli", ["project", "show"]);
      if (project.ok) {
        const found = (project.json as { project?: { root?: string; name?: string } | null }).project;
        this.projectRoot = found?.root ?? null;
        page.project = found?.name ?? null;
      }
    }
    const visible = await this.call("cli", ["catalog", "--limit", "5000"]);
    if (!visible.ok) {
      page.error = visible.code === "NotAStore" ? this.model.t("libNotInit") : visible.message;
      return;
    }
    const hidden = await this.call("cli", ["catalog", "--removed", "--limit", "5000"]);
    page.error = null;
    page.docs = (visible.json as { documents: DocJson[] }).documents;
    page.hidden = hidden.ok ? (hidden.json as { documents: DocJson[] }).documents : [];
    if (this.model.store) this.model.store.documents = page.docs.length + page.hidden.length;
    page.sel = Math.max(0, Math.min(page.sel, facetDocs(this.model).length - 1));
  }

  private async loadSessions(): Promise<void> {
    const page = this.model.sessions;
    const range = RANGES[page.range] ?? 0;
    const since = range === 0 ? [] : ["--since", new Date(this.now() - range * 86_400_000).toISOString().slice(0, 10)];
    const query = page.query.trim();
    const answer = await this.call("cli", [
      "sessions",
      "search",
      ...(query !== "" && !query.startsWith("-") ? [query] : []),
      "--group",
      "session",
      "--limit",
      "100",
      ...(page.harness === null ? [] : ["--harness", page.harness]),
      ...since,
      ...(query.startsWith("-") ? ["--", query] : []),
    ]);
    if (!answer.ok) {
      page.error = answer.code === "NotAStore" ? this.model.t("libNotInit") : answer.message;
      return;
    }
    page.error = null;
    page.list = sessionList(answer.json);
    page.sel = Math.max(0, Math.min(page.sel, page.list.length - 1));
    await this.resolveLinks();
  }

  /** Links agent-whisker's sessions to tasks: each task's session ids (taskstate's) resolved through `--session`. */
  private async resolveLinks(): Promise<void> {
    if (this.model.tasks.list === null) {
      const list = await this.call("taskstate", taskstateArgv("list"));
      if (list.ok) this.model.tasks.list = (list.json as { tasks?: TaskListItem[] }).tasks ?? [];
    }
    const links: Record<string, string> = {};
    // A session linked to several tasks shows the one most recently written to, an open one before a closed one.
    const rank = (task: TaskListItem) => `${task.state === "closed" ? 0 : 1}${task.last ?? ""}`;
    const tasks = [...(this.model.tasks.list ?? [])].sort((x, y) =>
      rank(x) < rank(y) ? -1 : rank(x) > rank(y) ? 1 : 0,
    );
    for (const task of tasks.slice(-40)) {
      for (const native of task.sessions.slice(0, 5)) {
        if (!this.resolved.has(native)) {
          const found = await this.call("cli", [
            "sessions",
            "search",
            "--session",
            native,
            "--group",
            "session",
            "--limit",
            "1",
          ]);
          const id = found.ok ? ((found.json as { sessions?: SessionJson[] }).sessions?.[0]?.session ?? null) : null;
          this.resolved.set(native, id);
        }
        const id = this.resolved.get(native);
        if (id) links[id] = task.id;
      }
    }
    this.model.sessions.links = links;
  }

  private async loadAgents(): Promise<void> {
    const page = this.model.agents;
    const answer = await this.call("cli", ["install", "--dry-run"]);
    if (!answer.ok) {
      page.error = answer.message;
      return;
    }
    page.error = null;
    page.steps = (answer.json as { steps?: CheckJson[] }).steps ?? [];
  }

  private async loadDoctor(run: boolean): Promise<void> {
    if (!run) return;
    const page = this.model.doctor;
    page.running = true;
    this.model.status = { text: this.model.t("running", "doctor"), kind: "busy" };
    this.onChange();
    // doctor exits 1 when a check fails and still answers JSON on stdout, which the runner returns as the answer.
    const answer = await this.call("cli", ["doctor"]);
    page.running = false;
    if (!answer.ok) {
      page.error = `${answer.code}: ${answer.message}`;
      this.model.status = { text: this.model.t("failed", "doctor"), kind: "fail" };
      return;
    }
    page.error = null;
    page.checks = (answer.json as { checks?: CheckJson[] }).checks ?? [];
    const failed = page.checks.some((check) => check.status === "fail");
    this.model.status = failed
      ? { text: this.model.t("failed", "doctor"), kind: "fail" }
      : { text: this.model.t("refreshed"), kind: "ok" };
  }

  private async openReader(session: SessionJson): Promise<void> {
    const answer = await this.call("cli", ["sessions", "read", session.session, "--tail", "200"]);
    if (!answer.ok) {
      this.model.status = { text: this.model.t("failed", answer.message), kind: "fail" };
      return;
    }
    const json = answer.json as { items?: SessionItemJson[]; next?: string | null };
    this.model.sessions.reader = { session, items: json.items ?? [], top: 0, next: json.next ?? null };
    this.model.sessions.layer = "reader";
  }

  /** Shows a task's session in the reader: Sessions page, reader open on it. */
  private async jumpToSession(native: string): Promise<void> {
    const found = await this.call("cli", [
      "sessions",
      "search",
      "--session",
      native,
      "--group",
      "session",
      "--limit",
      "1",
    ]);
    const session = found.ok ? (found.json as { sessions?: SessionJson[] }).sessions?.[0] : undefined;
    if (session === undefined) {
      this.model.status = { text: this.model.t("failed", native), kind: "fail" };
      return;
    }
    this.model.page = "sessions";
    if (this.model.sessions.list === null) await this.loadSessions();
    await this.openReader(session);
  }

  /** Shows the task a session is linked to: Tasks page, its detail open. */
  private async jumpToTask(taskId: string): Promise<void> {
    this.model.page = "tasks";
    if (this.model.tasks.list === null) await this.loadTasks();
    const items = taskItems(this.model, this.model.cols, this.now());
    const index = items.findIndex((item) => item.key === taskId);
    if (index >= 0) this.model.tasks.sel = index;
    this.model.tasks.layer = "detail";
    await this.loadTaskDetail();
  }

  /** Every page is stale; the current one is read again. The poller calls it when the stamp changed. */
  async refresh(asked = false): Promise<void> {
    for (const page of PAGES) this.model.stale.add(page);
    if (this.model.status?.kind === "paused") this.model.status = null;
    await this.load(this.model.page);
    // The poller's refresh keeps what the status line says (the result of a write stays readable); r announces itself.
    if (this.model.status === null || (asked && this.model.status.kind !== "paused"))
      this.model.status = { text: this.model.t("refreshed"), kind: "ok" };
  }

  // ---------------------------------------------------------------------------
  // Keys
  // ---------------------------------------------------------------------------

  /** Handles one key. */
  key(key: Key): void {
    const m = this.model;
    if (key.ctrl && key.name === "c") {
      m.quit = true;
      return;
    }
    if (key.ctrl && key.name === "z") {
      this.onSuspend();
      return;
    }
    if (m.confirm !== null) {
      this.confirmKey(key);
      return;
    }
    if (m.prompt !== null) {
      this.promptKey(key);
      return;
    }
    if (m.search !== null) {
      this.searchKey(key);
      return;
    }
    if (m.help) {
      if (key.name === "escape" || key.name === "?" || key.name === "q" || key.name === "enter") m.help = false;
      return;
    }
    if (key.ctrl && key.name === "k") {
      this.openSearch();
      return;
    }
    if (key.ctrl && key.name === "d") {
      this.move(this.halfPage());
      return;
    }
    if (key.ctrl && key.name === "u") {
      this.move(-this.halfPage());
      return;
    }
    if (key.ctrl) return;
    const page = PAGES.indexOf(key.name === "1" ? "tasks" : (PAGES[Number(key.name) - 1] ?? ("" as PageId)));
    if (/^[1-5]$/u.test(key.name) && page >= 0) {
      const next = PAGES[Number(key.name) - 1] as PageId;
      if (next !== m.page || m.stale.has(next) || this.empty(next)) {
        m.page = next;
        void this.load(next);
      }
      m.page = next;
      return;
    }
    switch (key.name) {
      case "/":
        this.openSearch();
        return;
      case "?":
        m.help = true;
        return;
      case "q":
        if (this.layer() === "list") m.quit = true;
        else this.back();
        return;
      case "escape":
        this.back();
        return;
      case "r":
        void this.refresh(true);
        return;
      case "tab":
      case "backtab":
        if (m.cols >= WIDE_COLS) m.right = !m.right;
        return;
      case "j":
      case "down":
        this.move(1);
        return;
      case "k":
      case "up":
        this.move(-1);
        return;
      case "pagedown":
        this.move(this.halfPage() * 2);
        return;
      case "pageup":
        this.move(-this.halfPage() * 2);
        return;
      case "g":
      case "home":
        this.move(-1e6);
        return;
      case "G":
      case "end":
        this.move(1e6);
        return;
    }
    if (m.page === "tasks") {
      this.tasksKey(key);
      return;
    }
    if (m.page === "library") {
      this.libraryKey(key);
      return;
    }
    if (m.page === "sessions") {
      this.sessionsKey(key);
      return;
    }
    if (m.page === "doctor" && key.name === "D") void this.loadDoctor(true);
  }

  private empty(page: PageId): boolean {
    const m = this.model;
    if (page === "tasks") return m.tasks.list === null;
    if (page === "library") return m.library.docs === null;
    if (page === "sessions") return m.sessions.list === null;
    if (page === "agents") return m.agents.steps === null && m.agents.error === null;
    return false;
  }

  /** The width of the pane a detail or reader is drawn in: the right pane on a wide screen, else the screen. */
  private paneWidth(): number {
    const cols = this.model.cols;
    if (cols < WIDE_COLS) return cols;
    const ambiguous = this.model.paint.ambiguous;
    return cols - Math.floor(cols * 0.44) - displayWidth(this.model.glyphs.vline, ambiguous);
  }

  /** A scroll position kept within the rows there are, so scrolling back up moves at once after G. */
  private clampTop(top: number, rows: number): number {
    const height = Math.max(1, this.model.rows - 5);
    return Math.max(0, Math.min(top, rows - height));
  }

  private halfPage(): number {
    return Math.max(1, Math.floor((this.model.rows - 6) / 2));
  }

  /** The current page's innermost layer: list, detail, expectation or reader. */
  layer(): string {
    const m = this.model;
    if (m.page === "tasks") return m.tasks.layer;
    if (m.page === "library") return m.library.layer;
    if (m.page === "sessions") return m.sessions.layer;
    return "list";
  }

  private back(): void {
    const m = this.model;
    if (m.page === "tasks") {
      if (m.tasks.layer === "expectation") m.tasks.layer = "detail";
      else m.tasks.layer = "list";
    } else if (m.page === "library") m.library.layer = "list";
    else if (m.page === "sessions") {
      m.sessions.layer = "list";
      if (m.cols < WIDE_COLS) m.sessions.reader = null;
    }
    m.right = false;
  }

  private move(delta: number): void {
    const m = this.model;
    const now = this.now();
    if (m.page === "tasks") {
      const page = m.tasks;
      if (page.layer === "expectation") {
        page.detailView.top = this.clampTop(page.detailView.top + delta, expectationRows(m, this.paneWidth()).length);
        return;
      }
      if (page.layer === "detail" || (m.right && m.cols >= WIDE_COLS)) {
        const count = page.detail?.expectations.length ?? 0;
        page.detailSel = Math.max(0, Math.min(count - 1, page.detailSel + delta));
        if (page.layer === "list") page.layer = "detail";
        this.loadLog();
        return;
      }
      const before = page.sel;
      page.sel = moveSelection(taskItems(m, m.cols, now), page.sel, delta);
      if (page.sel !== before) {
        page.detailSel = 0;
        void this.loadTaskDetail();
      }
      return;
    }
    if (m.page === "library") {
      const count = facetDocs(m).length;
      m.library.sel = Math.max(0, Math.min(count - 1, m.library.sel + delta));
      return;
    }
    if (m.page === "sessions") {
      const page = m.sessions;
      if (page.layer === "reader" && page.reader) {
        page.reader.top = this.clampTop(page.reader.top + delta, readerRows(m, this.paneWidth(), false).length);
        return;
      }
      page.sel = moveSelection(sessionItems(m, m.cols, now), page.sel, delta);
      return;
    }
    const page = m.page === "agents" ? m.agents : m.doctor;
    const count = (m.page === "agents" ? m.agents.steps?.length : m.doctor.checks?.length) ?? 0;
    page.sel = Math.max(0, Math.min(count - 1, page.sel + delta));
  }

  private tasksKey(key: Key): void {
    const m = this.model;
    const page = m.tasks;
    const show = page.detail;
    if (key.name === "enter") {
      if (page.layer === "list") page.layer = m.cols >= WIDE_COLS && !m.right ? "detail" : "detail";
      else if (page.layer === "detail" && (show?.expectations.length ?? 0) > 0) {
        page.layer = "expectation";
        page.detailView.top = 0;
        this.loadLog();
      }
      return;
    }
    if ((key.name === "[" || key.name === "]") && show) {
      page.detailSel = Math.max(
        0,
        Math.min(show.expectations.length - 1, page.detailSel + (key.name === "]" ? 1 : -1)),
      );
      page.detailView.top = 0;
      this.loadLog();
      return;
    }
    if (key.name === "s" && show) {
      const e = show.expectations[page.detailSel];
      const native = (page.layer === "expectation" ? e?.runs.at(-1)?.session : null) ?? show.task.sessions[0];
      if (native) void this.jumpToSession(native);
      return;
    }
    // A write acts on the task under the cursor only: while its detail is still being read, H, P and C do nothing.
    const task = show?.task ?? null;
    if (task === null || task.id !== this.selectedTask() || task.state === "closed") return;
    const t = m.t;
    if (key.name === "H")
      this.ask({
        title: t("wHold", task.id),
        runner: "taskstate",
        argv: taskstateArgv("hold", task.id),
        yOnly: false,
        page: "tasks",
        doneText: t("wHold", task.id),
      });
    else if (key.name === "P") {
      const parked = task.state === "parked";
      const argv = parked ? taskstateArgv("unpark", task.id) : taskstateArgv("park", task.id);
      const title = parked ? t("wUnpark", task.id) : t("wPark", task.id);
      this.ask({ title, runner: "taskstate", argv, yOnly: false, page: "tasks", doneText: title });
    } else if (key.name === "C")
      this.ask({
        title: t("wClose", task.id),
        runner: "taskstate",
        argv: taskstateArgv("close", task.id),
        yOnly: true,
        page: "tasks",
        doneText: t("wClose", task.id),
      });
  }

  private libraryKey(key: Key): void {
    const m = this.model;
    const page = m.library;
    const t = m.t;
    if (key.name === "left" || key.name === "h" || key.name === "f" || key.name === "right" || key.name === "l") {
      const step = key.name === "left" || key.name === "h" ? 3 : 1;
      page.facet = ((page.facet + step) % 4) as 0 | 1 | 2 | 3;
      page.sel = 0;
      page.view.top = 0;
      return;
    }
    if (key.name === "enter") {
      page.layer = "detail";
      return;
    }
    if (key.name === "u") {
      this.undo();
      return;
    }
    if (key.name === "A") {
      m.prompt = { label: t("wAddPath"), input: { text: "", cursor: 0 }, purpose: "add" };
      return;
    }
    const doc = facetDocs(m)[page.sel];
    if (doc === undefined) return;
    const scope = doc.scope === "user" ? "user" : "project";
    if (key.name === "x") {
      const hidden = page.facet === 3;
      const argv = ["document", hidden ? "restore" : "remove", doc.docId, "--scope", scope];
      const undo = ["document", hidden ? "remove" : "restore", doc.docId, "--scope", scope];
      const title = hidden ? t("wRestore", doc.title) : t("wHide", doc.title);
      this.ask({ title, runner: "cli", argv, undo, yOnly: false, page: "library", doneText: title });
    } else if (key.name === "E") {
      const dir = this.directoryOf(doc);
      if (dir === null) return;
      this.ask({
        title: t("wExclude", tilde(m, dir)),
        runner: "cli",
        argv: ["exclude", "add", dir],
        toggle: { label: t("wHideIngested"), flag: "--hide-ingested", on: true },
        yOnly: false,
        page: "library",
        doneText: t("wExclude", tilde(m, dir)),
      });
    }
  }

  /** The directory a document's file lies in, from its label: under home for user, under the project root. */
  private directoryOf(doc: DocJson): string | null {
    const dir = documentParentDir(doc, this.model.homeDir, this.projectRoot);
    if (dir === null) {
      this.model.status = { text: this.model.t("failed", this.model.t("kExclude")), kind: "fail" };
      return null;
    }
    return dir;
  }

  private sessionsKey(key: Key): void {
    const m = this.model;
    const page = m.sessions;
    const session = page.list?.[page.sel];
    if (key.name === "enter" && session && page.layer === "list") {
      void this.openReader(session);
      return;
    }
    if (key.name === "t") {
      const id = page.layer === "reader" ? page.reader?.session.session : session?.session;
      const task = id ? page.links[id] : undefined;
      if (task) void this.jumpToTask(task);
      return;
    }
    if (page.layer === "reader") return;
    if (key.name === "h") {
      const at = HARNESS_FILTERS.indexOf(page.harness as (typeof HARNESS_FILTERS)[number]);
      page.harness = HARNESS_FILTERS[(at + 1) % HARNESS_FILTERS.length] ?? null;
    } else if (key.name === "left" || key.name === "right") {
      page.range = (page.range + (key.name === "right" ? 1 : RANGES.length - 1)) % RANGES.length;
    } else if (key.name === "s") {
      m.prompt = {
        label: `${m.glyphs.prompt} `,
        input: { text: page.query, cursor: page.query.length },
        purpose: "query",
      };
      return;
    } else return;
    page.sel = 0;
    page.view.top = 0;
    void this.loadSessions();
  }

  private promptKey(key: Key): void {
    const m = this.model;
    const prompt = m.prompt;
    if (prompt === null) return;
    if (key.name === "escape") {
      if (prompt.input.text !== "" && prompt.purpose === "add") prompt.input = { text: "", cursor: 0 };
      else m.prompt = null;
      return;
    }
    if (key.name === "enter") {
      const text = prompt.input.text.trim();
      m.prompt = null;
      if (prompt.purpose === "query") {
        m.sessions.query = text;
        m.sessions.sel = 0;
        void this.loadSessions();
        return;
      }
      if (text === "") return;
      // Explorer's "Copy as path" and a path dropped on Windows Terminal come in double quotes, which no Windows file
      // name can hold: one surrounding pair is taken off.
      const path = /^"[^"]+"$/u.test(text) ? text.slice(1, -1) : text;
      const dir = path.startsWith("~/") || path.startsWith("~\\") ? join(m.homeDir, path.slice(2)) : path;
      this.ask({
        title: m.t("wAdd", path),
        runner: "cli",
        argv: ["ingest", dir],
        tier: { chosen: null },
        yOnly: false,
        page: "library",
        doneText: m.t("wAdd", path),
      });
      return;
    }
    prompt.input = editInput(prompt.input, key);
  }

  // ---------------------------------------------------------------------------
  // Confirmation and writes
  // ---------------------------------------------------------------------------

  private ask(confirm: Confirm): void {
    this.model.confirm = confirm;
    // Not confirmable until a frame has shown it: a y typed in the same burst as the key that opened it does nothing.
    this.confirmShown = false;
  }

  /** The command line the bar shows for a confirmation: the same argv confirmKey runs. */
  static commandLine(confirm: Confirm): string {
    return `${confirm.runner === "cli" ? "agent-whisker" : "taskstate"} ${shellQuote(confirmArgv(confirm))}`;
  }

  private confirmKey(key: Key): void {
    const m = this.model;
    const confirm = m.confirm;
    if (confirm === null) return;
    if (key.name === "n" || key.name === "escape") {
      m.confirm = null;
      return;
    }
    if (key.name === "space" && confirm.toggle) {
      confirm.toggle.on = !confirm.toggle.on;
      return;
    }
    if (confirm.tier && (key.name === "o" || key.name === "p")) {
      confirm.tier.chosen = key.name === "o" ? "open" : "personal";
      return;
    }
    const yes = key.name === "y" || (key.name === "enter" && !confirm.yOnly);
    if (!yes) return;
    if (confirm.tier && confirm.tier.chosen === null) return;
    if (!this.confirmShown) return;
    m.confirm = null;
    void this.write(confirm);
  }

  private async write(confirm: Confirm): Promise<void> {
    const m = this.model;
    const argv = confirmArgv(confirm);
    const command = App.commandLine(confirm);
    m.status = { text: m.t("running", command), kind: "busy" };
    this.onChange();
    const result = confirm.runner === "cli" ? await this.call("cli", argv) : await this.call("taskstate", argv, false);
    m.audit.push({ command, ok: result.ok });
    if (!result.ok) {
      m.status = { text: m.t("failed", `${result.code}: ${result.message}`), kind: "fail" };
      return;
    }
    if (confirm.page === "library")
      m.library.last = confirm.undo ? { argv, undo: confirm.undo, title: confirm.doneText } : null;
    await this.load(confirm.page);
    if (confirm.page === "library") await this.loadStatus();
    m.status = { text: `${confirm.undo ? `u ${m.t("kUndo")} · ` : ""}${m.t("done", confirm.doneText)}`, kind: "ok" };
  }

  private undo(): void {
    const m = this.model;
    const last = m.library.last;
    if (last === null) {
      m.status = { text: m.t("nothingToUndo"), kind: "info" };
      return;
    }
    m.library.last = null;
    const command = `agent-whisker ${shellQuote(last.undo)}`;
    void (async () => {
      const result = await this.call("cli", last.undo);
      m.audit.push({ command, ok: result.ok });
      m.status = result.ok
        ? { text: m.t("undone", last.title), kind: "ok" }
        : { text: m.t("failed", result.ok ? "" : result.message), kind: "fail" };
      await this.load("library");
    })();
  }

  // ---------------------------------------------------------------------------
  // The search overlay
  // ---------------------------------------------------------------------------

  private openSearch(): void {
    this.model.search = {
      input: { text: "", cursor: 0 },
      mode: "library",
      real: false,
      hits: null,
      avoided: null,
      sel: 0,
      error: null,
    };
  }

  private searchKey(key: Key): void {
    const m = this.model;
    const search = m.search;
    if (search === null) return;
    if (key.name === "escape") {
      if (search.input.text !== "") {
        search.input = { text: "", cursor: 0 };
        search.hits = null;
      } else m.search = null;
      return;
    }
    if (key.ctrl && key.name === "k") {
      m.search = null;
      return;
    }
    if (key.name === "tab") {
      search.mode = search.mode === "library" ? "sessions" : "library";
      this.scheduleSearch(0, false);
      return;
    }
    if (key.name === "down" || key.name === "up") {
      search.sel = Math.max(0, Math.min((search.hits?.length ?? 1) - 1, search.sel + (key.name === "down" ? 1 : -1)));
      return;
    }
    if (key.name === "enter") {
      this.scheduleSearch(0, true);
      return;
    }
    const before = search.input.text;
    search.input = editInput(search.input, key);
    if (search.input.text !== before) this.scheduleSearch(SEARCH_DEBOUNCE_MS, false);
  }

  private scheduleSearch(ms: number, real: boolean): void {
    if (this.searchTimer !== null) this.timers.clearTimeout(this.searchTimer);
    this.searchTimer = this.timers.setTimeout(() => {
      this.searchTimer = null;
      void this.runSearch(real);
    }, ms);
  }

  private async runSearch(real: boolean): Promise<void> {
    const search = this.model.search;
    if (search === null) return;
    const text = search.input.text.trim();
    if (text === "") {
      search.hits = null;
      this.onChange();
      return;
    }
    search.real = real;
    if (search.mode === "library") {
      const answer = await this.call(
        "cli",
        text.startsWith("-")
          ? ["search", "--limit", "10", ...(real ? [] : ["--no-rerank"]), "--", text]
          : ["search", text, "--limit", "10", ...(real ? [] : ["--no-rerank"])],
      );
      if (this.model.search !== search) return;
      if (!answer.ok) {
        search.error = answer.message;
        search.hits = [];
        return;
      }
      const json = answer.json as {
        hits?: { title: string; tier: string; text: string; source: string }[];
        avoided?: { removed: number; excluded: number };
      };
      search.error = null;
      search.hits = (json.hits ?? []).map((hit) => ({
        title: hit.title,
        tier: hit.tier,
        text: hit.text,
        source: hit.source,
      }));
      search.avoided = json.avoided ?? null;
    } else {
      const answer = await this.call(
        "cli",
        text.startsWith("-")
          ? ["sessions", "search", "--limit", "10", "--", text]
          : ["sessions", "search", text, "--limit", "10"],
      );
      if (this.model.search !== search) return;
      if (!answer.ok) {
        search.error = answer.message;
        search.hits = [];
        return;
      }
      const hits = (answer.json as { hits?: SessionJson[] }).hits ?? [];
      search.error = null;
      search.avoided = null;
      search.hits = hits.map((hit) => ({
        title: hit.title,
        tier: hit.harness,
        text: hit.excerpt ?? "",
        source: hit.session,
      }));
    }
    search.sel = Math.min(search.sel, Math.max(0, search.hits.length - 1));
  }

  // ---------------------------------------------------------------------------
  // View
  // ---------------------------------------------------------------------------

  /** Changes the size; the next view lays everything out again. */
  resize(cols: number, rows: number): void {
    this.model.cols = cols;
    this.model.rows = rows;
    if (cols < WIDE_COLS) this.model.right = false;
  }

  /** The whole screen as rows, exactly model.rows of them. */
  view(): Row[] {
    const m = this.model;
    const { cols, rows } = m;
    const a = m.paint.ambiguous;
    if (cols < MIN_COLS || rows < MIN_ROWS) {
      const out: Row[] = [];
      for (let r = 0; r < rows; r++)
        out.push(r === Math.floor(rows / 2) ? fitRow(centered(m.t("tooSmall"), cols, a), cols, a) : []);
      return out.map((row) => fitRow(row, cols, a));
    }
    const nowMs = this.now();
    const wide = cols >= WIDE_COLS;
    const leftWidth = Math.floor(cols * 0.44);
    const rightWidth = cols - leftWidth - displayWidth(m.glyphs.vline, a);
    const split =
      wide && (m.page === "tasks" || m.page === "library" || m.page === "sessions") && m.search === null && !m.help;
    const bottom = this.bottomRows(cols);
    const bodyHeight = Math.max(0, rows - 2 - bottom.length);
    const hline = m.glyphs.hline;
    const sepRow = (cross: string): Row => [
      {
        text: split ? `${rule(hline, leftWidth, a)}${cross}${rule(hline, rightWidth, a)}` : rule(hline, cols, a),
        style: { dim: true },
      },
    ];
    let body: Row[];
    if (m.help) body = this.helpRows(cols);
    else if (m.search !== null) body = this.searchRows(cols, bodyHeight);
    else if (split) {
      const [left, right] = this.splitPanes(leftWidth, rightWidth, bodyHeight, nowMs);
      body = besideRows(left, right, leftWidth, rightWidth, bodyHeight, m.glyphs.vline, a);
    } else body = this.singleRows(cols, bodyHeight, nowMs);
    const out: Row[] = [this.tabsRow(cols), sepRow(m.glyphs.cross)];
    for (let r = 0; r < bodyHeight; r++) out.push(body[r] ?? []);
    out.push(...bottom);
    return out.map((row) => fitRow(row, cols, a));
  }

  private tabsRow(cols: number): Row {
    const m = this.model;
    const a = m.paint.ambiguous;
    const narrow = cols < 72;
    const labels = [
      m.t("tabTasks"),
      m.t("tabLibrary"),
      m.t("tabSessions"),
      m.t("tabAgents"),
      narrow ? m.t("tabDoctorShort") : m.t("tabDoctor"),
    ];
    const spans: Span[] = narrow ? [] : [{ text: ` ${m.t("appName")} `, style: { bold: true } }];
    labels.forEach((label, index) => {
      const current = PAGES[index] === m.page;
      const text = narrow ? `${index + 1}${label}` : `${index + 1} ${label}`;
      spans.push({ text: current ? `[${text}]` : ` ${text} `, style: current ? { bold: true, inverse: true } : {} });
      if (!narrow) spans.push({ text: " " });
    });
    const used = displayWidth(spans.map((s) => s.text).join(""), a);
    const right = narrow ? "^K" : `^K ${m.t("trySearch")}${m.store?.project ? `   ${m.store.project}` : ""}`;
    const gap = cols - used - displayWidth(right, a) - 1;
    if (gap > 0) spans.push({ text: " ".repeat(gap) }, { text: right, style: { dim: true } });
    return spans;
  }

  private splitPanes(leftWidth: number, rightWidth: number, height: number, nowMs: number): [Row[], Row[]] {
    const m = this.model;
    if (m.page === "tasks") {
      const right =
        m.tasks.layer === "expectation"
          ? scroll(expectationRows(m, rightWidth), m.tasks.detailView.top, height)
          : taskDetailRows(m, rightWidth, height, m.right || m.tasks.layer !== "list");
      return [taskListRows(m, leftWidth, height, nowMs), right];
    }
    if (m.page === "library")
      return [
        libraryListRows(m, leftWidth, height),
        libraryDetailRows(m, rightWidth, m.right || m.library.layer === "detail"),
      ];
    const reader = m.sessions.reader;
    return [
      sessionListRows(m, leftWidth, height, nowMs),
      reader === null ? [] : scroll(readerRows(m, rightWidth, m.sessions.layer === "reader"), reader.top, height),
    ];
  }

  private singleRows(cols: number, height: number, nowMs: number): Row[] {
    const m = this.model;
    if (m.page === "tasks") {
      if (m.tasks.layer === "expectation") return scroll(expectationRows(m, cols), m.tasks.detailView.top, height);
      if (m.tasks.layer === "detail") return taskDetailRows(m, cols, height, false);
      return taskListRows(m, cols, height, nowMs);
    }
    if (m.page === "library")
      return m.library.layer === "detail" ? libraryDetailRows(m, cols, false) : libraryListRows(m, cols, height);
    if (m.page === "sessions") {
      const reader = m.sessions.reader;
      if (m.sessions.layer === "reader" && reader !== null)
        return scroll(readerRows(m, cols, false), reader.top, height);
      return sessionListRows(m, cols, height, nowMs);
    }
    if (m.page === "agents") return agentsRows(m, cols, height);
    return doctorRows(m, cols, height);
  }

  private searchRows(cols: number, height: number): Row[] {
    const m = this.model;
    const search = m.search;
    if (search === null) return [];
    const a = m.paint.ambiguous;
    const view = m.store?.project ? `${m.store.project}+${m.t("viewUser")}` : m.t("viewUser");
    const rows: Row[] = [
      fitRow(
        [
          { text: ` ${m.t("searchTitle", `${m.glyphs.personal} personal`, view)}`, style: { bold: true } },
          {
            text: `  [${search.mode === "library" ? m.t("searchLibrary") : m.t("searchSessions")}]`,
            style: { dim: true },
          },
        ],
        cols,
        a,
      ),
      inputRow(` ${m.glyphs.prompt} `, search.input, cols, a),
      [{ text: rule(m.glyphs.hline, cols, a), style: { dim: true } }],
    ];
    const foot: Row[] = [];
    if (search.avoided && search.mode === "library")
      foot.push(line(` ${m.t("searchAvoided", search.avoided.removed, search.avoided.excluded)}`, { dim: true }));
    foot.push(line(` ${search.real ? m.t("searchReal") : m.t("searchTyping")}`, { dim: true }));
    const room = height - rows.length - foot.length;
    const hits: Row[] = [];
    if (search.error !== null) hits.push(line(` ${m.t("failed", search.error)}`, { fg: "red" }));
    else if (search.hits !== null && search.hits.length === 0) hits.push(line(` ${m.t("searchNone")}`, { dim: true }));
    for (const [index, hit] of (search.hits ?? []).entries()) {
      const selected = index === search.sel;
      const glyph = search.mode === "library" ? (hit.tier === "open" ? m.glyphs.open : m.glyphs.personal) : hit.tier;
      const head = fitRow(
        [
          { text: `${selected ? m.glyphs.cursor : " "}${index + 1} ${glyph} ` },
          { text: hit.title || hit.source, style: { bold: true } },
        ],
        cols,
        a,
      );
      hits.push(selected ? head.map((span) => ({ text: span.text, style: { ...span.style, inverse: true } })) : head);
      const excerpt = hit.text.replace(/\s+/gu, " ").trim();
      if (excerpt) hits.push(...wrapped(`${m.glyphs.more}${excerpt}`, cols, a, { dim: true }, 3).slice(0, 1));
    }
    return [
      ...rows,
      ...hits.slice(0, Math.max(0, room)),
      ...Array.from({ length: Math.max(0, room - hits.length) }, () => [] as Row),
      ...foot,
    ];
  }

  private helpRows(cols: number): Row[] {
    const m = this.model;
    const rows: Row[] = [line(` ${m.t("helpTitle")} · ${m.t("helpClose")}`, { bold: true })];
    for (const hint of this.hints())
      rows.push(
        fitRow(
          [{ text: `  ${hint.key.padEnd(8)}`, style: { bold: true } }, { text: hint.label }],
          cols,
          m.paint.ambiguous,
        ),
      );
    rows.push(line("  ^C      quit · ^Z suspend · Esc back", { dim: true }));
    return rows;
  }

  /** The hints of the current layer, by priority. */
  hints(): Hint[] {
    const m = this.model;
    const t = m.t;
    const layer = this.layer();
    const common: Hint[] = [
      { key: "j/k", label: t("kMove"), prio: 5 },
      { key: "^K", label: t("kSearch"), prio: 6 },
      { key: "1-5", label: t("kPages"), prio: 3 },
      { key: "r", label: t("kRefresh"), prio: 1 },
      { key: "q", label: t("kQuit"), prio: 2 },
    ];
    const back: Hint = { key: "Esc", label: t("kBack"), prio: 8 };
    if (m.page === "tasks") {
      const writes: Hint[] = [
        { key: "H", label: t("kHold"), prio: 7 },
        { key: "P", label: t("kPark"), prio: 7 },
        { key: "C", label: t("kClose"), prio: 7 },
      ];
      if (layer === "list")
        return [
          { key: "↵", label: t("kOpen"), prio: 9 },
          ...writes,
          ...common,
          ...(m.cols >= WIDE_COLS ? [{ key: "Tab", label: t("kPane"), prio: 4 }] : []),
        ];
      if (layer === "detail")
        return [
          { key: "↵", label: t("kLog"), prio: 9 },
          ...writes,
          back,
          { key: "s", label: t("kJumpSession"), prio: 4 },
          ...common,
        ];
      return [
        { key: "[/]", label: t("kMove"), prio: 9 },
        { key: "s", label: t("kJumpSession"), prio: 6 },
        back,
        ...common,
      ];
    }
    if (m.page === "library")
      return [
        { key: "x", label: t("kHide"), prio: 9 },
        { key: "u", label: t("kUndo"), prio: 8 },
        { key: "E", label: t("kExclude"), prio: 8 },
        { key: "A", label: t("kAdd"), prio: 6 },
        { key: "←→", label: t("kFacet"), prio: 7 },
        ...(layer === "detail" ? [back] : [{ key: "↵", label: t("kOpen"), prio: 5 }]),
        ...common,
      ];
    if (m.page === "sessions") {
      if (layer === "reader")
        return [
          { key: "j/k", label: t("kScroll"), prio: 9 },
          { key: "t", label: t("kJumpTask"), prio: 8 },
          back,
          ...common.slice(1),
        ];
      return [
        { key: "↵", label: t("kRead"), prio: 9 },
        { key: "t", label: t("kJumpTask"), prio: 8 },
        { key: "h", label: t("kHarness"), prio: 7 },
        { key: "←→", label: t("kRange"), prio: 7 },
        { key: "s", label: t("kFilter"), prio: 6 },
        ...common,
      ];
    }
    if (m.page === "doctor") return [{ key: "D", label: t("kDoctor"), prio: 9 }, ...common];
    return common;
  }

  private bottomRows(cols: number): Row[] {
    const m = this.model;
    const a = m.paint.ambiguous;
    const hline: Row = [{ text: rule(m.glyphs.hline, cols, a), style: { dim: true } }];
    if (m.confirm !== null) {
      const confirm = m.confirm;
      const rows: Row[] = [hline, fitRow(line(` ${confirm.title}`, { bold: true }), cols, a)];
      if (confirm.toggle)
        rows.push(
          fitRow(
            [
              { text: ` [${confirm.toggle.on ? "x" : " "}] ${confirm.toggle.label}   ` },
              { text: m.t("confirmToggle"), style: { dim: true } },
            ],
            cols,
            a,
          ),
        );
      if (confirm.tier) {
        const chosen = confirm.tier.chosen;
        rows.push(
          fitRow(
            [
              { text: ` ${m.t("confirmChoose")}   ` },
              { text: `${m.glyphs.open} open`, style: chosen === "open" ? { inverse: true } : { dim: true } },
              { text: "  " },
              {
                text: `${m.glyphs.personal} personal`,
                style: chosen === "personal" ? { inverse: true } : { dim: true },
              },
            ],
            cols,
            a,
          ),
        );
      }
      // The command is wrapped, never cut: what is confirmed is the whole command.
      for (const piece of wrap(`$ ${App.commandLine(confirm)}`, cols - 1, a))
        rows.push(line(` ${piece}`, { bold: true }));
      rows.push(
        fitRow(
          [
            { text: ` ${confirm.yOnly ? m.t("confirmYesOnly") : m.t("confirmYes")}   `, style: { bold: true } },
            { text: m.t("confirmNo"), style: { dim: true } },
          ],
          cols,
          a,
        ),
      );
      // A command too long for this screen cannot be confirmed here: the bar says so and y does nothing.
      this.confirmShown = rows.length <= m.rows - 2;
      if (!this.confirmShown)
        return [
          hline,
          fitRow(line(` ${m.t("confirmTooLong")}`, { fg: "yellow" }), cols, a),
          fitRow(line(` ${m.t("confirmNo")}`, { dim: true }), cols, a),
        ];
      return rows;
    }
    if (m.prompt !== null)
      return [
        hline,
        inputRow(` ${m.prompt.label}`, m.prompt.input, cols, a),
        fitRow(line(` ↵   Esc ${m.t("kBack")}`, { dim: true }), cols, a),
      ];
    const status = m.status;
    const busy = this.pending > 0 && status?.kind !== "paused";
    const statusRow: Row = busy
      ? line(` ${m.glyphs.busy} ${status?.kind === "busy" ? status.text : m.t("loading")}`, { dim: true })
      : status === null
        ? []
        : [
            {
              text: ` ${status.kind === "ok" ? m.glyphs.ok : status.kind === "fail" ? m.glyphs.fail : status.kind === "paused" ? m.glyphs.paused : " "} `,
              style:
                status.kind === "fail"
                  ? { fg: "red" }
                  : status.kind === "ok"
                    ? { fg: "green" }
                    : status.kind === "paused"
                      ? { fg: "yellow" }
                      : { dim: true },
            },
            { text: status.text, style: { dim: true } },
          ];
    return [
      hline,
      fitRow(statusRow, cols, a),
      hintBar(m.search ? this.searchHints() : this.hints(), cols, a, m.t("more")),
    ];
  }

  private searchHints(): Hint[] {
    const t = this.model.t;
    return [
      { key: "↵", label: t("searchReal").split(":")[0] ?? "", prio: 9 },
      { key: "Tab", label: `${t("searchLibrary")}/${t("searchSessions")}`, prio: 7 },
      { key: "↑↓", label: t("kMove"), prio: 6 },
      { key: "Esc", label: t("kBack"), prio: 8 },
    ];
  }
}

/** rows from top, height of them (top clamped so the last screenful stays full). */
function scroll(rows: Row[], top: number, height: number): Row[] {
  const start = Math.max(0, Math.min(top, rows.length - height));
  return rows.slice(start, start + height);
}

function centered(text: string, cols: number, ambiguous: Ambiguous): Row {
  const w = displayWidth(text, ambiguous);
  return [{ text: " ".repeat(Math.max(0, Math.floor((cols - w) / 2))) + text, style: { bold: true } }];
}
