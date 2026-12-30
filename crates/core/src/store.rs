use crate::{Source, Unit, query::Reader};
use anyhow::{Context, Result, bail, ensure};
use duckdb::{AccessMode, Config, Connection, params};
use std::{
    collections::HashMap,
    fmt,
    fs::{self, File},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::SystemTime,
};

const FORMAT: i32 = 1;
const FILE: &str = "whisker.duckdb";
#[derive(Debug)]
pub struct NotInitialized;
impl fmt::Display for NotInitialized {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("no DuckDB collection here. Run agent-whisker init first")
    }
}
impl std::error::Error for NotInitialized {}

#[derive(Clone)]
pub struct Store {
    pub(crate) home: PathBuf,
    resident: Option<Arc<Mutex<Connection>>>,
}

#[derive(PartialEq, Eq, Clone, Debug)]
pub(crate) struct Stamp {
    modified: SystemTime,
    length: u64,
    #[cfg(unix)]
    inode: u64,
}

impl Stamp {
    pub(crate) fn same_file(&self, other: &Self) -> bool {
        #[cfg(unix)]
        {
            self.inode == other.inode
        }
        #[cfg(not(unix))]
        {
            self == other
        }
    }
}

fn regular(path: &Path) -> Result<Option<fs::Metadata>> {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            ensure!(
                meta.is_file(),
                "expected a regular file at {}",
                path.display()
            );
            Ok(Some(meta))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
    }
}

fn connect(path: &Path, mode: AccessMode) -> Result<Connection> {
    let config = Config::default()
        .access_mode(mode)?
        .threads(2)?
        .max_memory("1GB")?
        .enable_autoload_extension(false)?
        .enable_external_access(false)?;
    Ok(Connection::open_with_flags(path, config)?)
}

fn check(db: &Connection) -> Result<()> {
    let version: i32 = db
        .query_row("SELECT format FROM metadata", [], |row| row.get(0))
        .context("not an agent-whisker DuckDB file")?;
    ensure!(
        version == FORMAT,
        "unsupported agent-whisker format {version} (expected {FORMAT})"
    );
    Ok(())
}

pub(crate) fn has_han_index(db: &Connection) -> Result<bool> {
    Ok(db.query_row(
        "SELECT EXISTS (SELECT 1 FROM duckdb_tables() WHERE schema_name='main' AND table_name='han_postings')",
        [],
        |r| r.get(0),
    )?)
}

impl Store {
    pub fn new(home: impl Into<PathBuf>) -> Result<Self> {
        let home = home.into();
        ensure!(
            home.is_absolute() && home.parent().is_some(),
            "choose an absolute directory below the filesystem root"
        );
        Ok(Self {
            home,
            resident: None,
        })
    }
    pub fn file(&self) -> PathBuf {
        self.home.join(FILE)
    }
    pub(crate) fn stamp(&self) -> Result<Stamp> {
        #[cfg(unix)]
        use std::os::unix::fs::MetadataExt;
        let meta = regular(&self.file())?.ok_or(NotInitialized)?;
        Ok(Stamp {
            modified: meta.modified()?,
            length: meta.len(),
            #[cfg(unix)]
            inode: meta.ino(),
        })
    }
    pub fn reader(&self) -> Result<Reader> {
        let mut db = self.snapshot()?;
        let tx = db.transaction()?;
        Reader::open(self.clone(), self.stamp()?, &tx)
    }

