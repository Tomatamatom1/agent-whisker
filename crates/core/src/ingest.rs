mod archive;
mod backup;
mod link;
mod sync;

use crate::{
    Source, Store, Unit,
    lexical::{IndexMode, Terms},
    prefix,
    store::{delete_slots, has_han_index, load_sources, project_at, visit_units},
};
use anyhow::{Context, Result, bail, ensure};
use chrono::Utc;
use duckdb::{Appender, Connection, params};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};
use walkdir::WalkDir;

#[derive(Debug, Default, Serialize, serde::Deserialize)]
pub struct DocumentOptions {
    pub project: Option<PathBuf>,
    pub kind: Option<String>,
    pub title: Option<String>,
}

#[derive(Debug, Clone, Serialize, serde::Deserialize)]
pub struct SessionRoot {
    pub harness: String,
    pub path: PathBuf,
}

#[derive(Debug, Default, Serialize)]
pub struct ImportReport {
    pub linked: usize,
    pub reused: usize,
    pub updated: usize,
    pub failures: Vec<String>,
    pub indexed: usize,
    pub units: usize,
    pub unchanged: usize,
    pub skipped: usize,
    pub retained: usize,
    pub malformed: usize,
    pub ids: Vec<String>,
}

pub(crate) fn hash(data: &[u8]) -> String {
    hex::encode(Sha256::digest(data))
}

fn timestamp(path: &Path) -> Result<(String, u64, i64)> {
    let meta = fs::symlink_metadata(path)?;
    ensure!(meta.is_file(), "not a regular file: {}", path.display());
    let duration = meta
        .modified()?
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    Ok((
        format!("{}-{}", meta.len(), duration.as_nanos()),
        meta.len(),
        duration.as_millis() as i64,
    ))
}

// An identity change triggers a content check, not a conversion. A replaced file
// with a preserved mtime is still detected by inode and ctime on Unix.
fn document_stamp(path: &Path) -> Result<(String, u64, i64)> {
    let (stamp, size, ms) = timestamp(path)?;
    #[cfg(unix)]
    let stamp = {
        use std::os::unix::fs::MetadataExt;
        let meta = fs::symlink_metadata(path)?;
        format!(
            "file1:{stamp}:{}:{}:{}:{}",
            meta.dev(),
            meta.ino(),
            meta.ctime(),
            meta.ctime_nsec()
        )
    };
    Ok((stamp, size, ms))
}

fn digest(s: &Source) -> &str {
    s.stamp
        .rsplit_once('|')
        .map(|(_, hash)| hash)
        .or_else(|| s.stamp.strip_prefix("sha256:"))
        .unwrap_or(&s.version)
}

fn marked(dir: &Path) -> bool {
    match fs::symlink_metadata(dir.join(".agent-whisker-exclude")) {
        Ok(_) => true,
        Err(e) => !matches!(
            e.kind(),
            std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
        ),
    }
}

fn files(root: &Path, store: &Path, excluded: &[PathBuf]) -> Result<Vec<PathBuf>> {
    ensure!(root.try_exists()?, "source not found: {}", root.display());
    ensure!(!root.is_symlink(), "symlink roots are not collected");
    ensure!(
        !root.starts_with(store),
        "the collection cannot import itself"
    );
    ensure!(
        !root.ancestors().any(marked) && !excluded.iter().any(|p| root.starts_with(p)),
        "excluded path"
    );
    let mut found = Vec::new();
    let walker = WalkDir::new(root)
        .follow_links(false)
        .follow_root_links(false)
        .max_depth(32)
        .sort_by_file_name()
        .into_iter()
        .filter_entry(|e| {
            e.path() != store
                && !(e.file_type().is_dir() && marked(e.path()))
                && !excluded.iter().any(|p| e.path().starts_with(p))
                && (e.depth() == 0 || !e.file_name().to_string_lossy().starts_with('.'))
                && !(e.file_type().is_dir()
                    && matches!(
                        e.file_name().to_str(),
                        Some("node_modules" | "target" | "__pycache__")
                    ))
        });
    for entry in walker {
        let e = entry?;
        if e.file_type().is_file() {
            found.push(e.into_path());
        }
    }
    Ok(found)
}

