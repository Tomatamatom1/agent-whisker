use super::{Query, han, normalize, split_identifier, stem, words};
use regex::Regex;
use std::{collections::HashMap, ops::Range, sync::LazyLock};

static TICKET: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?-u:\b)([A-Za-z]{2,})[-_]?([0-9]+)(?-u:\b)").unwrap());
static SIZE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\d+(?:\.\d+)?[ \t]*(?:[kmgt]?i?b(?:ytes?)?(?-u:\b)|字节|位元組)").unwrap()
});
static DURATION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\d+(?:\.\d+)?[ \t]*(?:ms|秒|分钟|分鐘|小时|小時|天)").unwrap()
});

/// Match the words in the returned quote, independently of title and heading boosts.
pub(crate) struct Focus {
    pub query: Query,
    index: HashMap<String, usize>,
    forms: Vec<String>,
    pub weights: Vec<f64>,
    tickets: Vec<(String, String)>,
    quantity: Option<&'static Regex>,
}

pub(crate) struct Window {
    pub range: Range<usize>,
    pub matched: u64,
    pub weight: f64,
    pub span: usize,
}

fn key(raw: &str) -> String {
    normalize(&raw.replace('_', ""))
}

impl Focus {
    pub fn around(
        &self,
        body: &str,
        anchor: Range<usize>,
        budget: usize,
    ) -> Option<(usize, Window)> {
        let start = body.ceil_char_boundary(anchor.start.saturating_sub(budget / 2));
        let end = body.floor_char_boundary((anchor.end + budget / 2).min(body.len()));
        let nearest = self
            .query
            .labels
            .iter()
            .flat_map(|label| {
                body[start..end]
                    .match_indices(label)
                    .map(|(i, s)| start + i..start + i + s.len())
            })
            .map(|m| anchor.start.min(m.start)..anchor.end.max(m.end))
            .min_by_key(Range::len)?;
        if nearest.len() > budget {
            return None;
        }
        let distance = nearest.len() - anchor.len();
        let range = expand(body, nearest, budget, true);
        let mut window = self.locate(&body[range.clone()], budget)?;
        window.range = range;
        Some((distance, window))
    }

    pub fn parse(raw: &str) -> anyhow::Result<Self> {
        Ok(Self::new(raw, Query::parse(raw)?))
    }

    pub fn new(raw: &str, mut query: Query) -> Self {
        let index = query
            .terms
            .iter()
            .cloned()
            .enumerate()
            .map(|(i, s)| (s, i))
            .collect::<HashMap<_, _>>();
        for (i, word) in query.labels.iter().enumerate() {
            if word.contains(['_', '+', '#']) || word.bytes().any(|c| c.is_ascii_digit()) {
                query.anchors |= 1 << i;
            }
        }
        let tickets = TICKET
            .captures_iter(raw)
            .map(|m| (m[1].to_owned(), m[2].to_owned()))
            .collect();
        Self {
            quantity: if raw.contains("字节") || raw.contains("位元組") {
                Some(&SIZE)
            } else if [
                "多久",
                "几秒",
                "幾秒",
                "几分钟",
                "幾分鐘",
                "多长时间",
                "多長時間",
            ]
            .iter()
            .any(|q| raw.contains(q))
            {
                Some(&DURATION)
            } else {
                None
            },
            tickets,
            weights: vec![1.0; query.terms.len()],
            forms: query.labels.iter().map(|s| key(s)).collect(),
            query,
            index,
        }
    }

    // Ignore context that explicitly names a different issue in the same series.
    pub fn different_id(&self, body: &str) -> bool {
        self.tickets.iter().any(|(prefix, digits)| {
            let mut other = false;
            for m in TICKET.captures_iter(body) {
                if m[1].eq_ignore_ascii_case(prefix) {
                    if &m[2] == digits {
                        return false;
                    }
                    other = true;
                }
            }
            other
        })
    }

    /// Extra dialogue must not attribute a different ticket's decision to this query.
    pub fn conflicting_ticket(&self, text: &str) -> bool {
        !self.tickets.is_empty()
            && TICKET.captures_iter(text).any(|m| {
                !self
                    .tickets
                    .iter()
                    .any(|(prefix, digits)| m[1].eq_ignore_ascii_case(prefix) && &m[2] == digits)
            })
    }

