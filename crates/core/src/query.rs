use crate::{
    HARNESS_NAMES, Source, Store, Tool, Unit,
    ingest::hash,
    iso, sessions,
    store::{self, Stamp},
    tools::Args,
};
use anyhow::{Context as _, Result, ensure};
use chrono::{DateTime, Local, NaiveDate, TimeZone};
use duckdb::Connection;
use regex::Regex;
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
};

mod analysis;
mod list;
mod rank;
mod read;
mod retrieve;
mod scan;

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct Context {
    pub cwd: PathBuf,
    pub home: PathBuf,
    pub agents: Vec<String>,
}
impl Context {
    pub fn new(cwd: PathBuf, home: PathBuf) -> Self {
        Self {
            cwd: cwd.canonicalize().unwrap_or(cwd),
            home,
            agents: HARNESS_NAMES.iter().map(|s| s.to_string()).collect(),
        }
    }
    fn expand(&self, path: &str) -> PathBuf {
        if let Some(rel) = path.strip_prefix("~/") {
            self.home.join(rel)
        } else {
            self.cwd.join(path)
        }
    }
}

pub struct Reader {
    store: Store,
    stamp: Stamp,
    sources: HashMap<u32, Source>,
    projects: Vec<(String, String)>,
    generation: i64,
    han: bool,
    activity: bool,
    synced: i64,
    cache: rank::Cache,
    lists: list::Orders,
}

struct Selection {
    slots: HashSet<u32>,
    summaries: Option<std::rc::Rc<HashSet<i64>>>,
    since: i64,
    until: i64,
    speaker: Option<String>,
    notices: Notices,
}

enum Notices {
    Include,
    Exclude,
    Only,
}

impl Selection {
    fn accepts(&self, speaker: u8, time: i64) -> bool {
        speaker != 5
            && match self.notices {
                Notices::Include => true,
                Notices::Exclude => speaker != 4,
                Notices::Only => speaker == 4,
            }
            && time >= self.since
            && time < self.until
            && match self.speaker.as_deref() {
                Some("dialogue") => matches!(speaker, 1 | 2 | 4),
                Some("user") => speaker == 1,
                Some("assistant") => speaker == 2,
                Some("tool") => speaker == 3,
                _ => true,
            }
    }
}

fn bound(s: &str) -> Result<i64> {
    if let Ok(dt) = DateTime::parse_from_rfc3339(s) {
        return Ok(dt.timestamp_millis());
    }
    let date = NaiveDate::parse_from_str(s, "%Y-%m-%d")
        .context("expected an ISO timestamp or YYYY-MM-DD")?;
    Ok(Local
        .from_local_datetime(&date.and_hms_opt(0, 0, 0).unwrap())
        .earliest()
        .context("invalid local date")?
        .timestamp_millis())
}

fn metadata(s: &Source) -> Value {
    if s.session() {
        let mut result = json!({"session":s.id,"nativeId":s.native_id,"harness":s.harness,"cwd":s.cwd,
            "title":s.title,"first":iso(s.first_ms),"last":iso(s.last_ms),"entries":s.total});
        if s.child {
            result["subagent"] = true.into();
        }
        if !s.parent.is_empty() {
            result["parent"] = s.parent.clone().into();
        }
        result
    } else {
        json!({"doc":s.id,"title":s.title,"source":s.path,"kind":s.kind,"version":s.version,"bytes":s.bytes,"chunks":s.total})
    }
}

fn entry(uid: i64, unit: &Unit) -> Value {
    let mut result = json!({"at":uid as u32,"time":iso(unit.ts_ms),"who":unit.role});
    if !unit.origin.is_empty() {
        result["origin"] = unit.origin.clone().into();
    }
    if unit.origin == "failed" {
        result["error"] = true.into();
    }
    if unit.clipped {
        result["cut"] = "retained".into();
    }
    result
}

