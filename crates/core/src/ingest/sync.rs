use super::{Batch, ImportReport, SessionRoot, Source, Store, exclusions, files, hash, timestamp};
use crate::{HARNESS_NAMES, sessions};
use anyhow::{Context, Result, ensure};
use duckdb::Connection;
use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
};

struct Plan {
    generation: i64,
    changed: Vec<(PathBuf, Source, i64)>,
    forgotten: HashSet<(String, String)>,
    report: ImportReport,
}

fn generation(db: &Connection) -> Result<i64> {
    Ok(db.query_row("SELECT generation FROM metadata", [], |r| r.get(0))?)
}

fn log_file(harness: &str, path: &Path) -> bool {
    let name = path.file_name().and_then(|p| p.to_str()).unwrap_or("");
    match harness {
        "codex" => {
            name.starts_with("rollout-")
                && (name.ends_with(".jsonl")
                    || (name.ends_with(".jsonl.zst") && !path.with_extension("").is_file()))
        }
        "dsh" => name == "session.v4.jsonl.zstd",
        _ => name.ends_with(".jsonl"),
    }
}

impl Store {
    fn plan(&self, roots: &[SessionRoot]) -> Result<Plan> {
        let db = self.snapshot()?;
        let excluded = exclusions(&db)?;
        let mut ignored = HashSet::new();
        let mut forgotten = HashSet::new();
        let mut report = ImportReport::default();
        let mut changed = Vec::new();
        let home = self.home.canonicalize()?;
        for row in db
            .prepare("SELECT id,harness,native_id FROM forgotten")?
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            })?
        {
            let (id, harness, native) = row?;
            ignored.insert(id);
            if !native.is_empty() {
                forgotten.insert((harness, native));
            }
        }
        let known = db
            .prepare("SELECT id,path,stamp FROM sources WHERE harness<>'' AND active")?
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    (r.get::<_, String>(1)?, r.get::<_, String>(2)?),
                ))
            })?
            .collect::<duckdb::Result<HashMap<_, _>>>()?;
        for root in roots {
            let harness = &root.harness;
            ensure!(
                HARNESS_NAMES.contains(&harness.as_str()),
                "unknown harness {harness}"
            );
            ensure!(
                root.path.is_dir() && !root.path.is_symlink(),
                "expected a session directory at {}",
                root.path.display()
            );
            let folder = root.path.canonicalize()?;
            for path in files(&folder, &home, &excluded)? {
                if !log_file(harness, &path) {
                    continue;
                }
                let rel = path
                    .strip_prefix(&folder)?
                    .to_str()
                    .context("path must be UTF-8")?
                    .replace('\\', "/");
                let rel = rel.strip_suffix(".zst").unwrap_or(&rel);
                let id = format!("{harness}-{}", &hash(rel.as_bytes())[..16]);
                if !ignored.insert(id.clone()) {
                    report.skipped += 1;
                    continue;
                }
                let (stamp, bytes, ms) = timestamp(&path)?;
                if known
                    .get(&id)
                    .is_some_and(|(prev, was)| *was == stamp && Path::new(prev) == path)
                {
                    report.unchanged += 1;
                    continue;
                }
                let source = Source {
                    id,
                    path: path.to_string_lossy().into_owned(),
                    harness: harness.clone(),
                    kind: "session".into(),
                    stamp,
                    bytes,
                    ..Source::default()
                };
                changed.push((path, source, ms));
            }
        }
        Ok(Plan {
            generation: generation(&db)?,
            changed,
            forgotten,
            report,
        })
    }

    pub fn sync(&self, roots: &[SessionRoot]) -> Result<ImportReport> {
        let plan = self.plan(roots)?;
        if plan.changed.is_empty() {
            return Ok(plan.report);
        }
        self.write(|db| {
            ensure!(
                generation(db)? == plan.generation,
                "collection changed during discovery. Retry sync"
            );
            let mut batch = Batch::new(db)?;
            batch.report = plan.report;
            for (path, mut source, ms) in plan.changed {
                let previous = batch.old.get(&source.id);
                let update = match sessions::parse(
                    &path,
                    &mut source,
                    previous,
                    ms,
                    &mut batch.report.malformed,
                ) {
                    Ok(entries) => entries,
                    Err(e) => {
                        batch.report.skipped += 1;
                        if batch.report.failures.len() < 20 {
                            batch
                                .report
                                .failures
                                .push(format!("{}: {e}", path.display()));
                        }
                        continue;
                    }
                };
                if !timestamp(&path).is_ok_and(|(stamp, _, _)| stamp == source.stamp)
                    || [&source.parent, &source.native_id].into_iter().any(|n| {
                        plan.forgotten
                            .contains(&(source.harness.clone(), n.clone()))
                    })
                {
                    batch.report.skipped += 1;
                    continue;
                }
                match update {
                    sessions::Update::Append(items) => batch.extend(db, source, items)?,
                    sessions::Update::Replace(items) if items.is_empty() => {
                        batch.report.skipped += 1
                    }
                    sessions::Update::Replace(items) => batch.push(source, items)?,
                }
            }
            batch.finish(db, true)
        })
    }
}
