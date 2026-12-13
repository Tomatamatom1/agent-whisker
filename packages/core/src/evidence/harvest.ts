import { isPlainObject } from "../validation.ts";
import type { Extracted, Fact, Relation } from "./types.ts";

const placeholder = /^(?:[-–—_:\s]*|N\/?A|TBD|TODO|待定|待填|…|\.\.\.)$/iu;
const cells = (line: string) =>
  line
    .trim()
    .replace(/^\||\|$/gu, "")
    .split("|")
    .map((s) => s.trim());
const decisionColumn = /^(?:决策(?:内容)?|决定|decision|outcome|不做|deferred|rejected|未采用)$/iu;

export function isNoise(text: string): boolean {
  if (/^\s*#{1,6}\s*(?:决策记录|决策|decision(?:s| (?:log|record))?)\s*$/iu.test(text)) return true;
  if (text.includes("|") && /决策|决定|decision|outcome/iu.test(text)) {
    let header = false;
    let empty = true;
    for (const line of text.split(/\r?\n/u)) {
      if (
        !line.trim() ||
        (/^\s*#{1,6}\s/u.test(line) && !line.includes("|")) ||
        /^(?:决策记录|decision(?:s| (?:log|record))?)$/iu.test(line.trim())
      )
        continue;
      const row = cells(line);
      if (row.length >= 2 && row.some((s) => decisionColumn.test(s))) header = true;
      else if (row.some((s) => !placeholder.test(s))) empty = false;
    }
    if (header && empty) return true;
  }
  if (text.length < 48 || !/[\\/]|\.log\b/iu.test(text)) return false;
  const paths = new Map<string, number>();
  for (const [path] of text.matchAll(
    /(?:[.\w-]{0,90}[\\/]){1,12}[\w-]{1,150}\.(?:log|jsonl|out|txt|ts|py|sh|js)\b/giu,
  )) {
    const count = (paths.get(path) ?? 0) + 1;
    if (count >= 4 && count * path.length >= text.length * 0.42) return true;
    paths.set(path, count);
  }
  return false;
}

const labels: Record<string, Fact["kind"]> = {
  decision: "decision",
  决策: "decision",
  决策记录: "decision",
  决定: "decision",
  finding: "finding",
  发现: "finding",
  结论: "finding",
  constraint: "constraint",
  约束: "constraint",
  rule: "rule",
  规则: "rule",
  reconsider_trigger: "reconsider_trigger",
  重审条件: "reconsider_trigger",
  proposal: "decision",
  提议: "decision",
  建议: "decision",
};
const marker =
  /^(?:>\s*)?(?:[-*+]\s+)?(?:\*\*)?(?:\[!([\w\p{Script=Han}]+)\]|([\w\p{Script=Han}]+)(?:\*\*)?\s*[:：])(?:\*\*)?\s*/iu;
const verb =
  /^(?:(?:we|i|the team|the project)\s+)?(?:(?:have|has|had|now|later|finally|explicitly|decided to|will)\s+)*(do not (?:adopt|use)|decided against|did(?:n['’]t| not) (?:adopt|use|choose)|reject(?:ed)?|declined|ruled out|pass(?:ed)? on|defer(?:red)?|postponed|shelved|adopt(?:ed)?|accepted|chose|selected|approved|revisited|reconsidered|re-?tested|reaffirmed|upheld|superseded|replaced|refined|contradicted|propose(?:d)?|suggest(?:ed)?)\s+(.+)/iu;
const zhVerb =
  /^(?:我们|团队|项目)?(?:最终|决定|明确|后来|仍然|现已|再次|已|继续|暂时)*(没有采用|没采用|未采用|不采用|不再采用|拒绝(?:采用)?|否决|放弃|暂缓(?:采用)?|推迟|延后|决定采用|改用|采用|选择|通过了|重新考虑(?:了)?|重新评估(?:了)?|重审(?:了)?|复测(?:了)?|维持|重申|取代|细化|提议|建议)(.+)/u;
const tentative =
  /^(?:proposal|建议|提议)$|(?:^|\b)(?:might|may|could|would|should|will|intend to|plan to|propos(?:al|e|ed)|suggest(?:ed|ion)?|tentative|draft|if we)\b|建议|提议|拟采用|打算|尚未决定|草案|考虑是否/iu;
const review = /^(?:revisited|reconsidered|re-?tested|重审|复测|重新考虑|重新评估)/iu;

function stanceOf(word: string): Fact["stance"] {
  if (
    /reject|declin|ruled out|pass(?:ed)? on|didn|did not|do not|against|拒绝|否决|放弃|(?:没有|没|未|不|不再)采用/iu.test(
      word,
    )
  )
    return "rejected";
  if (/defer|postpone|shelv|暂缓|推迟|延后/iu.test(word)) return "deferred";
  if (/accept|adopt|chose|select|approv|采用|选择|改用|通过了/iu.test(word)) return "adopted";
  return "observed";
}

function relationOf(action: string): Relation | undefined {
  if (review.test(action)) return "reconsiders";
  if (/reaffirm|upheld|维持|重申/iu.test(action)) return "reaffirms";
  if (/supersede|replac|改用|取代/iu.test(action)) return "supersedes";
  if (/refine|细化/iu.test(action)) return "refines";
  if (/contradict/iu.test(action)) return "contradicts";
  return;
}

function clean(s: string): string {
  return s.replace(/^[\s"'“‘\x60*]+|[.。,:，：；;'"”’\x60*\s]+$/gu, "").trim();
}

function factOf(body: string, label: string): Fact | undefined {
  if (!body || placeholder.test(body) || /[?？]/u.test(body) || /^#{1,6}\s/u.test(body)) return;
  const kind = Object.hasOwn(labels, label) ? labels[label] : undefined;
  const action = verb.exec(body) ?? zhVerb.exec(body);
  const trigger = /^(?:reconsider|revisit)\s+(.+?)\s+(?:when|once|after|if)\s+(.+)/iu.exec(body);
  if (trigger?.[1] && trigger[2])
    return {
      kind: "reconsider_trigger",
      stance: "observed",
      topic: clean(trigger[1]),
      claim: body,
      reconsiderWhen: clean(trigger[2]),
    };
  if (!kind && !action) return;
  const op = action?.[1] ?? "";
  const relation = relationOf(op);
  const subject = (action?.[2] ?? body).replace(/^(?:the )?(?:proposal to |adopting |using )/iu, "");
  const main =
    body.split(/\b(?:because|since|due to|rationale:|reason:)|因为|由于|理由[：:]|原因[：:]/iu, 1)[0] ?? body;
  const proposed =
    tentative.test(label) || tentative.test(main) || (!label && /^(?:adopt|reject|defer)\s/iu.test(body));
  const reason =
    /(?:\b(?:because|since|due to|reason:|rationale:)\s+|(?:因为|由于|原因[是为：:]|理由[：:]))(.+?)(?=(?:[.。;；]\s*(?:reconsider|revisit|重审|重新考虑))|$)/iu.exec(
      body,
    )?.[1];
  const when =
    /(?:\b(?:reconsider|revisit)\s+(?:when|once|after|if)\s+|\buntil\s+|(?:重审条件|重新考虑条件)[:：]\s*|直到)(.+)/iu.exec(
      body,
    )?.[1];
  const conditions = /(?:\b(?:provided that|only if|on condition that)\s+|仅当)(.+)/iu.exec(body)?.[1];
  const named = clean(
    subject
      .replace(
        /^(?:the )?(?:(?:deferral|rejection|adoption|decision) (?:of|to)|decision to (?:defer|adopt|reject))\s+|^(?:对|原定|暂缓|拒绝|不采用|采用)(?=.{2})/iu,
        "",
      )
      .split(
        /\s+(?:because|since|after|until|due to|when|once|rather than|instead of|provided that|only if|with)\s+|[，。；,:：;]|\.\s|因为|由于|直到|仅当/iu,
      )[0] ?? "",
  );
  const code = /(?:\s+([A-Z]\d{1,3})|[（(]([A-Z]\d{1,3})[）)])$/u.exec(named);
  const topic = code ? named.slice(0, code.index).trim() : named;
  const alias = code?.[1] ?? code?.[2];
  if (!topic || topic.length > 160 || !/[a-z\p{Script=Han}\p{L}]/iu.test(topic)) return;
  const other = /\b(?:instead of|rather than)\s+([^.;]+)/iu.exec(body)?.[1];
  const stance = relation === "reaffirms" ? stanceOf(subject) : stanceOf(op);
  return {
    kind: relation === "reconsiders" ? "reconsider_trigger" : (kind ?? "decision"),
    stance:
      kind && kind !== "decision"
        ? "observed"
        : stance === "observed" && kind === "decision" && !relation && !proposed
          ? "adopted"
          : stance,
    topic,
    ...(alias && { aliases: [alias] }),
    claim: body,
    ...(reason && { rationale: clean(reason) }),
    ...(when && { reconsiderWhen: clean(when) }),
    ...(conditions && { conditions: clean(conditions) }),
    ...(other && { alternatives: [clean(other)] }),
    ...(proposed && { proposed: true }),
    ...(relation && { relation }),
  };
}

function tableRow(headers: string[], line: string): Fact | undefined {
  const values = cells(line);
  const value = (name: RegExp) => values[headers.findIndex((s) => name.test(s))];
  const decision = value(decisionColumn);
  if (!decision || placeholder.test(decision)) return;
  const fact = factOf(decision, "decision");
  if (!fact) return;
  const why = value(/^(?:理由|原因|依据|rationale|why|reason)$/iu);
  const condition = value(/^(?:重审条件|什么时候做|重新评估条件|reconsider when|revisit|revisit when)$/iu);
  if (headers.some((s) => /^(?:不做|deferred)$/iu.test(s))) fact.stance = "deferred";
  if (headers.some((s) => /^(?:未采用|rejected)$/iu.test(s))) fact.stance = "rejected";
  const status = value(/^(?:状态|status)$/iu);
  if (why && !placeholder.test(why)) fact.rationale = why;
  if (condition && !placeholder.test(condition)) fact.reconsiderWhen = condition;
  if (status && tentative.test(status)) fact.proposed = true;
  else if (status && stanceOf(status) !== "observed") fact.stance = stanceOf(status);
  return fact;
}

function taskSnapshot(text: string): Extracted[] | undefined {
  if (!/^\s*\{/.test(text) || !text.includes('"expectations"')) return;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return;
  }
  if (
    !isPlainObject(value) ||
    value.schema !== 1 ||
    !isPlainObject(value.task) ||
    typeof value.task.id !== "string" ||
    !Array.isArray(value.expectations)
  )
    return;
  const found: Extracted[] = [];
  let pos = 0,
    byte = 0;
  for (const row of value.expectations) {
    if (
      !isPlainObject(row) ||
      row.withdrawn ||
      typeof row.text !== "string" ||
      typeof row.id !== "string" ||
      !isPlainObject(row.conclusion)
    )
      continue;
    const v = row.conclusion;
    if (
      v.stale !== false ||
      !["met", "not-met"].includes(String(v.verdict)) ||
      !Array.isArray(v.basis) ||
      !v.basis.length
    )
      continue;
    if (
      v.verdict === "met" &&
      (!Array.isArray(row.usable) || !row.usable.some((id) => Array.isArray(v.basis) && v.basis.includes(id)))
    )
      continue;
    const quote = JSON.stringify(row);
    const offset = text.indexOf(quote, pos);
    if (offset < 0) continue;
    const start = byte + Buffer.byteLength(text.slice(pos, offset));
    pos = offset + quote.length;
    byte = start + Buffer.byteLength(quote);
    const claim = `${String(v.verdict)}${v.selfReview === true ? " (self-review)" : ""} — ${row.text}`;
    const fact: Fact = {
      kind: "finding",
      stance: "observed",
      topic: [value.task.id, row.id].join(" "),
      claim,
      rationale: v.basis.join(", "),
    };
    const at = typeof v.at === "string" ? Date.parse(v.at) : Number.NaN;
    found.push({ start, end: byte, fact, ...(Number.isFinite(at) && { timeMs: at }) });
  }
  return found;
}

function adrOf(text: string): Extracted | undefined {
  const title = /^#\s+(?:ADR[- ]?\d+\s*[:：\-–—]\s*|架构决策[:：]\s*)(.+)$/imu.exec(text);
  if (!title?.[1]) return;
  const status = /^(?:#{1,6}\s*)?(?:Status|状态)\s*[:：]?\s*(.+)$/imu.exec(text)?.[1];
  const decision = /^#{2,6}\s*(?:Decision|决策)\s*\r?\n([^#]+)/imu.exec(text)?.[1]?.trim();
  if (!decision || !status || placeholder.test(decision)) return;
  const proposed = tentative.test(status);
  const stance = stanceOf(status);
  if (!proposed && stance === "observed") return;
  const why = /^#{2,6}\s*(?:Rationale|Context|原因|理由|背景)\s*\r?\n([^#]+)/imu.exec(text)?.[1]?.trim();
  const alternatives = /^#{2,6}\s*(?:Alternatives|备选方案)\s*\r?\n([^#]+)/imu.exec(text)?.[1]?.trim();
  const fact: Fact = {
    kind: "decision",
    stance,
    topic: clean(title[1]),
    claim: decision,
    ...(proposed && { proposed: true }),
    ...(why && { rationale: why }),
    ...(alternatives && { alternatives: [alternatives] }),
  };
  return { start: Buffer.byteLength(text.slice(0, title.index)), end: Buffer.byteLength(text), fact };
}

export function harvest(text: string, source: "note" | "reference" | "session" = "session"): Extracted[] {
  const task = taskSnapshot(text);
  if (task) return task;
  if (text.length <= 16384) {
    const adr = adrOf(text);
    if (adr) return [adr];
  }
  if (
    !/[:：!（(]|不做|否掉|备选|\b(?:rejected alternatives|deferred)\b|拒绝|放弃|决定|延后|采用|暂缓|推迟|重审|复测|维持|考虑|评估|重申|改用|否决|决策|\b(?:reject|defer|adopt|didn|did not|accept|approv|reconsider|revisit|retest|reaffirm|supersed|replac|refin|contradict|chose|select|shelv|declin|ruled out|postpon)/iu.test(
      text,
    )
  )
    return [];
  const result: Extracted[] = [];
  let byte = 0,
    code = "",
    callout = "",
    table: string[] = [],
    section: Fact["stance"] | undefined;
  const seen = new Set<string>();
  for (const match of text.matchAll(/[^\n]*\n|[^\n]+$/gu)) {
    const raw = match[0];
    const offset = byte;
    byte += Buffer.byteLength(raw);
    const line = raw.trim();
    if (!line) {
      table = [];
      callout = "";
      continue;
    }
    const fence = /^(\x60{3,}|~{3,})/u.exec(line)?.[1];
    if (fence) {
      if (!code) code = fence;
      else if (fence.startsWith(code)) code = "";
      continue;
    }
    if (code) continue;
    const start = offset + Buffer.byteLength(raw.slice(0, raw.indexOf(line)));
    const emit = (fact: Fact | undefined, body: string, at: number, timeMs?: number) => {
      if (!fact || seen.has(body)) return;
      seen.add(body);
      result.push({
        start: at,
        end: at + Buffer.byteLength(body),
        fact,
        ...(timeMs !== undefined && Number.isFinite(timeMs) && { timeMs }),
      });
    };
    if (source !== "session" && line.length <= 128) {
      const title = clean(line.replace(/^(?:#{1,6}|[-*+])\s+/u, ""));
      const pair =
        /^([\p{Script=Han}]{2,16})\s*[（(]([a-z][a-z -]{2,63})[）)]$/iu.exec(title) ??
        /^([a-z][a-z -]{2,63})\s*[（(]([\p{Script=Han}]{2,16})[）)]$/iu.exec(title);
      if (pair?.[1] && pair[2])
        emit(
          { kind: "finding", stance: "observed", topic: pair[1].trim(), aliases: [pair[2].trim()], claim: line },
          line,
          start,
        );
    }
    if (/^#{1,6}\s/u.test(line)) {
      const heading = clean(line.replace(/^#+\s*/u, ""));
      section =
        /^(?:否掉的方案|未采用(?:的方案)?|已否决(?:的方案)?|rejected (?:alternatives|options|proposals))$/iu.test(
          heading,
        )
          ? "rejected"
          : /^(?:暂缓(?:的方案)?|延期|不做|deferred (?:alternatives|options|proposals))$/iu.test(heading)
            ? "deferred"
            : undefined;
      continue;
    }
    if (section) {
      const bullet = /^[-*+]\s+\*\*([^*\n]+)\*\*\s*[.:：。—-]?\s*(.+)$/u.exec(line);
      if (bullet?.[1] && bullet[2] && !/[?？]/u.test(line)) {
        const topic = clean(bullet[1]).replace(/^(?:先上|先做|采用|使用|adopt |use )/iu, "");
        if (topic && topic.length < 160)
          emit(
            { kind: "decision", stance: section, topic, claim: clean(bullet[1]), rationale: bullet[2] },
            line,
            start,
          );
        continue;
      }
    }
    if (line.includes("|")) {
      const row = cells(line);
      if (
        source === "session"
          ? row.some((s) => decisionColumn.test(s))
          : !table.length &&
            (row.length === 2 ||
              row.some((s) =>
                /^(?:理由|原因|依据|rationale|why|reason|status|状态|重审条件|reconsider when|revisit when)$/iu.test(s),
              )) &&
            row.filter((s) => decisionColumn.test(s)).length === 1 &&
            !row.some((s) => /^outcome$/iu.test(s)) &&
            /^\s*\|?\s*:?-+:?\s*\|/u.test(text.slice(match.index + raw.length, match.index + raw.length + 128))
      ) {
        table = row;
        continue;
      }
      if (table.length) {
        const date = row[table.findIndex((s) => /^(?:date|日期)$/iu.test(s))] ?? "";
        emit(tableRow(table, line), line, start, /^\d{4}-\d{2}-\d{2}$/u.test(date) ? Date.parse(date) : undefined);
        continue;
      }
    } else table = [];
    const extra =
      /^(?:>\s*)?(?:\*\*)?(reason|rationale|理由|原因|重审条件|reconsider when|revisit when|条件|conditions|alternatives|备选方案)(?:\*\*)?[:：]\s*(.+)$/iu.exec(
        line,
      );
    const previous = result.at(-1);
    if (
      extra?.[1] &&
      extra[2] &&
      previous &&
      start - previous.end < 5 &&
      previous.fact.kind === "decision" &&
      byte - previous.start <= 16384 &&
      !placeholder.test(extra[2])
    ) {
      const name = extra[1],
        value = clean(extra[2]);
      if (/^(?:reason|rationale|理由|原因)$/iu.test(name)) previous.fact.rationale = value;
      else if (/when|重审/iu.test(name)) previous.fact.reconsiderWhen = value;
      else if (/条件|conditions/iu.test(name)) previous.fact.conditions = value;
      else previous.fact.alternatives = [value];
      previous.end = start + Buffer.byteLength(line);
      continue;
    }
    const definition = /^(?:concept|概念)[:：]\s*(.+)$/iu.exec(line)?.[1];
    if (definition) {
      const [topic, ...aliases] = definition
        .replace(/^([^=|↔（(]+)[（(]([^）)]+)[）)]$/u, "$1|$2")
        .split(/\s*(?:\||↔|=|、)\s*/u)
        .map(clean)
        .filter(Boolean);
      if (
        topic &&
        aliases.length &&
        aliases.length <= 16 &&
        [topic, ...aliases].every((a) => Buffer.byteLength(a) <= 256)
      )
        emit({ kind: "finding", stance: "observed", topic, aliases, claim: line }, line, start);
      continue;
    }
    const m = marker.exec(line);
    const label = (m?.[1] ?? m?.[2] ?? (line.startsWith(">") ? callout : "")).toLowerCase();
    const quoted = line.startsWith(">") && !callout && !m?.[1];
    callout = "";
    if (m?.[1] && m[0] === line) {
      callout = label;
      continue;
    }
    if (source !== "session" && quoted) continue;
    if (source === "reference" && labels[label] === "decision" && !line.startsWith(">")) continue;
    const body = (
      m && Object.hasOwn(labels, label) ? line.slice(m[0].length) : line.replace(/^(?:>\s*|[-*+]\s+)/u, "")
    ).trim();
    if (!body) continue;
    const first = line.indexOf(body);
    let cursor = 0;
    let candidate: { at: number; end: number; label: string; fact: Fact } | undefined;
    const flush = () => {
      if (!candidate) return;
      const { at, end, label, fact } = candidate;
      const position = at === 0 ? 0 : first + at;
      const joined = body.slice(at, end);
      const visible = line.slice(position, first + end);
      emit(factOf(joined, label) ?? fact, visible, start + Buffer.byteLength(line.slice(0, position)));
      candidate = undefined;
    };
    for (const mark of body.matchAll(/[!?。！？]+\s*|\.(?:\s+|$)|$/gu)) {
      const rawPart = body.slice(cursor, mark.index + mark[0].length);
      const part = rawPart.trim();
      const at = cursor + rawPart.indexOf(part);
      cursor = mark.index + mark[0].length;
      if (!part) continue;
      const tag = at === 0 ? label : "";
      let fact = part.length <= 4096 ? factOf(part, tag) : undefined;
      if (source !== "session" && fact && !Object.hasOwn(labels, tag)) {
        const owner = /^(?:(?:we|i|the team|the project)\s|我们|团队|项目|我)/iu.test(part);
        if (source !== "note" || !owner || !(fact.rationale || fact.relation)) fact = undefined;
      }
      if (
        source === "note" &&
        fact?.kind === "decision" &&
        !fact.proposed &&
        !fact.rationale &&
        !fact.relation &&
        !/^(?:>|[-*+] |\[!)/u.test(line) &&
        !verb.test(part) &&
        !zhVerb.test(part)
      )
        fact = undefined;
      const end = at + part.length;
      if (fact || /[?？]/u.test(part) || (candidate && end - candidate.at > 4096)) flush();
      if (fact) candidate = { at, end, label: tag, fact };
      else if (candidate) candidate.end = end;
    }
    flush();
  }
  return result;
}