fn speaker(role: &str, origin: &str) -> u8 {
    match role {
        "hidden" => 5,
        "user" if origin.is_empty() => 1,
        "user" => 4,
        "assistant" => 2,
        "tool" => 3,
        _ => 0,
    }
}

impl Reader {
    pub(crate) fn open(store: Store, stamp: Stamp, db: &Connection) -> Result<Self> {
        let mut sources = store::load_sources(db, true)?;
        // Older imports kept a clipped attachment or voice envelope as the
        // title. Read just the opening user messages, leaving the log intact.
        let mut ids = Vec::new();
        for s in sources.values_mut().filter(|s| s.harness == "codex") {
            if sessions::wrapped_title(&s.title).is_some() {
                s.title = sessions::user_title(&s.title);
                ids.push(s.uid(0).to_string());
            }
        }
        for group in ids.chunks(256) {
            let mut stmt = db.prepare(&format!(
                "SELECT uid,body FROM units WHERE uid IN ({}) AND role='user' AND origin=''",
                group.join(",")
            ))?;
            let mut rows = stmt.query([])?;
            while let Some(row) = rows.next()? {
                let slot = (row.get::<_, i64>(0)? >> 32) as u32;
                let body: String = row.get(1)?;
                if sessions::wrapped_title(&body).is_some() {
                    sources.get_mut(&slot).unwrap().title = sessions::user_title(&body);
                }
            }
        }
        let projects = store::projects(db)?;
        let (generation, synced) =
            db.query_row("SELECT generation,synced_ms FROM metadata", [], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })?;
        Ok(Self {
            store,
            stamp,
            sources,
            projects,
            generation,
            han: store::has_han_index(db)?,
            activity: crate::activity::exists(db)?,
            synced,
            cache: rank::Cache::default(),
            lists: list::Orders::default(),
        })
    }
    fn update(&mut self, db: &Connection) -> Result<()> {
        let generation: i64 = db.query_row("SELECT generation FROM metadata", [], |r| r.get(0))?;
        let stamp = self.store.stamp()?;
        if generation != self.generation || !self.stamp.same_file(&stamp) {
            let mut next = Self::open(self.store.clone(), stamp, db)?;
            if self.stamp.same_file(&next.stamp) {
                next.lists = std::mem::take(&mut self.lists);
            }
            *self = next;
        }
        Ok(())
    }
    pub fn refresh(&mut self) -> Result<()> {
        let mut db = self.store.snapshot()?;
        let tx = db.transaction()?;
        self.update(&tx)
    }
    fn project(&self, ctx: &Context) -> Option<&str> {
        self.projects
            .iter()
            .find(|(root, _)| ctx.cwd.starts_with(root))
            .map(|(root, _)| root.as_str())
    }
    pub fn main_sessions(&self, ctx: &Context, harness: Option<&str>) -> HashMap<String, u32> {
        let root = self.project(ctx).map(Path::new).unwrap_or(&ctx.cwd);
        self.sources
            .values()
            .filter(|s| {
                s.session()
                    && !s.child
                    && ctx.agents.contains(&s.harness)
                    && harness.is_none_or(|name| name == s.harness)
                    && Path::new(&s.cwd).starts_with(root)
            })
            .map(|s| (s.id.clone(), s.total))
            .collect()
    }

    pub fn projects(&self) -> &[(String, String)] {
        &self.projects
    }
    pub fn exclusions(&self) -> Result<Vec<String>> {
        Ok(self
            .store
            .snapshot()?
            .prepare("SELECT path FROM exclusions ORDER BY path")?
            .query_map([], |row| row.get(0))?
            .collect::<duckdb::Result<_>>()?)
    }
    pub fn status(&self, ctx: &Context) -> Value {
        let mut docs = 0usize;
        let mut sessions = 0usize;
        let mut entries = 0u64;
        let mut chunks = 0u64;
        let project = self.project(ctx);
        for s in self.sources.values().filter(|s| !s.removed) {
            if s.session() && ctx.agents.contains(&s.harness) {
                sessions += 1;
                entries += u64::from(s.total);
            }
            if !s.session() && (s.scope == "user" || Some(s.scope.as_str()) == project) {
                docs += 1;
                chunks += u64::from(s.total);
            }
        }
        json!({"engine":"duckdb","generation":self.generation,"initialised":true,
            "project":project.map(|root|json!({"id":&hash(root.as_bytes())[..16],"root":root})),
            "index":{"documents":docs,"chunks":chunks,"han":self.han,"activity":self.activity},"device":null,"error":null,
            "documents":docs,"chunks":chunks,"sessions":sessions,"entries":entries,
            "synced":(self.synced>0).then(||iso(self.synced))})
    }
    pub fn check(&mut self, ctx: &Context) -> Result<Value> {
        let mut db = self.store.snapshot()?;
        let tx = db.transaction()?;
        self.update(&tx)?;
        let errors: i64 = tx.query_row(
            "SELECT count(*) FROM (
            SELECT s.slot FROM sources s LEFT JOIN units u ON s.slot=(u.uid >> 32)
            GROUP BY s.slot,s.total HAVING count(u.uid)<>s.total OR min(u.uid)<>(s.slot::BIGINT<<32)
               OR max(u.uid)<>(s.slot::BIGINT<<32)+s.total-1
            UNION ALL SELECT uid FROM postings p ANTI JOIN units u USING(uid)
            UNION ALL SELECT min(slot) FROM sources WHERE active GROUP BY id HAVING count(*)>1)",
            [],
            |r| r.get(0),
        )?;
        ensure!(errors == 0, "inconsistent DuckDB rows: {errors}");
        if self.han {
            let dangling: i64 = tx.query_row(
                "SELECT count(*) FROM han_postings ANTI JOIN units USING(uid)",
                [],
                |r| r.get(0),
            )?;
            ensure!(dangling == 0, "orphaned Han postings: {dangling}");
        }
        if self.activity {
            let bad:i64=tx.query_row("SELECT count(*) FROM (
                SELECT e.slot FROM tool_events e LEFT JOIN sources s USING(slot)
                LEFT JOIN units u ON u.uid=(e.slot::BIGINT << 32)+e.pos
                WHERE s.slot IS NULL OR NOT s.active OR s.harness='' OR
                (e.kind='returned' AND e.pos IS NOT NULL) OR
                (e.kind<>'returned' AND (u.uid IS NULL OR u.role<>'tool' OR u.origin<>e.kind))
                UNION ALL SELECT p.slot FROM tool_paths p ANTI JOIN tool_events e
                  ON e.slot=p.slot AND e.pos=p.pos AND e.kind='call'
                UNION ALL SELECT u.uid >> 32 FROM units u ANTI JOIN tool_events e
                  ON u.uid=(e.slot::BIGINT << 32)+e.pos AND e.kind=u.origin
                  WHERE u.role='tool' AND u.origin IN ('call','failed')
                UNION ALL SELECT slot FROM tool_events WHERE pos IS NOT NULL GROUP BY slot,pos HAVING count(*)>1)",[],|r|r.get(0))?;
            ensure!(bad == 0, "inconsistent tool records: {bad}");
        }
        let mut value = self.status(ctx);
        value["ok"] = true.into();
        Ok(value)
    }
    pub fn call(&mut self, ctx: &Context, tool: Tool, input: Value) -> Result<Value> {
        self.call_cancellable(ctx, tool, input, &|| false)
    }
    pub fn call_cancellable(
        &mut self,
        ctx: &Context,
        tool: Tool,
        input: Value,
        cancelled: &dyn Fn() -> bool,
    ) -> Result<Value> {
        ensure!(!cancelled(), "request cancelled");
        let args = tool.decode(input)?;
        self.in_view(cancelled, |view| view.dispatch(ctx, tool, args))
    }

    /// Private local transport for MCP. Keep candidate quotes and the ordinary
    /// result in a single snapshot. The caller scores only after the read ends.
    pub fn retrieve_for_review(
        &mut self,
        ctx: &Context,
        input: Value,
        cancelled: &dyn Fn() -> bool,
    ) -> Result<Value> {
        ensure!(!cancelled(), "request cancelled");
        let args = Tool::Retrieve.decode(input)?;
        ensure!(
            args.evidence && args.rephrase.is_none(),
            "invalid review options"
        );
        self.in_view(cancelled, |view| {
            let mut pairs = Vec::new();
            let packet = view.retrieve_one(ctx, args, Some(&mut pairs))?;
            Ok(json!({"packet": packet, "pairs": pairs}))
        })
    }

    fn in_view(
        &mut self,
        cancelled: &dyn Fn() -> bool,
        read: impl FnOnce(&mut View<'_>) -> Result<Value>,
    ) -> Result<Value> {
        let mut connection = self.store.snapshot()?;
        let tx = connection.transaction()?;
        self.update(&tx)?;
        read(&mut View {
            reader: self,
            db: &tx,
            cancelled,
        })
    }
}

