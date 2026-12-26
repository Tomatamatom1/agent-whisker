use super::{Batch, ImportReport, Source, Store, Unit, split_document};
use crate::{HARNESS_NAMES, sessions::redact};
use anyhow::{Context, Result, bail, ensure};
use duckdb::params;
use serde::Deserialize;
use std::{
    collections::HashSet,
    fs::File,
    io::{BufRead, BufReader, Read},
    path::Path,
};

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "lowercase", deny_unknown_fields)]
enum Record {
    Hashes {
        format: u32,
    },
    Hash {
        id: String,
        version: String,
        digest: String,
    },
    Whisker {
        format: u32,
    },
    Project {
        root: String,
        name: String,
    },
    Observed {
        id: String,
        path: String,
        size: u64,
        mtime_us: u64,
    },
    Document {
        id: String,
        scope: String,
        path: String,
        kind: String,
        title: String,
        version: String,
        #[serde(default)]
        digest: Option<String>,
        time: i64,
        text: String,
    },
    Forgotten {
        id: String,
        harness: String,
        native: String,
    },
    Session {
        id: String,
        harness: String,
        native: String,
        cwd: String,
        title: String,
        child: bool,
        parent: String,
        first: i64,
        last: i64,
    },
    Entry {
        at: usize,
        role: String,
        time: i64,
        text: String,
        clipped: bool,
        origin: String,
    },
    End {
        count: usize,
    },
    Complete {
        records: usize,
    },
}

fn next(reader: &mut impl BufRead, line: &mut Vec<u8>) -> Result<Option<Record>> {
    const MAX: u64 = 128 * 1024 * 1024;
    line.clear();
    let n = reader.take(MAX + 1).read_until(b'\n', line)?;
    if n == 0 {
        return Ok(None);
    }
    ensure!(n as u64 <= MAX, "archive record too large");
    Ok(Some(
        serde_json::from_slice(line).context("malformed archive record")?,
    ))
}

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
}

