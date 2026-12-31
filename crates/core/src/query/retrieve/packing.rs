//! Choose complete, already authorized quotations. Only the ordinal order of
//! one session is meaningful here. No bytes are rewritten or inferred.
use super::evidence::CHANGE;
use crate::lexical::context_terms;
use anyhow::{Result, ensure};
use regex::Regex;
use serde_json::Value;
use std::{cmp::Reverse, collections::HashSet, sync::LazyLock};

pub(super) static ASIDE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)顺便|顺带|另外|附带|还要|还有|题外|插一句|\b(?:by the way|separately|as an aside|unrelated|one more thing)\b").unwrap()
});
pub(super) static RESULT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"(?i)实测|通过|复核|核验|验收|重跑|复跑|复测|验证|一致|对得上|生效|失效|",
        r"成功|失败|出错|报错|退出码|无误|不符|不匹配|[0-9]+\s*/\s*[0-9]+|",
        r"\b(?:pass(ed)?|verified|matched|succeeded|failed|failure|exit code|confirmed|reproduced|reran|retested)\b"
    )).unwrap()
});
pub(super) static PROVISIONAL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"(?i)待验证|还没|未运行|将要|计划|准备|预计|旧版|初次|尚未|正在|稍后|先前|",
        r"检查中|进行中|排队中|我在(?:整理|合并|检查|核对|等待)|还在(?:读|写|等|检查|跑|继续)|下一步|",
        r"\b(?:in progress|still (?:running|waiting|checking)|pending (?:review|verification)|",
        r"previous|not (?:yet )?run|will|would|planning|earlier)\b|[?？]"
    ))
    .unwrap()
});

#[derive(Default, Debug, Clone, Copy)]
struct Group {
    bytes: usize,
    // 0 = no exchange, 1 = possible aside, 2 = direct exchange.
    answer: u8,
    answer_at: u64,
    correction: Option<u64>,
    report: Option<u64>,
    side_topic: bool,
}

pub(super) fn opening(text: &str) -> &str {
    let text = crate::prefix(text, 384);
    let end = text
        .match_indices(['。', '\n', '!', '！', '.'])
        .nth(1)
        .map_or(text.len(), |(i, _)| i);
    &text[..end]
}

impl Group {
    fn from_hit(h: &Value, recurring: &HashSet<u64>) -> Result<Self> {
        let mut g = Self {
            bytes: serde_json::to_vec(h)?.len() + 1,
            ..Self::default()
        };
        let context = || h["context"].as_array().into_iter().flatten();
        let asks = context().any(|row| {
            matches!(
                row["relation"].as_str(),
                Some("question" | "later_question" | "preceding_question")
            )
        });
        for row in std::iter::once(h).chain(context()) {
            let at = row["at"].as_u64().unwrap_or_default();
            let text = opening(row["text"].as_str().unwrap_or_default());
            if row["relation"] == "possible_change"
                || (row["who"] == "user" && CHANGE.is_match(text))
            {
                g.correction = g.correction.max(Some(at));
            }
            if row["who"] == "user" {
                if row["relation"] == "possible_answer"
                    || (asks
                        && (row["relation"] == "possible_change"
                            || context().any(|q| q["relation"] == "preceding_question")))
                {
                    g.answer = if ASIDE.is_match(opening(h["text"].as_str().unwrap_or_default())) {
                        1
                    } else {
                        2
                    };
                    g.answer_at = g.answer_at.max(at);
                }
            } else if row["who"] == "assistant"
                && row.get("origin").is_none()
                && row.get("cut").is_none()
                && row["offset"] == 0
                && (row.get("relation").is_none()
                    || (row["relation"] == "reply" && RESULT.is_match(text)))
                && !PROVISIONAL.is_match(text)
                && !recurring.contains(&at)
            {
                g.report = Some(at);
            }
        }
        Ok(g)
    }
}