fn exclusions(db: &Connection) -> Result<Vec<PathBuf>> {
    Ok(db
        .prepare("SELECT path FROM exclusions")?
        .query_map([], |r| Ok(PathBuf::from(r.get::<_, String>(0)?)))?
        .collect::<duckdb::Result<_>>()?)
}

fn plain_file(path: &Path) -> bool {
    let ext = path
        .extension()
        .unwrap_or_default()
        .to_string_lossy()
        .to_ascii_lowercase();
    matches!(
        ext.as_str(),
        "md" | "markdown"
            | "mdx"
            | "txt"
            | "rst"
            | "org"
            | "log"
            | "csv"
            | "tsv"
            | "adoc"
            | "tex"
            | "html"
            | "htm"
    )
}

pub trait Converter {
    fn accepts(&self, extension: &str) -> bool;
    fn extract(&self, extension: &str, bytes: &[u8]) -> Result<String>;
}

fn split_document(body: &str, pdf: bool) -> Vec<Unit> {
    if pdf {
        let mut out = Vec::new();
        let mut pos = 0;
        for (i, page) in body.split_inclusive('\x0c').enumerate() {
            for mut unit in split_text(page, false) {
                unit.byte_start += pos;
                unit.section = i as u32;
                out.push(unit);
            }
            pos += page.len() as u64;
        }
        return out;
    }
    split_text(body, true)
}

fn split_text(body: &str, markdown: bool) -> Vec<Unit> {
    const CHUNK: usize = 2048;
    let mut out = Vec::new();
    let mut start = 0;
    let mut offset = 0;
    let mut section = 0;
    let mut heading = "";
    let append = |out: &mut Vec<Unit>, start: usize, end: usize, heading: &str, section: u32| {
        if start < end {
            out.push(Unit {
                body: body[start..end].to_owned(),
                byte_start: start as u64,
                heading: heading.to_string(),
                section,
                ..Unit::default()
            });
        }
    };
    for line in body.split_inclusive('\n') {
        let stripped = line.trim_start_matches('#');
        let head = markdown
            && stripped.len() < line.len()
            && stripped.starts_with(' ')
            && line.len() - stripped.len() <= 6;
        if head || (offset - start + line.len() > CHUNK && offset > start) {
            append(&mut out, start, offset, heading, section);
            start = offset;
        }
        if head {
            if offset > 0 {
                section += 1;
            }
            heading = prefix(stripped.trim(), 240);
        }
        offset += line.len();
        while offset - start > CHUNK {
            let mut end = body.floor_char_boundary(start + CHUNK);
            if let Some(i) = body[start..end]
                .rfind(char::is_whitespace)
                .filter(|i| *i > CHUNK / 2)
            {
                end = start + i;
            }
            append(&mut out, start, end, heading, section);
            start = end;
        }
    }
    append(&mut out, start, offset, heading, section);
    out
}

#[derive(Clone, Copy)]
struct Posting {
    uid: i64,
    tf: u16,
    length: u16,
    field: u8,
    speaker: u8,
    ts: i64,
}

struct Index<'a> {
    mode: IndexMode,
    added: usize,
    app: Appender<'a>,
    words: HashMap<String, Vec<Posting>>,
    han_app: Option<Appender<'a>>,
    han: HashMap<u64, Vec<Posting>>,
    rows: usize,
}

impl<'a> Index<'a> {
    fn new(db: &'a Connection, mode: IndexMode) -> Result<Self> {
        Ok(Self {
            mode,
            added: 0,
            app: db.appender("postings")?,
            han_app: if mode == IndexMode::Legacy {
                None
            } else {
                Some(db.appender("han_postings")?)
            },
            han: HashMap::new(),
            words: HashMap::new(),
            rows: 0,
        })
    }

