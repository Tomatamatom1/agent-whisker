#![forbid(unsafe_code)]

mod activity;
mod ingest;
mod lexical;
mod query;
mod sessions;
mod store;
mod tools;

pub use ingest::{Converter, DocumentOptions, ImportReport, SessionRoot};
pub use query::{Context, Reader};
pub use store::{NotInitialized, Store};
pub use tools::Tool;

use chrono::{DateTime, SecondsFormat, Utc};
use serde::Serialize;

#[derive(Clone, Debug, Default, Serialize)]
pub(crate) struct Source {
    slot: u32,
    id: String,
    path: String,
    scope: String,
    title: String,
    kind: String,
    version: String,
    bytes: u64,
    harness: String,
    native_id: String,
    cwd: String,
    parent: String,
    child: bool,
    first_ms: i64,
    last_ms: i64,
    total: u32,
    words: u64,
    stamp: String,
    removed: bool,
}

impl Source {
    fn pdf(&self) -> bool {
        !self.session() && self.path.to_ascii_lowercase().ends_with(".pdf")
    }
    fn session(&self) -> bool {
        !self.harness.is_empty()
    }
    fn uid(&self, at: u32) -> i64 {
        i64::from(self.slot) << 32 | i64::from(at)
    }
}

#[derive(Clone, Debug, Default)]
pub(crate) struct Unit {
    body: String,
    heading: String,
    section: u32,
    byte_start: u64,
    role: String,
    origin: String,
    ts_ms: i64,
    clipped: bool,
}

impl Unit {
    fn speaker(&self) -> u8 {
        match (self.role.as_str(), self.origin.is_empty()) {
            ("hidden", _) => 5,
            ("user", true) => 1,
            ("assistant", _) => 2,
            ("tool", _) => 3,
            ("user", false) => 4,
            _ => 0,
        }
    }
}

pub(crate) fn iso(ms: i64) -> String {
    DateTime::<Utc>::from_timestamp_millis(ms)
        .unwrap_or_default()
        .to_rfc3339_opts(SecondsFormat::Millis, true)
}

pub(crate) fn prefix(text: &str, bytes: usize) -> &str {
    &text[..text.floor_char_boundary(bytes)]
}

pub const HARNESS_NAMES: [&str; 5] = ["claude", "codex", "pi", "antigravity", "dsh"];
