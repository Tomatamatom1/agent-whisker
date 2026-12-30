mod redact;
use crate::{Source, Unit, activity::Event, prefix};
use anyhow::{Result, ensure};
use chrono::DateTime;
pub(crate) use redact::redact;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    fs::File,
    io::{BufRead, BufReader, Read, Seek},
    path::Path,
};

const MAX_LINE: u64 = 32 * 1024 * 1024;
const MAX_TEXT: usize = 32 * 1024;
const MAX_TOOL: usize = 2048;

fn string(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}
fn time(v: &Value) -> Option<i64> {
    v.as_i64().or_else(|| {
        DateTime::parse_from_rfc3339(string(v))
            .ok()
            .map(|dt| dt.timestamp_millis())
    })
}
fn text(value: &Value) -> String {
    if let Some(s) = value.as_str() {
        return s.to_string();
    }
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter(|b| {
            matches!(
                string(&b["type"]),
                "text" | "output_text" | "input_text" | ""
            )
        })
        .filter_map(|b| b.as_str().or_else(|| b["text"].as_str()))
        .collect::<Vec<_>>()
        .join("\n")
}

fn origin(text: &str) -> &'static str {
    let trimmed = text.trim();
    if trimmed.starts_with("<task-notification>") || trimmed.starts_with("<subagent_notification>")
    {
        "task-notification"
    } else if trimmed.starts_with("Another Claude session sent a message:") {
        "agent-message"
    } else if trimmed.starts_with("<turn_aborted>")
        || trimmed.starts_with("[Request interrupted by user")
    {
        "interrupt"
    } else {
        ""
    }
}

fn hidden(text: &str) -> bool {
    [
        "# AGENTS.md instructions",
        "<environment_context>",
        "<codex_internal_context",
        "<command-name>",
        "<command-message>",
        "<local-command-stdout>",
        "<local-command-stderr>",
        "<local-command-caveat>",
        "<system-reminder>",
    ]
    .iter()
    .any(|p| text.trim_start().starts_with(p))
}

pub(crate) fn wrapped_title(body: &str) -> Option<&str> {
    let body = body.trim_start();
    if body.starts_with("<realtime_delegation>") {
        if body.contains("<source>transcript_tail_flush</source>") {
            return Some(
                body.split_once("<transcript_delta>")
                    .and_then(|(_, tail)| tail.split_once("</transcript_delta>"))
                    .and_then(|(delta, _)| {
                        delta
                            .lines()
                            .filter_map(|line| line.trim().strip_prefix("user:"))
                            .map(str::trim)
                            .max_by_key(|line| line.chars().count())
                    })
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("Voice conversation"),
            );
        }
        return Some(
            body.split_once("<input>")
                .and_then(|(_, s)| s.split_once("</input>"))
                .map(|(s, _)| s.trim())
                .filter(|s| !s.is_empty())
                .unwrap_or("Voice conversation"),
        );
    }
    if body.starts_with("# Files mentioned by the user:") {
        return Some(
            ["## My request:", "# My request for Codex:"]
                .iter()
                .find_map(|marker| body.split_once(marker))
                .map(|(_, s)| s.trim_start())
                .filter(|s| !s.is_empty() && !s.starts_with('<'))
                .unwrap_or("File attachment"),
        );
    }
    None
}

pub(crate) fn user_title(body: &str) -> String {
    let text = wrapped_title(body).unwrap_or(body);
    prefix(text.trim().lines().next().unwrap_or_default(), 200).into()
}

#[derive(Default)]
struct Log {
    units: Vec<Unit>,
    events: Vec<Event>,
    cwd: String,
    now: i64,
    offset: u64,
    title: String,
    explicit_title: bool,
}

