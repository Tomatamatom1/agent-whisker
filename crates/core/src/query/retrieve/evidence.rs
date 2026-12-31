//! Optional context for retained session quotes. Adjacency is not an assertion
//! about which proposal ultimately won. Every extra range stands on its own.
use super::{Packet, Passage, TOOL_GAP, Value, followup, session_quote};
use crate::{
    Unit,
    lexical::{Focus, han},
    prefix,
};
use anyhow::Result;
use regex::Regex;
use std::{
    collections::{HashMap, HashSet},
    ops::Range,
    sync::LazyLock,
};

pub(super) static CHANGE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"(?i)作废|作廢|撤回|撤销|取消|改为|改成|更正|先搁|先擱|不走这条|别做了|打住|",
        r"\b(?:correction|cancelled|canceled|withdrawn|superseded|retracted|scratch that|no longer applies)\b"
    )).unwrap()
});

fn new_subject(body: &str) -> bool {
    let head = prefix(body.trim_start(), 100).to_ascii_lowercase();
    [
        "另一个项目",
        "其他项目",
        "另一件事",
        "换个话题",
        "顺便",
        "对了，",
        "另外，",
        "另外一件",
        "回到",
        "unrelated",
        "by the way",
        "another project",
        "different project",
        "new topic",
        "separately,",
        "back to ",
    ]
    .iter()
    .any(|p| head.contains(p))
}

fn question(body: &str) -> bool {
    let s = body.trim_end();
    s.ends_with(['?', '？']) || {
        let text = s
            .rsplit(['\n', '!', '！'])
            .next()
            .unwrap_or_default()
            .to_ascii_lowercase();
        [
            "请确认",
            "是否需要",
            "要不要",
            "请决定",
            "请选择",
            "please confirm",
            "let me know if",
            "please choose",
            "confirm whether",
        ]
        .iter()
        .any(|p| text.contains(p))
    }
}

// Some assistants store speech as bilingual lines with separate animation
// parameters. Match only a literal, uniquely locatable last subtitle. Never
// quote decoded text with byte offsets that belong to its escaped form.
fn question_range(body: &str) -> Option<Range<usize>> {
    if !body.trim_start().starts_with('{') {
        return question(body).then_some(0..body.len());
    }
    if body.len() > 4096 {
        return None;
    }
    let speech: Value = serde_json::from_str(body).ok()?;
    let last = speech.get("lines")?.as_array()?.last()?;
    last.get("ja")?.as_str()?;
    let zh = last.get("zh")?.as_str()?;
    if zh.len() > 384 || !question(zh) || new_subject(zh) {
        return None;
    }
    let literal = serde_json::to_string(zh).ok()?;
    let mut positions = body.match_indices(&literal);
    let start = positions.next()?.0 + 1;
    let end = start + zh.len();
    (positions.next().is_none() && body.get(start..end) == Some(zh)).then_some(start..end)
}

fn short_response(body: &str) -> bool {
    let s = body.trim();
    s.len() <= 240 && !new_subject(s) && !s.ends_with(['?', '？'])
}

fn dependent(body: &str) -> bool {
    if !short_response(body) {
        return false;
    }
    let lower = body.to_ascii_lowercase();
    followup(body)
        || [
            "算了",
            "这台",
            "两台",
            "那台",
            "不用",
            "就用",
            "同意",
            "可以",
            "先别",
            "不必",
            "对的",
            "yes",
            "no,",
            "no.",
            "both",
            "the first",
            "the second",
            "that one",
            "go ahead",
        ]
        .iter()
        .any(|s| lower.contains(s))
}

// A generic verb in a secondary hit ("run", "use", ...) isn't enough
// to bring an unrelated answer into the evidence packet.
pub(super) fn topical(focus: &Focus, matched: u64) -> bool {
    let query = &focus.query;
    query.terms.len() == 1
        || query.quoted()
        || query.terms.iter().enumerate().any(|(i, t)| {
            matched & (1 << i) != 0
                && (!han::starts(t) || t.chars().count() > 1)
                && !matches!(
                    t.as_str(),
                    "run"
                        | "use"
                        | "get"
                        | "now"
                        | "request"
                        | "need"
                        | "make"
                        | "work"
                        | "最后"
                        | "现在"
                        | "之前"
                        | "后来"
                        | "怎么"
                        | "如何"
                )
        })
}

// An elliptical correction often sits between two mentions of the same subject.
fn shared_subject(a: &str, b: &str) -> bool {
    let salient = |s: &&str| {
        s.len() >= 4
            && !matches!(
                *s,
                "that"
                    | "will"
                    | "them"
                    | "have"
                    | "this"
                    | "they"
                    | "with"
                    | "your"
                    | "from"
                    | "then"
                    | "only"
                    | "also"
                    | "both"
            )
    };
    let left = a.to_ascii_lowercase();
    let right = b.to_ascii_lowercase();
    let terms = left
        .split(|c: char| !c.is_alphanumeric())
        .filter(salient)
        .collect::<HashSet<_>>();
    right
        .split(|c: char| !c.is_alphanumeric())
        .any(|word| terms.contains(word))
}

