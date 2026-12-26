use crate::prefix;
use anyhow::{Result, ensure};
use rust_stemmers::{Algorithm, Stemmer};
use std::{
    borrow::Cow,
    collections::{HashMap, HashSet},
    sync::LazyLock,
};
use unicode_normalization::{UnicodeNormalization, char::is_combining_mark};

mod window;
pub(crate) use window::Focus;

static ENGLISH: LazyLock<Stemmer> = LazyLock::new(|| Stemmer::create(Algorithm::English));
const MAX_TERM: usize = 96;
const MAX_WORDS: usize = 64;
const STOP: &[&str] = &[
    "the", "and", "or", "a", "an", "to", "of", "in", "on", "at", "by", "is", "are", "were", "was",
    "for", "from", "it", "this", "that", "i", "we", "my", "our", "you", "your", "can", "could",
    "what", "where", "when", "how", "why", "which", "do", "does", "did", "has", "have", "had",
    "with", "please", "about", "each", "every", "any", "there", "their", "its", "those", "these",
];

fn normalize(raw: &str) -> String {
    if raw.is_ascii() {
        raw.to_ascii_lowercase()
    } else {
        raw.nfkd()
            .filter(|c| !is_combining_mark(*c))
            .flat_map(char::to_lowercase)
            .collect()
    }
}

fn stem(word: &str) -> Cow<'_, str> {
    if word.len() >= 4 && word.bytes().all(|c| c.is_ascii_lowercase()) {
        ENGLISH.stem(word)
    } else {
        Cow::Borrowed(word)
    }
}

fn words(text: &str) -> impl Iterator<Item = &str> {
    text.split(|c: char| !c.is_alphanumeric() && !matches!(c, '_' | '+' | '#'))
        .map(|s| s.trim_matches('_').trim_start_matches(['+', '#']))
        .filter(|s| !s.is_empty() && s.len() <= MAX_TERM)
}

fn split_identifier(word: &str, mut emit: impl FnMut(&str)) {
    let mut start = 0;
    let bytes = word.as_bytes();
    for (i, &c) in bytes.iter().enumerate() {
        let split = c == b'_'
            || (i > start
                && c.is_ascii_uppercase()
                && (bytes[i - 1].is_ascii_lowercase()
                    || bytes[i - 1].is_ascii_digit()
                    || bytes.get(i + 1).is_some_and(u8::is_ascii_lowercase)));
        if split {
            if i > start {
                emit(&word[start..i]);
            }
            start = i + usize::from(c == b'_');
        }
    }
    if start > 0 && start < word.len() {
        emit(&word[start..]);
    }
}

#[derive(Default)]
pub(crate) struct Terms {
    pub counts: HashMap<String, (u16, u8)>,
    pub length: u16,
}

impl Terms {
    pub fn add(&mut self, text: &str, field: u8) {
        for raw in words(text) {
            if field == 1 {
                self.length = self.length.saturating_add(1);
            }
            let mut count = |word: &str, weight: u8| {
                let token = normalize(word);
                let term = stem(&token);
                if term.is_empty() {
                    return;
                }
                let hit = if let Some(hit) = self.counts.get_mut(term.as_ref()) {
                    hit
                } else {
                    self.counts.entry(term.into_owned()).or_default()
                };
                hit.0 = hit.0.saturating_add(1);
                hit.1 = hit.1.max(weight);
            };
            count(&raw.replace('_', ""), field);
            split_identifier(raw, |part| count(part, field.min(1)));
        }
    }
}

#[derive(Debug)]
pub(crate) struct Query {
    pub terms: Vec<String>,
    pub phrases: Vec<Vec<String>>,
    needles: Vec<String>,
    pub labels: Vec<String>,
    identifiers: u64,
    anchors: u64,
}

impl Query {
    pub fn parse(text: &str) -> Result<Self> {
        ensure!(
            !text.trim().is_empty() && text.len() <= 1024,
            "query must be 1 to 1024 UTF-8 bytes"
        );
        let mut terms = Vec::new();
        let mut phrases = Vec::new();
        let mut needles = Vec::new();
        let mut labels = Vec::new();
        let mut seen = HashSet::new();
        let mut fallback = Vec::new();
        let mut quoted = false;
        for part in text.split(['"', '“', '”']) {
            let mut phrase = Vec::new();
            for raw in words(part) {
                let token = normalize(&raw.replace('_', ""));
                if quoted {
                    phrase.push(token.clone());
                }
                let key = stem(&token).into_owned();
                if !quoted && STOP.contains(&token.as_str()) {
                    fallback.push((key, raw));
                    continue;
                }
                if seen.insert(key.clone()) {
                    terms.push(key);
                    labels.push(raw.to_owned());
                    needles.push(normalize(raw));
                }
            }
            if quoted && !phrase.is_empty() {
                phrases.push(phrase);
            }
            quoted = !quoted;
        }
        if terms.is_empty() {
            for (key, raw) in fallback {
                if seen.insert(key.clone()) {
                    terms.push(key);
                    labels.push(raw.to_owned());
                }
            }
        }
        ensure!(
            !terms.is_empty(),
            "query needs a searchable word of at most {MAX_TERM} bytes"
        );
        ensure!(
            terms.len() <= MAX_WORDS,
            "at most {MAX_WORDS} distinct words per query"
        );
        needles.sort_by_key(|s| std::cmp::Reverse(s.len()));
        let mut identifiers = 0;
        for (i, label) in labels.iter().enumerate() {
            if label.contains(['_', '+', '#'])
                || label
                    .as_bytes()
                    .windows(2)
                    .any(|p| p[0].is_ascii_lowercase() && p[1].is_ascii_uppercase())
            {
                identifiers |= 1 << i;
            }
        }
        Ok(Self {
            terms,
            phrases,
            needles,
            labels,
            identifiers,
            anchors: 0,
        })
    }