// Compare reports to the question and answer, not the repeated topic prefix.
// Overlap shared by primary and side questions carries no vote.
fn describe(items: &[Value], recurring: &HashSet<u64>) -> Result<Vec<Group>> {
    let mut groups = items
        .iter()
        .map(|h| Group::from_hit(h, recurring))
        .collect::<Result<Vec<_>>>()?;
    let mut subjects = [HashSet::new(), HashSet::new()];
    for (g, h) in groups.iter().zip(items).filter(|(g, _)| g.answer > 0) {
        for row in h["context"].as_array().into_iter().flatten() {
            subjects[(g.answer - 1) as usize]
                .extend(context_terms(row["text"].as_str().unwrap_or_default()));
        }
    }
    if subjects[0].is_empty() {
        return Ok(groups);
    }
    let mut reports = Vec::new();
    for (g, h) in groups.iter_mut().zip(items) {
        if let Some(at) = g.report
            && let Some(row) = std::iter::once(h)
                .chain(h["context"].as_array().into_iter().flatten())
                .find(|r| r["at"] == at)
        {
            let text = opening(row["text"].as_str().unwrap_or_default());
            reports.push((g, context_terms(text).collect::<HashSet<_>>()));
        }
    }
    // Ticket numbers and topic headings repeated in every report are not
    // evidence in favour of any one report.
    if reports.len() > 1 {
        let mut common = reports[0].1.clone();
        for (_, words) in &reports[1..] {
            common.retain(|word| words.contains(word));
        }
        for (g, mut words) in reports {
            words.retain(|word| !common.contains(word));
            let [side, direct] = subjects.each_ref().map(|s| s.intersection(&words).count());
            g.side_topic = side > 0 && direct == 0;
        }
    }
    Ok(groups)
}

// Evidence cues only affect selection. They are never returned as claims that
// a test passed, a user granted permission, or the latest attempt succeeded.
#[derive(Default, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Debug)]
struct Coverage {
    correction: Option<u64>,
    answer: (u8, u64),
    corrections: u8,
    // An older success must not displace a newer failure just because
    // it repeats more words from the original decision.
    latest: Option<(bool, u64)>,
    reports: u8,
    last: Option<u64>,
}

#[derive(Clone, Copy, Default)]
struct Plan {
    bytes: usize,
    coverage: Coverage,
    weight: usize,
    mask: usize,
}

impl Plan {
    fn with(mut self, index: usize, groups: &[Group]) -> Self {
        let group = groups[index];
        self.mask |= 1 << index;
        self.bytes += group.bytes;
        self.weight += 4096 / (index + 1);
        let c = &mut self.coverage;
        c.correction = c.correction.max(group.correction);
        c.corrections += u8::from(group.correction.is_some());
        c.answer = c.answer.max((group.answer, group.answer_at));
        // A revision invalidates earlier checks. Recompute the small set so
        // the result is independent of the order in which groups are added.
        c.latest = None;
        c.reports = 0;
        c.last = None;
        if c.answer.0 > 0 {
            let after = c.answer.1.max(c.correction.unwrap_or(0));
            for (i, g) in groups.iter().enumerate() {
                if self.mask & (1 << i) != 0
                    && let Some(at) = g.report.filter(|&at| at > after)
                {
                    c.latest = c.latest.max(Some((!g.side_topic, at)));
                    c.reports += 1;
                    c.last = c.last.max(g.report);
                }
            }
        }
        self
    }

    fn utility(self, compact: bool) -> (Coverage, usize, Reverse<usize>, usize, Reverse<usize>) {
        (
            self.coverage,
            if compact { 0 } else { self.weight },
            Reverse(self.bytes),
            self.weight,
            Reverse(self.mask),
        )
    }
}

pub(super) const MAX_GROUPS: usize = 12;

#[derive(Clone, Copy)]
pub(super) struct Capacity {
    pub bytes: usize,
    pub hits: usize,
}

