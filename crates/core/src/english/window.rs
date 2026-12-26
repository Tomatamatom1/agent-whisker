use super::{Query, normalize, split_identifier, stem, words};
use regex::Regex;
use std::{collections::HashMap, ops::Range, sync::LazyLock};

static TICKET: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\b([A-Za-z]{2,})[-_]?([0-9]+)\b").unwrap());

/// Match the words in the returned quote, independently of title and heading boosts.
pub(crate) struct Focus {
    pub query: Query,
    index: HashMap<String, usize>,
    forms: Vec<String>,
    pub weights: Vec<f64>,
    tickets: Vec<(String, String)>,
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
    pub fn parse(raw: &str) -> anyhow::Result<Self> {
        let mut query = Query::parse(raw)?;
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
        Ok(Self {
            tickets,
            weights: vec![1.0; query.terms.len()],
            forms: query.labels.iter().map(|s| key(s)).collect(),
            query,
            index,
        })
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

    pub fn locate(&self, body: &str, budget: usize) -> Option<Window> {
        // For each possible right edge the last occurrence of each term gives the
        // shortest span containing every term still in range.
        let mut last = [None; 64];
        let mut exact = [None; 64];
        let mut phrases = vec![None; self.query.phrases.len()];
        let mut history = std::collections::VecDeque::new();
        let longest = self.query.phrases.iter().map(Vec::len).max().unwrap_or(0);
        let mut best: Option<Window> = None;
        for word in words(body) {
            let start = word.as_ptr() as usize - body.as_ptr() as usize;
            let end = start + word.len();
            let token = key(word);
            let mut found = false;
            let mut record = |part: &str| {
                if let Some(i) = self.index.get(stem(part).as_ref()) {
                    last[*i] = Some(start);
                    if part == self.forms[*i] {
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
            let min = end.saturating_sub(budget);
            if phrases.iter().any(|pos| pos.is_none_or(|p| p < min)) {
                continue;
            }
            let mut lo = phrases.iter().flatten().copied().min().unwrap_or(start);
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
                        weight += self.weights[i] * 0.65;
                        lo = lo.min(p);
                    }
                }
            }
            if matched == 0 || matched & self.query.anchors != self.query.anchors {
                continue;
            }
            let span = end - lo;
            if best
                .as_ref()
                .is_none_or(|old| (weight, old.span) > (old.weight, span))
            {
                best = Some(Window {
                    range: lo..end,
                    matched,
                    weight,
                    span,
                });
            }
        }
        let mut best = best?;
        best.range = expand(body, best.range, budget);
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

fn expand(body: &str, span: Range<usize>, budget: usize) -> Range<usize> {
    let left = span.start.saturating_sub((budget - span.len()) / 3);
    let mut start = body.ceil_char_boundary(left.min(body.len().saturating_sub(budget)));
    let before = &body[start..span.start];
    if let Some(i) = before.rfind("\n\n") {
        start += i + 2;
    } else if start > 0 {
        if let Some(i) = before.rfind(". ").or_else(|| before.find('\n')) {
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
        && span.end + i - start >= 48
    {
        end = span.end + i;
    } else if end < body.len() {
        if let Some(i) = after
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