fn scope_changes(body: &str, hit: &Range<usize>, focus: &Focus, limit: usize) -> Vec<Range<usize>> {
    if hit.start == 0 && hit.end == body.len() {
        return Vec::new();
    }
    let mut changes = Vec::new();
    let mut start = 0;
    for sentence in body.split_inclusive(['\n', '。', '！', '？']) {
        let from = start;
        start += sentence.len();
        if sentence.len() > limit
            || (from < hit.end && hit.start < start)
            || !CHANGE.is_match(sentence)
            || new_subject(sentence)
            || focus.conflicting_ticket(sentence)
        {
            continue;
        }
        let first = from + sentence.len() - sentence.trim_start().len();
        changes.push(first..first + sentence.trim().len());
    }
    changes
}

impl Packet<'_> {
    // Do not jump over another turn, a notice, a summary or filtered dialogue.
    fn neighbor(&self, from: i64, step: i64, role: &str) -> Option<(i64, &Unit)> {
        let sel = self.sessions.as_ref()?;
        for i in 1..=TOOL_GAP + 1 {
            let id = from + step * i;
            if id >> 32 != from >> 32 {
                return None;
            }
            let u = self.units.get(&id)?;
            if u.role == "tool" {
                continue;
            }
            return (u.role == role
                && u.origin.is_empty()
                && sel.accepts(u.speaker(), u.ts_ms)
                && !self.focus.conflicting_ticket(&u.body))
            .then_some((id, u));
        }
        None
    }

    // An intervening tool run or progress updates can separate the task
    // from a later confirmation. Inspect a bounded slice of *this* source.
    // The question and answer themselves must be consecutive visible entries.
    fn later_pair(
        &self,
        p: &Passage,
        seen: &HashSet<i64>,
        mut review: Option<&mut Vec<[Value; 2]>>,
    ) -> Result<Vec<(i64, Value)>> {
        let Some(sel) = self.sessions.as_ref() else {
            return Ok(vec![]);
        };
        if !matches!(sel.speaker.as_deref(), Some("dialogue" | "all")) {
            return Ok(vec![]);
        }
        let source = &self.reader.sources[&((p.uid >> 32) as u32)];
        let end = source.uid(source.total - 1).min(p.uid + 384);
        if end - p.uid < 3 {
            return Ok(vec![]);
        }
        let mut stmt = self.db.prepare_cached(
            "SELECT * FROM units WHERE uid BETWEEN ? AND ? AND ts_ms>=? AND ts_ms<?
             AND role IN ('user','assistant') AND origin='' AND NOT clipped
             AND (strlen(body)<=384 OR (role='assistant' AND strlen(body)<=4096 AND starts_with(ltrim(body), '{')))
             ORDER BY uid DESC LIMIT 96",
        )?;
        let rows = stmt.query_map(
            duckdb::params![p.uid + 2, end, sel.since, sel.until],
            crate::store::unit_row,
        )?;
        let mut answer = None;
        let mut local = Vec::new();
        for row in rows {
            let (id, unit) = row?;
            if seen.contains(&id)
                || new_subject(&unit.body)
                || self.focus.conflicting_ticket(&unit.body)
            {
                answer = None;
                continue;
            }
            if unit.role == "user" {
                answer = short_response(&unit.body).then_some((id, unit));
                continue;
            }
            let Some((next, reply)) = answer.take() else {
                continue;
            };
            if next != id + 1 {
                continue;
            }
            let Some(range) = question_range(&unit.body) else {
                continue;
            };
            let text = unit.body[range.clone()].to_ascii_lowercase();
            let mut han_pairs = 0;
            let linked = self.focus.query.labels.iter().enumerate().any(|(i, t)| {
                if p.matched & (1 << i) == 0 || !text.contains(&t.to_ascii_lowercase()) {
                    return false;
                }
                if han::starts(t) {
                    han_pairs += usize::from(t.chars().count() >= 2);
                    return han_pairs >= 2;
                }
                t.len() >= 4 && topical(&self.focus, 1 << i)
            });
            if (linked && local.is_empty()) || review.as_ref().is_some_and(|pairs| pairs.len() < 8)
            {
                let mut q = session_quote(id, &unit, range);
                q["relation"] = "later_question".into();
                let mut a = session_quote(next, &reply, 0..reply.body.len());
                a["relation"] = "possible_answer".into();
                a["reply_to"] = (id as u32).into();
                if let Some(pairs) = review.as_deref_mut() {
                    // Newest first. A bounded candidate list never crosses a source.
                    if pairs.len() < 8 {
                        pairs.push([q.clone(), a.clone()]);
                    }
                }
                if linked && local.is_empty() {
                    local = vec![(id, q), (next, a)];
                }
                if !local.is_empty() && review.as_ref().is_none_or(|pairs| pairs.len() == 8) {
                    break;
                }
            }
        }
        Ok(local)
    }

    pub(super) fn evidence(
        &self,
        p: &Passage,
        seen: &HashSet<i64>,
        look_ahead: bool,
        review: Option<&mut Vec<[Value; 2]>>,
    ) -> Result<Vec<(i64, Value)>> {
        let u = &self.units[&p.uid];
        if !u.origin.is_empty()
            || !matches!(u.role.as_str(), "user" | "assistant")
            || !topical(&self.focus, p.matched)
            || self.focus.conflicting_ticket(&u.body)
        {
            return Ok(Vec::new());
        }
        let max = self.quote_bytes.min(384);
        let mut out = Vec::new();
        let mut push = |uid: i64, unit: &Unit, range: Range<usize>, relation: &str| {
            if uid != p.uid && seen.contains(&uid) {
                return;
            }
            let mut q = session_quote(uid, unit, range);
            q["relation"] = relation.into();
            out.push((uid, q));
        };
        let nearby = |unit: &Unit| {
            self.focus
                .locate(&unit.body, max)
                .map_or_else(|| 0..prefix(&unit.body, max).len(), |w| w.range)
        };
        let tail = |unit: &Unit| {
            unit.body
                .ceil_char_boundary(unit.body.len().saturating_sub(max))
                ..unit.body.len()
        };
        let question_tail = |body: &str, range: Range<usize>| {
            body.ceil_char_boundary(range.end.saturating_sub(max).max(range.start))..range.end
        };
        let mut reply = None;
        if u.role == "user" {
            if short_response(&u.body)
                && let Some((id, prev)) = self.neighbor(p.uid, -1, "assistant")
                && let Some(range) = question_range(&prev.body)
            {
                push(
                    id,
                    prev,
                    question_tail(&prev.body, range),
                    "preceding_question",
                );
            }
            if let Some((id, next)) = self.neighbor(p.uid, 1, "assistant")
                && !seen.contains(&id)
                && !new_subject(&next.body)
            {
                let ask = question_range(&next.body).filter(|_| !next.clipped);
                let asks = ask.is_some();
                push(
                    id,
                    next,
                    ask.map_or_else(|| nearby(next), |range| question_tail(&next.body, range)),
                    if asks { "question" } else { "reply" },
                );
                reply = Some((id, asks));
            }
        } else {
            if let Some((id, user)) = self.neighbor(p.uid, -1, "user")
                && !new_subject(&u.body)
            {
                if dependent(&user.body)
                    && let Some((before, prev)) = self.neighbor(id, -1, "assistant")
                    && (shared_subject(&prev.body[tail(prev)], &u.body[p.range.clone()])
                        || self.focus.locate(&prev.body, max).is_some())
                {
                    push(before, prev, tail(prev), "prior_context");
                }
                push(id, user, nearby(user), "preceding_user");
            }
            reply = Some((
                p.uid,
                question(&u.body[p.range.clone()]) && p.range.end == u.body.len() && !u.clipped,
            ));
        }
        if let Some((id, asks)) = reply
            && let Some((next, user)) = self.neighbor(id, 1, "user")
            && !new_subject(&user.body)
        {
            if followup(&user.body) {
                push(next, user, nearby(user), "possible_change");
            } else if asks && short_response(&user.body) {
                push(next, user, 0..user.body.len(), "possible_answer");
            }
        }
        for range in scope_changes(&u.body, &p.range, &self.focus, max)
            .into_iter()
            .rev()
            .take(2)
        {
            push(p.uid, u, range, "possible_change");
        }
        if look_ahead
            && u.role == "user"
            && !out.iter().any(|(_, q)| {
                q["relation"] == "possible_answer" || q["relation"] == "possible_change"
            })
        {
            out.extend(self.later_pair(p, seen, review)?);
        }
        Ok(out)
    }
}

