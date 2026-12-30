//! Optional enrichment. Never change retained text or search postings when
//! recovering missing provider IDs from an older collection.
use super::{
    SessionRoot, Source, Store, backup::legacy_files, exclusions, load_sources, marked, timestamp,
};
use crate::{Unit, activity, sessions, store::unit_row};
use anyhow::{Result, ensure};
use duckdb::{Connection, params};
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
};

fn stored_tools(db: &Connection, s: &Source) -> Result<Vec<(u32, Unit)>> {
    let mut stmt = db.prepare_cached(
        "SELECT * FROM units WHERE uid BETWEEN ? AND ?
        AND role='tool' AND origin IN ('call','failed') ORDER BY uid",
    )?;
    Ok(stmt
        .query_map(params![s.uid(0), s.uid(u32::MAX)], |r| {
            let (uid, u) = unit_row(r)?;
            Ok((uid as u32, u))
        })?
        .collect::<duckdb::Result<_>>()?)
}

fn aligned(old: &[(u32, Unit)], update: &sessions::Update) -> bool {
    let old = old
        .iter()
        .map(|(at, u)| (*at as usize, u.ts_ms, &u.origin, &u.body));
    let new = update
        .units
        .iter()
        .enumerate()
        .filter(|(_, u)| u.role == "tool" && matches!(u.origin.as_str(), "call" | "failed"))
        .map(|(at, u)| (at, u.ts_ms, &u.origin, &u.body));
    old.eq(new)
}

impl Store {
    pub fn link_tools(&self, roots: &[SessionRoot]) -> Result<Value> {
        let paths = roots
            .iter()
            .map(|r| Ok((r.harness.as_str(), r.path.canonicalize()?)))
            .collect::<Result<Vec<_>>>()?;
        self.write(|db| enrich(db, roots, &paths, &self.home))
    }
}

fn enrich(
    db: &Connection,
    roots: &[SessionRoot],
    paths: &[(&str, PathBuf)],
    home: &Path,
) -> Result<(Value, bool)> {
    ensure!(activity::exists(db)?, "run index upgrade first");
    let slots = db
        .prepare(
            "SELECT slot FROM tool_events WHERE kind='call'
            GROUP BY slot HAVING count(call_id)=0",
        )?
        .query_map([], |r| r.get::<_, u32>(0))?
        .collect::<duckdb::Result<HashSet<_>>>()?;
    let sources = load_sources(db, true)?;
    let excluded = exclusions(db)?;
    let candidates = sources
        .values()
        .filter(|s| slots.contains(&s.slot) && paths.iter().any(|(h, _)| *h == s.harness))
        .collect::<Vec<_>>();
    let legacy = if candidates.iter().any(|s| s.path.is_empty()) {
        legacy_files(db, roots, &home.canonicalize()?, &excluded)?
    } else {
        Default::default()
    };
    db.execute_batch(
        "CREATE TEMP TABLE new_events AS FROM tool_events LIMIT 0;
                              CREATE TEMP TABLE new_paths AS FROM tool_paths LIMIT 0",
    )?;
    let mut writer = activity::Writer::tables(db, "new_events", "new_paths")?;
    let mut scanned = 0;
    for s in &candidates {
        let path = legacy
            .get(&s.id)
            .map_or(Path::new(&s.path), |p| p.as_path());
        if !paths
            .iter()
            .any(|(h, dir)| *h == s.harness && path.starts_with(dir))
            || path.ancestors().any(marked)
            || excluded.iter().any(|x| path.starts_with(x))
            || !path.canonicalize().is_ok_and(|p| p == path)
        {
            continue;
        }
        let Ok((stamp, bytes, ms)) = timestamp(path) else {
            continue;
        };
        if !s.path.is_empty() && stamp != s.stamp {
            continue;
        }
        scanned += 1;
        let mut source = Source {
            id: s.id.clone(),
            harness: s.harness.clone(),
            bytes,
            ..Default::default()
        };
        let mut malformed = 0;
        let Ok(update) = sessions::parse(path, &mut source, None, ms, &mut malformed) else {
            continue;
        };
        if source.native_id != s.native_id || !timestamp(path).is_ok_and(|t| t.0 == stamp) {
            continue;
        }
        let old = stored_tools(db, s)?;
        if aligned(&old, &update) {
            writer.write(s, 0, &update.units, update.events)?;
        } else if s.path.is_empty() {
            writer.align_legacy(s, &old, update)?;
        }
    }
    writer.finish()?;
    db.execute_batch(
        "CREATE TEMP TABLE linked AS SELECT DISTINCT slot FROM new_events
                WHERE kind='call' AND call_id IS NOT NULL",
    )?;
    let linked: u64 = db.query_row("SELECT count(*) FROM linked", [], |r| r.get(0))?;
    if linked > 0 {
        db.execute_batch("DELETE FROM tool_paths WHERE slot IN (FROM linked);
                                  DELETE FROM tool_events WHERE slot IN (FROM linked);
                                  INSERT INTO tool_events SELECT * FROM new_events SEMI JOIN linked USING(slot);
                                  INSERT INTO tool_paths SELECT * FROM new_paths SEMI JOIN linked USING(slot)")?;
    }
    Ok((
        json!({"candidates":candidates.len(),"scanned":scanned,"linked_sessions":linked}),
        linked > 0,
    ))
}