    pub fn weight(&self, i: usize, idf: f64) -> f64 {
        if self.terms.len() >= 4
            && matches!(
                self.terms[i].as_str(),
                "run" | "use" | "request" | "get" | "need" | "make"
            )
            && self.identifiers & (1 << i) == 0
        {
            return 0.35;
        }
        // Ordinary words each count once. Add information only below 1%
        // prevalence so a small spelling-frequency difference cannot dominate.
        let identifier = if self.identifiers & (1 << i) != 0 {
            3.0
        } else {
            0.0
        };
        1.0 + identifier + (idf - 100_f64.ln()).max(0.0)
    }

    pub fn missing(&self, matched: u64) -> Vec<&str> {
        self.labels
            .iter()
            .enumerate()
            .filter_map(|(i, word)| (matched & (1 << i) == 0).then_some(word.as_str()))
            .collect()
    }

    pub fn prioritize_excerpt(&mut self, weights: &[f64]) {
        let mut indices = (0..self.labels.len()).collect::<Vec<_>>();
        indices.sort_by(|&a, &b| {
            weights[b]
                .total_cmp(&weights[a])
                .then_with(|| self.labels[b].len().cmp(&self.labels[a].len()))
        });
        self.needles = indices
            .iter()
            .map(|&i| normalize(&self.labels[i]))
            .collect();
    }

    pub fn mandatory(&self) -> HashSet<String> {
        self.phrases
            .iter()
            .flatten()
            .map(|word| stem(word).into_owned())
            .chain(
                self.terms
                    .iter()
                    .enumerate()
                    .filter(|(i, _)| self.anchors & (1 << i) != 0)
                    .map(|(_, term)| term.clone()),
            )
            .collect()
    }

    pub fn accepts(&self, body: &str, heading: &str) -> bool {
        if self.phrases.is_empty() {
            return true;
        }
        let tokens = |text: &str| {
            words(text)
                .map(|s| normalize(&s.replace('_', "")))
                .collect::<Vec<_>>()
        };
        let body = tokens(body);
        let heading = tokens(heading);
        self.phrases.iter().all(|phrase| {
            [&body, &heading]
                .iter()
                .any(|tokens| tokens.windows(phrase.len()).any(|window| window == phrase))
        })
    }
}

pub(crate) fn excerpt(text: &str, queries: &[Query], budget: usize) -> String {
    if text.len() <= budget {
        return text.to_owned();
    }
    if budget <= 6 {
        return prefix(text, budget).to_owned();
    }
    let lower = text.to_ascii_lowercase();
    let at = queries
        .iter()
        .flat_map(|q| q.needles.iter())
        .find_map(|s| lower.find(s))
        .or_else(|| {
            words(text)
                .find(|word| {
                    let key = normalize(&word.replace('_', ""));
                    let term = stem(&key);
                    queries.iter().any(|q| q.terms.iter().any(|t| t == &term))
                })
                .map(|s| s.as_ptr() as usize - text.as_ptr() as usize)
        })
        .unwrap_or(0);
    let start = text.floor_char_boundary(
        at.saturating_sub(budget / 4)
            .min(text.len().saturating_sub(budget - 3)),
    );
    let mut out = if start == 0 {
        String::new()
    } else {
        "…".to_owned()
    };
    let tail = &text[start..];
    if out.len() + tail.len() <= budget {
        out.push_str(tail);
    } else {
        out.push_str(prefix(tail, budget - out.len() - 3));
        out.push('…');
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn same_keys_for_code_and_prose() -> Result<()> {
        let mut t = Terms::default();
        t.add("parseHTTPResponse parsing cached cafés C++", 1);
        for q in [
            "parse_http_response",
            "HTTP",
            "response",
            "parse",
            "cache",
            "cafe",
            "C++",
        ] {
            assert!(t.counts.contains_key(&Query::parse(q)?.terms[0]), "{q}");
        }
        let phrase = Query::parse(r#"how "a slow query" fails"#)?;
        assert!(phrase.accepts("a slow, query failed", ""));
        assert!(!phrase.accepts("query slow", ""));
        Ok(())
    }
    #[test]
    fn excerpt_limits_utf8() {
        let input = "🍀".repeat(60) + " cache 🗃️";
        for n in 0..64 {
            let out = excerpt(&input, &[Query::parse("cache").unwrap()], n);
            assert!(out.len() <= n);
            if n >= 24 {
                assert!(out.contains("cache"));
            }
        }
    }
}