    /// A broad topic can span unrelated tickets in one conversation. A
    /// specific query already requires its own ticket at every match.
    pub fn spans_tickets<'a>(&self, texts: impl Iterator<Item = &'a str>) -> bool {
        if !self.tickets.is_empty() {
            return self.tickets.len() > 1;
        }
        let mut tickets = texts.flat_map(|s| TICKET.captures_iter(s));
        let Some(first) = tickets.next() else {
            return false;
        };
        tickets.any(|other| !first[1].eq_ignore_ascii_case(&other[1]) || first[2] != other[2])
    }

    pub fn locate(&self, body: &str, budget: usize) -> Option<Window> {
        // For each possible right edge the last occurrence of each term gives the
        // shortest span containing every term still in range.
        let mut last = [None; 64];
        let mut exact = [None; 64];
        let mut phrases = vec![None; self.query.phrases.len()];
        let mut literals = self
            .query
            .literals
            .iter()
            .map(|q| (body.match_indices(q).peekable(), None))
            .collect::<Vec<_>>();
        let mut history = std::collections::VecDeque::new();
        let longest = self.query.phrases.iter().map(Vec::len).max().unwrap_or(0);
        let mut best: Option<Window> = None;
        let mut best_score = 0.;
        let amounts = if let Some(re) = self.quantity {
            re.find_iter(body).map(|m| m.start()).collect::<Vec<_>>()
        } else {
            vec![]
        };
        'words: for word in words(body) {
            let chinese = han::starts(word);
            let token = if chinese {
                if longest == 0 && !self.query.han {
                    continue;
                }
                let token = han::fold(word);
                if longest == 0 && !self.index.contains_key(token.as_ref()) {
                    continue;
                }
                token.into_owned()
            } else {
                key(word)
            };
            let start = word.as_ptr() as usize - body.as_ptr() as usize;
            let end = start + word.len();
            let mut found = false;
            let mut record = |part: &str| {
                if let Some(i) = self.index.get(stem(part).as_ref()) {
                    last[*i] = Some(start);
                    if (if chinese { word } else { part }) == self.forms[*i] {
                        exact[*i] = Some(start);
                    }
                    found = true;
                }
            };
            record(&token);
            split_identifier(word, |part| record(&normalize(part)));
            if longest > 0 {
                if history.len() == longest {
                    history.pop_front();
                }
                history.push_back((start, token));
                for (i, phrase) in self.query.phrases.iter().enumerate() {
                    if let Some(pos) = history.len().checked_sub(phrase.len())
                        && history.iter().skip(pos).map(|(_, t)| t).eq(phrase)
                    {
                        phrases[i] = Some(history[pos].0);
                    }
                }
            }
            if !found {
                continue;
            }
            let mut end = end;
            let mut lo = start;
            for (positions, last) in &mut literals {
                while let Some(&(at, text)) = positions.peek()
                    && at <= start
                {
                    *last = Some((at, at + text.len()));
                    positions.next();
                }
                let Some((a, b)) = *last else { continue 'words };
                lo = lo.min(a);
                end = end.max(b);
            }
            let min = end.saturating_sub(budget);
            if lo < min {
                continue;
            }
            if phrases.iter().any(|pos| pos.is_none_or(|p| p < min)) {
                continue;
            }
            lo = lo.min(phrases.iter().flatten().copied().min().unwrap_or(lo));
            let mut matched = 0u64;
            let mut weight = 0.0;
            for (i, &pos) in last[..self.query.terms.len()].iter().enumerate() {
                if let Some(p) = pos
                    && p >= min
                {
                    matched |= 1 << i;
                    // A shared stem still counts for coverage. Prefer the
                    // requested spelling when choosing evidence to quote.
                    if let Some(surface) = exact[i].filter(|&at| at >= min) {
                        weight += self.weights[i];
                        lo = lo.min(surface);
                    } else {
                        weight += self.weights[i]
                            * if han::starts(&self.forms[i]) {
                                0.97
                            } else {
                                0.65
                            };
                        lo = lo.min(p);
                    }
                }
            }
            if matched == 0 || matched & self.query.anchors != self.query.anchors {
                continue;
            }
            let span = end - lo;
            let bonus = if amounts
                .get(amounts.partition_point(|&x| x < lo.saturating_sub(48)))
                .is_some_and(|&x| x <= end.saturating_add(80))
            {
                1.25
            } else {
                0.
            };
            let score = weight + bonus;
            if best
                .as_ref()
                .is_none_or(|old| (score, old.span) > (best_score, span))
            {
                best_score = score;
                best = Some(Window {
                    range: lo..end,
                    matched,
                    weight,
                    span,
                });
            }
        }
        let mut best = best?;
        best.range = expand(body, best.range, budget, self.query.han);
        best.weight = best_score;
        let text = &body[best.range.clone()];
        self.tickets
            .iter()
            .all(|(prefix, digits)| {
                TICKET
                    .captures_iter(text)
                    .any(|m| m[1].eq_ignore_ascii_case(prefix) && &m[2] == digits)
            })
            .then_some(best)
    }
}

fn expand(body: &str, span: Range<usize>, budget: usize, chinese: bool) -> Range<usize> {
    let left = span.start.saturating_sub((budget - span.len()) / 3);
    let mut start = body.ceil_char_boundary(left.min(body.len().saturating_sub(budget)));
    let before = &body[start..span.start];
    if let Some(i) = before.rfind("\n\n") {
        start += i + 2;
    } else if start > 0 {
        if chinese && let Some(i) = before.rfind(['。', '！', '？', '\n']) {
            start += i + before[i..].chars().next().unwrap().len_utf8();
        } else if let Some(i) = before.rfind(". ").or_else(|| before.find('\n')) {
            start += i + 1;
        } else if let Some(i) = before.find(char::is_whitespace) {
            start += i;
        }
    }
    let mut end = body.floor_char_boundary((start + budget).min(body.len()));
    let after = &body[span.end..end];
    if let Some(i) = after.find("\n\n")
        && !body[start..span.end + i].trim_start().starts_with('#')
        && !body[start..span.end + i].trim_end().ends_with(':')
        && span.end + i - start >= if chinese { budget / 2 } else { 48 }
    {
        end = span.end + i;
    } else if end < body.len() {
        if chinese
            && let Some(i) = after
                .rfind(['。', '！', '？', '\n'])
                .filter(|i| *i >= after.len() / 3)
        {
            end = span.end + i + after[i..].chars().next().unwrap().len_utf8();
        } else if let Some(i) = after
            .rfind(". ")
            .or_else(|| after.rfind('\n'))
            .filter(|i| *i >= after.len() / 3)
        {
            end = span.end + i + 1;
        } else if let Some(i) = after.rfind(char::is_whitespace) {
            end = span.end + i;
        }
    }
    let text = &body[start..end];
    start += text.len() - text.trim_start().len();
    start..start + text.trim().len()
}