    /// Keep one DuckDB instance for the service. Cloned connections have
    /// independent transactions and share the same bounded buffer manager.
    pub fn resident(&self) -> Result<Self> {
        let _lock = self.writer_lock()?;
        let db = self.connection(AccessMode::ReadWrite)?;
        Ok(Self {
            home: self.home.clone(),
            resident: Some(Arc::new(Mutex::new(db))),
        })
    }
    pub(crate) fn snapshot(&self) -> Result<Connection> {
        self.connection(AccessMode::ReadOnly)
    }
    fn connection(&self, mode: AccessMode) -> Result<Connection> {
        if let Some(db) = &self.resident {
            let handle = db
                .lock()
                .map_err(|_| anyhow::anyhow!("database unavailable"))?;
            return Ok(handle.try_clone()?);
        }
        self.stamp()?;
        ensure!(
            !self.home.is_symlink(),
            "the collection root cannot be a symlink"
        );
        regular(&self.home.join("whisker.duckdb.wal"))?;
        let db = connect(&self.file(), mode)?;
        check(&db)?;
        Ok(db)
    }
    pub fn init(&self) -> Result<bool> {
        if regular(&self.file())?.is_some() {
            self.reader()?;
            return Ok(false);
        }
        if !self.home.try_exists()? {
            let mut dir = fs::DirBuilder::new();
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                dir.mode(0o700);
            }
            dir.recursive(true).create(&self.home)?;
        }
        ensure!(
            !self.home.join("store.lock").try_exists()?,
            "this directory contains a legacy store. Choose a different --home"
        );
        ensure!(
            !self.home.is_symlink(),
            "the collection root cannot be a symlink"
        );
        for item in fs::read_dir(&self.home)? {
            let entry = item?;
            ensure!(
                entry.file_name() == "writer.lock" && entry.file_type()?.is_file(),
                "choose an empty directory for --home"
            );
        }
        let _guard = self.writer_lock()?;
        if regular(&self.file())?.is_some() {
            self.snapshot()?;
            return Ok(false);
        }
        ensure!(
            regular(&self.home.join("whisker.duckdb.wal"))?.is_none(),
            "orphaned DuckDB log"
        );
        let stage = tempfile::Builder::new()
            .prefix(".init-")
            .tempdir_in(&self.home)?;
        let next = stage.path().join(FILE);
        let db = connect(&next, AccessMode::ReadWrite)?;
        db.execute_batch(include_str!("schema.sql"))?;
        db.execute_batch(crate::activity::SCHEMA)?;
        db.execute_batch(include_str!("han.sql"))?;
        db.execute_batch("UPDATE metadata SET generation=1; CHECKPOINT")?;
        db.close().map_err(|(_, e)| e)?;
        ensure!(
            !stage.path().join("whisker.duckdb.wal").try_exists()?,
            "incomplete initial checkpoint"
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&next, fs::Permissions::from_mode(0o600))?;
        }
        File::open(&next)?.sync_all()?;
        fs::rename(&next, self.file())?;
        #[cfg(unix)]
        File::open(&self.home)?.sync_all()?;
        Ok(true)
    }

    fn writer_lock(&self) -> Result<File> {
        ensure!(
            !self.home.is_symlink(),
            "the collection root cannot be a symlink"
        );
        let lock = self.home.join("writer.lock");
        regular(&lock)?;
        let writer = File::options()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(lock)?;
        writer
            .try_lock()
            .context("another writer is updating this collection")?;
        Ok(writer)
    }

    pub(crate) fn write<T>(&self, f: impl FnOnce(&Connection) -> Result<(T, bool)>) -> Result<T> {
        let _guard = self.writer_lock()?;
        let mut db = self.connection(AccessMode::ReadWrite)?;
        let tx = db.transaction()?;
        let (value, changed) = f(&tx)?;
        if changed {
            tx.execute_batch("UPDATE metadata SET generation=generation+1")?;
            tx.commit()?;
        } else {
            tx.rollback()?;
        }
        Ok(value)
    }

    pub fn project(&self, path: &Path, name: Option<&str>) -> Result<()> {
        let root = directory(path)?;
        self.write(|db| {
            if let Some(name) = name {
                ensure!(!name.trim().is_empty(), "empty project name");
                db.execute(
                    "INSERT OR REPLACE INTO projects VALUES (?,?)",
                    params![root, name],
                )?;
            } else {
                ensure!(
                    db.execute("DELETE FROM projects WHERE root=?", [root])? > 0,
                    "no project at this root"
                );
            }
            Ok(((), true))
        })
    }

    pub fn exclude(&self, path: &Path, add: bool) -> Result<()> {
        let path = path.canonicalize().or_else(|_| std::path::absolute(path))?;
        let text = path.to_str().context("path is not UTF-8")?;
        self.write(|db| {
            let sql = if add {
                "INSERT OR IGNORE INTO exclusions VALUES (?)"
            } else {
                "DELETE FROM exclusions WHERE path=?"
            };
            Ok(((), db.execute(sql, [text])? > 0))
        })
    }

    pub fn set_removed(&self, id: &str, cwd: &Path, removed: bool) -> Result<()> {
        self.write(|db|{
            let project=project_at(db,cwd)?.unwrap_or_default();
            let n=db.execute(
                "UPDATE sources SET removed=? WHERE id=? AND active AND harness='' AND scope IN ('user',?)",
                params![removed,id,project],
            )?;
            ensure!(n==1,"no such document in this scope");
            Ok(((),true))
        })
    }

    pub fn forget(&self, id: &str, enabled: &[String]) -> Result<usize> {
        self.write(|db| {
            let sources = load_sources(db, true)?;
            let allowed = |s: &&Source| s.session() && enabled.contains(&s.harness);
            let mut candidates = sources
                .values()
                .filter(allowed)
                .filter(|s| s.id == id || s.native_id == id);
            let session = candidates.next().context("session not found")?;
            ensure!(candidates.next().is_none(), "ambiguous session ID");
            let mut slots = Vec::new();
            for s in sources.values().filter(allowed).filter(|s| {
                s.harness == session.harness
                    && (s.id == session.id
                        || (!session.native_id.is_empty()
                            && (s.native_id == session.native_id || s.parent == session.native_id)))
            }) {
                db.execute(
                    "INSERT OR REPLACE INTO forgotten VALUES (?,?,?)",
                    params![s.id, s.harness, s.native_id],
                )?;
                slots.push(s.slot);
            }
            delete_slots(db, &slots, false)?;
            Ok((slots.len(), true))
        })
    }
}

