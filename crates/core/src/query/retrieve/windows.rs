//! On-demand session windows. Keep original postings, frequencies and locators.
//! The second pass has a finite work budget and never replaces the original pool.
use super::super::rank::Probes;
use super::{Candidate, Focus, Result, View, ensure};
use crate::{Unit, lexical::Window};
use std::collections::{HashMap, HashSet};

const SCAN: usize = 512;
pub(super) const PROBES: usize = SCAN + 1;
pub(super) const RESERVE: usize = 16;
const BYTE_LIMIT: usize = 2 * 1024 * 1024;

/// Local to one focus, excerpt width and DuckDB snapshot. Cache both misses
/// and hits so that the final pass need not tokenize a passage twice.
#[derive(Default)]
pub(super) struct Scanned {
    pub units: HashMap<i64, Unit>,
    pub locations: HashMap<i64, Option<Window>>,
    pub remaining: Vec<Candidate>,
    pub limited: bool,
}

fn boundaries(body: &str, budget: usize) -> Vec<usize> {
    // Break at blank lines and section headings. For unbroken long prose,
    // use groups of complete sentences, never split an identifier or a UTF-8 character.
    let mut cuts = vec![0];
    let mut pos = 0;
    let mut blank = false;
    for line in body.split_inclusive('\n') {
        let text = line.trim();
        if text.is_empty() {
            blank = true;
        } else {
            if (blank || text.starts_with("# ") || text.starts_with("## "))
                && pos > *cuts.last().unwrap()
            {
                cuts.push(pos);
            }
            blank = false;
        }
        pos += line.len();
    }
    if cuts.len() == 1 && body.len() > budget {
        let mut start = 0;
        for (i, c) in body.char_indices() {
            if i - start >= budget / 2
                && (matches!(c, '。' | '？' | '！' | '\n')
                    || (c == '.' && body[i..].starts_with(". ")))
            {
                start = i + c.len_utf8();
                if start < body.len() {
                    cuts.push(start);
                }
            }
        }
    }
    cuts.push(body.len());
    cuts
}

pub(super) fn locate(focus: &Focus, body: &str, budget: usize) -> Option<Window> {
    let cuts = boundaries(body, budget);
    if cuts.len() <= 3 {
        return focus.locate(body, budget);
    }
    let mut best: Option<Window> = None;
    for span in cuts.windows(3) {
        let Some(mut w) = focus.locate(&body[span[0]..span[2]], budget) else {
            continue;
        };
        if best.as_ref().is_none_or(|old| {
            w.weight > old.weight || (w.weight == old.weight && w.span < old.span)
        }) {
            w.range.start += span[0];
            w.range.end += span[0];
            best = Some(w);
        }
    }
    // A quoted phrase or mandatory identifiers may require more than two short blocks.
    best.or_else(|| focus.locate(body, budget))
}

impl View<'_> {
    pub(super) fn supplement(
        &self,
        focus: &Focus,
        probes: Probes,
        primary: &mut Vec<Candidate>,
        budget: usize,
        depth: usize,
        cap: usize,
    ) -> Result<Scanned> {
        let mut scan = Scanned::default();
        let mut candidates = probes.head;
        let seen = primary.iter().map(|c| c.uid).collect::<HashSet<_>>();
        if candidates.iter().all(|c| seen.contains(&c.uid)) {
            return Ok(scan);
        }
        scan.limited = candidates.len() > SCAN;
        candidates.truncate(SCAN);
        // Only ordinary probes are allowed to affect the original ranking.
        let mut ids = candidates.iter().map(|c| c.uid).collect::<HashSet<_>>();
        candidates.extend(probes.tail.into_iter().filter(|c| ids.insert(c.uid)));
        let mut bytes = 0;
        let mut scored = Vec::new();
        for (page, batch) in candidates.chunks(64).enumerate() {
            ensure!(!(self.cancelled)(), "request cancelled");
            let ids = batch.iter().map(|c| c.uid).collect::<Vec<_>>();
            let mut units = self.bodies(&ids)?;
            for (index, c) in batch.iter().enumerate() {
                let u = units
                    .remove(&c.uid)
                    .ok_or_else(|| anyhow::anyhow!("missing window candidate"))?;
                bytes += u.body.len();
                if bytes > BYTE_LIMIT {
                    scan.limited = true;
                    break;
                }
                let window = locate(focus, &u.body, budget);
                if page * 64 + index < SCAN
                    && let Some(w) = &window
                {
                    let weight = if u.origin == "summary" {
                        w.weight * 0.35
                    } else {
                        w.weight
                    };
                    scored.push((c.uid, weight, w.span, c.score));
                }
                scan.locations.insert(c.uid, window);
                scan.units.insert(c.uid, u);
            }
            if bytes > BYTE_LIMIT {
                break;
            }
        }
        scored.sort_by(|a, b| {
            b.1.total_cmp(&a.1)
                .then_with(|| a.2.cmp(&b.2))
                .then_with(|| b.3.total_cmp(&a.3))
                .then_with(|| a.0.cmp(&b.0))
        });
        let mut count = HashMap::<i64, usize>::new();
        let keep = scored
            .into_iter()
            .filter_map(|(uid, ..)| {
                let n = count.entry(uid >> 32).or_default();
                *n += 1;
                (*n <= cap).then_some(uid)
            })
            .take(depth)
            .collect::<HashSet<_>>();
        for c in candidates {
            if seen.contains(&c.uid) {
                continue;
            }
            if focus.query.terms.len() >= 2 && keep.contains(&c.uid) {
                primary.push(c);
            } else if scan.locations.contains_key(&c.uid) {
                scan.remaining.push(c);
            }
        }
        Ok(scan)
    }
}
