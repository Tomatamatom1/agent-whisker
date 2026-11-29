// Pure Herdr status presentation: construct commands, classify outcomes and build rows.
// Never execute commands or read focus; no memory-approval interface.
/** Fixed relative launcher-wrapper path. */
const WRAPPER = "/.local/bin/agent-whisker";
/** Status-call timeout in milliseconds. */
const TIMEOUT_MS = 10000;
/** Maximum error-description characters. */
const LIMIT = 200;

/** Build a read-only status call from local focus, returning arguments/project source. No execution or exceptions. */
export function callOf({ home, focus, spaces }) {
  const wrapper = `${home}${WRAPPER}`;
  const call = (args, project) => ({ wrapper, command: wrapper, args, timeoutMs: TIMEOUT_MS, project });
  const cwd = isObject(focus) ? focus.cwd : null;
  if (typeof cwd !== "string" || cwd === "") return call(["status", "--json"], "none");
  const space = Array.isArray(spaces) ? spaces.find((each) => isObject(each) && each.id === focus.space) : undefined;
  if (!isObject(space)) return call(["status", "--json"], "none");
  if (space.machine === null) return call(["status", "--json", "--cwd", cwd], "asked");
  if (typeof space.machine === "string") return call(["status", "--json"], "remote");
  return call(["status", "--json"], "none");
}

/**
 * Classify one call, using only inputs actually produced: wrapperText from readTextFile,
 * exec result { code, stdout, stderr }, or any rejection reason. Evaluate in order:
 * - null wrapperText: missing (do not exec).
 * - rejection supplied: failed with a stringified message capped at 200 characters, or an
 *   unspecified-reason fallback if empty/unstringifiable; covers timeout, spawn and connection failures.
 * - numeric nonzero result.code: exit with code and first stderr line after leading whitespace, capped at 200.
 * - zero code: answer with unchanged stdout; linesOf validates its contents.
 * - missing/malformed result: failed with an unrecognized-result message.
 * No side effects or exceptions.
 */
export function outcomeOf({ wrapperText, result, rejection }) {
  if (wrapperText === null) return { kind: "missing" };
  if (rejection !== undefined) return { kind: "failed", message: clip(reasonOf(rejection)) || "no reason given" };
  if (isObject(result) && typeof result.code === "number") {
    if (result.code !== 0) {
      // Trim leading whitespace before taking stderr's first line so an initial blank line does not hide the reason.
      const stderr = String(result.stderr ?? "").trimStart();
      const first = stderr.split("\n")[0] ?? "";
      return { kind: "exit", code: result.code, stderr: clip(first.trimEnd()) };
    }
    return { kind: "answer", stdout: String(result.stdout ?? "") };
  }
  return { kind: "failed", message: "unrecognised exec result" };
}

/**
 * Build display-ordered [{ label, value, tone }] with normal/warn/error tones for main.js colors.
 * outcome comes from outcomeOf or { kind: loading }; project is asked/remote/none from callOf,
 * with unknown values treated as none. timeOf converts Unix ms to HH:MM:SS; fall back to raw ms
 * if it throws or returns a non-string. Loading/missing/failed/exit/unrecognized outcomes produce
 * a single status row. Valid answers list home, status (only if unavailable), device, project,
 * index and service. Catch unexpected errors into an unrecognized row so the dialog always renders. No side effects.
 */
export function linesOf(outcome, { project, timeOf }) {
  try {
    return linesFor(outcome, project, timeOf);
  } catch {
    // Unexpected input missed by validation still gets a fallback row: a render exception would leave the app's old view in place.
    return [unrecognisedLine()];
  }
}

/**
 * Frozen synthetic { outcome, project } used during checks through the same renderer as real data.
 * The valid answer exercises all tones: normal home/device/index, warning unregistered project,
 * and service error with last-round code. herdr-app check loads/renders once, without later async
 * updates; a loading-only render would not check actual rows, and checks must not run agent-whisker.
 */
export const SAMPLE = Object.freeze({
  outcome: Object.freeze({
    kind: "answer",
    stdout: JSON.stringify({
      schema: 1,
      home: "/home/sample/.agent-whisker",
      initialised: true,
      device: "sample-device",
      project: null,
      index: { documents: 12, failed: 0, finished: true },
      service: { running: true, lastRunMs: 1794000000000, lastError: "Busy" },
      error: null,
    }),
  }),
  project: "asked",
});

/** Dispatch linesOf by outcome kind; linesOf catches exceptions. */
function linesFor(outcome, project, timeOf) {
  if (!isObject(outcome)) return [unrecognisedLine()];
  switch (outcome.kind) {
    case "loading":
      return [line("Status", "loading…", "normal")];
    case "missing":
      return [
        line("Status", "the agent-whisker launcher was not found; run: agent-whisker install --apply wrapper", "error"),
      ];
    case "failed":
      return [line("Status", `agent-whisker did not answer: ${String(outcome.message ?? "")}`, "error")];
    case "exit": {
      // If stderr is empty, show the exit code rather than leaving the row blank.
      const said = typeof outcome.stderr === "string" && outcome.stderr !== "";
      return [
        line(
          "Status",
          said ? outcome.stderr : `agent-whisker exited with code ${String(outcome.code)} and said nothing`,
          "error",
        ),
      ];
    }
    case "answer": {
      const status = typeof outcome.stdout === "string" ? parseStatus(outcome.stdout) : null;
      return status === null ? [unrecognisedLine()] : answerLines(status, project, timeOf);
    }
    default:
      return [unrecognisedLine()];
  }
}

