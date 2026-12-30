//! Explicit local backups. Never reconstruct a provider log from clipped units.
//! A zstd stream contains magic, count, length-prefixed JSON descriptors,
//! original files (including any provider compression) and a SHA-256 footer.
use super::{
    Batch, SessionRoot, Source, Store, exclusions, files, hash, load_sources, marked, sync,
    timestamp,
};
use crate::{HARNESS_NAMES, sessions};
use anyhow::{Context, Result, ensure};
use duckdb::{Connection, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fs::{self, File},
    io::{Read, Write},
    path::{Component, Path, PathBuf},
    time::{Duration, UNIX_EPOCH},
};

const MAGIC: &[u8] = b"WHISKER-LOGS\x01";
const HEADER: usize = 32 * 1024;
const MAX_FILES: u32 = 100_000;
const MAX_BYTES: u64 = 64 << 30;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Record {
    id: String,
    harness: String,
    native: String,
    rel: String,
    bytes: u64,
    modified: i64,
}

impl Record {
    fn validate(&self, enabled: &[String], total: &mut u64) -> Result<()> {
        ensure!(
            HARNESS_NAMES.contains(&self.harness.as_str()) && enabled.contains(&self.harness),
            "disabled or unknown harness"
        );
        let path = Path::new(&self.rel);
        ensure!(
            self.rel.len() <= 4096
                && !self.rel.contains(['\\', '\0', ':'])
                && !self
                    .rel
                    .split('/')
                    .any(|s| s.is_empty() || s.starts_with('.'))
                && path.components().all(|p| matches!(p, Component::Normal(_)))
                && path.components().count() <= 32
                && sync::supported(&self.harness, path)
                && self.id == sync::session_id(&self.harness, &self.rel),
            "invalid archive path or session ID"
        );
        ensure!(
            self.bytes > 0
                && self.bytes <= 4 << 30
                && *total <= MAX_BYTES - self.bytes
                && self.modified >= 0,
            "archive size or timestamp out of range"
        );
        *total += self.bytes;
        Ok(())
    }
    fn relative(&self) -> PathBuf {
        Path::new(&self.harness).join(&self.rel)
    }
}

// A hash of the relative name is already the stable Whisker identity.
fn relative_name(path: &Path, s: &Source) -> Result<String> {
    for ancestor in path.ancestors().skip(1).take(32) {
        let rel = path
            .strip_prefix(ancestor)?
            .to_str()
            .context("non UTF-8 path")?
            .replace('\\', "/");
        if sync::session_id(&s.harness, &rel) == s.id {
            return Ok(rel);
        }
    }
    anyhow::bail!("original session name unavailable for {}", s.id)
}

fn select<'a>(
    sources: &'a HashMap<u32, Source>,
    enabled: &[String],
    requested: Option<&str>,
) -> Result<Vec<&'a Source>> {
    let mut items = sources
        .values()
        .filter(|s| s.session() && enabled.contains(&s.harness))
        .collect::<Vec<_>>();
    if let Some(id) = requested {
        let mut matches = items
            .iter()
            .copied()
            .filter(|s| s.id == id || s.native_id == id);
        let target = matches.next().context("session not found")?;
        ensure!(matches.next().is_none(), "ambiguous session ID");
        let mut tree = HashSet::from([target.native_id.as_str()]);
        loop {
            let count = tree.len();
            for s in &items {
                if s.harness == target.harness
                    && !s.parent.is_empty()
                    && tree.contains(s.parent.as_str())
                {
                    tree.insert(&s.native_id);
                }
            }
            if count == tree.len() {
                break;
            }
        }
        items.retain(|s| {
            s.id == target.id
                || (s.harness == target.harness
                    && !s.parent.is_empty()
                    && tree.contains(s.parent.as_str()))
        });
    }
    items.sort_unstable_by_key(|s| &s.id);
    ensure!(
        !items.is_empty() && items.len() <= MAX_FILES as usize,
        "expected 1 to 100000 sessions"
    );
    Ok(items)
}

// 0.3 migrations stored an observation, not a source path. Resolve only
// known files in configured roots; never accept an arbitrary replacement.
pub(super) fn legacy_files(
    db: &Connection,
    roots: &[SessionRoot],
    store: &Path,
    excluded: &[PathBuf],
) -> Result<HashMap<String, PathBuf>> {
    let mut found = HashMap::new();
    if !db.query_row(
        "SELECT EXISTS(FROM duckdb_tables() WHERE table_name='observed')",
        [],
        |r| r.get::<_, bool>(0),
    )? {
        return Ok(found);
    }
    let seen = db
        .prepare("SELECT id,path_hash,stamp FROM observed")?
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                (r.get::<_, String>(1)?, r.get::<_, String>(2)?),
            ))
        })?
        .collect::<duckdb::Result<HashMap<_, _>>>()?;
    for root in roots {
        if !root.path.is_dir() || root.path.is_symlink() {
            continue;
        }
        let dir = root.path.canonicalize()?;
        for path in files(&dir, store, excluded)? {
            if !sync::log_file(&root.harness, &path) {
                continue;
            }
            let rel = path
                .strip_prefix(&dir)?
                .to_string_lossy()
                .replace('\\', "/");
            let id = sync::session_id(&root.harness, &rel);
            if let Some((key, stamp)) = seen.get(&id)
                && *key == hash(path.to_string_lossy().as_bytes())
                && sync::matches_observation(stamp, &timestamp(&path)?.0)
            {
                found.insert(id, path);
            }
        }
    }
    Ok(found)
}

