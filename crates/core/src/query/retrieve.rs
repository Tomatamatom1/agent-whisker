mod evidence;
mod packing;
mod timeline;
mod windows;
use super::{
    Args, Context, Notices, Reader, Selection, Tool, View, entry,
    rank::{Candidate, Frequencies, RRF_K},
};
use crate::{
    Source, Unit, iso,
    lexical::{Focus, han},
    prefix,
};
use anyhow::{Context as _, Result, ensure};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    ops::Range,
    slice,
};

struct Passage {
    uid: i64,
    range: Range<usize>,
    matched: u64,
    weight: f64,
    example: bool,
    quality: f64,
    related: Option<String>,
}

fn session_quote(uid: i64, unit: &Unit, range: Range<usize>) -> Value {
    let mut row = entry(uid, unit);
    row["offset"] = range.start.into();
    row["text"] = unit.body[range.clone()].into();
    if range.end != unit.body.len() {
        row["more"] = true.into();
    }
    row
}

fn followup(text: &str) -> bool {
    let start = prefix(text.trim_start(), 96).to_ascii_lowercase();
    let start = if start.contains(han::is_han) {
        han::fold(&start).into_owned()
    } else {
        start
    };
    [
        "no,",
        "no.",
        "actually",
        "correction",
        "instead",
        "that's wrong",
        "use ",
        "don't ",
        "do not ",
        "update:",
        "we superseded",
        "that was",
        "wait,",
        "scratch that",
        "不对",
        "不是",
        "更正",
        "纠正",
        "改成",
        "改为",
        "别用",
        "不要",
        "先等等",
        "等等",
        "还是用",
        "刚才说错",
        "以这个为准",
        "改用",
    ]
    .iter()
    .any(|p| start.starts_with(p))
}

const TOOL_GAP: i64 = 8;

fn exchange(
    uid: i64,
    units: &HashMap<i64, Unit>,
    selection: &Selection,
    focus: &Focus,
) -> Vec<i64> {
    let current = &units[&uid];
    if !current.origin.is_empty() || !matches!(current.role.as_str(), "user" | "assistant") {
        return Vec::new();
    }
    let adjacent = |from: i64, step: i64, role: &str| {
        for i in 1..=TOOL_GAP + 1 {
            let id = from + step * i;
            if id >> 32 != uid >> 32 {
                return None;
            }
            let u = units.get(&id)?;
            if u.role == "tool" {
                continue;
            }
            return (u.role == role
                && u.origin.is_empty()
                && selection.accepts(u.speaker(), u.ts_ms)
                && !focus.different_id(&u.body))
            .then_some(id);
        }
        None
    };
    let mut nearby = Vec::new();
    let reply = if current.role == "user" {
        let Some(id) = adjacent(uid, 1, "assistant") else {
            return nearby;
        };
        nearby.push(id);
        id
    } else {
        nearby.extend(adjacent(uid, -1, "user"));
        uid
    };
    if let Some(next) = adjacent(reply, 1, "user")
        && followup(&units[&next].body)
    {
        nearby.push(next);
    }
    nearby
}

fn quote(s: &Source, p: &Passage, u: &Unit) -> Value {
    if s.session() {
        let mut hit = session_quote(p.uid, u, p.range.clone());
        hit["session"] = s.id.clone().into();
        if s.child {
            hit["subagent"] = true.into();
            if !s.parent.is_empty() {
                hit["parent"] = s.parent.clone().into();
            }
        }
        return hit;
    }
    let mut hit = json!({"doc":s.id,"chunk":p.uid as u32,
        "start":u.byte_start+p.range.start as u64, "end":u.byte_start+p.range.end as u64,
        "text":u.body[p.range.clone()]});
    if let Some(term) = &p.related {
        hit["related_by"] = term.clone().into();
    }
    if s.pdf() {
        hit["page"] = (u.section + 1).into();
    }
    hit
}

fn fingerprint(text: &str) -> String {
    text.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_ascii_lowercase()
}