    fn add(&mut self, source: &Source, uid: i64, unit: &Unit) -> Result<u16> {
        if unit.role == "hidden" {
            return Ok(0);
        }
        let mut fields = [(unit.body.as_str(), 1), ("", 2), ("", 3)];
        if !source.session() {
            fields[1].0 = &unit.heading;
            if uid as u32 == 0 {
                fields[2].0 = &source.title;
            }
        } else if uid as u32 == 0
            && !source.title.is_empty()
            && !unit.body.starts_with(&source.title)
        {
            fields[1].0 = &source.title;
        }
        let terms = Terms::collect(&fields, self.mode);
        let n = terms.counts.len() + terms.han.len();
        self.added += n;
        self.rows += n;
        let posting = |(tf, field)| Posting {
            uid,
            tf,
            field,
            length: terms.length.max(1),
            speaker: unit.speaker(),
            ts: unit.ts_ms,
        };
        for (term, hit) in terms.counts {
            self.words.entry(term).or_default().push(posting(hit));
        }
        for (code, hit) in terms.han {
            self.han.entry(code).or_default().push(posting(hit));
        }
        if self.rows >= 500_000 {
            self.flush()?;
        }
        Ok(terms.length.max(1))
    }

    fn flush(&mut self) -> Result<()> {
        Self::flush_terms(&mut self.app, &mut self.words)?;
        if let Some(app) = &mut self.han_app {
            Self::flush_terms(app, &mut self.han)?;
        }
        self.rows = 0;
        Ok(())
    }
    fn flush_terms<K: Ord + duckdb::ToSql>(
        app: &mut Appender<'_>,
        words: &mut HashMap<K, Vec<Posting>>,
    ) -> Result<()> {
        let mut sorted = words.drain().collect::<Vec<_>>();
        sorted.sort_unstable_by(|a, b| a.0.cmp(&b.0));
        for (term, list) in sorted {
            for p in list {
                app.append_row(params![
                    term, p.uid, p.tf, p.length, p.field, p.speaker, p.ts
                ])?;
            }
        }
        app.flush()?;
        Ok(())
    }
}

struct Batch<'a> {
    activity: Option<crate::activity::Writer<'a>>,
    records: Appender<'a>,
    units: Appender<'a>,
    index: Index<'a>,
    next: u32,
    old: HashMap<String, Source>,
    seen: HashSet<String>,
    replace: Vec<u32>,
    stamps: Vec<(u32, String)>,
    report: ImportReport,
}

impl<'a> Batch<'a> {
    fn new(db: &'a Connection) -> Result<Self> {
        let old = load_sources(db, true)?
            .into_values()
            .map(|s| (s.id.clone(), s))
            .collect();
        let max: u32 = db.query_row("SELECT coalesce(max(slot),0) FROM sources", [], |r| {
            r.get(0)
        })?;
        Ok(Self {
            activity: if crate::activity::exists(db)? {
                Some(crate::activity::Writer::open(db)?)
            } else {
                None
            },
            records: db.appender("sources")?,
            units: db.appender("units")?,
            index: Index::new(
                db,
                if has_han_index(db)? {
                    IndexMode::Current
                } else {
                    IndexMode::Legacy
                },
            )?,
            next: max + 1,
            old,
            seen: HashSet::new(),
            replace: Vec::new(),
            stamps: Vec::new(),
            report: ImportReport::default(),
        })
    }

    fn push(&mut self, s: Source, units: Vec<Unit>) -> Result<()> {
        self.replace_source(s, units, Vec::new())
    }

    fn session(
        &mut self,
        db: &Connection,
        source: Source,
        update: crate::sessions::Update,
    ) -> Result<()> {
        if update.append {
            self.extend(db, source, update.units, update.events)
        } else if update.units.is_empty() {
            self.report.skipped += 1;
            Ok(())
        } else {
            self.replace_source(source, update.units, update.events)
        }
    }

