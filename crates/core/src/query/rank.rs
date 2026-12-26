use super::{Args, Selection, Tool, View, entry, metadata, store::unit_row};
use crate::{
    Unit, iso,
    lexical::{Focus, Query, excerpt, han},
};
use anyhow::{Context, Result, ensure};
use duckdb::{Connection, params_from_iter};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    rc::Rc,
};

struct Posting {
    uid: i64,
    ts: i64,
    tf: u16,
    words: u16,
    field: u8,
    speaker: u8,
}

#[derive(Default)]
pub(super) struct Cache {
    terms: HashMap<String, Rc<Vec<Posting>>>,
    count: usize,
    summaries: Option<Rc<HashSet<i64>>>,
}

fn slots(n: usize) -> String {
    std::iter::repeat_n("?", n).collect::<Vec<_>>().join(",")
}

// Equality filters let DuckDB skip sorted row groups independently for each key.
fn load_postings<K: duckdb::ToSql>(
    db: &Connection,
    table: &str,
    keys: &mut [(K, &mut Vec<Posting>)],
) -> Result<()> {
    for batch in keys.chunks_mut(16) {
        let sql = (0..batch.len())
            .map(|i| {
                format!("SELECT {i},uid,tf,words,field,speaker,ts_ms FROM {table} WHERE term=?")
            })
            .collect::<Vec<_>>()
            .join(" UNION ALL ");
        let mut stmt = db.prepare_cached(&sql)?;
        let mut rows = stmt.query(params_from_iter(batch.iter().map(|(key, _)| key)))?;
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
    pub(super) fn summaries(&mut self, db: &Connection) -> Result<Rc<HashSet<i64>>> {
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

    fn get(
        &mut self,
        db: &Connection,
        queries: &[Query],
    ) -> Result<HashMap<String, Rc<Vec<Posting>>>> {
        const BUDGET: usize = 500_000;
        let mut result = HashMap::new();
        let mut missing = HashMap::new();
        for key in queries.iter().flat_map(|q| q.terms.iter()) {
            if let Some(list) = self.terms.get(key) {
                result.insert(key.clone(), Rc::clone(list));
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
        load_postings(db, "postings", &mut words)?;
        load_postings(db, "han_postings", &mut chinese)?;
        for (key, list) in missing {
            let list = Rc::new(list);
            if list.len() <= BUDGET {
                if self.count + list.len() > BUDGET || self.terms.len() >= 2048 {
                    self.terms.clear();
                    self.count = 0;
                }
                self.count += list.len();
                self.terms.insert(key.clone(), Rc::clone(&list));
            }
            result.insert(key, list);
        }
        Ok(result)
    }
}

#[derive(Default)]
pub(super) struct Frequencies {
    units: u64,
    matches: Vec<usize>,
}

impl Frequencies {
    pub(super) fn merge(&mut self, other: Self) {
        self.units += other.units;
        self.matches.resize(other.matches.len(), 0);
        for (count, added) in self.matches.iter_mut().zip(other.matches) {
            *count += added;
        }
    }

    fn idf(&self, i: usize) -> f64 {
        ((self.units as f64 + 1.) / (self.matches[i] as f64 + 0.5)).ln()
    }

    pub(super) fn weights(&self, query: &Query) -> Vec<f64> {
        (0..query.terms.len())
            .map(|i| query.weight(i, self.idf(i)))
            .collect()
    }
}

#[derive(Default)]
struct Score {
    score: f64,
    weight: f64,
    matched: u64,
    required: usize,
    ts: i64,
}

pub(super) const RRF_K: f64 = 60.0;

#[derive(Default)]
pub(super) struct Candidate {
    pub(super) uid: i64,
    pub(super) score: f64,
    matched: u64,
    weight: f64,
    ts: i64,
    all_keys: bool,
    covered: bool,
    queries: Vec<usize>,
}

fn rank(
    query: &Query,
    lists: &HashMap<String, Rc<Vec<Posting>>>,
    selection: &Selection,
    freq: &mut Frequencies,
    avg: f64,
    depth: usize,
    mut keep: impl FnMut(i64) -> bool,
) -> Vec<(i64, Score)> {
    let mut scores = HashMap::<i64, Score>::new();
    let required = query.mandatory();
    let visible = |p: &&Posting| {
        selection.slots.contains(&((p.uid >> 32) as u32)) && selection.accepts(p.speaker, p.ts)
    };
    // The rarest required term bounds the score table even for a query like
    // "request AW2343" where nearly every entry mentions "request".
    if let Some(first) = required.iter().min_by_key(|t| lists[*t].len()) {
        for p in lists[first].iter().filter(visible) {
            scores.insert(p.uid, Score::default());
        }
        if scores.is_empty() {
            return Vec::new();
        }
    }
    for (i, term) in query.terms.iter().enumerate() {
        let mandatory = required.contains(term);
        let matched = lists[term].iter().filter(visible).collect::<Vec<_>>();
        freq.matches[i] = matched.len();
        if matched.is_empty() {
            continue;
        }
        let idf = freq.idf(i);
        let weight = query.weight(i, idf);
        for p in matched {
            let hit = if required.is_empty() {
                scores.entry(p.uid).or_default()
            } else {
                let Some(hit) = scores.get_mut(&p.uid) else {
                    continue;
                };
                hit
            };
            let tf = f64::from(p.tf);
            let normalized = 2.2 * tf / (tf + 1.2 * (0.25 + 0.75 * f64::from(p.words) / avg));
            let boost = match p.field {
                3 => 1.8,
                2 => 1.4,
                _ => 1.,
            };
            let role = match p.speaker {
                3 => 0.6,
                4 => 0.75,
                _ => 1.,
            };
            hit.score += idf * normalized * boost * role;
            hit.matched |= 1 << i;
            hit.weight += weight;
            hit.required += usize::from(mandatory);
            hit.ts = p.ts;
        }
    }
    // Large compaction summaries often contain all the words in unrelated
    // sections. Keep room for the actual dialogue before truncating the pool.
    if let Some(ids) = &selection.summaries {
        for id in ids.iter() {
            if let Some(hit) = scores.get_mut(id) {
                hit.weight *= 0.35;
            }
        }
    }
    let mut ranked = scores
        .into_iter()
        .filter(|(_, score)| score.required == required.len())
        .collect::<Vec<_>>();
    let compare = |(aid, a): &(i64, Score), (bid, b): &(i64, Score)| {
        b.weight
            .total_cmp(&a.weight)
            .then_with(|| b.score.total_cmp(&a.score))
            .then_with(|| b.ts.cmp(&a.ts))
            .then_with(|| aid.cmp(bid))
    };
    // Select a prefix only if it still contains enough distinct sources after the cap.
    // Phrase order is checked against the text later and can exhaust any prefix.
    if required.is_empty() && ranked.len() > depth * 4 {
        let cut = depth * 2;
        ranked.select_nth_unstable_by(cut, compare);
        if ranked[..cut]
            .iter()
            .filter(|(uid, _)| keep(*uid))
            .nth(depth - 1)
            .is_some()
        {
            ranked.truncate(cut);
        }
    }
    ranked.sort_unstable_by(compare);
    ranked
}

impl View<'_> {
    // Apply after visibility and scoring so a title can select its own copy.
    // Non-hash legacy versions (e.g. "v1") are only meaningful within a file.
    fn quota(&self, cap: usize, max_sources: usize) -> impl FnMut(i64) -> bool + '_ {
        let mut counts = HashMap::new();
        let mut seen = HashSet::new();
        move |uid| {
            let s = &self.sources[&((uid >> 32) as u32)];
            let key = if !s.session()
                && s.version.len() == 64
                && s.version.bytes().all(|b| b.is_ascii_hexdigit())
            {
                let key = (&s.version, s.bytes, s.total);
                if !seen.insert((key, uid as u32)) {
                    return false;
                }
                key
            } else {
                (&s.id, 0, 0)
            };
            if counts.len() >= max_sources && !counts.contains_key(&key) {
                return false;
            }
            let count = counts.entry(key).or_insert(0);
            *count += 1;
            *count <= cap
        }
    }

    pub(super) fn bodies(&self, ids: &[i64]) -> Result<HashMap<i64, Unit>> {
        if ids.is_empty() {
            return Ok(HashMap::new());
        }
        let mut stmt = self.db.prepare_cached(&format!(
            "SELECT * FROM units WHERE uid IN ({})",
            slots(ids.len())
        ))?;
        let rows = stmt.query_map(params_from_iter(ids.iter()), unit_row)?;
        Ok(rows.collect::<duckdb::Result<_>>()?)
    }

    pub(super) fn candidates(
        &mut self,
        queries: &[Query],
        sel: &Selection,
        depth: usize,
        cap: usize,
    ) -> Result<(Vec<Candidate>, Frequencies)> {
        ensure!(
            self.han || !queries.iter().any(|q| q.han),
            "Chinese search requires a one-time index upgrade. Run agent-whisker index upgrade"
        );
        let (n, words) = sel.slots.iter().fold((0u64, 0u64), |(n, w), slot| {
            let s = &self.sources[slot];
            (n + u64::from(s.total), w + s.words)
        });
        let avg = (words as f64 / n.max(1) as f64).max(1.);
        let lists = if n == 0 {
            HashMap::new()
        } else {
            self.reader.cache.get(self.db, queries)?
        };
        let mut fused = HashMap::<i64, Candidate>::new();
        let mut first = Frequencies {
            units: n,
            matches: vec![0; queries[0].terms.len()],
        };
        for (qno, query) in queries.iter().enumerate() {
            if n == 0 {
                break;
            }
            let mut freq = Frequencies {
                units: n,
                matches: vec![0; query.terms.len()],
            };
            let ranked = rank(
                query,
                &lists,
                sel,
                &mut freq,
                avg,
                depth,
                self.quota(cap, usize::MAX),
            );
            if qno == 0 {
                first = freq;
            }
            let mut keep = self.quota(cap, usize::MAX);
            let mut position = 0;
            let mut found = 0;
            for page in ranked.chunks(128) {
                let bodies = if query.quoted() {
                    self.bodies(&page.iter().map(|(id, _)| *id).collect::<Vec<_>>())?
                } else {
                    HashMap::new()
                };
                for (uid, score) in page {
                    let slot = (uid >> 32) as u32;
                    if query.quoted() {
                        let u = bodies.get(uid).context("index refers to a missing unit")?;
                        let title = if *uid as u32 == 0 {
                            &self.sources[&slot].title
                        } else {
                            ""
                        };
                        if !query.accepts([&u.body, &u.heading, title]) {
                            continue;
                        }
                    }
                    position += 1;
                    if !keep(*uid) {
                        continue;
                    }
                    let hit = fused.entry(*uid).or_default();
                    hit.uid = *uid;
                    hit.score += 1.0 / (RRF_K + position as f64);
                    hit.ts = score.ts;
                    hit.all_keys |= score.matched.count_ones() as usize == query.terms.len();
                    hit.covered |= query.complete(score.matched);
                    hit.matched = score.matched;
                    hit.weight = score.weight;
                    hit.queries.push(qno);
                    found += 1;
                    if found >= depth {
                        break;
                    }
                }
                if found >= depth {
                    break;
                }
            }
        }
        let mut order = fused.into_values().collect::<Vec<_>>();
        order.sort_unstable_by(|a, b| {
            b.all_keys
                .cmp(&a.all_keys)
                .then_with(|| b.score.total_cmp(&a.score))
                .then_with(|| b.ts.cmp(&a.ts))
                .then_with(|| a.uid.cmp(&b.uid))
        });
        Ok((order, first))
    }

    pub(super) fn search(&mut self, tool: Tool, args: &Args, sel: &Selection) -> Result<Value> {
        let mut raw = args.query.iter().chain(&args.queries).chain(&args.question);
        let mut queries = raw
            .clone()
            .map(|q| Query::parse(q))
            .collect::<Result<Vec<_>>>()?;
        ensure!(!queries.is_empty(), "provide query or queries");
        let limit = args.limit.unwrap_or(8);
        let budget = args.max_excerpt_bytes.unwrap_or(480);
        let grouped = args.group.is_some();
        let cap = if grouped && !tool.sessions() {
            1
        } else if tool.sessions() && (args.session.is_none() || grouped) {
            3
        } else {
            limit
        };
        let depth = if grouped { limit * cap } else { limit };
        let depth = if queries.len() > 1 {
            depth.max(50)
        } else {
            depth
        };
        let (mut order, freq) = self.candidates(&queries, sel, depth, cap)?;
        let weights = freq.weights(&queries[0]);
        let possible = weights.iter().sum::<f64>();
        if queries.len() == 1 {
            queries[0].prioritize_excerpt(&weights);
        }
        let preview = if budget > 6 && queries.len() == 1 && queries[0].han {
            let mut f = Focus::new(raw.next().context("missing query")?, queries[0].clone());
            f.weights = weights;
            Some(f)
        } else {
            None
        };
        let mut keep = self.quota(cap, if grouped { limit } else { usize::MAX });
        order.retain(|c| keep(c.uid));
        if !grouped {
            order.truncate(limit);
        }
        let bodies = self.bodies(&order.iter().map(|c| c.uid).collect::<Vec<_>>())?;
        let mut documents = serde_json::Map::new();
        let mut sessions = Vec::new();
        let mut seen = HashSet::new();
        let mut hits = Vec::new();
        for candidate in &order {
            let uid = candidate.uid;
            let source = &self.sources[&((uid >> 32) as u32)];
            let u = bodies
                .get(&uid)
                .context("index refers to a missing passage")?;
            let mut row = if tool.sessions() {
                if seen.insert(source.slot) {
                    sessions.push(metadata(source));
                }
                let mut row = entry(uid, u);
                row["session"] = source.id.clone().into();
                row
            } else {
                documents
                    .entry(source.id.clone())
                    .or_insert_with(|| metadata(source));
                json!({"doc":source.id,"chunk":uid as u32,"section":u.section,"start":u.byte_start,
                    "end":u.byte_start+u.body.len() as u64})
            };
            if source.pdf() {
                row["page"] = (u.section + 1).into();
            }
            let score = if queries.len() == 1 {
                if !candidate.covered {
                    row["missing"] = json!(queries[0].missing(candidate.matched));
                }
                candidate.weight / possible
            } else {
                candidate.score
            };
            row["score"] = json!((score * 1e6).round() / 1e6);
            if budget > 0 {
                row["text"] = if u.body.len() > budget
                    && let Some(w) = preview.as_ref().and_then(|f| f.locate(&u.body, budget - 6))
                {
                    let mut text = String::new();
                    if w.range.start > 0 {
                        text.push('…');
                    }
                    text.push_str(&u.body[w.range.clone()]);
                    if w.range.end < u.body.len() {
                        text.push('…');
                    }
                    text
                } else {
                    excerpt(&u.body, &queries, budget)
                }
                .into();
            }
            if queries.len() > 1 {
                row["matched_queries"] = json!(candidate.queries);
            }
            hits.push(row);
        }
        let mut out = json!({"confident":order.first().is_some_and(|c|c.covered)});
        if tool.sessions() {
            out["synced"] = json!((self.synced > 0).then(|| iso(self.synced)));
        }
        if grouped && tool.sessions() {
            let mut positions = HashMap::new();
            for (i, session) in sessions.iter_mut().enumerate() {
                positions.insert(session["session"].as_str().unwrap().to_owned(), i);
                session["hits"] = json!([]);
            }
            for mut hit in hits {
                let id = hit.as_object_mut().unwrap().remove("session").unwrap();
                let i = positions[id.as_str().unwrap()];
                sessions[i]["hits"].as_array_mut().unwrap().push(hit);
            }
            out["groups"] = sessions.into();
        } else if grouped {
            for hit in &mut hits {
                let info = &documents[hit["doc"].as_str().unwrap()];
                hit.as_object_mut()
                    .unwrap()
                    .extend(info.as_object().unwrap().clone());
            }
            out["documents"] = hits.into();
        } else {
            out["hits"] = hits.into();
            if tool.sessions() {
                out["sessions"] = sessions.into();
            } else {
                out["docs"] = documents.into();
            }
        }
        if !order.is_empty() && out["confident"] == false {
            out["note"] = "Only part of the query matched.".into();
        }
        Ok(out)
    }
}
