//! On-demand session windows. Keep original postings, frequencies and locators.
//! The second pass has a finite work budget and never replaces the original pool.
use super::{Candidate, Focus, Result, Selection, View, ensure, slice};
use crate::lexical::Window;
use std::collections::{HashMap, HashSet};

const SCAN: usize = 512;
const BYTE_LIMIT: usize = 2 * 1024 * 1024;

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
        &mut self,
        focus: &Focus,
        sel: &Selection,
        primary: &mut Vec<Candidate>,
        budget: usize,
        depth: usize,
        cap: usize,
    ) -> Result<bool> {
        if focus.query.terms.len() < 2 || sel.slots.is_empty() {
            return Ok(false);
        }
        let (candidates, _) =
            self.candidates(slice::from_ref(&focus.query), sel, SCAN + 1, SCAN + 1)?;
        let mut limited = candidates.len() > SCAN;
        let mut bytes = 0;
        let mut scored = Vec::new();
        for batch in candidates[..candidates.len().min(SCAN)].chunks(64) {
            ensure!(!(self.cancelled)(), "request cancelled");
            let ids = batch.iter().map(|c| c.uid).collect::<Vec<_>>();
            let units = self.bodies(&ids)?;
            for c in batch {
                let u = &units[&c.uid];
                bytes += u.body.len();
                if bytes > BYTE_LIMIT {
                    limited = true;
                    break;
                }
                if let Some(w) = locate(focus, &u.body, budget) {
                    let weight = if u.origin == "summary" {
                        w.weight * 0.35
                    } else {
                        w.weight
                    };
                    scored.push((c.uid, weight, w.span, c.score));
                }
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
        let seen = primary.iter().map(|c| c.uid).collect::<HashSet<_>>();
        primary.extend(
            candidates
                .into_iter()
                .filter(|c| keep.contains(&c.uid) && !seen.contains(&c.uid)),
        );
        Ok(limited)
    }
}