impl Store {
    pub fn import_file_hashes(&self, path: &Path) -> Result<ImportReport> {
        ensure!(
            std::fs::symlink_metadata(path)?.is_file(),
            "archive must be a regular file"
        );
        let mut reader = BufReader::new(File::open(path)?);
        let mut line = Vec::new();
        ensure!(
            matches!(
                next(&mut reader, &mut line)?,
                Some(Record::Hashes { format: 1 })
            ),
            "expected file hashes"
        );
        self.write(|db| {
            db.execute_batch("CREATE TEMP TABLE file_hashes(id VARCHAR PRIMARY KEY,version VARCHAR,digest VARCHAR)")?;
            let mut app=db.appender("file_hashes")?;
            let mut count=0;
            loop {
                match next(&mut reader,&mut line)? {
                    Some(Record::Hash{id,version,digest}) if valid_id(&id) && valid_digest(&digest) => {
                        app.append_row(params![id,version,digest])?;
                        count+=1;
                    }
                    Some(Record::Complete{records}) if records==count && next(&mut reader,&mut line)?.is_none() => break,
                    _=>bail!("incomplete file hash archive"),
                }
            }
            app.flush()?;
            drop(app);
            let attached=db.execute("UPDATE sources SET stamp='sha256:' || h.digest FROM file_hashes h
              WHERE sources.id=h.id AND sources.version=h.version AND active AND harness='' AND stamp=''",[])?;
            Ok((ImportReport{linked:attached,skipped:count-attached,..Default::default()},attached>0))
        })
    }

    pub fn import(&self, path: &Path) -> Result<ImportReport> {
        ensure!(
            std::fs::symlink_metadata(path)?.is_file(),
            "archive must be a regular file"
        );
        let mut reader = BufReader::new(File::open(path)?);
        let mut line = Vec::new();
        ensure!(
            matches!(
                next(&mut reader, &mut line)?,
                Some(Record::Whisker { format: 1 })
            ),
            "expected a version 1 transfer file"
        );
        self.write(|db| import_records(db, &mut reader, &mut line))
    }
}

fn valid_digest(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

fn import_records(
    db: &duckdb::Connection,
    reader: &mut impl BufRead,
    line: &mut Vec<u8>,
) -> Result<(ImportReport, bool)> {
    let empty:bool=db.query_row("SELECT NOT EXISTS(FROM sources) AND NOT EXISTS(FROM forgotten) AND NOT EXISTS(FROM projects)",[],|r|r.get(0))?;
    ensure!(
        empty,
        "import into an empty DuckDB collection to avoid overwriting existing data"
    );
    db.execute_batch(super::sync::OBSERVED)?;
    let mut files = db.appender("observed")?;
    let mut batch = Batch::new(db)?;
    let mut projects = HashSet::new();
    let mut received = 0;
    let mut has_sessions = false;
    loop {
        match next(reader, line)?.context("incomplete archive")? {
            Record::Observed {
                id,
                path,
                size,
                mtime_us,
            } => {
                ensure!(
                    valid_id(&id) && Path::new(&path).is_absolute(),
                    "invalid file observation"
                );
                files.append_row(params![
                    id,
                    super::hash(path.as_bytes()),
                    format!("us:{size}:{mtime_us}")
                ])?;
            }
            Record::Complete { records } => {
                ensure!(
                    received == records && next(reader, line)?.is_none(),
                    "archive count or ending mismatch"
                );
                break;
            }
            Record::Project { root, name } => {
                ensure!(
                    Path::new(&root).is_absolute() && projects.insert(root.clone()),
                    "invalid project root"
                );
                db.execute("INSERT INTO projects VALUES (?,?)", params![root, name])?;
            }
            Record::Document {
                id,
                scope,
                path,
                kind,
                title,
                version,
                digest,
                time,
                text,
            } => {
                ensure!(
                    valid_id(&id) && id.starts_with('d') && batch.seen.insert(id.clone()),
                    "invalid or duplicate document"
                );
                ensure!(
                    scope == "user" || projects.contains(&scope),
                    "unknown document scope"
                );
                ensure!(
                    !text.is_empty() && matches!(kind.as_str(), "note" | "paper" | "skill" | "web"),
                    "invalid document"
                );
                let units = split_document(&text, path.to_ascii_lowercase().ends_with(".pdf"));
                let stamp = if let Some(digest) = digest {
                    ensure!(valid_digest(&digest), "bad document hash");
                    format!("sha256:{digest}")
                } else {
                    String::new()
                };
                batch.push(
                    Source {
                        id,
                        scope,
                        path,
                        title,
                        kind,
                        version,
                        first_ms: time,
                        last_ms: time,
                        bytes: text.len() as u64,
                        stamp,
                        ..Source::default()
                    },
                    units,
                )?;
                received += 1;
            }
            Record::Forgotten {
                id,
                harness,
                native,
            } => {
                ensure!(
                    valid_id(&id)
                        && HARNESS_NAMES.contains(&harness.as_str())
                        && batch.seen.insert(id.clone()),
                    "invalid forgotten session"
                );
                db.execute(
                    "INSERT INTO forgotten VALUES (?,?,?)",
                    params![id, harness, native],
                )?;
            }
            Record::Session {
                id,
                harness,
                native,
                cwd,
                title,
                child,
                parent,
                first,
                last,
            } => {
                ensure!(
                    valid_id(&id)
                        && HARNESS_NAMES.contains(&harness.as_str())
                        && id.starts_with(&format!("{harness}-"))
                        && batch.seen.insert(id.clone()),
                    "invalid or duplicate session"
                );
                let mut units = Vec::new();
                let mut count_read = 0;
                loop {
                    match next(reader, line)?.context("incomplete session")? {
                        Record::Entry {
                            at,
                            role,
                            time,
                            text,
                            clipped,
                            origin,
                        } => {
                            ensure!(
                                matches!(role.as_str(), "user" | "assistant" | "tool")
                                    && text.len() <= 65536
                                    && (units.len()..2_000_000).contains(&at),
                                "invalid entry"
                            );
                            // The legacy store keeps ordinals for entries that it hides.
                            units.resize_with(at, || Unit {
                                role: "hidden".into(),
                                ..Unit::default()
                            });
                            units.push(Unit {
                                body: redact(&text).into_owned(),
                                ts_ms: time,
                                role,
                                origin,
                                clipped,
                                ..Unit::default()
                            });
                            count_read += 1;
                        }
                        Record::End { count } => {
                            ensure!(count == count_read, "incomplete session");
                            break;
                        }
                        _ => bail!("expected an entry or session end"),
                    }
                }
                if units.is_empty() {
                    batch.report.skipped += 1;
                } else {
                    batch.push(
                        Source {
                            id,
                            harness,
                            native_id: native,
                            cwd,
                            title: redact(&title).into_owned(),
                            child,
                            parent,
                            first_ms: first,
                            last_ms: last,
                            kind: "session".into(),
                            ..Source::default()
                        },
                        units,
                    )?;
                    has_sessions = true;
                }
                received += 1;
            }
            _ => bail!("unexpected archive record"),
        }
    }
    files.flush()?;
    drop(files);
    let (report, _) = batch.finish(db, has_sessions)?;
    Ok((report, true))
}
