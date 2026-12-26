const WRAPPER = "/.local/bin/agent-whisker";
const TIMEOUT_MS = 10000;
const LIMIT = 200;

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

export function outcomeOf({ wrapperText, result, rejection }) {
  if (wrapperText === null) return { kind: "missing" };
  if (rejection !== undefined) return { kind: "failed", message: clip(reasonOf(rejection)) || "no reason given" };
  if (isObject(result) && typeof result.code === "number") {
    if (result.code !== 0) {
      // An initial blank line must not hide the reason.
      const stderr = String(result.stderr ?? "").trimStart();
      const first = stderr.split("\n")[0] ?? "";
      return { kind: "exit", code: result.code, stderr: clip(first.trimEnd()) };
    }
    return { kind: "answer", stdout: String(result.stdout ?? "") };
  }
  return { kind: "failed", message: "unrecognised exec result" };
}

export function linesOf(outcome, { project, timeOf }) {
  try {
    return linesFor(outcome, project, timeOf);
  } catch {
    // A render exception would leave the app's old view in place.
    return [unrecognisedLine()];
  }
}

/**
 * herdr-app check renders once, without later async updates: a loading-only render would not check actual rows, and
 * checks must not run agent-whisker. The answer exercises all three tones.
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

function answerLines(status, project, timeOf) {
  if (!status.initialised) {
    return [line("Directory", `${status.home} is not initialised; run: agent-whisker init`, "warn")];
  }
  const lines = [line("Directory", status.home, "normal")];
  if (status.error !== null) {
    // Service status stays readable while the store is unavailable.
    lines.push(line("Status", `cannot be opened now: ${status.error}`, "error"));
  } else {
    lines.push(
      status.device === null ? line("Device", "unavailable", "warn") : line("Device", status.device, "normal"),
    );
    lines.push(projectLine(status.project, project));
    lines.push(indexLine(status.index));
  }
  lines.push(serviceLine(status.service, timeOf));
  return lines;
}

/** Only an asked call passed --cwd, so only then does the answer's project describe the focused terminal. */
function projectLine(found, project) {
  if (project === "remote") return line("Project", "not checked: the focused terminal is on another machine", "normal");
  if (project !== "asked") return line("Project", "not checked: no focused terminal on this device", "normal");
  if (found === null) return line("Project", "no project for this directory", "warn");
  return line("Project", found.name === "" ? found.id : found.name, "normal");
}

function indexLine(index) {
  if (index === null) return line("Index", "not built yet; the first search builds it", "normal");
  let value = `${index.documents} document${index.documents === 1 ? "" : "s"}`;
  if (index.failed > 0) value += `, ${index.failed} failed`;
  if (!index.finished) value += " (last sync not finished)";
  return line("Index", value, index.failed > 0 || !index.finished ? "warn" : "normal");
}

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

/** Poor time formatting must not erase the entire dialog. */
function clockOf(ms, timeOf) {
  try {
    const text = typeof timeOf === "function" ? timeOf(ms) : undefined;
    return typeof text === "string" ? text : String(ms);
  } catch {
    return String(ms);
  }
}

/**
 * Schema 1 adds fields without changing meanings. Extra fields are ignored, since the wrapper's checkout and the copied
 * mod may be of different versions.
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

function unrecognisedLine() {
  return line("Status", "unrecognised output from agent-whisker status", "error");
}

function line(label, value, tone) {
  return { label, value, tone };
}

function isObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isString(value) {
  return typeof value === "string";
}

function isCount(value) {
  return Number.isInteger(value) && value >= 0;
}

function isNullOr(value, check) {
  return value === null || check(value);
}

function reasonOf(rejection) {
  try {
    if (isObject(rejection) && typeof rejection.message === "string") return rejection.message.trim();
    return String(rejection).trim();
  } catch {
    // String() can throw TypeError for values such as objects without prototypes.
    return "";
  }
}

/** By code points, so that a character such as an emoji is not split. */
function clip(text) {
  const chars = Array.from(text);
  return chars.length <= LIMIT ? text : chars.slice(0, LIMIT).join("");
}