struct View<'a> {
    reader: &'a mut Reader,
    db: &'a Connection,
    cancelled: &'a dyn Fn() -> bool,
}
impl std::ops::Deref for View<'_> {
    type Target = Reader;
    fn deref(&self) -> &Reader {
        self.reader
    }
}
impl View<'_> {
    fn dispatch(&mut self, ctx: &Context, tool: Tool, args: Args) -> Result<Value> {
        if tool == Tool::LibraryCatalog
            || (tool == Tool::SessionSearch && args.query.is_none() && args.queries.is_empty())
        {
            let sel = self.select(ctx, tool, &args)?;
            return self.list(ctx, tool, args, &sel);
        }
        let selection = || self.select(ctx, tool, &args);
        match tool {
            Tool::Retrieve => self.retrieve(ctx, args),
            Tool::LibrarySearch | Tool::SessionSearch => self.search(tool, &args, &selection()?),
            Tool::LibraryCatalog => unreachable!(),
            Tool::LibraryRead | Tool::SessionRead => self.read(tool, &args, &selection()?),
            Tool::LibraryGrep | Tool::SessionGrep => self.grep(tool, &args, &selection()?),
            Tool::SessionStats => self.stats(&args, &selection()?),
            Tool::SessionFiles | Tool::SessionTools | Tool::SessionFailures | Tool::SessionSql => {
                self.analyze(ctx, tool, &args, &selection()?)
            }
        }
    }

    fn resolve<'a>(&'a self, ctx: &Context, id: &str) -> Result<Option<&'a Source>> {
        let visible = |s: &&Source| s.session() && ctx.agents.contains(&s.harness);
        if let Some(s) = self.sources.values().filter(visible).find(|s| s.id == id) {
            return Ok(Some(s));
        }
        let mut matches = self.sources.values().filter(visible).filter(|s| {
            s.native_id == id
                || (s.child
                    && s.harness == "claude"
                    && id.strip_prefix("agent-") == Some(s.native_id.as_str()))
        });
        let first = matches.next();
        ensure!(matches.next().is_none(), "ambiguous session ID");
        Ok(first)
    }

    fn select(&self, ctx: &Context, tool: Tool, args: &Args) -> Result<Selection> {
        let project = self.project(ctx);
        let since = args
            .since
            .as_deref()
            .map(bound)
            .transpose()?
            .unwrap_or(i64::MIN);
        let until = args
            .until
            .as_deref()
            .map(bound)
            .transpose()?
            .unwrap_or(i64::MAX);
        ensure!(since < until, "until must be later than since");
        if let Some(cwd) = &args.cwd {
            ensure!(Path::new(cwd).is_absolute(), "cwd must be absolute");
        }
        let mut slots = HashSet::new();
        if tool.sessions() {
            let parent = args
                .parent
                .as_ref()
                .map(|id| self.resolve(ctx, id))
                .transpose()?
                .flatten();
            let except = args
                .except_session
                .as_ref()
                .map(|id| self.resolve(ctx, id))
                .transpose()?
                .flatten();
            let session = args
                .session
                .as_ref()
                .map(|id| self.resolve(ctx, id))
                .transpose()?
                .flatten();
            let children = args.parent.is_some()
                || args
                    .subagents
                    .unwrap_or(tool != Tool::SessionSearch || args.session.is_some());
            for s in self
                .sources
                .values()
                .filter(|s| s.session() && ctx.agents.contains(&s.harness))
            {
                if (!children && s.child)
                    || args.harness.as_ref().is_some_and(|h| h != &s.harness)
                    || args
                        .cwd
                        .as_ref()
                        .is_some_and(|cwd| !Path::new(&s.cwd).starts_with(cwd))
                    || (args.project
                        && !Path::new(&s.cwd)
                            .starts_with(project.map(Path::new).unwrap_or(&ctx.cwd)))
                    || (args.session.is_some() && session.is_none_or(|x| x.slot != s.slot))
                    || (args.parent.is_some()
                        && parent.is_none_or(|p| {
                            s.parent != p.native_id || s.harness != p.harness || !s.child
                        }))
                    || except.is_some_and(|x| x.slot == s.slot)
                    || s.last_ms < since
                    || s.first_ms >= until
                {
                    continue;
                }
                slots.insert(s.slot);
            }
            if tool == Tool::SessionSearch
                && let Some(path) = &args.file
            {
                let path = path.replace('\\', "/");
                let re = Regex::new(&format!(
                    r#"(?i)(?:^|[\s/'"=:(<,\[\x60]){}(?:$|[\s'":),>\]!?;\x60])"#,
                    regex::escape(&path)
                ))?;
                let mut mentions = HashSet::new();
                let mut stmt=self.db.prepare("SELECT uid,body FROM units WHERE contains(lower(replace(body,chr(92),'/')),lower(?))")?;
                let mut rows = stmt.query([&path])?;
                while let Some(row) = rows.next()? {
                    let slot = (row.get::<_, i64>(0)? >> 32) as u32;
                    if slots.contains(&slot)
                        && re.is_match(&row.get::<_, String>(1)?.replace('\\', "/"))
                    {
                        mentions.insert(slot);
                    }
                }
                slots = mentions;
            }
        } else {
            let folder = args.folder.as_ref().map(|p| ctx.expand(p));
            let path = args.path.as_ref().map(|p| ctx.expand(p));
            let title = args.title.as_ref().map(|s| s.to_lowercase());
            for s in self.sources.values().filter(|s| !s.session() && !s.removed) {
                let in_scope = if s.scope == "user" {
                    args.scope.as_deref() != Some("project")
                } else {
                    args.scope.as_deref() != Some("user") && Some(s.scope.as_str()) == project
                };
                if in_scope
                    && args.kind.as_ref().is_none_or(|k| k == &s.kind)
                    && args.doc.as_ref().is_none_or(|id| id == &s.id)
                    && folder
                        .as_ref()
                        .is_none_or(|p| Path::new(&s.path).starts_with(p))
                    && path
                        .as_ref()
                        .is_none_or(|p| Path::new(&s.path).starts_with(p))
                    && title
                        .as_ref()
                        .is_none_or(|t| s.title.to_lowercase().contains(t))
                {
                    slots.insert(s.slot);
                }
            }
        }
        let speaker = args
            .role
            .clone()
            .or_else(|| (tool == Tool::SessionSearch).then(|| "dialogue".into()));
        Ok(Selection {
            slots,
            summaries: None,
            since,
            until,
            speaker,
            notices: Notices::Include,
        })
    }
}
