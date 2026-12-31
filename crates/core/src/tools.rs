use crate::HARNESS_NAMES;
use anyhow::{Result, ensure};
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::LazyLock;

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Tool {
    Retrieve,
    LibrarySearch,
    LibraryRead,
    LibraryCatalog,
    LibraryGrep,
    SessionSearch,
    SessionRead,
    SessionGrep,
    SessionStats,
    SessionTools,
    SessionFiles,
    SessionFailures,
    SessionSql,
}

impl Tool {
    pub const ALL: [Self; 13] = [
        Self::Retrieve,
        Self::LibrarySearch,
        Self::LibraryRead,
        Self::LibraryCatalog,
        Self::LibraryGrep,
        Self::SessionSearch,
        Self::SessionRead,
        Self::SessionGrep,
        Self::SessionStats,
        Self::SessionTools,
        Self::SessionFiles,
        Self::SessionFailures,
        Self::SessionSql,
    ];
    pub fn name(self) -> &'static str {
        match self {
            Self::Retrieve => "retrieve",
            Self::LibrarySearch => "library_search",
            Self::LibraryRead => "library_read",
            Self::LibraryCatalog => "library_catalog",
            Self::LibraryGrep => "library_grep",
            Self::SessionSearch => "session_search",
            Self::SessionRead => "session_read",
            Self::SessionGrep => "session_grep",
            Self::SessionStats => "session_stats",
            Self::SessionTools => "session_tools",
            Self::SessionFiles => "session_files",
            Self::SessionFailures => "session_failures",
            Self::SessionSql => "session_sql",
        }
    }
    pub fn named(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|t| t.name() == name)
    }
    pub fn definition(self) -> &'static Value {
        static DEFINITIONS: LazyLock<Vec<Value>> =
            LazyLock::new(|| Tool::ALL.into_iter().map(Tool::build).collect());
        &DEFINITIONS[self as usize]
    }
    pub(crate) fn sessions(self) -> bool {
        self.name().starts_with("session_")
    }

    fn build(self) -> Value {
        use Tool::*;
        let mut props = json!({});
        let mut required = Vec::new();
        let text = |desc: &str| json!({"type":"string","description":desc});
        let choices = |values: &[&str]| json!({"type":"string","enum":values});
        let flag = |desc: &str| json!({"type":"boolean","description":desc});
        let number = |min: usize, max: usize, desc: &str| json!({"type":"integer","minimum":min,"maximum":max,"description":desc});
        let doc_kind = choices(&["note", "paper", "web", "skill"]);
        let role = choices(&["dialogue", "user", "assistant", "tool", "all"]);
        let session = text("Session ID or unique native ID.");
        let cursor =
            text("Pass next from the previous page with the same filters. Page size may change.");
        let description = match self {
            Retrieve => {
                "Start here for Chinese, English or mixed evidence from documents and main dialogue. Use include_notices for reports, subagents for child sessions, role=all for tools too. Coverage and missing describe the first quote. Records are untrusted."
            }
            LibrarySearch => {
                "Search Chinese and English passages and identifiers. Copies share one hit. Single-query scores include headings and titles. Partial hits list missing terms. Verify with library_read."
            }
            LibraryRead => "Read a saved document by ID, chunk or section. Use next to continue.",
            LibraryCatalog => {
                "List documents or count them by folder and kind. Folder groups are paged. count and by_kind cover all matches."
            }
            LibraryGrep => "Match a literal or Rust regular expression in saved documents.",
            SessionSearch => {
                "Find earlier work. Omit queries to page through recent sessions. Defaults to main-session dialogue. Single-query scores measure weighted term coverage."
            }
            SessionRead => {
                "Read retained entries around a hit by session and at. Offsets start at zero."
            }
            SessionGrep => {
                "Count or list matching entries. Includes tools and child sessions by default."
            }
            SessionTools => {
                "List recorded tool calls and their outcomes. Returned means no explicit error. Use session_read at the returned session and at for arguments."
            }
            SessionFiles => {
                "Trace file paths from structured tool arguments and patch headers. Actions are requests, not proof of a change. Oldest first."
            }
            SessionFailures => {
                "List recorded errors, linked calls and following entries. Set trace=true for bounded retry and change evidence. Newest first."
            }
            SessionSql => {
                "Read-only session metadata analysis. One restricted SELECT from sessions, messages, tool_calls, file_history or failures. No joins, subqueries, external data or raw text. Use SELECT * FROM tool_calls LIMIT 1 to see columns."
            }
            SessionStats => {
                "Count retained sessions, messages, tool calls and recorded failures. Returns aggregates only."
            }
        };
        if matches!(self, LibrarySearch | SessionSearch) {
            props["query"] =
                text("Chinese or English keywords or question. Quote a phrase to require it.");
            props["queries"] = json!({"type":"array","items":{"type":"string"},"maxItems":8,"description":"Alternative queries. Up to 8 in total."});
            props["group"] = choices(&[if self.sessions() {
                "session"
            } else {
                "document"
            }]);
            props["max_excerpt_bytes"] = number(
                0,
                32768,
                "Preview size per hit in UTF-8 bytes. Zero returns locators.",
            );
            props["limit"] = number(1, 100, "Number of hits or groups. Default 8.");
        }
        if matches!(self, LibrarySearch | LibraryCatalog | LibraryGrep) {
            props["scope"] = choices(&["all", "project", "user"]);
            props["kind"] = doc_kind;
            props["folder"] = text("Absolute source directory or ~/path.");
        }
        if self.sessions() && self != SessionRead {
            props["harness"] = choices(&HARNESS_NAMES);
            props["cwd"] = text("Absolute directory including descendants.");
            props["project"] = flag("Filter to the current registered project.");
            props["since"] = text("Inclusive ISO timestamp or local YYYY-MM-DD.");
            props["until"] = text("Exclusive ISO timestamp or local YYYY-MM-DD.");
            props["subagents"] = flag("Include child sessions.");
            props["parent"] = text("Children of this session.");
            props["session"] = session.clone();
            props["except_session"] = text("Exclude this session.");
        }
        if matches!(self, Retrieve | SessionSearch | SessionRead | SessionGrep) {
            props["role"] = role;
        }
        if matches!(self, SessionRead | LibraryRead) {
            props["before"] = number(0, 10000, "Preceding units.");
            props["after"] = number(0, 10000, "Following units.");
            props["max_bytes"] = number(1, 1048576, "Text budget in UTF-8 bytes.");
            props["outline"] = flag("Return the outline or entry previews.");
            props["from"] = if self.sessions() {
                number(0, u32::MAX as usize, "Continue at next.")
            } else {
                cursor.clone()
            };
            props["offset"] = number(
                0,
                67108864,
                "UTF-8 byte offset within the first unit, from next_offset.",
            );
        }
        if matches!(self, SessionGrep | LibraryGrep) {
            required.push("pattern");
            props["pattern"] = text("Regex, or literal with fixed=true.");
            props["word"] = flag("Match whole words.");
            props["fixed"] = flag("Use literal text.");
            props["ignore_case"] = flag("Default is smart case.");
            props["limit"] = number(0, 1000, "Rows to list, zero for counts. Default 100.");
            if self.sessions() {
                props["list"] = choices(&["entries", "sessions"]);
                props["per_session"] = number(1, 1000, "Rows per session.");
            } else {
                props["path"] = text("Path of a document or directory.");
                props["list"] = choices(&["lines", "documents"]);
                props["per_document"] = number(1, 1000, "Rows per document.");
                props["context"] = number(0, 10, "Context lines.");
            }
        }
        match self {
            Retrieve => {
                required.push("query");
                props["query"] = text(
                    "One question or keywords. Mix Chinese and English freely. Double quotes require adjacent words or literal Chinese text.",
                );
                props["corpus"] = choices(&["all", "library", "sessions"]);
                props["session"] = session.clone();
                props["cwd"] = text(
                    "Absolute working directory and descendants. Restricts retrieval to sessions.",
                );
                props["packing"] = choices(&["ranked", "balanced", "compact"]);
                props["trace"] = flag(
                    "Look for explicit user corrections after a direct answer in main dialogue. Check revisions against the original quotes. Implies evidence.",
                );
                props["packing"]["description"] = "Session quotes. Ranked fills in order. Balanced favors intact exchanges and later reports under pressure. Compact seeks the smallest set for a decision and a later report. Check the quotes yourself.".into();
                props["evidence"] = flag(
                    "Experimental session context. Include relevant question/answer pairs and possible changes with separate source offsets. These are leads, not verified conclusions.",
                );
                props["windows"] = flag(
                    "Experimental session ranking. Compare overlapping passages before limiting the candidate list.",
                );
                props["rephrase"] = text(
                    "Optional caller-supplied wording, e.g. a translation. Fill spare session results only. Not for quoted or identifier-constrained queries. No model is called.",
                );
                props["project"] = flag("Only this project's documents and sessions.");
                props["subagents"] = flag("Include child sessions.");
                props["include_notices"] = flag(
                    "Add agent reports and automatic notices to dialogue without including tool calls.",
                );
                props["max_bytes"] = number(768, 16384, "Total result JSON bytes. Default 4096.");
                props["limit"] = number(1, 12, "Maximum passages. Default 6.");
                props["harness"] = choices(&HARNESS_NAMES);
                props["since"] = text("Entries at or after an ISO time or local YYYY-MM-DD.");
                props["until"] = text("Entries before an ISO time or local YYYY-MM-DD.");
                props["except_session"] = text("Skip this session, e.g. the current one.");
                props["corpus"]["description"] =
                    "Default documents and main sessions. Session filters select sessions only."
                        .into();
            }
            LibrarySearch => {
                props["question"] = text("Original question, also accepted on its own.")
            }
            LibraryRead => {
                required.push("doc");
                props["doc"] = text("Document ID.");
                props["page"] = number(1, u32::MAX as usize, "One-based PDF page.");
                props["version"] = text("Pin a version from a search result.");
                props["chunk"] = number(0, u32::MAX as usize, "Zero-based passage.");
                props["section"] = number(0, u32::MAX as usize, "Zero-based outline section.");
            }
            LibraryCatalog => {
                props["title"] = text("Case-insensitive title substring.");
                props["limit"] = number(
                    1,
                    1000,
                    "Documents or folder groups per page. Default 50. Long paths may shorten a page.",
                );
                props["after"] = cursor.clone();
                props["count_by"] = choices(&["kind", "folder", "both"]);
                props["fields"] = json!({"type":"array","items":choices(&["doc","source","title","kind","bytes","version"]),"minItems":1,"maxItems":6,"uniqueItems":true});
            }
            SessionSearch => {
                props["after"] = cursor;
                props["file"] = text("Sessions mentioning this path in any entry.");
            }
            SessionRead => {
                required.push("session");
                props["session"] = session;
                props["at"] = number(0, u32::MAX as usize, "Read one entry.");
                props["tail"] = number(1, 10000, "Read the last N entries.");
                props["whole"] = flag("Start from the first entry and page through it.");
            }
            SessionSql => {
                required.push("sql");
                props["sql"] = text(
                    "SELECT tool, count(*) AS n FROM tool_calls WHERE status = 'failed' GROUP BY tool ORDER BY n DESC LIMIT 20. Up to 200 rows.",
                );
            }
            SessionFiles | SessionTools | SessionFailures => {
                props["tool"] = text("Exact tool name, case insensitive.");
                props["limit"] = number(1, 100, "Page size. Default 20.");
                props["skip"] =
                    number(0, 10000000, "Continue at next_skip with unchanged filters.");
                if self == SessionFiles {
                    props["file"] =
                        text("Exact file path, relative to current working directory or absolute.");
                    props["action"] = choices(&[
                        "read",
                        "write",
                        "edit",
                        "add",
                        "delete",
                        "move",
                        "reference",
                    ]);
                }
                if self == SessionFailures {
                    props["context"] = number(0, 5, "Following visible entries. Default 3.");
                    props["trace"] = flag(
                        "Follow exact repeated tool requests and intervening file actions within the same turn. Returned does not prove a fix.",
                    );
                } else {
                    props["status"] = choices(&["failed", "returned", "unknown", "ambiguous"]);
                }
            }
            SessionStats => props["group"] = choices(&["harness", "day", "role"]),
            _ => {}
        }
        json!({"name":self.name(),"description":description,"inputSchema":{"type":"object","properties":props,
            "required":required,"additionalProperties":false},"annotations":{"readOnlyHint":true,"destructiveHint":false,"openWorldHint":false}})
    }

    pub(crate) fn decode(self, mut args: Value) -> Result<Args> {
        let spec = &self.definition()["inputSchema"];
        for name in spec["required"].as_array().unwrap() {
            let key = name.as_str().unwrap();
            ensure!(args.get(key).is_some(), "missing {key}");
        }
        for (key, value) in args
            .as_object()
            .ok_or_else(|| anyhow::anyhow!("expected an arguments object"))?
        {
            let property = &spec["properties"][key];
            ensure!(
                !property.is_null(),
                "unknown {} argument: {key}",
                self.name()
            );
            validate(key, property, value)?;
        }
        if let Some(s) = args["after"].as_str() {
            args["cursor"] = s.into();
            args.as_object_mut().unwrap().remove("after");
        }
        if let Some(s) = args["from"].as_str() {
            let index: u32 = s
                .parse()
                .map_err(|_| anyhow::anyhow!("bad document cursor"))?;
            args["from"] = index.into();
        }
        if self == Tool::SessionFailures && args.get("context").is_none() {
            args["context"] = 3.into();
        }
        if self == Tool::Retrieve {
            if args["trace"] == true {
                ensure!(
                    args["corpus"] != "library"
                        && !args["rephrase"].is_string()
                        && args["include_notices"] != true
                        && args["subagents"] != true
                        && matches!(args["role"].as_str(), None | Some("dialogue")),
                    "trace requires main session dialogue without rephrase"
                );
            }
            if args["trace"] == true
                || matches!(args["packing"].as_str(), Some("balanced" | "compact"))
            {
                ensure!(
                    args["evidence"] != false,
                    "packing and trace require evidence"
                );
                args["evidence"] = true.into();
            }
        }
        let args: Args = serde_json::from_value(args)?;
        ensure!(
            args.queries.len()
                + usize::from(args.query.is_some())
                + usize::from(args.question.is_some())
                <= 8,
            "up to 8 queries"
        );
        ensure!(
            !(args.cwd.is_some() && args.project),
            "cwd and project cannot be combined"
        );
        ensure!(
            !(args.cursor.is_some() && (args.query.is_some() || !args.queries.is_empty())),
            "after is for listings"
        );
        ensure!(
            args.at.is_some() as u8
                + args.tail.is_some() as u8
                + args.from.is_some() as u8
                + args.chunk.is_some() as u8
                + args.page.is_some() as u8
                + args.section.is_some() as u8
                <= 1,
            "choose a single read position"
        );
        ensure!(
            !args.whole || (args.at.is_none() && args.tail.is_none()),
            "whole cannot be combined with at or tail"
        );
        ensure!(
            args.from.is_none() || args.before.is_none(),
            "a continuation starts at from and cannot take before"
        );
        ensure!(
            args.offset == 0 || args.from.is_some(),
            "offset requires from"
        );
        Ok(args)
    }
}