fn transfer(
    input: &mut impl Read,
    output: &mut impl Write,
    mut size: u64,
    digest: &mut Sha256,
    expected: Option<&str>,
) -> Result<()> {
    let mut file_hash = Sha256::new();
    let mut buf = vec![0u8; 128 * 1024];
    while size != 0 {
        let n = size.min(buf.len() as u64) as usize;
        input.read_exact(&mut buf[..n])?;
        digest.update(&buf[..n]);
        if expected.is_some() {
            file_hash.update(&buf[..n]);
        }
        output.write_all(&buf[..n])?;
        size -= n as u64;
    }
    if let Some(expected) = expected {
        ensure!(
            hex::encode(file_hash.finalize()) == expected,
            "log no longer matches the indexed snapshot"
        );
    }
    Ok(())
}

impl Store {
    pub fn archive_sessions(
        &self,
        enabled: &[String],
        roots: &[SessionRoot],
        id: Option<&str>,
        out: &Path,
    ) -> Result<Value> {
        ensure!(
            !out.try_exists()? && !out.is_symlink(),
            "archive already exists"
        );
        let mut db = self.snapshot()?;
        let tx = db.transaction()?;
        let sources = load_sources(&tx, true)?;
        let items = select(&sources, enabled, id)?;
        let excluded = exclusions(&tx)?;
        let legacy = if items.iter().any(|s| s.path.is_empty()) {
            legacy_files(&tx, roots, &self.home.canonicalize()?, &excluded)?
        } else {
            HashMap::new()
        };
        let mut stage =
            tempfile::NamedTempFile::new_in(out.parent().context("missing archive directory")?)?;
        let mut w = zstd::Encoder::new(stage.as_file_mut(), 3)?;
        let mut digest = Sha256::new();
        let mut total = 0;
        w.write_all(MAGIC)?;
        let count = (items.len() as u32).to_le_bytes();
        w.write_all(&count)?;
        digest.update(count);
        for s in &items {
            let path = if s.path.is_empty() {
                legacy.get(&s.id).map(PathBuf::as_path).with_context(|| {
                    format!(
                        "original log unavailable for {}. No partial archive was written",
                        s.id
                    )
                })?
            } else {
                Path::new(&s.path)
            };
            ensure!(
                path.is_absolute()
                    && path.canonicalize()? == path
                    && !path.ancestors().any(marked)
                    && !excluded.iter().any(|x| path.starts_with(x)),
                "log is excluded or moved"
            );
            let (stamp, bytes, modified) = timestamp(path)?;
            ensure!(
                s.path.is_empty() || stamp == s.stamp,
                "log changed. Sync sessions and retry"
            );
            let record = Record {
                id: s.id.clone(),
                harness: s.harness.clone(),
                native: s.native_id.clone(),
                rel: relative_name(path, s)?,
                bytes,
                modified,
            };
            record.validate(enabled, &mut total)?;
            let header = serde_json::to_vec(&record)?;
            ensure!(header.len() <= HEADER, "archive header too large");
            let len = (header.len() as u32).to_le_bytes();
            w.write_all(&len)?;
            w.write_all(&header)?;
            digest.update(len);
            digest.update(&header);
            let mut input = File::open(path)?;
            transfer(
                &mut input,
                &mut w,
                bytes,
                &mut digest,
                sessions::original_digest(&s.version).as_deref(),
            )?;
            ensure!(
                timestamp(path)?.0 == stamp,
                "log changed while archiving. Retry"
            );
        }
        w.write_all(&digest.finalize())?;
        w.finish()?.sync_all()?;
        stage.persist_noclobber(out)?;
        Ok(
            json!({"archive":out,"sessions":items.len(),"bytes":total,"contains_unredacted_logs":true}),
        )
    }
}

