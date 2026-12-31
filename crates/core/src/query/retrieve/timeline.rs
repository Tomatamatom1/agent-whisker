//! Find missing stages of a busy conversation before the final byte/count
//! optimization. Candidates are existing full matches in the current read.
use super::{
    Candidate, Focus, evidence::CHANGE, fingerprint, packing, query_example, windows::Scanned,
};
use std::collections::{HashMap, HashSet};

#[derive(Default)]
pub(super) struct Timeline {
    pub extra: HashSet<i64>,
    pub recurring: HashSet<u64>,
}

// Fold changing counter values only for the recurrence signal. Never use a
// template as a quote, or to merge, rewrite or discard different messages.
fn template(text: &str) -> String {
    let mut number = false;
    fingerprint(text)
        .chars()
        .filter_map(|c| {
            if c.is_ascii_digit() {
                let first = !number;
                number = true;
                first.then_some('#')
            } else {
                number = false;
                Some(c)
            }
        })
        .collect()
}

impl Scanned {
    pub(super) fn extend_timeline(
        &mut self,
        pool: &mut Vec<Candidate>,
        focus: &Focus,
        raw: &str,
        limit: usize,
    ) -> Timeline {
        let mut timeline = Timeline::default();
        let Some(slot) = pool.first().map(|c| c.uid >> 32) else {
            return timeline;
        };
        if pool.iter().any(|c| c.uid >> 32 != slot) {
            return timeline;
        }
        let mut requests = Vec::new();
        let mut changes = Vec::new();
        let mut side = Vec::new();
        let mut reports = Vec::new();
        let mut outcomes = Vec::new();
        let mut frequency = HashMap::new();
        for (&uid, location) in &self.locations {
            if uid >> 32 != slot {
                continue;
            }
            let Some(w) = location
                .as_ref()
                .filter(|w| focus.query.complete(w.matched))
            else {
                continue;
            };
            let u = &self.units[&uid];
            if !u.origin.is_empty() || u.clipped || focus.conflicting_ticket(&u.body) {
                continue;
            }
            let text = &u.body[w.range.clone()];
            let head = packing::opening(text);
            match u.role.as_str() {
                "user" if CHANGE.is_match(head) => changes.push(uid),
                "user" if packing::ASIDE.is_match(head) => side.push(uid),
                "user" => requests.push(uid),
                "assistant"
                    if w.range.start == 0
                        && !query_example(text, raw)
                        && !packing::PROVISIONAL.is_match(head) =>
                {
                    if packing::RESULT.is_match(head) {
                        outcomes.push(uid);
                    } else {
                        let key = template(text);
                        *frequency.entry(key.clone()).or_insert(0usize) += 1;
                        reports.push((uid, key));
                    }
                }
                _ => {}
            }
        }
        if requests.is_empty() && changes.is_empty() && side.is_empty() {
            return timeline;
        }
        let mut distinct = Vec::new();
        for (uid, key) in reports {
            let counter = key.trim_end_matches(['。', '.', '!', '！']).ends_with(" #");
            if frequency[&key] >= 3 || (counter && frequency[&key] >= 2) {
                timeline.recurring.insert(u64::from(uid as u32));
            } else {
                distinct.push(uid);
            }
        }
        // Round robin by stage, newest first, with the opening request also
        // represented. This prevents a burst of retries from taking every slot.
        let first = requests.iter().min().copied();
        let mut stages = [
            changes,
            requests,
            outcomes,
            distinct,
            first.into_iter().collect(),
            side,
        ];
        let mut present: HashSet<_> = pool.iter().map(|c| c.uid).collect();
        for ids in &mut stages {
            ids.sort_unstable();
        }
        let available = packing::MAX_GROUPS - limit.min(pool.len());
        while timeline.extra.len() < available {
            let previous = present.len();
            for stage in &mut stages {
                while let Some(uid) = stage.pop() {
                    if present.insert(uid) {
                        timeline.extra.insert(uid);
                        break;
                    }
                }
                if timeline.extra.len() == available {
                    break;
                }
            }
            if previous == present.len() {
                break;
            }
        }
        pool.extend(
            self.remaining
                .drain(..)
                .filter(|c| timeline.extra.contains(&c.uid)),
        );
        timeline
    }
}