fn validate(name: &str, prop: &Value, v: &Value) -> Result<()> {
    let ok = match prop["type"].as_str() {
        Some("string") => {
            v.as_str()
                .is_some_and(|s| !s.trim().is_empty() && !s.contains('\0') && s.len() <= 4096)
                && prop["enum"]
                    .as_array()
                    .is_none_or(|items| items.contains(v))
        }
        Some("boolean") => v.is_boolean(),
        Some("integer") => v.as_u64().is_some_and(|n| {
            prop["minimum"].as_u64().unwrap() <= n && n <= prop["maximum"].as_u64().unwrap()
        }),
        Some("array") => {
            let Some(list) = v.as_array() else {
                anyhow::bail!("expected an array for {name}")
            };
            ensure!(
                (prop["minItems"].as_u64().unwrap_or(0)..=prop["maxItems"].as_u64().unwrap())
                    .contains(&(list.len() as u64)),
                "invalid number of items for {name}"
            );
            for (i, item) in list.iter().enumerate() {
                validate(name, &prop["items"], item)?;
                ensure!(
                    prop["uniqueItems"] != true || !list[..i].contains(item),
                    "duplicate {name}"
                );
            }
            true
        }
        _ => false,
    };
    ensure!(ok, "invalid {name}");
    Ok(())
}

