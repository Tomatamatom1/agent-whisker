//! One reader generation owns this cache. A scoped list can never satisfy
//! a wider lookup. A global list can be sliced by source without copying.
use super::Posting;
use crate::lexical::{Query, han};
use anyhow::Result;
use duckdb::{Connection, params_from_iter};
use std::{
    collections::{HashMap, HashSet},
    rc::Rc,
};

struct Cached {
    list: Rc<Vec<Posting>>,
    touched: u64,
}

#[derive(Default)]
pub(in crate::query) struct Cache {
    terms: HashMap<(Option<u32>, String), Cached>,
    clock: u64,
    count: usize,
    summaries: Option<Rc<HashSet<i64>>>,
}

// Equality filters let DuckDB skip sorted row groups independently for each key.
fn load_postings<K: duckdb::ToSql>(
    db: &Connection,
    table: &str,
    keys: &mut [(K, &mut Vec<Posting>)],
    slot: Option<u32>,
) -> Result<()> {
    let low = i64::from(slot.unwrap_or_default()) << 32;
    let high = low | i64::from(u32::MAX);
    let scope = if slot.is_some() {
        " AND uid BETWEEN ? AND ?"
    } else {
        ""
    };
    for batch in keys.chunks_mut(16) {
        let sql = (0..batch.len())
            .map(|i| {
                format!(
                    "SELECT {i},uid,tf,words,field,speaker,ts_ms FROM {table} WHERE term=?{scope}"
                )
            })
            .collect::<Vec<_>>()
            .join(" UNION ALL ");
        let mut stmt = db.prepare_cached(&sql)?;
        let mut args: Vec<&dyn duckdb::ToSql> = Vec::new();
        for (key, _) in batch.iter() {
            args.push(key);
            if slot.is_some() {
                args.push(&low);
                args.push(&high);
            }
        }
        let mut rows = stmt.query(params_from_iter(args))?;
        while let Some(row) = rows.next()? {
            let i: u32 = row.get(0)?;
            batch[i as usize].1.push(Posting {
                uid: row.get(1)?,
                tf: row.get(2)?,
                words: row.get(3)?,
                field: row.get(4)?,
                speaker: row.get(5)?,
                ts: row.get(6)?,
            });
        }
    }
    Ok(())
}

impl Cache {
    fn retain_list(&mut self, key: (Option<u32>, String), list: &Rc<Vec<Posting>>) {
        const BUDGET: usize = 500_000;
        if list.len() > BUDGET {
            return;
        }
        while self.count + list.len() > BUDGET || self.terms.len() >= 2048 {
            // Evict the least recently used key, keeping hot short queries
            // through a scan of many other terms. No data survives a new generation.
            let oldest = self
                .terms
                .iter()
                .min_by_key(|(_, v)| v.touched)
                .unwrap()
                .0
                .clone();
            self.count -= self.terms.remove(&oldest).unwrap().list.len();
        }
        self.count += list.len();
        self.clock += 1;
        self.terms.insert(
            key,
            Cached {
                list: Rc::clone(list),
                touched: self.clock,
            },
        );
    }

    pub(in crate::query) fn summaries(&mut self, db: &Connection) -> Result<Rc<HashSet<i64>>> {
        if let Some(ids) = &self.summaries {
            return Ok(Rc::clone(ids));
        }
        let ids = Rc::new(
            db.prepare("SELECT uid FROM units WHERE origin='summary'")?
                .query_map([], |row| row.get(0))?
                .collect::<duckdb::Result<HashSet<_>>>()?,
        );
        self.summaries = Some(Rc::clone(&ids));
        Ok(ids)
    }

    pub(super) fn get(
        &mut self,
        db: &Connection,
        queries: &[Query],
        slot: Option<u32>,
    ) -> Result<HashMap<String, Rc<Vec<Posting>>>> {
        let mut result = HashMap::new();
        let mut missing = HashMap::new();
        for key in queries.iter().flat_map(|q| q.terms.iter()) {
            if result.contains_key(key) || missing.contains_key(key) {
                continue;
            }
            self.clock += 1;
            if let Some(entry) = self.terms.get_mut(&(slot, key.clone())) {
                entry.touched = self.clock;
                result.insert(key.clone(), Rc::clone(&entry.list));
            } else if slot.is_some()
                && let Some(entry) = self.terms.get_mut(&(None, key.clone()))
            {
                entry.touched = self.clock;
                result.insert(key.clone(), Rc::clone(&entry.list));
            } else {
                missing.entry(key.clone()).or_insert_with(Vec::new);
            }
        }
        if missing.is_empty() {
            return Ok(result);
        }
        let mut chinese = Vec::new();
        let mut words = Vec::new();
        for (key, hits) in &mut missing {
            if han::starts(key) {
                chinese.push((han::key(key), hits));
            } else {
                words.push((key, hits));
            }
        }
        load_postings(db, "postings", &mut words, slot)?;
        load_postings(db, "han_postings", &mut chinese, slot)?;
        for (key, mut list) in missing {
            if slot.is_none() && !list.is_sorted_by_key(Posting::slot) {
                list.sort_unstable_by_key(Posting::slot);
            }
            let list = Rc::new(list);
            self.retain_list((slot, key.clone()), &list);
            result.insert(key, list);
        }
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn eviction_retains_a_recently_accessed_list_and_never_widens_a_scope() -> Result<()> {
        let mut cache = Cache::default();
        let db = Connection::open_in_memory()?;
        let list = Rc::new(Vec::new());
        cache.retain_list((Some(7), "ocean".into()), &list);
        for i in 1..2048 {
            cache.retain_list((None, format!("key{i}")), &list);
        }
        let query = Query::parse("ocean")?;
        let queries = std::slice::from_ref(&query);
        assert!(Rc::ptr_eq(
            &cache.get(&db, queries, Some(7))?["ocean"],
            &list
        ));
        cache.retain_list((None, "new".into()), &list);
        assert_eq!(cache.terms.len(), 2048);
        assert!(!cache.terms.contains_key(&(None, "key1".into())));
        assert!(cache.terms.contains_key(&(Some(7), "ocean".into())));
        // There are no tables in this connection. A genuine miss must go
        // back to DuckDB, even though we cached the same word for slot 7.
        assert!(cache.get(&db, queries, Some(8)).is_err());
        assert!(cache.get(&db, queries, None).is_err());
        Ok(())
    }
}