fn unpack(path: &Path, dir: &Path, enabled: &[String]) -> Result<(Vec<Record>, u64)> {
    ensure!(
        fs::symlink_metadata(path)?.is_file(),
        "expected regular archive file"
    );
    let mut r = zstd::Decoder::new(File::open(path)?)?;
    r.window_log_max(27)?;
    let mut magic = [0; MAGIC.len()];
    r.read_exact(&mut magic)?;
    ensure!(magic == MAGIC, "unsupported session archive");
    let mut digest = Sha256::new();
    let mut len = [0; 4];
    r.read_exact(&mut len)?;
    digest.update(len);
    let count = u32::from_le_bytes(len);
    ensure!((1..=MAX_FILES).contains(&count), "invalid session count");
    let mut records = Vec::new();
    let mut ids = HashSet::new();
    let mut total = 0;
    for _ in 0..count {
        r.read_exact(&mut len)?;
        digest.update(len);
        let n = u32::from_le_bytes(len) as usize;
        ensure!(n <= HEADER, "oversized record");
        let mut header = vec![0; n];
        r.read_exact(&mut header)?;
        digest.update(&header);
        let record: Record = serde_json::from_slice(&header).context("invalid session record")?;
        record.validate(enabled, &mut total)?;
        ensure!(
            ids.insert(record.id.clone()),
            "duplicate session in archive"
        );
        let file = dir.join(record.relative());
        fs::create_dir_all(file.parent().unwrap())?;
        let mut output = fs::OpenOptions::new();
        output.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            output.mode(0o600);
        }
        let mut output = output.open(&file)?;
        transfer(&mut r, &mut output, record.bytes, &mut digest, None)?;
        let modified = UNIX_EPOCH
            .checked_add(Duration::from_millis(record.modified as u64))
            .context("invalid log timestamp")?;
        output.set_modified(modified)?;
        output.sync_all()?;
        records.push(record);
    }
    let mut expected = [0; 32];
    r.read_exact(&mut expected)?;
    ensure!(
        expected[..] == digest.finalize()[..] && r.read(&mut [0])? == 0,
        "archive checksum mismatch or trailing data"
    );
    Ok((records, total))
}

impl Store {
    pub fn restore_sessions(&self, enabled: &[String], path: &Path, out: &Path) -> Result<Value> {
        let parent = out
            .parent()
            .context("missing output directory")?
            .canonicalize()?;
        let dest = parent.join(out.file_name().context("choose a new destination")?);
        ensure!(
            !dest.try_exists()? && !dest.is_symlink(),
            "destination already exists"
        );
        ensure!(
            !dest.starts_with(self.home.canonicalize()?) && !dest.ancestors().any(marked),
            "excluded restore destination"
        );
        let stage = tempfile::Builder::new()
            .prefix(".whisker-restore-")
            .tempdir_in(parent)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(stage.path(), fs::Permissions::from_mode(0o700))?;
        }
        let (records, bytes) = unpack(path, stage.path(), enabled)?;
        let mut published = false;
        let result = self.write(|db| {
            let report = index_records(db, &records, stage.path(), &dest)?;
            ensure!(
                !dest.try_exists()? && !dest.is_symlink(),
                "destination already exists"
            );
            fs::rename(stage.path(), &dest)?;
            published = true;
            let value = json!({
                "directory":dest, "bytes":bytes, "sessions":report.indexed,
                "units":report.units, "malformed":report.malformed, "ids":report.ids
            });
            Ok((value, true))
        });
        if published && result.is_err() {
            // A commit error should not leave an apparently successful export.
            fs::rename(&dest, stage.path()).context(
                "restore commit failed. Verified files remain at the requested destination",
            )?;
        }
        result
    }
}

fn index_records(
    db: &Connection,
    records: &[Record],
    stage: &Path,
    dest: &Path,
) -> Result<super::ImportReport> {
    let banned = exclusions(db)?;
    let mut batch = Batch::new(db)?;
    let mut known = batch
        .old
        .values()
        .filter(|s| s.session())
        .map(|s| (s.harness.clone(), s.native_id.clone()))
        .collect::<HashSet<_>>();
    let mut forgotten = db.prepare(
        "SELECT EXISTS(FROM forgotten WHERE id=?
            OR (harness=? AND native_id<>'' AND native_id IN (?,?)))",
    )?;
    for item in records {
        let rel = item.relative();
        let file = stage.join(&rel);
        let target = dest.join(&rel);
        ensure!(
            !banned.iter().any(|x| target.starts_with(x)),
            "excluded destination"
        );
        ensure!(
            !batch.old.contains_key(&item.id)
                && known.insert((item.harness.clone(), item.native.clone())),
            "session already exists. Restore into a separate collection"
        );
        let (stamp, size, ms) = timestamp(&file)?;
        let mut s = Source {
            id: item.id.clone(),
            path: target.to_str().context("expected UTF-8 path")?.into(),
            harness: item.harness.clone(),
            kind: "session".into(),
            stamp,
            bytes: size,
            ..Default::default()
        };
        let update = sessions::parse(&file, &mut s, None, ms, &mut batch.report.malformed)?;
        ensure!(
            s.native_id == item.native && !update.units.is_empty(),
            "session identity mismatch or no indexable entries"
        );
        ensure!(
            !forgotten.query_row(params![s.id, s.harness, s.native_id, s.parent], |r| r
                .get::<_, bool>(0))?,
            "session or parent was forgotten"
        );
        batch.session(db, s, update)?;
    }
    let (report, changed) = batch.finish(db, true)?;
    ensure!(
        changed && report.indexed == records.len(),
        "incomplete restore"
    );
    Ok(report)
}