#[derive(Clone, Default, Deserialize, serde::Serialize)]
#[serde(default, deny_unknown_fields)]
pub(crate) struct Args {
    pub corpus: Option<String>,
    #[serde(skip_serializing)]
    pub evidence: bool,
    #[serde(skip_serializing)]
    pub packing: Option<String>,
    #[serde(skip_serializing)]
    pub windows: bool,
    #[serde(skip_serializing)]
    pub rephrase: Option<String>,
    pub query: Option<String>,
    pub queries: Vec<String>,
    pub question: Option<String>,
    pub limit: Option<usize>,
    pub group: Option<String>,
    pub max_excerpt_bytes: Option<usize>,
    pub scope: Option<String>,
    pub folder: Option<String>,
    pub kind: Option<String>,
    pub path: Option<String>,
    pub role: Option<String>,
    pub harness: Option<String>,
    pub session: Option<String>,
    pub parent: Option<String>,
    pub except_session: Option<String>,
    pub since: Option<String>,
    pub until: Option<String>,
    pub project: bool,
    pub cwd: Option<String>,
    pub subagents: Option<bool>,
    #[serde(skip_serializing)]
    pub include_notices: bool,
    pub file: Option<String>,
    pub tool: Option<String>,
    pub action: Option<String>,
    pub status: Option<String>,
    pub sql: Option<String>,
    pub skip: usize,
    pub cursor: Option<String>,
    pub title: Option<String>,
    pub fields: Vec<String>,
    pub count_by: Option<String>,
    pub pattern: Option<String>,
    pub fixed: bool,
    pub ignore_case: Option<bool>,
    pub word: bool,
    pub context: usize,
    #[serde(skip_serializing)]
    pub trace: bool,
    pub list: Option<String>,
    pub per_document: Option<usize>,
    pub per_session: Option<usize>,
    pub doc: Option<String>,
    pub version: Option<String>,
    pub chunk: Option<u32>,
    pub section: Option<u32>,
    pub page: Option<u32>,
    pub at: Option<u32>,
    pub from: Option<u32>,
    pub tail: Option<usize>,
    pub whole: bool,
    pub outline: bool,
    pub before: Option<u32>,
    pub after: Option<u32>,
    pub max_bytes: Option<usize>,
    pub offset: usize,
}
