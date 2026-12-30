//! Structured metadata only. Arguments, failure text and ordinals remain in units.
use crate::{Source, Unit, sessions::redact, store};
use anyhow::{Result, ensure};
use duckdb::{Appender, Connection, params};
use serde_json::Value;
use std::{
    collections::{BTreeSet, HashMap, HashSet},
    path::{Component, Path, PathBuf},
};

pub(crate) const SCHEMA: &str = include_str!("activity.sql");

pub(crate) fn exists(db: &Connection) -> Result<bool> {
    Ok(db.query_row(
        "SELECT count(*)=2 FROM duckdb_tables()
        WHERE schema_name='main' AND table_name IN ('tool_events','tool_paths')",
        [],
        |r| r.get(0),
    )?)
}

pub(crate) fn normalize(path: &str, cwd: &Path) -> String {
    // Do not consult today's filesystem for a historical path.
    let mut out = PathBuf::new();
    for part in cwd.join(path).components() {
        match part {
            Component::CurDir => (),
            Component::ParentDir if out.file_name().is_some() => {
                out.pop();
            }
            Component::ParentDir if out.has_root() => (),
            _ => out.push(part),
        }
    }
    out.to_string_lossy().into_owned()
}

fn field(value: &str, max: usize) -> Option<String> {
    (!value.trim().is_empty() && value.len() <= max && !value.contains(['\0', '\n', '\r']))
        .then(|| redact(value).into_owned())
        .filter(|s| !s.contains("[redacted]"))
}