impl View<'_> {
    pub(super) fn retrieve(&mut self, ctx: &Context, mut args: Args) -> Result<Value> {
        let Some(alternate) = args.rephrase.take() else {
            return self.retrieve_one(ctx, args, None);
        };
        ensure!(
            args.corpus.as_deref() != Some("library"),
            "rephrase applies only to sessions"
        );
        let original = Focus::parse(args.query.as_deref().context("missing query")?)?;
        ensure!(
            !original.query.quoted() && original.query.mandatory().is_empty(),
            "rephrase cannot relax a quoted phrase or a required identifier"
        );
        Focus::parse(&alternate)?;
        let mut packet = self.retrieve_one(ctx, args.clone(), None)?;
        let limit = args.limit.unwrap_or(6);
        let budget = args.max_bytes.unwrap_or(4096);
        if packet["hits"].as_array().unwrap().len() == limit || packet["budget_limited"] == true {
            return Ok(packet);
        }
        ensure!(!(self.cancelled)(), "request cancelled");
        args.corpus = Some("sessions".into());
        args.query = Some(alternate);
        let extra = self.retrieve_one(ctx, args, None)?;
        append_rephrased(&mut packet, extra, limit, budget)?;
        Ok(packet)
    }

    pub(super) fn retrieve_one(
        &mut self,
        ctx: &Context,
        mut args: Args,
        review: Option<&mut Vec<[Value; 2]>>,
    ) -> Result<Value> {
        let raw = args.query.as_deref().context("missing query")?;
        let mut focus = Focus::parse(raw)?;
        let limited = args.harness.is_some()
            || args.session.is_some()
            || args.cwd.is_some()
            || args.role.is_some()
            || args.subagents.is_some()
            || args.include_notices
            || args.since.is_some()
            || args.until.is_some();
        let corpus = args
            .corpus
            .as_deref()
            .unwrap_or(if limited { "sessions" } else { "all" });
        ensure!(
            !limited || corpus == "sessions",
            "session filters require corpus=sessions"
        );
        ensure!(
            !args.include_notices
                || matches!(args.role.as_deref(), None | Some("dialogue" | "all")),
            "include_notices requires dialogue or all"
        );
        ensure!(
            corpus != "library" || args.except_session.is_none(),
            "except_session requires sessions"
        );
        if args.project {
            args.scope = Some("project".into());
        }
        if args.session.is_some() && args.subagents.is_none() {
            args.subagents = Some(false);
        }
        let limit = args.limit.unwrap_or(6);
        let bytes = args.max_bytes.unwrap_or(4096);
        let policy = args.packing.as_deref().unwrap_or("ranked");
        let can_pack = policy != "ranked"
            && args.evidence
            && limit > 1
            && matches!(args.role.as_deref(), None | Some("dialogue"))
            && !args.include_notices;
        let use_timeline = can_pack && args.windows && !args.subagents.unwrap_or(false);
        let quote_bytes = (bytes / 3).min(672).max(raw.len().min(bytes - 448));
        let depth = (limit * 4).max(16);
        let why = raw.split_whitespace().any(|word| {
            matches!(
                word.to_ascii_lowercase().as_str(),
                "why" | "rationale" | "reason"
            )
        }) || ["为什么", "为何", "原因", "理由", "為什麼", "為何"]
            .iter()
            .any(|s| raw.contains(s));
        let mut pool = Vec::new();
        let mut scanned = windows::Scanned::default();
        let mut frequencies = Frequencies::default();
        let mut sessions = None;
        let mut result =
            json!({"schema":1,"generation":self.generation,"coverage":"none","hits":[]});
        if corpus != "sessions" {
            let sel = self.select(ctx, Tool::LibrarySearch, &args)?;
            result["searched"]["documents"] = sel.slots.len().into();
            let cap = if focus.query.han { 12 } else { 6 };
            let (hits, freq) = self.candidates(slice::from_ref(&focus.query), &sel, depth, cap)?;
            frequencies.merge(freq);
            pool.extend(hits);
        }
        if corpus != "library" {
            let mut sel = self.select(ctx, Tool::SessionSearch, &args)?;
            let dialogue = sel.speaker.as_deref() == Some("dialogue");
            if dialogue && !sel.slots.is_empty() {
                sel.notices = Notices::Exclude;
                sel.summaries = Some(self.reader.cache.summaries(self.db)?);
            }
            result["searched"]["sessions"] = sel.slots.len().into();
            result["searched"]["subagents"] = args.subagents.unwrap_or(false).into();
            result["searched"]["notices"] =
                (args.include_notices || sel.speaker.as_deref() == Some("all")).into();
            let cap = if why { 12 } else { 6 };
            let probes = if args.windows
                && (focus.query.terms.len() >= 2
                    || (use_timeline
                        && (args.session.is_some() || !focus.query.mandatory().is_empty())))
            {
                windows::PROBES
            } else {
                0
            };
            let reserve = if use_timeline && pool.is_empty() {
                windows::RESERVE
            } else {
                0
            };
            let (hits, freq, candidates) = self.candidate_pools(
                slice::from_ref(&focus.query),
                &sel,
                depth,
                cap,
                (probes, reserve),
            )?;
            frequencies.merge(freq);
            pool.extend(hits);
            if !candidates.head.is_empty() {
                focus.weights = frequencies.weights(&focus.query);
                scanned =
                    self.supplement(&focus, candidates, &mut pool, quote_bytes, depth, cap)?;
                if scanned.limited {
                    result["window_limited"] = true.into();
                }
            }
            if dialogue && args.include_notices {
                // Repeated background reports must not displace the original
                // dialogue before we can compare the actual quotations.
                sel.notices = Notices::Only;
                let (reports, _) =
                    self.candidates(slice::from_ref(&focus.query), &sel, limit.max(8), 2)?;
                pool.extend(reports);
                sel.notices = Notices::Include;
            }
            result["synced"] = json!((self.synced > 0).then(|| iso(self.synced)));
            sessions = Some(sel);
        }
        focus.weights = frequencies.weights(&focus.query);
        let use_timeline = use_timeline
            && pool
                .first()
                .is_some_and(|first| pool.iter().all(|c| c.uid >> 32 == first.uid >> 32));
        let mixed_tickets = use_timeline
            && focus.spans_tickets(scanned.locations.iter().filter_map(|(uid, w)| {
                w.as_ref()
                    .filter(|w| focus.query.complete(w.matched))
                    .map(|w| &scanned.units[uid].body[w.range.clone()])
            }));
        let use_timeline = use_timeline && !mixed_tickets;
        let timeline = if use_timeline && !scanned.remaining.is_empty() {
            scanned.extend_timeline(&mut pool, &focus, raw, limit)
        } else {
            timeline::Timeline::default()
        };
        let units = self.passage_units(&pool, args.evidence, scanned.units)?;
        let mut passages = rerank(
            pool,
            &units,
            &focus,
            raw,
            quote_bytes,
            args.windows,
            scanned.locations,
        )?;
        if args.evidence
            && passages
                .iter()
                .any(|p| !units[&p.uid].role.is_empty() && evidence::topical(&focus, p.matched))
        {
            passages
                .retain(|p| units[&p.uid].role.is_empty() || evidence::topical(&focus, p.matched));
        }
        // First score exactly the original candidates. New anchors may compete
        // for spare positions but never become the initial hit or decision review.
        let mut extras = Vec::new();
        if !timeline.extra.is_empty() {
            (passages, extras) = passages
                .into_iter()
                .partition(|p| !timeline.extra.contains(&p.uid));
        }
        if focus.query.han && limit >= 3 {
            related_rule(&mut passages, &units, &focus, quote_bytes);
        }
        // A decision often appears next to a user's constraint. Keep the
        // strongest quote first, then surface a related exchange if available.
        if why
            && limit > 1
            && let (Some(sel), Some(first)) = (&sessions, passages.first())
        {
            let target = 2.min(limit - 1);
            let paired = passages.iter().position(|p| {
                p.uid >> 32 == first.uid >> 32
                    && !p.example
                    && p.weight * 2. >= first.weight
                    && !exchange(p.uid, &units, sel, &focus).is_empty()
            });
            if let Some(i) = paired.filter(|i| *i > target) {
                passages[target..=i].rotate_right(1);
            }
        }
        let packet = Packet {
            reader: self,
            db: self.db,
            units,
            sessions,
            focus,
            quote_bytes,
            evidence: args.evidence,
        };
        let consider = can_pack
            && passages
                .first()
                .is_some_and(|p| !packet.units[&p.uid].role.is_empty())
            && !mixed_tickets
            && !packet.focus.spans_tickets(
                passages
                    .iter()
                    .map(|p| &packet.units[&p.uid].body[p.range.clone()]),
            );
        let initial = consider.then(|| result.clone());
        let mut lookahead = consider.then(HashMap::new);
        let mut ranked =
            packet.fill(result, &passages, limit, bytes, review, lookahead.as_mut())?;
        let compact = policy == "compact";
        let expanded = !extras.is_empty() || (use_timeline && passages.len() > limit);
        if let Some(initial) = initial
            && (ranked["budget_limited"] == true || compact || expanded)
            && ranked["coverage"] == "all_terms"
            && ranked["hits"][0]["context_limited"] != true
        {
            // Reuse the ranked passages, loaded bodies and original excerpt width.
            // Neither a second search nor a second model request is needed.
            let candidates = if ranked["budget_limited"] == true || expanded {
                // Leave the requested prefix intact. Even a why-query can
                // fill twelve ordinary positions before seeing a correction.
                let boundary = limit.min(passages.len());
                passages.splice(boundary..boundary, extras);
                packet.fill(
                    initial,
                    &passages,
                    if expanded { packing::MAX_GROUPS } else { limit },
                    usize::MAX,
                    None,
                    lookahead.as_mut(),
                )?
            } else {
                ranked.clone()
            };
            let capacity = packing::Capacity { bytes, hits: limit };
            if let Some(selected) =
                packing::select(candidates, &ranked, capacity, compact, &timeline.recurring)?
            {
                ranked = selected;
            }
        }
        if args.trace && ranked["coverage"] == "all_terms" {
            self.revisions(&packet, &mut ranked, bytes)?;
        }
        Ok(ranked)
    }

    fn passage_units(
        &self,
        pool: &[Candidate],
        evidence: bool,
        mut units: HashMap<i64, Unit>,
    ) -> Result<HashMap<i64, Unit>> {
        let mut ids = Vec::new();
        for c in pool {
            ids.push(c.uid);
            let source = &self.sources[&((c.uid >> 32) as u32)];
            if source.session() {
                if c.uid as u32 > 0 {
                    ids.push(c.uid - 1);
                }
                if evidence && c.uid as u32 > 1 {
                    ids.push(c.uid - 2);
                }
                for offset in 1..=2 {
                    if (c.uid as u32).saturating_add(offset) < source.total {
                        ids.push(c.uid + offset as i64);
                    }
                }
            }
        }
        ids.sort_unstable();
        ids.dedup();
        // Keep only the requested neighbours. Unrelated scanned rows must not
        // affect how far a caller can follow a conversation.
        units.retain(|id, _| ids.binary_search(id).is_ok());
        ids.retain(|id| !units.contains_key(id));
        units.extend(self.bodies(&ids)?);
        // Ordinary dialogue needs a single batch. Request a short extension only
        // where a tool separates the matching turn from its neighbour.
        let mut extra = HashSet::new();
        for c in pool {
            let source = &self.sources[&((c.uid >> 32) as u32)];
            if !source.session() || units.get(&c.uid).is_some_and(|u| u.role == "tool") {
                continue;
            }
            for step in [-1, 1] {
                let gap = |i: i64| units.get(&(c.uid + i)).is_some_and(|u| u.role == "tool");
                if !gap(step) && !(step == 1 && gap(2)) && !(evidence && step == -1 && gap(-2)) {
                    continue;
                }
                for i in 2..=TOOL_GAP + 2 {
                    let id = c.uid + step * i;
                    if id >> 32 == c.uid >> 32
                        && (id as u32) < source.total
                        && !units.contains_key(&id)
                    {
                        extra.insert(id);
                    }
                }
            }
        }
        if !extra.is_empty() {
            units.extend(self.bodies(&extra.into_iter().collect::<Vec<_>>())?);
        }
        Ok(units)
    }
}