    fn replace_source(
        &mut self,
        mut s: Source,
        units: Vec<Unit>,
        events: Vec<crate::activity::Event>,
    ) -> Result<()> {
        ensure!(self.next <= i32::MAX as u32, "source key limit reached");
        s.slot = self.next;
        self.next += 1;
        s.total = units.len().try_into()?;
        if let Some(prev) = self.old.get(&s.id) {
            if prev.removed {
                self.report.skipped += 1;
                return Ok(());
            }
            if s.session()
                && (prev.total > s.total
                    || (!prev.native_id.is_empty() && prev.native_id != s.native_id))
            {
                self.report.retained += 1;
                return Ok(());
            }
            if prev.version == s.version
                && prev.title == s.title
                && prev.kind == s.kind
                && !s.session()
            {
                self.report.unchanged += 1;
                return Ok(());
            }
            self.replace.push(prev.slot);
        }
        self.add_units(&mut s, 0, &units, events)?;
        self.records.append_row(params![
            s.slot,
            s.id,
            s.path,
            s.scope,
            s.title,
            s.kind,
            s.version,
            s.bytes,
            s.harness,
            s.native_id,
            s.cwd,
            s.parent,
            s.child,
            s.first_ms,
            s.last_ms,
            s.total,
            s.stamp,
            s.words,
            true,
            false
        ])?;
        Ok(())
    }

    fn extend(
        &mut self,
        db: &Connection,
        mut s: Source,
        units: Vec<Unit>,
        events: Vec<crate::activity::Event>,
    ) -> Result<()> {
        let start = s.total;
        s.total = s
            .total
            .checked_add(units.len().try_into()?)
            .context("entry limit exceeded")?;
        self.add_units(&mut s, start, &units, events)?;
        let rows=db.execute(
            "UPDATE sources SET total=?,words=?,first_ms=?,last_ms=?,stamp=?,bytes=?,version=? WHERE slot=?",
            params![s.total,s.words,s.first_ms,s.last_ms,s.stamp,s.bytes,s.version,s.slot])?;
        ensure!(rows == 1, "missing session during append");
        Ok(())
    }

    fn add_units(
        &mut self,
        s: &mut Source,
        start: u32,
        units: &[Unit],
        events: Vec<crate::activity::Event>,
    ) -> Result<()> {
        if s.session()
            && let Some(writer) = &mut self.activity
        {
            writer.write(s, start, units, events)?;
        }
        for (i, unit) in units.iter().enumerate() {
            let uid = s.uid(start + i as u32);
            self.units.append_row(params![
                uid,
                unit.body,
                unit.heading,
                unit.section,
                unit.byte_start,
                unit.role,
                unit.origin,
                unit.ts_ms,
                unit.clipped
            ])?;
            s.words += u64::from(self.index.add(s, uid, unit)?);
        }
        self.report.units += units.len();
        self.report.indexed += 1;
        if self.report.ids.len() < 50 {
            self.report.ids.push(s.id.clone());
        }
        Ok(())
    }

    fn reuse(
        &mut self,
        db: &Connection,
        id: &str,
        opts: &DocumentOptions,
        stamp: String,
    ) -> Result<()> {
        let s = &self.old[id];
        self.report.reused += 1;
        if s.stamp != stamp {
            self.stamps.push((s.slot, stamp));
        }
        let title = opts.title.as_ref().unwrap_or(&s.title);
        let kind = opts.kind.as_ref().unwrap_or(&s.kind);
        if *title == s.title && *kind == s.kind {
            self.report.unchanged += 1;
            return Ok(());
        }
        if *title != s.title {
            let (uid, unit) = db.query_row(
                "SELECT * FROM units WHERE uid=?",
                [s.uid(0)],
                crate::store::unit_row,
            )?;
            db.execute("DELETE FROM postings WHERE uid=?", [uid])?;
            if self.index.han_app.is_some() {
                db.execute("DELETE FROM han_postings WHERE uid=?", [uid])?;
            }
            self.index.add(
                &Source {
                    title: title.clone(),
                    ..s.clone()
                },
                uid,
                &unit,
            )?;
        }
        db.execute(
            "UPDATE sources SET title=?,kind=? WHERE slot=?",
            params![title, kind, s.slot],
        )?;
        self.report.updated += 1;
        Ok(())
    }