type Paths = BTreeSet<(String, &'static str)>;

fn paths(name: &str, args: &str, cwd: &str) -> Paths {
    let mut paths = Paths::new();
    let obj = args
        .trim_start()
        .starts_with('{')
        .then(|| serde_json::from_str::<Value>(args).ok())
        .flatten()
        .unwrap_or_default();
    let base = Path::new(cwd).join(
        obj["workdir"]
            .as_str()
            .or(obj["cwd"].as_str())
            .unwrap_or(""),
    );
    let mut add = |raw: &str, op| {
        if paths.len() < 256
            && let Some(path) = field(raw, 4096)
        {
            let path = normalize(&path, &base);
            if let Some(path) = field(&path, 4096) {
                paths.insert((path, op));
            }
        }
    };
    let name = name
        .rsplit(['.', '/'])
        .next()
        .unwrap_or(name)
        .to_ascii_lowercase();
    if name == "apply_patch" {
        let patch = obj["patch"]
            .as_str()
            .or(obj["input"].as_str())
            .unwrap_or(args);
        for line in patch.lines() {
            for (marker, op) in [
                ("*** Update File: ", "edit"),
                ("*** Add File: ", "add"),
                ("*** Delete File: ", "delete"),
                ("*** Move to: ", "move"),
            ] {
                if let Some(path) = line.strip_prefix(marker) {
                    add(path.trim(), op);
                }
            }
        }
    } else if let Some(path) = [
        "file_path",
        "filePath",
        "path",
        "notebook_path",
        "target_file",
    ]
    .iter()
    .find_map(|k| obj[*k].as_str())
    {
        let op = match name.as_str() {
            "read" | "read_file" | "readfile" => "read",
            "edit" | "multiedit" | "notebookedit" | "edit_file" | "replace" => "edit",
            "write" | "write_file" | "writefile" | "create_file" => "write",
            "delete_file" => "delete",
            _ => "reference",
        };
        add(path, op);
    }
    paths
}

#[derive(Debug)]
pub(crate) struct Event {
    pos: Option<usize>,
    time: i64,
    kind: &'static str,
    key: Option<String>,
    tool: Option<String>,
    files: Paths,
}

impl Event {
    pub(crate) fn fallback_time(&mut self, ms: i64) {
        if self.time <= 0 {
            self.time = ms;
        }
    }
    pub(crate) fn call(pos: usize, id: &str, name: &str, args: &str, cwd: &str) -> Self {
        Self {
            pos: Some(pos),
            time: 0,
            kind: "call",
            key: field(id, 256),
            tool: field(name, 256),
            files: paths(name, args, cwd),
        }
    }

    pub(crate) fn result(pos: Option<usize>, id: &str, time: i64) -> Self {
        Self {
            pos,
            time,
            kind: if pos.is_some() { "failed" } else { "returned" },
            key: field(id, 256),
            tool: None,
            files: Paths::new(),
        }
    }

    // Old exports do not contain the provider's pairing key. Never infer it
    // from proximity: tools often run in parallel and finish in reverse order.
    fn retained(u: &Unit, cwd: &str) -> Option<Self> {
        match (u.role.as_str(), u.origin.as_str()) {
            ("tool", "call") => {
                let (name, args) = u
                    .body
                    .split_once(char::is_whitespace)
                    .unwrap_or((&u.body, ""));
                Some(Self::call(0, "", name, args, cwd))
            }
            ("tool", "failed") => Some(Self::result(Some(0), "", u.ts_ms)),
            _ => None,
        }
    }
}

pub(crate) struct Writer<'a> {
    events: Appender<'a>,
    paths: Appender<'a>,
}
impl<'a> Writer<'a> {
    pub(crate) fn open(db: &'a Connection) -> Result<Self> {
        Self::tables(db, "tool_events", "tool_paths")
    }
    pub(crate) fn tables(db: &'a Connection, events: &str, paths: &str) -> Result<Self> {
        Ok(Self {
            events: db.appender(events)?,
            paths: db.appender(paths)?,
        })
    }
    fn row(&mut self, slot: u32, pos: Option<u32>, time: i64, e: Event) -> Result<()> {
        self.events
            .append_row(params![slot, pos, time, e.kind, e.key, e.tool])?;
        for (path, action) in e.files {
            self.paths.append_row(params![slot, pos, path, action])?;
        }
        Ok(())
    }
    pub(crate) fn write(
        &mut self,
        source: &Source,
        start: u32,
        units: &[Unit],
        events: Vec<Event>,
    ) -> Result<()> {
        let mut events = events.into_iter().peekable();
        for (i, u) in units.iter().enumerate() {
            while events.peek().is_some_and(|e| e.pos.is_none()) {
                let e = events.next().unwrap();
                self.row(source.slot, None, e.time, e)?;
            }
            let event = if events.peek().is_some_and(|e| e.pos == Some(i)) {
                events.next()
            } else {
                Event::retained(u, &source.cwd)
            };
            if let Some(event) = event {
                self.row(source.slot, Some(start + i as u32), u.ts_ms, event)?;
            }
        }
        for e in events {
            ensure!(e.pos.is_none(), "missing tool entry");
            self.row(source.slot, None, e.time, e)?;
        }
        Ok(())
    }
    // The 0.3 importer preserved gaps and some web responses which the
    // native parser omits. Keep old ordinals. On divergent timelines only
    // unique, complete, verbatim events can carry an ID across the boundary.
    pub(crate) fn align_legacy(
        &mut self,
        s: &Source,
        old: &[(u32, Unit)],
        update: crate::sessions::Update,
    ) -> Result<()> {
        let mut prior = HashMap::new();
        for (at, u) in old {
            prior
                .entry((u.ts_ms, &u.origin, &u.body))
                .and_modify(|v| *v = None)
                .or_insert(Some((*at, u.clipped)));
        }
        let mut mapped = HashMap::new();
        let mut seen = HashSet::new();
        for (pos, u) in update
            .units
            .iter()
            .enumerate()
            .filter(|(_, u)| u.role == "tool")
        {
            if let Some(&Some((at, clipped))) = prior.get(&(u.ts_ms, &u.origin, &u.body)) {
                if !seen.insert(at) {
                    mapped.insert(at, None);
                } else if !clipped && !u.clipped {
                    mapped.insert(at, Some(pos));
                }
            }
        }
        let ordinals = mapped
            .into_iter()
            .filter_map(|(at, pos)| pos.map(|i| (i, at)))
            .collect::<HashMap<_, _>>();
        let mut blocked = HashSet::new();
        let mut keys = HashSet::new();
        for e in &update.events {
            if let Some(id) = &e.key
                && (!keys.insert((id, e.kind == "call"))
                    || e.pos.is_some_and(|i| !ordinals.contains_key(&i)))
            {
                blocked.insert(id.clone());
            }
        }
        let mut accepted = HashMap::new();
        let mut returns = Vec::new();
        for e in update.events {
            if e.key.as_ref().is_none_or(|k| blocked.contains(k)) {
                continue;
            }
            match e.pos {
                Some(i) => {
                    accepted.insert(ordinals[&i], e);
                }
                None => returns.push(e),
            }
        }
        let calls = accepted
            .values()
            .filter(|e| e.kind == "call")
            .filter_map(|e| e.key.clone())
            .collect::<HashSet<_>>();
        if calls.is_empty() {
            return Ok(());
        }
        for (pos, u) in old {
            let event = accepted
                .remove(pos)
                .filter(|e| e.key.as_ref().is_some_and(|id| calls.contains(id)))
                .or_else(|| Event::retained(u, &s.cwd));
            if let Some(event) = event {
                self.row(s.slot, Some(*pos), u.ts_ms, event)?;
            }
        }
        for e in returns {
            if e.key.as_ref().is_some_and(|id| calls.contains(id)) {
                self.row(s.slot, None, e.time, e)?;
            }
        }
        Ok(())
    }

    pub(crate) fn finish(mut self) -> Result<()> {
        self.events.flush()?;
        self.paths.flush()?;
        Ok(())
    }
}

pub(crate) fn upgrade(db: &Connection) -> Result<()> {
    db.execute_batch(SCHEMA)?;
    let mut writer = Writer::open(db)?;
    let sources = store::load_sources(db, true)?;
    let mut ordered = sources.values().filter(|s| s.session()).collect::<Vec<_>>();
    ordered.sort_unstable_by_key(|s| s.slot);
    store::visit_units(db, &ordered, |source, uid, u| {
        if let Some(event) = Event::retained(&u, &source.cwd) {
            writer.row(source.slot, Some(uid as u32), u.ts_ms, event)?;
        }
        Ok(())
    })?;
    writer.finish()
}