/** Rows for a validated status answer in display order; parseStatus already checked the shape. */
function answerLines(status, project, timeOf) {
  // Uninitialized: show only the warning home row; the service cannot be running, so do not repeat that.
  if (!status.initialised) {
    return [line("Directory", `${status.home} is not initialised; run: agent-whisker init`, "warn")];
  }
  const lines = [line("Directory", status.home, "normal")];
  if (status.error !== null) {
    // Unavailable store: device/project/index are null and omitted; service status remains readable and is still shown.
    lines.push(line("Status", `cannot be opened now: ${status.error}`, "error"));
  } else {
    // A null device normally has an identity error code; if both are null, report the device as unavailable anyway.
    lines.push(
      status.device === null ? line("Device", "unavailable", "warn") : line("Device", status.device, "normal"),
    );
    lines.push(projectLine(status.project, project));
    lines.push(indexLine(status.index));
  }
  lines.push(serviceLine(status.service, timeOf));
  return lines;
}

/** Project row. Trust JSON project only for asked; remote/none omit --cwd and do not describe the focused terminal. */
function projectLine(found, project) {
  if (project === "remote") return line("Project", "not checked: the focused terminal is on another machine", "normal");
  if (project !== "asked") return line("Project", "not checked: no focused terminal on this device", "normal");
  if (found === null) return line("Project", "no project for this directory", "warn");
  // A missing name is an empty string, not null; use the ID instead.
  return line("Project", found.name === "" ? found.id : found.name, "normal");
}

/** Index row: failures or unfinished sync warn. An unbuilt index is normal; the first search builds it. */
function indexLine(index) {
  if (index === null) return line("Index", "not built yet; the first search builds it", "normal");
  let value = `${index.documents} document${index.documents === 1 ? "" : "s"}`;
  if (index.failed > 0) value += `, ${index.failed} failed`;
  if (!index.finished) value += " (last sync not finished)";
  return line("Index", value, index.failed > 0 || !index.finished ? "warn" : "normal");
}

/**
 * Service row: running is normal, with last-round time if available (a fresh service may have none).
 * Stopped warns and omits that time. A last-round error appends its code and makes the whole row
 * an error regardless of running state.
 */
function serviceLine(service, timeOf) {
  let value;
  let tone = "normal";
  if (!service.running) {
    value = "not running";
    tone = "warn";
  } else if (service.lastRunMs === null) {
    value = "running, first run not finished yet";
  } else {
    value = `running, last run ${clockOf(service.lastRunMs, timeOf)}`;
  }
  if (service.lastError !== null) {
    value += `, last error ${service.lastError}`;
    tone = "error";
  }
  return line("Service", value, tone);
}

/**
 * Call main.js timeOf, falling back to milliseconds on errors/non-strings; poor time formatting must not erase the
 * entire dialog.
 */
function clockOf(ms, timeOf) {
  try {
    const text = typeof timeOf === "function" ? timeOf(ms) : undefined;
    return typeof text === "string" ? text : String(ms);
  } catch {
    return String(ms);
  }
}

/**
 * Parse status stdout, returning null for invalid JSON, non-object values, schema other than 1,
 * or malformed expected fields. Schema 1 adds fields without changing meanings; malformed values
 * are broken output and must not reach rendering. Ignore extra top-level/nested project/index/
 * service fields, since the wrapper's checkout and copied mod may have different versions.
 * Return only fields used here.
 */
function parseStatus(stdout) {
  let value;
  try {
    value = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!isObject(value) || value.schema !== 1) return null;
  const { home, initialised, device, project, index, service, error } = value;
  if (typeof home !== "string" || typeof initialised !== "boolean") return null;
  if (!isNullOr(device, isString) || !isNullOr(error, isString)) return null;
  if (!isNullOr(project, (p) => isObject(p) && isString(p.id) && isString(p.name))) return null;
  const indexOk = (i) => isObject(i) && isCount(i.documents) && isCount(i.failed) && typeof i.finished === "boolean";
  if (!isNullOr(index, indexOk)) return null;
  if (!isObject(service) || typeof service.running !== "boolean") return null;
  if (!isNullOr(service.lastRunMs, Number.isFinite) || !isNullOr(service.lastError, isString)) return null;
  return {
    home,
    initialised,
    device,
    error,
    project: project === null ? null : { id: project.id, name: project.name },
    index: index === null ? null : { documents: index.documents, failed: index.failed, finished: index.finished },
    service: { running: service.running, lastRunMs: service.lastRunMs, lastError: service.lastError },
  };
}

/** Fallback row for unrecognized status output. */
function unrecognisedLine() {
  return line("Status", "unrecognised output from agent-whisker status", "error");
}

/** One row: label, value and tone. */
function line(label, value, tone) {
  return { label, value, tone };
}

/** Non-null object, excluding arrays. */
function isObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isString(value) {
  return typeof value === "string";
}

/** Nonnegative integer for document/failure counts. */
function isCount(value) {
  return Number.isInteger(value) && value >= 0;
}

/** Whether value is null or passes check. */
function isNullOr(value, check) {
  return value === null || check(value);
}

/** Stringify a rejection: use Error/string message, otherwise String(); return empty if conversion also throws. */
function reasonOf(rejection) {
  try {
    if (isObject(rejection) && typeof rejection.message === "string") return rejection.message.trim();
    return String(rejection).trim();
  } catch {
    // String() can throw TypeError for values such as objects without prototypes.
    return "";
  }
}

/** Cap at 200 Unicode code points via Array.from, without splitting characters such as emoji. */
function clip(text) {
  const chars = Array.from(text);
  return chars.length <= LIMIT ? text : chars.slice(0, LIMIT).join("");
}