impl Log {
    fn push(&mut self, role: &str, kind: &str, body: &str) {
        if body.trim().is_empty() || !matches!(role, "user" | "assistant" | "tool") {
            return;
        }
        if role == "user" && hidden(body) {
            return;
        }
        let kind = if role == "user" && kind.is_empty() {
            origin(body)
        } else {
            kind
        };
        let safe = redact(body);
        let body = safe.as_ref();
        if self.title.is_empty() && role == "user" && kind.is_empty() {
            self.title = user_title(body);
        }
        let budget = if role == "tool" {
            MAX_TOOL
        } else if kind == "summary" {
            2 * MAX_TEXT
        } else {
            MAX_TEXT
        };
        let clipped = body.len() > budget;
        let body = if clipped && kind == "failed" {
            let end = body.ceil_char_boundary(body.len() - 512);
            format!("{}…{}", prefix(body, budget - 515), &body[end..])
        } else {
            prefix(body, budget).to_string()
        };
        self.units.push(Unit {
            role: role.into(),
            origin: kind.into(),
            body,
            ts_ms: self.now,
            byte_start: self.offset,
            clipped,
            ..Unit::default()
        });
    }
    fn title(&mut self, t: &Value, user: bool) {
        let name = string(t).trim();
        if !name.is_empty() && (user || !self.explicit_title) {
            self.title = prefix(&redact(name), 200).to_string();
            self.explicit_title = user;
        }
    }
    fn tool(&mut self, name: &str, args: &Value, id: &Value) {
        if name.trim().is_empty() {
            return;
        }
        let content = if let Some(s) = args.as_str() {
            s.into()
        } else if args.is_null() {
            String::new()
        } else {
            args.to_string()
        };
        self.events.push(Event::call(
            self.units.len(),
            string(id),
            name,
            &content,
            &self.cwd,
        ));
        self.push("tool", "call", &format!("{name} {content}"));
    }
    fn result(&mut self, id: &Value, failed: bool, output: &Value) {
        let pos = if failed {
            let body = text(output);
            self.push(
                "tool",
                "failed",
                if body.trim().is_empty() {
                    "[tool reported an error]"
                } else {
                    &body
                },
            );
            Some(self.units.len() - 1)
        } else {
            None
        };
        if failed || !string(id).is_empty() {
            self.events.push(Event::result(pos, string(id), self.now));
        }
    }
    fn blocks(&mut self, role: &str, content: &Value, kind: &str) {
        if let Some(s) = content.as_str() {
            self.push(role, kind, s);
            return;
        }
        for block in content.as_array().into_iter().flatten() {
            match string(&block["type"]) {
                "text" | "input_text" | "output_text" => {
                    self.push(role, kind, string(&block["text"]))
                }
                "tool_use" | "toolCall" | "tool-call" => self.tool(
                    string(&block["name"]),
                    block.get("input").unwrap_or(&block["arguments"]),
                    block.get("id").unwrap_or(&block["toolCallId"]),
                ),
                "tool_result" => self.result(
                    &block["tool_use_id"],
                    block["is_error"] == true,
                    &block["content"],
                ),
                _ => {}
            }
        }
    }