// A past agent may have pasted a tool's request into its report. Keep such
// examples searchable without treating the copied question as its own answer.
fn query_example(quote: &str, raw: &str) -> bool {
    let Some((before, _)) = quote.split_once(raw.trim()) else {
        return false;
    };
    let before = before.trim_end_matches([' ', '\t', '\'', '"', '`']);
    let Some(label) = before.strip_suffix([':', '=']) else {
        return false;
    };
    label
        .trim_end_matches([' ', '\'', '"', '`'])
        .ends_with("query")
}

fn rerank(
    pool: Vec<Candidate>,
    units: &HashMap<i64, Unit>,
    focus: &Focus,
    raw: &str,
    quote_bytes: usize,
    use_windows: bool,
    mut locations: HashMap<i64, Option<crate::lexical::Window>>,
) -> Result<Vec<Passage>> {
    let mut passages = Vec::new();
    for c in pool {
        let u = units.get(&c.uid).context("missing indexed passage")?;
        let located = if use_windows && !u.role.is_empty() {
            locations
                .remove(&c.uid)
                .unwrap_or_else(|| windows::locate(focus, &u.body, quote_bytes))
        } else {
            focus.locate(&u.body, quote_bytes)
        };
        let Some(w) = located else {
            continue;
        };
        let quality = c.score * RRF_K + 0.18 / (1.0 + w.span as f64 / 80.0)
            - if u.body[w.range.clone()].trim_end().ends_with(['?', '？']) {
                0.12
            } else {
                0.0
            }
            - match u.speaker() {
                3 | 4 => 0.4,
                _ => 0.0,
            };
        let quote = &u.body[w.range.clone()];
        let inventory = !raw.contains("mcp__") && quote.match_indices("mcp__").nth(2).is_some();
        let weight = if matches!(u.origin.as_str(), "summary" | "task-notification")
            || (u.role == "assistant" && inventory)
        {
            w.weight * 0.35
        } else {
            w.weight
        };
        passages.push(Passage {
            uid: c.uid,
            related: None,
            example: u.role == "assistant"
                && focus.query.terms.len() >= 3
                && query_example(&u.body[w.range.clone()], raw),
            range: w.range,
            matched: w.matched,
            weight,
            quality,
        });
    }
    passages.sort_unstable_by(|a, b| {
        a.example
            .cmp(&b.example)
            .then_with(|| b.weight.total_cmp(&a.weight))
            .then_with(|| b.quality.total_cmp(&a.quality))
            .then_with(|| units[&b.uid].ts_ms.cmp(&units[&a.uid].ts_ms))
            .then_with(|| a.uid.cmp(&b.uid))
    });

    // Keep both corpora near the top for equally complete evidence.
    if let Some(first) = passages.first() {
        let is_session = |p: &Passage| !units[&p.uid].role.is_empty();
        if let Some(other) = passages.iter().position(|p| {
            !p.example && is_session(p) != is_session(first) && p.matched == first.matched
        }) {
            passages[1..=other].rotate_right(1);
        }
    }
    Ok(passages)
}