pub(crate) fn delete_slots(db: &Connection, slots: &[u32], keep_versions: bool) -> Result<()> {
    if slots.is_empty() {
        return Ok(());
    }
    db.execute_batch("CREATE OR REPLACE TEMP TABLE obsolete(slot UINTEGER)")?;
    let mut app = db.appender("obsolete")?;
    for slot in slots {
        app.append_row([slot])?;
    }
    app.flush()?;
    drop(app);
    db.execute_batch("DELETE FROM postings WHERE (uid >> 32) IN (SELECT slot FROM obsolete)")?;
    if has_han_index(db)? {
        db.execute_batch(
            "DELETE FROM han_postings WHERE (uid >> 32) IN (SELECT slot FROM obsolete)",
        )?;
    }
    if !keep_versions && crate::activity::exists(db)? {
        db.execute_batch(
            "DELETE FROM tool_events WHERE slot IN (SELECT slot FROM obsolete);
                          DELETE FROM tool_paths WHERE slot IN (SELECT slot FROM obsolete)",
        )?;
    }
    if keep_versions {
        db.execute_batch(
            "UPDATE sources SET active=false WHERE slot IN (SELECT slot FROM obsolete)",
        )?;
    } else {
        db.execute_batch(
            "DELETE FROM units WHERE (uid >> 32) IN (SELECT slot FROM obsolete);
                          DELETE FROM sources WHERE slot IN (SELECT slot FROM obsolete)",
        )?;
    }
    Ok(())
}

pub(crate) fn directory(path: &Path) -> Result<String> {
    let path = path
        .canonicalize()
        .with_context(|| format!("cannot resolve {}", path.display()))?;
    ensure!(path.is_dir(), "not a directory");
    Ok(path.to_str().context("directory is not UTF-8")?.to_owned())
}

pub(crate) fn projects(db: &Connection) -> Result<Vec<(String, String)>> {
    Ok(db
        .prepare("SELECT root,name FROM projects ORDER BY length(root) DESC,root")?
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<duckdb::Result<_>>()?)
}
pub(crate) fn project_at(db: &Connection, cwd: &Path) -> Result<Option<String>> {
    let cwd = cwd.canonicalize().unwrap_or_else(|_| cwd.to_owned());
    Ok(projects(db)?
        .into_iter()
        .find(|(root, _)| cwd.starts_with(root))
        .map(|(root, _)| root))
}