// Only follow an intact, direct question and answer. A distant candidate
// could still be replaced or removed by the optional gateway after the read.
fn direct_answer(hit: &Value) -> Option<u32> {
    let context = hit["context"].as_array()?;
    let answer = if context
        .iter()
        .any(|q| q["relation"] == "preceding_question")
    {
        hit
    } else {
        context.iter().find(|q| {
            q["relation"] == "possible_answer" && q.get("reply_to").is_none()
                || (q["relation"] == "possible_change"
                    && q["at"] != hit["at"]
                    && (context.iter().any(|c| c["relation"] == "question")
                        || (hit["who"] == "assistant"
                            && question(hit["text"].as_str().unwrap_or_default()))))
        })?
    };
    (answer["who"] == "user"
        && answer["more"] != true
        && answer.get("cut").is_none()
        && answer["offset"] == 0)
        .then(|| answer["at"].as_u64().map(|n| n as u32))?
}

static REVISION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"(?i)^(?:更正|纠正|刚才说错|上条作废|上次作废|撤回刚才|改成|改为|改用|还是用|",
        r"(?:correction|actually|scratch that|cancel that|instead|i take that back)\b)"
    ))
    .unwrap()
});

impl super::View<'_> {
    pub(super) fn revisions(
        &self,
        packet: &Packet<'_>,
        result: &mut Value,
        bytes: usize,
    ) -> Result<()> {
        let Some(sel) = &packet.sessions else {
            return Ok(());
        };
        let hits = result["hits"].as_array().unwrap();
        // Restrict lookup to sources already loaded for this packet.
        let sources = packet
            .units
            .keys()
            .filter_map(|uid| {
                let slot = (*uid >> 32) as u32;
                let s = &self.sources[&slot];
                (sel.slots.contains(&slot) && !s.child).then_some((s.id.as_str(), s))
            })
            .collect::<HashMap<_, _>>();
        let mut anchors = Vec::new();
        let mut seen = HashSet::new();
        for (i, hit) in hits.iter().enumerate() {
            let Some(session) = hit["session"].as_str() else {
                continue;
            };
            if hit["subagent"] == true || hit.get("origin").is_some() {
                continue;
            }
            let Some(source) = sources.get(session) else {
                continue;
            };
            for row in std::iter::once(hit).chain(hit["context"].as_array().into_iter().flatten()) {
                if let Some(at) = row["at"].as_u64() {
                    seen.insert(source.uid(at as u32));
                }
            }
            if let Some(at) = direct_answer(hit)
                && anchors.len() < 3
            {
                let uid = source.uid(at);
                anchors.push((i, uid, source.uid(source.total - 1).min(uid + 24)));
            }
        }
        let mut ids = anchors
            .iter()
            .flat_map(|&(_, start, end)| start..=end)
            .collect::<Vec<_>>();
        ids.sort_unstable();
        ids.dedup();
        let units = self.bodies(&ids)?;
        for (index, start, end) in anchors {
            let Some(answer) = units.get(&start) else {
                continue;
            };
            if answer.clipped || !short_response(&answer.body) || !answer.origin.is_empty() {
                continue;
            }
            let mut previous = start;
            let mut last_time = answer.ts_ms;
            let mut revisions = Vec::new();
            let mut subjects = vec![
                result["hits"][index]["text"].as_str().unwrap(),
                answer.body.as_str(),
            ];
            for uid in start + 1..=end {
                let Some(row) = units.get(&uid) else { break };
                if row.ts_ms < last_time || row.ts_ms >= sel.until {
                    break;
                }
                last_time = row.ts_ms;
                if row.role == "tool" {
                    continue;
                }
                if !sel.accepts(row.speaker(), row.ts_ms)
                    || !row.origin.is_empty()
                    || row.clipped
                    || row.body.len() > 4096
                    || new_subject(&row.body)
                    || packet.focus.conflicting_ticket(&row.body)
                    || question_range(&row.body).is_some()
                    || row.body.contains(['?', '？'])
                {
                    break;
                }
                subjects.push(row.body.as_str());
                if packet.focus.spans_tickets(subjects.iter().copied()) {
                    break;
                }
                if row.role == "assistant" {
                    continue;
                }
                if row.role != "user"
                    || !short_response(&row.body)
                    || !REVISION.is_match(&han::fold(row.body.trim_start()))
                    || !seen.insert(uid)
                {
                    break;
                }
                let mut item = session_quote(uid, row, 0..row.body.len());
                item["relation"] = "possible_revision".into();
                item["revises_at"] = (previous as u32).into();
                revisions.push(item);
                previous = uid;
                if revisions.len() == 3 {
                    break;
                }
            }
            if revisions.is_empty() {
                continue;
            }
            let mut candidate = result.clone();
            candidate["hits"][index]["revisions"] = revisions.into();
            while serde_json::to_vec(&candidate)?.len() > bytes {
                let items = candidate["hits"][index]["revisions"]
                    .as_array_mut()
                    .unwrap();
                items.pop();
                if items.is_empty() {
                    candidate["hits"][index]
                        .as_object_mut()
                        .unwrap()
                        .remove("revisions");
                }
                candidate["trace_limited"] = true.into();
                if !candidate["hits"][index]["revisions"].is_array() {
                    break;
                }
            }
            if serde_json::to_vec(&candidate)?.len() <= bytes {
                *result = candidate;
            }
        }
        Ok(())
    }
}