// A symptom and the rule explaining it can be several sections apart. Follow at
// most one exact phrase inside the same document, using only loaded candidates.
fn related_rule(
    passages: &mut [Passage],
    units: &HashMap<i64, Unit>,
    focus: &Focus,
    budget: usize,
) {
    let Some(first) = passages.first() else {
        return;
    };
    if !units[&first.uid].role.is_empty() || focus.query.quoted() {
        return;
    }
    for lead in passages
        .iter()
        .take(2)
        .filter(|p| p.uid >> 32 == first.uid >> 32)
    {
        let quote = &units[&lead.uid].body[lead.range.clone()];
        let mut clues = vec![];
        for term in &focus.query.labels {
            if han::starts(term) && term.chars().count() == 2 && !quote.contains(term) {
                let mut expanded = term.clone();
                expanded.insert(term.chars().next().unwrap().len_utf8(), '得');
                if quote.contains(&expanded) {
                    clues.push(expanded);
                }
            }
        }
        for code in prefix(quote, 160).split('`').skip(1).step_by(2) {
            if code.len() >= 6
                && code.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_')
                && code.as_bytes().windows(2).any(|s| {
                    s[0].is_ascii_lowercase() && (s[1].is_ascii_uppercase() || s[1] == b'_')
                })
                && !focus
                    .query
                    .labels
                    .iter()
                    .any(|s| s.eq_ignore_ascii_case(code))
            {
                clues.push(format!("`{code}`"));
                break;
            }
        }
        for clue in clues {
            let best = passages
                .iter()
                .enumerate()
                .skip(2)
                .filter(|(_, p)| p.uid >> 32 == lead.uid >> 32 && p.matched != first.matched)
                .filter_map(|(i, other)| {
                    let body = &units[&other.uid].body;
                    let at = body.find(&clue)?;
                    let (distance, w) = focus.around(body, at..at + clue.len(), budget)?;
                    (w.matched & lead.matched != 0).then_some((distance, i, w))
                })
                .min_by_key(|(gap, _, _)| *gap);
            if let Some((_, i, w)) = best {
                let target = &mut passages[i];
                target.range = w.range;
                target.matched = w.matched;
                target.related = Some(clue);
                passages[2..=i].rotate_right(1);
                return;
            }
        }
    }
}