    fn line(&mut self, s: &mut Source, v: &Value) {
        let ty = string(&v["type"]);
        let p = &v["payload"];
        let msg = &v["message"];
        let d = &v["data"];
        self.now = time(&v["timestamp"])
            .or_else(|| time(&v["time"]))
            .or_else(|| time(&msg["timestamp"]))
            .or_else(|| time(&v["createdAt"]))
            .unwrap_or(self.now);
        let cwd = if s.harness == "codex" {
            &p["cwd"]
        } else {
            &v["cwd"]
        };
        if let Some(path) = cwd.as_str().filter(|p| Path::new(p).is_absolute()) {
            self.cwd = path.to_owned();
        }
        let mut meta = |id: &Value, cwd: &Value, parent: &Value| {
            if s.native_id.is_empty() {
                s.native_id = string(id).into();
            }
            if s.cwd.is_empty() && Path::new(string(cwd)).is_absolute() {
                s.cwd = string(cwd).into();
            }
            if let Some(parent) = parent.as_str().filter(|x| !x.is_empty()) {
                s.parent = parent.into();
                s.child = true;
            }
        };
        match s.harness.as_str() {
            "claude" => {
                meta(&v["sessionId"], &v["cwd"], &Value::Null);
                s.child |= v["isSidechain"] == true;
                if let Some(agent) = v["agentId"].as_str().filter(|a| !a.is_empty()) {
                    s.native_id = agent.into();
                    s.child = true;
                    s.parent = string(&v["sessionId"]).into();
                }
                match ty {
                    "user" if v["isCompactSummary"] == true => {
                        self.push("assistant", "summary", &text(&msg["content"]))
                    }
                    "user" if v["isMeta"] == true => {
                        let kind = match string(&v["origin"]["kind"]) {
                            "human" => "",
                            "agent-message" | "agent" => "agent-message",
                            "task-notification" => "task-notification",
                            _ => return,
                        };
                        self.blocks(ty, &msg["content"], kind);
                    }
                    "user" | "assistant" => self.blocks(ty, &msg["content"], ""),
                    "attachment"
                        if v["attachment"]["type"] == "queued_command"
                            && v["attachment"]["isMeta"] != true =>
                    {
                        let a = &v["attachment"];
                        self.blocks(
                            "user",
                            &a["prompt"],
                            match string(&a["commandMode"]) {
                                "task-notification" => "task-notification",
                                "agent-message" => "agent-message",
                                _ => "",
                            },
                        );
                    }
                    "custom-title" => self.title(&v["customTitle"], true),
                    "ai-title" => self.title(&v["aiTitle"], false),
                    _ => {}
                }
            }
            "codex" => match ty {
                "session_meta" | "turn_context" => meta(
                    p.get("id").unwrap_or(&p["session_id"]),
                    &p["cwd"],
                    p.get("parent_thread_id")
                        .unwrap_or(&p["source"]["subagent"]["thread_spawn"]["parent_thread_id"]),
                ),
                "compacted" => self.push("assistant", "summary", string(&p["message"])),
                "response_item" => match string(&p["type"]) {
                    "message" => self.push(string(&p["role"]), "", &text(&p["content"])),
                    "function_call" | "custom_tool_call" => self.tool(
                        string(&p["name"]),
                        p.get("arguments").unwrap_or(&p["input"]),
                        &p["call_id"],
                    ),
                    "web_search_call" => self.tool("web_search", &p["action"], &p["id"]),
                    "function_call_output" | "custom_tool_call_output" => {
                        let result = text(&p["output"]);
                        let failed =
                            p["status"] == "failed"
                                || p["is_error"] == true
                                || result.starts_with("Script failed")
                                || result.starts_with("apply_patch verification failed")
                                || result.starts_with("Failed to apply patch")
                                || result.lines().take(8).take_while(|l| *l != "Output:").any(
                                    |l| {
                                        l.strip_prefix("Process exited with code ")
                                            .or_else(|| l.strip_prefix("Exit code: "))
                                            .and_then(|x| x.trim().parse::<i32>().ok())
                                            .is_some_and(|n| n != 0)
                                    },
                                );
                        self.result(&p["call_id"], failed, &p["output"]);
                    }
                    _ => {}
                },
                _ => {}
            },
            "pi" => match ty {
                "session" => meta(&v["id"], &v["cwd"], &Value::Null),
                "session_info" => self.title(&v["name"], true),
                "compaction" | "branch_summary" => {
                    self.push("assistant", "summary", string(&v["summary"]))
                }
                "message" => match string(&msg["role"]) {
                    role @ ("assistant" | "user") => self.blocks(role, &msg["content"], ""),
                    "bashExecution" => {
                        self.tool("bash", &msg["command"], &v["id"]);
                        if msg["exitCode"].is_number() {
                            self.result(&v["id"], msg["exitCode"] != 0, &msg["output"]);
                        }
                    }
                    "toolResult" => {
                        self.result(&msg["toolCallId"], msg["isError"] == true, &msg["content"])
                    }
                    _ => {}
                },
                _ => {}
            },
            "dsh" => {
                if v.get("surfaceOp").is_some_and(|op| op != "append") {
                    return;
                }
                match ty {
                    "session" if v["version"] == 4 => {
                        meta(&v["id"], &v["cwd"], &v["parentSession"]);
                        s.child |= v["origin"] == "subagent";
                    }
                    "user/message" => {
                        let kind = match string(&d["source"]["kind"]) {
                            "user" | "user-question-reply" => "",
                            "agent-message" | "team-message" => "agent-message",
                            "subagent-settled" => "task-notification",
                            _ => return,
                        };
                        self.blocks("user", &d["content"], kind);
                    }
                    "assistant/message" => self.blocks("assistant", &d["message"]["content"], ""),
                    "session/title" => self.title(&d["title"], d["source"]["kind"] == "user"),
                    "compaction/summary" => self.push("assistant", "summary", &text(&d["summary"])),
                    "tool/ptc-dispatch" | "tool/code-dispatch" => {
                        let id = d
                            .get("subCallId")
                            .or_else(|| d.get("toolCallId"))
                            .unwrap_or(&d["id"]);
                        self.tool(string(&d["name"]), &d["arguments"], id);
                        if d.get("content").is_some()
                            || d.get("isError").is_some()
                            || !d["error"].is_null()
                        {
                            self.result(
                                id,
                                d["isError"] == true || !d["error"].is_null(),
                                d.get("content").unwrap_or(&d["error"]),
                            );
                        }
                    }
                    "tool/result" => {
                        let result = &d["message"];
                        let content = &result["content"];
                        let nested = &content[0];
                        let id = result["source"]
                            .get("callId")
                            .or_else(|| result.get("toolCallId"))
                            .or_else(|| d.get("toolCallId"))
                            .unwrap_or(&nested["toolCallId"]);
                        self.result(
                            id,
                            result["isError"] == true || nested["isError"] == true,
                            if nested["type"] == "tool-result" {
                                &nested["content"]
                            } else {
                                content
                            },
                        );
                    }
                    _ => {}
                }
            }
            "antigravity" => {
                meta(&v["session"], &v["cwd"], &v["parent"]);
                self.push(string(&v["role"]), string(&v["origin"]), string(&v["text"]));
            }
            _ => {}
        }
    }
}