pub(crate) fn load_sources(db: &Connection, active: bool) -> Result<HashMap<u32, Source>> {
    let mut sources = HashMap::new();
    let mut statement = db.prepare(
        "SELECT slot,id,path,scope,title,kind,version,bytes,harness,native_id,cwd,parent,
        child,first_ms,last_ms,total,stamp,removed,words FROM sources WHERE active=?",
    )?;
    let mut rows = statement.query([active])?;
    while let Some(row) = rows.next()? {
        let s = Source {
            slot: row.get(0)?,
            id: row.get(1)?,
            path: row.get(2)?,
            scope: row.get(3)?,
            title: row.get(4)?,
            kind: row.get(5)?,
            version: row.get(6)?,
            bytes: row.get(7)?,
            harness: row.get(8)?,
            native_id: row.get(9)?,
            cwd: row.get(10)?,
            parent: row.get(11)?,
            child: row.get(12)?,
            first_ms: row.get(13)?,
            last_ms: row.get(14)?,
            total: row.get(15)?,
            stamp: row.get(16)?,
            removed: row.get(17)?,
            words: row.get(18)?,
        };
        if s.slot == 0 || s.slot > i32::MAX as u32 {
            bail!("invalid source key");
        }
        sources.insert(s.slot, s);
    }
    Ok(sources)
}

pub(crate) fn unit_row(row: &duckdb::Row<'_>) -> duckdb::Result<(i64, Unit)> {
    Ok((
        row.get(0)?,
        Unit {
            body: row.get(1)?,
            heading: row.get(2)?,
            section: row.get(3)?,
            byte_start: row.get(4)?,
            role: row.get(5)?,
            origin: row.get(6)?,
            ts_ms: row.get(7)?,
            clipped: row.get(8)?,
        },
    ))
}

// Callers supply ascending slots. Disjoint raw uid ranges let DuckDB skip
// unrelated row groups even when a selection has gaps.
pub(crate) fn visit_units(
    db: &Connection,
    mut sources: &[&Source],
    mut visit: impl FnMut(&Source, i64, Unit) -> Result<()>,
) -> Result<()> {
    debug_assert!(sources.windows(2).all(|w| w[0].slot < w[1].slot));
    while let Some(first) = sources.first() {
        let batch = if first.session() { 2048 } else { 16384 };
        let mut total = 0;
        let mut n = 0;
        for s in sources.iter().take(1024) {
            if s.session() != first.session() || s.total > batch - total {
                break;
            }
            total += s.total;
            n += 1;
        }
        let (window, tail) = sources.split_at(n.max(1));
        sources = tail;
        let last = window.last().unwrap();
        let mut sql = "SELECT * FROM units WHERE uid BETWEEN ? AND ?".to_owned();
        if last.slot - first.slot + 1 != window.len() as u32 {
            let slots = window
                .iter()
                .map(|s| s.slot.to_string())
                .collect::<Vec<_>>();
            sql.push_str(&format!(" AND (uid >> 32) IN ({})", slots.join(",")));
        }
        sql.push_str(" ORDER BY uid");
        let mut stmt = db.prepare_cached(&sql)?;
        let mut expected = window
            .iter()
            .flat_map(|s| (0..s.total).map(move |at| (*s, s.uid(at))));
        for start in (0..first.total.max(1)).step_by(batch as usize) {
            let end = if first.total - start > batch {
                first.uid(start + batch - 1)
            } else {
                last.uid(u32::MAX)
            };
            for row in stmt.query_map(params![first.uid(start), end], unit_row)? {
                let (uid, unit) = row?;
                let (s, id) = expected.next().context("wrong unit count")?;
                ensure!(uid == id, "unexpected unit order or missing unit");
                visit(s, uid, unit)?;
            }
        }
        ensure!(expected.next().is_none(), "wrong unit count");
    }
    Ok(())
}