struct Packet<'a> {
    reader: &'a Reader,
    db: &'a duckdb::Connection,
    units: HashMap<i64, Unit>,
    sessions: Option<Selection>,
    focus: Focus,
    quote_bytes: usize,
    evidence: bool,
}

type Lookahead = HashMap<i64, Vec<(i64, Value)>>;

impl Packet<'_> {
    fn context(&self, uid: i64, seen: &HashSet<i64>) -> Vec<(i64, Value)> {
        let mut context = Vec::new();
        if let Some(sel) = &self.sessions {
            for id in exchange(uid, &self.units, sel, &self.focus) {
                if seen.contains(&id) {
                    continue;
                }
                let other = &self.units[&id];
                let max = self.quote_bytes.min(384);
                let range = self
                    .focus
                    .locate(&other.body, max)
                    .map_or_else(|| 0..prefix(&other.body, max).len(), |w| w.range);
                context.push((id, session_quote(id, other, range)));
            }
        }
        context
    }

    fn fill(
        &self,
        mut result: Value,
        passages: &[Passage],
        limit: usize,
        bytes: usize,
        mut review: Option<&mut Vec<[Value; 2]>>,
        mut lookahead: Option<&mut Lookahead>,
    ) -> Result<Value> {
        let mut seen = HashSet::new();
        let mut quotes = HashSet::new();
        let best = passages.first().map_or(0, |p| p.matched.count_ones());
        let first = passages.first().map(|p| p.uid);
        let mut count = 0;
        let mut capped = false;
        for p in passages {
            if count == limit {
                break;
            }
            let s = &self.reader.sources[&((p.uid >> 32) as u32)];
            if let Some(clue) = &p.related
                && !result["hits"].as_array().unwrap().iter().any(|hit| {
                    hit["doc"] == s.id && hit["text"].as_str().is_some_and(|q| q.contains(clue))
                })
            {
                continue;
            }
            if p.related.is_none() && p.matched.count_ones() * 2 < best {
                let connected = self.focus.query.han
                    && !s.session()
                    && ((first
                        .is_some_and(|uid| uid >> 32 == p.uid >> 32 && uid.abs_diff(p.uid) == 1)
                        && p.matched.count_ones() >= 2)
                        || (p.uid as u32 > 0
                            && seen.contains(&(p.uid - 1))
                            && self.units[&(p.uid - 1)].section == self.units[&p.uid].section
                            && self.units[&p.uid].body.trim_start().starts_with("- ")));
                if !connected {
                    continue;
                }
            }
            if seen.contains(&p.uid) {
                continue;
            }
            let u = &self.units[&p.uid];
            let mut row = quote(s, p, u);
            let mut context = if s.session() && self.evidence {
                // Only a complete first match in ordinary main dialogue can
                // provide options. Never score an alternative or partial hit.
                let options =
                    if count == 0 && !s.child && !u.clipped && self.focus.query.complete(p.matched)
                    {
                        review.take()
                    } else {
                        None
                    };
                // Only the first two hits can issue a later-pair query. The
                // second pass requires an intact first hit, so these lookups
                // have the same preceding entries in both passes.
                if count < 2
                    && let Some(cache) = lookahead.as_deref_mut()
                {
                    match cache.entry(p.uid) {
                        std::collections::hash_map::Entry::Occupied(v) => v.get().clone(),
                        std::collections::hash_map::Entry::Vacant(v) => {
                            v.insert(self.evidence(p, &seen, true, options)?).clone()
                        }
                    }
                } else {
                    self.evidence(p, &seen, count < 2, options)?
                }
            } else if s.session() {
                self.context(p.uid, &seen)
            } else {
                Vec::new()
            };
            let mut key = fingerprint(&u.body[p.range.clone()]);
            for (_, turn) in &context {
                key.push('\n');
                key.push_str(&fingerprint(turn["text"].as_str().unwrap()));
            }
            if quotes.contains(&key) {
                continue;
            }
            if !context.is_empty() {
                row["context"] = Value::Array(context.iter().map(|(_, v)| v.clone()).collect());
            }
            let mut next = result.clone();
            if !s.session() {
                next["docs"][&s.id] = json!({"source":s.path,"version":s.version});
            }
            if count == 0 {
                let missing = self.focus.query.missing(p.matched);
                next["coverage"] = if missing.is_empty() {
                    "all_terms"
                } else {
                    "partial"
                }
                .into();
                if !missing.is_empty() {
                    next["missing"] = json!(missing);
                }
            }
            next["hits"].as_array_mut().unwrap().push(row);
            // Reserve the truncation flag even when the last quote fills the packet.
            next["budget_limited"] = true.into();
            if bytes != usize::MAX && serde_json::to_vec(&next)?.len() > bytes {
                capped = true;
                // Never detach a short answer from the question it qualifies.
                if self.evidence && !context.is_empty() {
                    let hit = &mut next["hits"][count];
                    hit.as_object_mut().unwrap().remove("context");
                    hit["context_limited"] = true.into();
                    hit["context_at"] = json!(
                        context
                            .iter()
                            .map(|(uid, _)| *uid as u32)
                            .collect::<Vec<_>>()
                    );
                    if serde_json::to_vec(&next)?.len() > bytes {
                        next["hits"][count]
                            .as_object_mut()
                            .unwrap()
                            .remove("context_at");
                    }
                    context.clear();
                }
                // Legacy policy drops the earlier question first.
                while !context.is_empty() && serde_json::to_vec(&next)?.len() > bytes {
                    context.remove(0);
                    let hit = &mut next["hits"][count];
                    if context.is_empty() {
                        hit.as_object_mut().unwrap().remove("context");
                    } else {
                        hit["context"].as_array_mut().unwrap().remove(0);
                    }
                }
                if serde_json::to_vec(&next)?.len() > bytes {
                    if count == 0 {
                        result["coverage"] = "budget".into();
                    }
                    break;
                }
            }
            result = next;
            count += 1;
            seen.insert(p.uid);
            quotes.insert(key);
            seen.extend(context.into_iter().map(|(id, _)| id));
        }
        if capped {
            result["budget_limited"] = true.into();
        } else {
            result.as_object_mut().unwrap().remove("budget_limited");
        }
        Ok(result)
    }
}

