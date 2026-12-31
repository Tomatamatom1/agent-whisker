mod cache;
use super::{Args, Selection, Tool, View, entry, metadata, store::unit_row};
use crate::{
    Unit, iso,
    lexical::{Focus, Query, excerpt},
};
use anyhow::{Context, Result, ensure};
pub(super) use cache::Cache;
use duckdb::params_from_iter;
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

impl Posting {
    fn slot(&self) -> u32 {
        (self.uid >> 32) as u32
    }
}

fn slots(n: usize) -> String {
    std::iter::repeat_n("?", n).collect::<Vec<_>>().join(",")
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
    required: u8,
    speaker: u8,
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

#[derive(Default)]
pub(super) struct Probes {
    pub head: Vec<Candidate>,
    pub tail: Vec<Candidate>,
}

impl Candidate {
    fn single(uid: i64, score: &Score, query: &Query, position: usize) -> Self {
        Self {
            uid,
            score: 1.0 / (RRF_K + position as f64),
            ts: score.ts,
            weight: score.weight,
            matched: score.matched,
            all_keys: score.matched.count_ones() as usize == query.terms.len(),
            covered: query.complete(score.matched),
            queries: Vec::new(),
        }
    }
}

// A long run of short, equally ranked progress messages can hide a unique
// exchange below the scan cutoff. Sample both ends of different scoring
// strata using only metadata already computed for a single conversation.
fn tail_probes(
    ranked: &[(i64, Score)],
    query: &Query,
    offset: usize,
    limit: usize,
) -> Vec<Candidate> {
    let mut tail = Vec::new();
    if limit == 0
        || ranked.len() <= offset
        || query.quoted()
        || !ranked.iter().all(|(uid, _)| uid >> 32 == ranked[0].0 >> 32)
    {
        return tail;
    }
    let mut strata = [HashSet::new(), HashSet::new()];
    let mut used = HashSet::new();
    let range = offset..ranked.len();
    for (start, end) in range.clone().zip(range.rev()) {
        for (seen, index) in strata.iter_mut().zip([start, end]) {
            let (uid, score) = &ranked[index];
            if matches!(score.speaker, 1 | 2)
                && query.complete(score.matched)
                && seen.insert((score.speaker, score.matched, score.score.to_bits()))
                && used.insert(*uid)
            {
                tail.push(Candidate::single(*uid, score, query, index + 1));
                if tail.len() == limit {
                    return tail;
                }
            }
        }
    }
    tail
}

fn rank(
    query: &Query,
    lists: &HashMap<String, Rc<Vec<Posting>>>,
    selection: &Selection,
    freq: &mut Frequencies,
    avg: f64,
    (depth, probes): (usize, usize),
    mut keep: impl FnMut(i64) -> bool,
) -> Vec<(i64, Score)> {
    let mut scores = HashMap::<i64, Score>::new();
    let required = query.mandatory();
    let slot = (selection.slots.len() == 1).then(|| *selection.slots.iter().next().unwrap());
    // Both scoped and global lists are in slot order. Slice a cached global
    // list in place without allocating a second copy of the conversation.
    let postings = |term: &str| {
        let list = lists[term].as_slice();
        if let Some(slot) = slot {
            let start = list.partition_point(|p| p.slot() < slot);
            let end = list.partition_point(|p| p.slot() <= slot);
            &list[start..end]
        } else {
            list
        }
    };
    let visible =
        |p: &&Posting| selection.slots.contains(&p.slot()) && selection.accepts(p.speaker, p.ts);
    // The rarest required term bounds the score table even for a query like
    // "request AW2343" where nearly every entry mentions "request".
    if let Some(first) = required.iter().min_by_key(|t| postings(t).len()) {
        for p in postings(first).iter().filter(visible) {
            scores.insert(p.uid, Score::default());
        }
        if scores.is_empty() {
            return Vec::new();
        }
    }
    for (i, term) in query.terms.iter().enumerate() {
        let mandatory = required.contains(term);
        let matched = postings(term).iter().filter(visible).collect::<Vec<_>>();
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
            hit.required += u8::from(mandatory);
            hit.speaker = p.speaker;
            hit.ts = p.ts;
        }
    }
    // Large compaction summaries often contain all the words in unrelated
    // sections. Keep room for the actual dialogue before truncating the pool.
    if let Some(ids) = &selection.summaries {
        if scores.len() < ids.len() {
            for (id, hit) in &mut scores {
                if ids.contains(id) {
                    hit.weight *= 0.35;
                }
            }
        } else {
            for id in ids.iter() {
                if let Some(hit) = scores.get_mut(id) {
                    hit.weight *= 0.35;
                }
            }
        }
    }
    let mut ranked = scores
        .into_iter()
        .filter(|(_, score)| usize::from(score.required) == required.len())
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
    let cut = (depth * 2).max(probes);
    if !query.quoted() && ranked.len() > cut * 2 {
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
        let (ranked, freq, _) = self.candidate_pools(queries, sel, depth, cap, (0, 0))?;
        Ok((ranked, freq))
    }

    // A single lexical order serves both the source-capped shortlist and
    // the broader window scan. Both count positions *after* phrase checks.
    pub(super) fn candidate_pools(
        &mut self,
        queries: &[Query],
        sel: &Selection,
        depth: usize,
        cap: usize,
        (probes, reserve): (usize, usize),
    ) -> Result<(Vec<Candidate>, Frequencies, Probes)> {
        debug_assert!(probes == 0 || queries.len() == 1);
        let mut scan = Probes::default();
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
            let slot = (sel.slots.len() == 1 && self.sources.len() > 1)
                .then(|| *sel.slots.iter().next().unwrap());
            self.reader.cache.get(self.db, queries, slot)?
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
                (depth, probes),
                self.quota(cap, usize::MAX),
            );
            if qno == 0 {
                first = freq;
            }
            if probes > 0 && ranked.len() >= probes {
                scan.tail = tail_probes(&ranked, query, probes - 1, reserve);
            }
            let mut keep = self.quota(cap, usize::MAX);
            let mut position = 0;
            let mut found = 0;
            'pages: for page in ranked.chunks(128) {
                ensure!(!(self.cancelled)(), "request cancelled");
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
                    let reciprocal = 1.0 / (RRF_K + position as f64);
                    let all_keys = score.matched.count_ones() as usize == query.terms.len();
                    if scan.head.len() < probes {
                        scan.head
                            .push(Candidate::single(*uid, score, query, position));
                    }
                    if found < depth && keep(*uid) {
                        let hit = fused.entry(*uid).or_default();
                        hit.uid = *uid;
                        hit.score += reciprocal;
                        hit.ts = score.ts;
                        hit.all_keys |= all_keys;
                        hit.covered |= query.complete(score.matched);
                        hit.matched = score.matched;
                        hit.weight = score.weight;
                        hit.queries.push(qno);
                        found += 1;
                    }
                    if found >= depth && scan.head.len() == probes {
                        break 'pages;
                    }
                }
            }
        }
        let mut order = fused.into_values().collect::<Vec<_>>();
        let compare = |a: &Candidate, b: &Candidate| {
            b.all_keys
                .cmp(&a.all_keys)
                .then_with(|| b.score.total_cmp(&a.score))
                .then_with(|| b.ts.cmp(&a.ts))
                .then_with(|| a.uid.cmp(&b.uid))
        };
        order.sort_unstable_by(compare);
        scan.head.sort_unstable_by(compare);
        Ok((order, first, scan))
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