#[derive(Serialize, Deserialize)]
struct Checkpoint {
    digest: String,
    clock: i64,
    explicit_title: bool,
    named: bool,
    #[serde(default)]
    cwd: String,
}

pub(crate) fn original_digest(version: &str) -> Option<String> {
    serde_json::from_str::<Checkpoint>(version)
        .ok()
        .map(|c| c.digest)
}

fn verify_prefix(file: &mut File, previous: &Source) -> Result<Option<(Checkpoint, Sha256)>> {
    let Ok(checkpoint) = serde_json::from_str::<Checkpoint>(&previous.version) else {
        return Ok(None);
    };
    let mut hasher = Sha256::new();
    let mut reader = file.take(previous.bytes);
    let mut buf = vec![0u8; 128 * 1024];
    loop {
        let n = reader.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    if reader.limit() == 0 && hex::encode(hasher.clone().finalize()) == checkpoint.digest {
        return Ok(Some((checkpoint, hasher)));
    }
    file.rewind()?;
    Ok(None)
}

pub(crate) struct Update {
    pub append: bool,
    pub units: Vec<Unit>,
    pub events: Vec<Event>,
}

pub(crate) fn parse(
    path: &Path,
    s: &mut Source,
    previous: Option<&Source>,
    ms: i64,
    malformed: &mut usize,
) -> Result<Update> {
    let mut file = File::open(path)?;
    let compressed = matches!(
        path.extension().and_then(|n| n.to_str()),
        Some("zst" | "zstd")
    );
    let mut log = Log::default();
    let mut hasher = Sha256::new();
    let mut offset = 0;
    let fresh = s.clone();
    if let Some(old) =
        previous.filter(|old| !compressed && s.bytes > old.bytes && s.path == old.path)
        && let Some((checkpoint, state)) = verify_prefix(&mut file, old)?
    {
        hasher = state;
        offset = old.bytes;
        log.now = checkpoint.clock;
        log.cwd = if checkpoint.cwd.is_empty() {
            old.cwd.clone()
        } else {
            checkpoint.cwd
        };
        log.explicit_title = checkpoint.explicit_title;
        if checkpoint.named {
            log.title = old.title.clone();
        }
        *s = Source {
            stamp: fresh.stamp.clone(),
            bytes: fresh.bytes,
            ..old.clone()
        };
    }
    let resumed = offset != 0;
    let source: Box<dyn Read> = if compressed {
        Box::new(zstd::Decoder::new(file)?)
    } else {
        Box::new(file)
    };
    let mut resumable = !compressed;
    let mut terminated = false;
    let mut reader = BufReader::with_capacity(64 * 1024, source);
    let mut line = Vec::new();
    let before = *malformed;
    loop {
        line.clear();
        let n = (&mut reader)
            .take(MAX_LINE + 1)
            .read_until(b'\n', &mut line)?;
        if n == 0 {
            break;
        }
        log.offset = offset;
        offset += n as u64;
        ensure!(
            offset <= 4 * 1024 * 1024 * 1024,
            "session exceeds collection limit"
        );
        if n as u64 > MAX_LINE {
            resumable = false;
            if line.last() != Some(&b'\n') {
                offset += reader.skip_until(b'\n')? as u64;
            }
            *malformed += 1;
            continue;
        }
        terminated = line.last() == Some(&b'\n');
        if resumable {
            hasher.update(&line);
        }
        if line.iter().all(u8::is_ascii_whitespace) {
            continue;
        }
        match serde_json::from_slice::<Value>(&line) {
            Ok(value) if value.is_object() => log.line(s, &value),
            _ => *malformed += 1,
        }
        ensure!(
            log.units.len() + s.total as usize <= 2_000_000,
            "session exceeds collection limit"
        );
    }
    if s.harness == "claude"
        && path
            .parent()
            .and_then(Path::file_name)
            .is_some_and(|n| n == "subagents")
    {
        s.child = true;
        if s.parent.is_empty() {
            s.parent = s.native_id.clone();
        }
        if s.parent == s.native_id {
            s.native_id = path
                .file_stem()
                .unwrap_or_default()
                .to_string_lossy()
                .trim_start_matches("agent-")
                .to_string();
        }
    }
    if s.native_id.is_empty() {
        s.native_id = s.id.clone();
    }
    s.version = if resumable && terminated && offset == s.bytes {
        serde_json::to_string(&Checkpoint {
            digest: hex::encode(hasher.finalize()),
            clock: log.now,
            explicit_title: log.explicit_title,
            named: !log.title.is_empty(),
            cwd: log.cwd,
        })?
    } else {
        String::new()
    };
    s.title = if log.title.is_empty() {
        redact(&s.native_id).into_owned()
    } else {
        log.title
    };
    let fallback = log
        .units
        .iter()
        .find_map(|u| (u.ts_ms > 0).then_some(u.ts_ms))
        .unwrap_or(ms);
    for unit in &mut log.units {
        if unit.ts_ms <= 0 {
            unit.ts_ms = fallback;
        }
    }
    for e in &mut log.events {
        e.fallback_time(fallback);
    }
    if resumed && let Some(old) = previous {
        if s.title != old.title
            || s.native_id != old.native_id
            || s.parent != old.parent
            || s.cwd != old.cwd
            || s.child != old.child
        {
            *s = fresh;
            *malformed = before;
            return parse(path, s, None, ms, malformed);
        }
        for u in &log.units {
            s.first_ms = s.first_ms.min(u.ts_ms);
            s.last_ms = s.last_ms.max(u.ts_ms);
        }
    } else {
        s.first_ms = log.units.iter().map(|u| u.ts_ms).min().unwrap_or(ms);
        s.last_ms = log.units.iter().map(|u| u.ts_ms).max().unwrap_or(ms);
    }
    Ok(Update {
        append: resumed,
        units: log.units,
        events: log.events,
    })
}