// A second wording can add evidence without displacing a single primary citation.
// Preserve the original grouping of a question and its possible answer.
fn append_rephrased(
    packet: &mut Value,
    mut extra: Value,
    limit: usize,
    budget: usize,
) -> Result<()> {
    let mut seen = HashSet::new();
    let ids = |hit: &Value| {
        let mut ids = Vec::new();
        if let Some(session) = hit["session"].as_str() {
            for q in std::iter::once(hit).chain(hit["context"].as_array().into_iter().flatten()) {
                ids.push((
                    session.to_owned(),
                    q["at"].as_u64().unwrap(),
                    q["offset"].as_u64().unwrap(),
                ));
            }
        }
        ids
    };
    for hit in packet["hits"].as_array().unwrap() {
        seen.extend(ids(hit));
    }
    let hits = extra["hits"].take();
    let mut limited = extra["budget_limited"] == true;
    for mut hit in hits.as_array().unwrap().iter().cloned() {
        if packet["hits"].as_array().unwrap().len() >= limit {
            break;
        }
        let current = ids(&hit);
        if current.iter().any(|k| seen.contains(k)) {
            continue;
        }
        let mut trial = packet.clone();
        if trial["hits"].as_array().unwrap().is_empty() {
            trial["coverage_query"] = "rephrase".into();
            trial["coverage"] = extra["coverage"].clone();
            if let Some(missing) = extra.get("missing") {
                trial["missing"] = missing.clone();
            }
        }
        if extra["window_limited"] == true {
            trial["window_limited"] = true.into();
        }
        hit["via"] = "rephrase".into();
        trial["hits"].as_array_mut().unwrap().push(hit);
        trial["budget_limited"] = true.into();
        if serde_json::to_vec(&trial)?.len() > budget {
            limited = true;
            if packet["hits"].as_array().unwrap().is_empty() {
                // Coverage belongs to the first alternative and must not migrate to a runner-up.
                packet["coverage"] = "budget".into();
                break;
            }
            continue;
        }
        seen.extend(current);
        *packet = trial;
    }
    if limited {
        packet["budget_limited"] = true.into();
    } else {
        packet.as_object_mut().unwrap().remove("budget_limited");
    }
    Ok(())
}