    fn finish(mut self, db: &Connection, sessions: bool) -> Result<(ImportReport, bool)> {
        if let Some(writer) = self.activity {
            writer.finish()?;
        }
        self.records.flush()?;
        self.units.flush()?;
        self.index.flush()?;
        drop((self.records, self.units, self.index));
        delete_slots(db, &self.replace, !sessions)?;
        if !self.stamps.is_empty() {
            db.execute_batch("CREATE TEMP TABLE changed_files(slot UINTEGER,stamp VARCHAR)")?;
            let mut app = db.appender("changed_files")?;
            for (slot, stamp) in &self.stamps {
                app.append_row(params![slot, stamp])?;
            }
            app.flush()?;
            drop(app);
            db.execute_batch(
                "UPDATE sources SET stamp=f.stamp FROM changed_files f WHERE sources.slot=f.slot",
            )?;
        }
        let changed =
            self.report.indexed != 0 || self.report.updated > 0 || !self.stamps.is_empty();
        if changed && sessions {
            db.execute(
                "UPDATE metadata SET synced_ms=?",
                [Utc::now().timestamp_millis()],
            )?;
        }
        Ok((self.report, changed))
    }
}

impl Store {
    pub fn ingest(&self, paths: &[PathBuf], opts: &DocumentOptions) -> Result<ImportReport> {
        self.ingest_with(paths, opts, None)
    }

    pub fn ingest_with(
        &self,
        paths: &[PathBuf],
        opts: &DocumentOptions,
        converter: Option<&dyn Converter>,
    ) -> Result<ImportReport> {
        ensure!(!paths.is_empty(), "provide a file or directory");
        if let Some(kind) = &opts.kind {
            ensure!(
                matches!(kind.as_str(), "note" | "web" | "skill" | "paper"),
                "invalid document kind"
            );
        }
        ensure!(
            opts.title.is_none() || (paths.len() == 1 && paths[0].is_file()),
            "--title needs a single file"
        );
        self.write(|db| {
            let scope = match &opts.project {
                Some(path) => project_at(db, path)?.context("no registered project here")?,
                None => "user".to_owned(),
            };
            let excluded = exclusions(db)?;
            let mut batch = Batch::new(db)?;
            let by_path = batch
                .old
                .values()
                .filter(|s| !s.session() && s.scope == scope)
                .map(|s| (s.path.clone(), s.id.clone()))
                .collect::<HashMap<_, _>>();
            for root in paths {
                ensure!(!root.is_symlink(), "symlink roots are not collected");
                ensure!(
                    !std::path::absolute(root)?.ancestors().any(marked),
                    "excluded path"
                );
                let root = root
                    .canonicalize()
                    .with_context(|| format!("cannot resolve {}", root.display()))?;
                let single = root.is_file();
                if scope != "user" {
                    ensure!(
                        root.starts_with(&scope),
                        "project source is outside its registered root"
                    );
                }
                for path in files(&root, &self.home.canonicalize()?, &excluded)? {
                    let ext = path
                        .extension()
                        .unwrap_or_default()
                        .to_string_lossy()
                        .to_ascii_lowercase();
                    let extractor = converter.filter(|c| c.accepts(&ext));
                    if !single && !plain_file(&path) && extractor.is_none() {
                        batch.report.skipped += 1;
                        continue;
                    }
                    let label = path.to_str().context("path must be UTF-8")?.to_owned();
                    let id = by_path.get(&label).cloned().unwrap_or_else(|| {
                        format!("d_{}", &hash(format!("{scope}\0{label}").as_bytes())[..24])
                    });
                    if !batch.seen.insert(id.clone()) {
                        continue;
                    }
                    if batch.old.get(&id).is_some_and(|old| old.removed) {
                        batch.report.skipped += 1;
                        continue;
                    }
                    let (identity, bytes, ms) = document_stamp(&path)?;
                    #[cfg(unix)]
                    if let Some(old) = batch.old.get(&id)
                        && old
                            .stamp
                            .split_once('|')
                            .is_some_and(|(prior, _)| prior == identity)
                    {
                        batch.reuse(db, &id, opts, old.stamp.clone())?;
                        continue;
                    }
                    if bytes > 64 * 1024 * 1024 {
                        if single {
                            bail!("text file exceeds 64 MiB");
                        }
                        batch.report.skipped += 1;
                        continue;
                    }
                    let raw = fs::read(&path)?;
                    ensure!(
                        document_stamp(&path)?.0 == identity,
                        "file changed while reading {}",
                        path.display()
                    );
                    let version = hash(&raw);
                    let stamp = format!("{identity}|{version}");
                    if batch.old.get(&id).is_some_and(|old| digest(old) == version) {
                        batch.reuse(db, &id, opts, stamp)?;
                        continue;
                    }
                    let converted;
                    let text = if let Some(converter) = extractor {
                        match converter.extract(&ext, &raw) {
                            Ok(value) => {
                                converted = value;
                                converted.as_str()
                            }
                            Err(e) if single => {
                                return Err(e.context(format!("cannot convert {label}")));
                            }
                            Err(e) => {
                                batch.report.skipped += 1;
                                if batch.report.failures.len() < 20 {
                                    batch.report.failures.push(format!("{label}: {e}"));
                                }
                                continue;
                            }
                        }
                    } else if let Ok(text) = std::str::from_utf8(&raw) {
                        text
                    } else {
                        if single {
                            bail!("a UTF-8 text file or supported converter is required");
                        }
                        batch.report.skipped += 1;
                        continue;
                    };
                    if text.contains('\0') || text.trim().is_empty() {
                        if single {
                            bail!("empty or binary document");
                        }
                        batch.report.skipped += 1;
                        continue;
                    }
                    let units = split_document(text, ext == "pdf");
                    let title = opts
                        .title
                        .clone()
                        .or_else(|| {
                            units
                                .iter()
                                .find(|u| !u.heading.is_empty())
                                .map(|u| u.heading.clone())
                        })
                        .unwrap_or_else(|| {
                            path.file_stem()
                                .unwrap_or_default()
                                .to_string_lossy()
                                .to_string()
                        });
                    let kind = opts.kind.clone().unwrap_or_else(|| {
                        match path.file_name().and_then(|s| s.to_str()) {
                            Some("SKILL.md") => "skill",
                            _ if ext == "pdf" => "paper",
                            _ if matches!(
                                path.extension().and_then(|s| s.to_str()),
                                Some("html" | "htm")
                            ) =>
                            {
                                "web"
                            }
                            _ => "note",
                        }
                        .to_owned()
                    });
                    let source = Source {
                        id,
                        path: label,
                        scope: scope.clone(),
                        title,
                        kind,
                        version,
                        bytes,
                        first_ms: ms,
                        last_ms: ms,
                        stamp,
                        ..Source::default()
                    };
                    batch.push(source, units)?;
                }
            }
            batch.finish(db, false)
        })
    }