// At most 12 candidate groups. Fixing the first yields at most 2^11 subsets.
// All costs are positive, so an over-budget branch can be pruned exactly.
fn best(groups: &[Group], required: usize, capacity: Capacity, compact: bool) -> Option<Plan> {
    let mut seed = Plan::default();
    for i in 0..groups.len() {
        if required & (1 << i) != 0 {
            seed = seed.with(i, groups);
        }
    }
    if seed.bytes > capacity.bytes || seed.mask.count_ones() as usize > capacity.hits {
        return None;
    }
    let mut best = seed;
    fn extend(
        groups: &[Group],
        capacity: Capacity,
        compact: bool,
        start: usize,
        current: Plan,
        best: &mut Plan,
    ) {
        if current.mask.count_ones() as usize == capacity.hits {
            return;
        }
        for (i, &g) in groups.iter().enumerate().skip(start) {
            if current.mask & (1 << i) != 0 || current.bytes + g.bytes > capacity.bytes {
                continue;
            }
            let next = current.with(i, groups);
            if next.utility(compact) > best.utility(compact) {
                *best = next;
            }
            extend(groups, capacity, compact, i + 1, next, best);
        }
    }
    extend(groups, capacity, compact, 0, seed, &mut best);
    Some(best)
}

pub(super) fn select(
    mut wide: Value,
    ranked: &Value,
    budget: Capacity,
    compact: bool,
    recurring: &HashSet<u64>,
) -> Result<Option<Value>> {
    let rows = wide["hits"].take();
    let items = rows.as_array().unwrap();
    let Some(session) = items.first().and_then(|h| h["session"].as_str()) else {
        return Ok(None);
    };
    if !(2..=MAX_GROUPS).contains(&items.len())
        || items[0] != ranked["hits"][0]
        || items
            .iter()
            .any(|h| h["session"] != session || h.get("origin").is_some() || h["subagent"] == true)
    {
        return Ok(None);
    }
    let groups = describe(items, recurring)?;
    let originals = ranked["hits"].as_array().unwrap();
    // Score both choices against the same pool of questions. In the ranked
    // packet only, a group may have been reduced to a locator.
    let prior = originals
        .iter()
        .map(|h| match items.iter().position(|item| item == h) {
            Some(i) => Ok(groups[i]),
            None => Group::from_hit(h, recurring),
        })
        .collect::<Result<Vec<_>>>()?;
    let before = (0..prior.len())
        .fold(Plan::default(), |p, i| p.with(i, &prior))
        .coverage;
    let mut required = 1usize;
    for (hit, g) in originals.iter().zip(&prior) {
        if g.correction.is_some() || g.answer == 2 {
            let Some(i) = items.iter().position(|h| h == hit) else {
                return Ok(None);
            };
            required |= 1 << i;
        }
    }
    wide["hits"] = Value::Array(Vec::new());
    if ranked["budget_limited"] == true {
        wide["budget_limited"] = true.into();
    }
    // One extra comma per group, with the first comma credited to the header.
    let header = serde_json::to_vec(&wide)?.len() - 1;
    let capacity = Capacity {
        bytes: budget.bytes.saturating_sub(header),
        ..budget
    };
    let Some(mut plan) = best(&groups, required, capacity, compact) else {
        return Ok(None);
    };
    let minimize = compact && plan.coverage.latest.is_some() && plan.coverage.answer.0 == 2;
    if plan.coverage < before || (!minimize && plan.coverage == before) {
        return Ok(None);
    }
    // With an unresolved answer retain the extra ranked context instead of
    // treating a revision or an aside as a completed exchange.
    if compact && !minimize {
        plan = best(&groups, required, capacity, false).unwrap();
    }
    let hits = items
        .iter()
        .enumerate()
        .filter(|(i, _)| plan.mask & (1 << i) != 0)
        .map(|(_, h)| h.clone())
        .collect::<Vec<_>>();
    if hits == *originals {
        return Ok(None);
    }
    wide["hits"] = Value::Array(hits);
    let actual = serde_json::to_vec(&wide)?.len();
    ensure!(
        actual == header + plan.bytes && actual <= budget.bytes,
        "inconsistent evidence byte count"
    );
    Ok(Some(wide))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    // Compute the objective from scratch for every mask. Do not reuse the
    // incremental update or the recursive solver's pruning decisions.
    fn enumerate(groups: &[Group], required: usize, cap: Capacity, compact: bool) -> Option<usize> {
        (1usize..1 << groups.len())
            .filter(|&mask| (mask & required) == required && mask.count_ones() as usize <= cap.hits)
            .filter_map(|mask| {
                let subset = || {
                    groups
                        .iter()
                        .enumerate()
                        .filter(|(i, _)| mask & (1 << i) != 0)
                };
                let bytes = subset().map(|(_, g)| g.bytes).sum::<usize>();
                if bytes > cap.bytes {
                    return None;
                }
                let weight = subset().map(|(i, _)| 4096 / (i + 1)).sum::<usize>();
                let answer = subset()
                    .map(|(_, g)| (g.answer, g.answer_at))
                    .max()
                    .unwrap();
                let changes = || subset().filter_map(|(_, g)| g.correction);
                let correction = changes().max();
                let after = answer.1.max(correction.unwrap_or_default());
                let reports = || {
                    subset().filter_map(|(_, g)| {
                        g.report
                            .filter(|&at| answer.0 != 0 && at > after)
                            .map(|at| (!g.side_topic, at))
                    })
                };
                Some((
                    (
                        correction,
                        answer,
                        changes().count(),
                        reports().max(),
                        reports().count(),
                        reports().map(|(_, at)| at).max(),
                        if compact { 0 } else { weight },
                        Reverse(bytes),
                        weight,
                        Reverse(mask),
                    ),
                    mask,
                ))
            })
            .max()
            .map(|(_, mask)| mask)
    }

    #[test]
    fn exact_optimum_including_ties_and_mandatory_groups() {
        let mut state = 3487u64;
        let mut draw = || {
            state = state.wrapping_mul(6364136223846793005).wrapping_add(1);
            state >> 32
        };
        for n in 1..=12 {
            for _ in 0..6 {
                let groups = (0..n)
                    .map(|_| {
                        let answer = (draw() % 3) as u8;
                        Group {
                            bytes: (1 + draw() % 7) as usize * 37,
                            answer,
                            answer_at: if answer > 0 { draw() % 90 } else { 0 },
                            correction: (draw() % 5 == 0).then(|| draw() % 90),
                            report: (draw() % 2 == 0).then(|| draw() % 90),
                            side_topic: draw() % 3 == 0,
                        }
                    })
                    .collect::<Vec<_>>();
                let required = 1 | (1 << (draw() as usize % n));
                let min: usize = groups
                    .iter()
                    .enumerate()
                    .filter(|(i, _)| required & (1 << i) != 0)
                    .map(|(_, g)| g.bytes)
                    .sum();
                let max = groups.iter().map(|g| g.bytes).sum::<usize>();
                for compact in [false, true] {
                    for cap in [min - 1, min, (min + max) / 2, max - 1, max] {
                        for hits in [1, n.div_ceil(2), n] {
                            let budget = Capacity { bytes: cap, hits };
                            let got = best(&groups, required, budget, compact);
                            assert_eq!(
                                got.map(|p| p.mask),
                                enumerate(&groups, required, budget, compact)
                            );
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn keep_a_later_failure_even_when_the_earlier_pass_echoes_the_answer() -> Result<()> {
        let decision = json!({"session":"s","at":0,"who":"user","text":"run the batch","offset":0,
            "context":[{"who":"assistant","at":1,"text":"Use the evening schedule?","relation":"question"},
                       {"who":"user","at":2,"text":"The evening schedule.","relation":"possible_answer"}]});
        let report = |at, text: &str| json!({"session":"s","who":"assistant","at":at,"offset":0,"text":text});
        let pass = report(3, "The evening schedule passed.");
        let fail = report(4, "Failed \"灯\".\n🕯");
        let wide = json!({"hits":[decision,pass,fail]});
        let ranked = json!({"hits":[decision,pass],"budget_limited":true});
        let expected = json!({"hits":[decision,fail],"budget_limited":true});
        let cap = serde_json::to_vec(&ranked)?.len();
        assert!(serde_json::to_vec(&expected)?.len() <= cap);
        let cap = Capacity {
            bytes: cap,
            hits: 2,
        };
        for compact in [false, true] {
            assert_eq!(
                select(wide.clone(), &ranked, cap, compact, &HashSet::new())?,
                Some(expected.clone())
            );
        }
        let mut other = wide.clone();
        other["hits"][2]["session"] = "different".into();
        assert!(select(other, &ranked, cap, true, &HashSet::new())?.is_none());
        let mut child = wide;
        child["hits"][1]["subagent"] = true.into();
        assert!(select(child, &ranked, cap, true, &HashSet::new())?.is_none());
        Ok(())
    }
}