    pub fn upgrade_index(&self) -> Result<usize> {
        self.index_stored(true)
    }

    pub fn rebuild(&self) -> Result<usize> {
        self.index_stored(false)
    }

    fn index_stored(&self, upgrade: bool) -> Result<usize> {
        self.write(|db| {
            let current = has_han_index(db)?;
            let missing_activity = !crate::activity::exists(db)?;
            if missing_activity {
                crate::activity::upgrade(db)?;
            }
            if upgrade && current {
                return Ok((0, missing_activity));
            }
            let sources = load_sources(db, true)?;
            if !current {
                db.execute_batch(include_str!("han.sql"))?;
            }
            let mode = if upgrade {
                IndexMode::Supplement
            } else {
                db.execute_batch("DELETE FROM postings; DELETE FROM han_postings")?;
                IndexMode::Current
            };
            let mut index = Index::new(db, mode)?;
            let mut count = 0;
            let mut ordered = sources.values().collect::<Vec<_>>();
            ordered.sort_unstable_by_key(|s| s.slot);
            visit_units(db, &ordered, |source, uid, unit| {
                index.add(source, uid, &unit)?;
                count += 1;
                Ok(())
            })?;
            index.flush()?;
            Ok((if upgrade { index.added } else { count }, true))
        })
    }
}
