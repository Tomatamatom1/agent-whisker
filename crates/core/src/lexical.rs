use crate::prefix;
use anyhow::{Result, ensure};
use rust_stemmers::{Algorithm, Stemmer};
use std::{
    borrow::Cow,
    collections::{HashMap, HashSet},
    sync::LazyLock,
};
use unicode_normalization::{UnicodeNormalization, char::is_combining_mark};

pub(crate) mod han;
mod window;
pub(crate) use window::{Focus, Window};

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

fn chunks(text: &str) -> impl Iterator<Item = &str> {
    text.split(|c: char| !c.is_alphanumeric() && !matches!(c, '_' | '+' | '#'))
}

fn trim(s: &str) -> &str {
    s.trim_matches('_').trim_start_matches(['+', '#'])
}

fn runs(text: &str) -> impl Iterator<Item = &str> {
    chunks(text)
        .flat_map(|mut rest| {
            std::iter::from_fn(move || {
                let c = rest.chars().next()?;
                let han = han::is_han(c);
                let end = rest.find(|ch| han::is_han(ch) != han).unwrap_or(rest.len());
                let (front, tail) = rest.split_at(end);
                rest = tail;
                Some(front)
            })
        })
        .map(trim)
        .filter(|s| !s.is_empty())
}

fn words(text: &str) -> impl Iterator<Item = &str> {
    runs(text).flat_map(|s| {
        let han = han::starts(s);
        (!han && s.len() <= MAX_TERM)
            .then_some(s)
            .into_iter()
            .chain(han::grams(if han { s } else { "" }, true))
    })
}

fn query_words(text: &str, literal: bool) -> impl Iterator<Item = &str> {
    runs(text)
        .flat_map(move |s| {
            let segment = han::starts(s) && s.chars().nth(1).is_some();
            let parts = if !segment {
                Vec::new()
            } else if literal {
                han::grams(s, false).collect()
            } else {
                han::segments(s)
            };
            (!segment).then_some(s).into_iter().chain(parts)
        })
        .filter(|s| s.len() <= MAX_TERM)
}

fn query_token(raw: &str) -> String {
    if han::starts(raw) {
        han::fold(raw).into_owned()
    } else {
        normalize(&raw.replace('_', ""))
    }
}

// Use the same question boundaries and word forms for short comparisons
// between an exchange and its possible follow-ups, without parsing a query.
pub(crate) fn context_terms(text: &str) -> impl Iterator<Item = String> + '_ {
    query_words(text, false)
        .filter(|w| {
            if han::starts(w) {
                w.chars().nth(1).is_some()
            } else {
                w.len() >= 4
            }
        })
        .map(query_token)
        .filter(|w| !STOP.contains(&w.as_str()))
        .map(|w| stem(&w).into_owned())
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

#[derive(Clone, Copy, PartialEq)]
pub(crate) enum IndexMode {
    Legacy,
    Current,
    Supplement,
}

#[derive(Default)]
pub(crate) struct Terms {
    pub counts: HashMap<String, (u16, u8)>,
    pub han: HashMap<u64, (u16, u8)>,
    pub length: u16,
}

impl Terms {
    pub fn collect(fields: &[(&str, u8)], mode: IndexMode) -> Self {
        let mut base = Self::default();
        let mut extra = Self::default();
        if mode == IndexMode::Supplement
            && !fields.iter().any(|(text, _)| text.contains(han::is_han))
        {
            return extra;
        }
        for &(text, field) in fields {
            for chunk in chunks(text) {
                let raw = trim(chunk);
                let mixed =
                    mode != IndexMode::Legacy && !chunk.is_ascii() && chunk.contains(han::is_han);
                // Length and existing keys stay identical across an in-place upgrade.
                if !raw.is_empty() && raw.len() <= MAX_TERM {
                    if field == 1 {
                        base.length = base.length.saturating_add(1);
                    }
                    if !mixed {
                        base.count_word(raw, field);
                    } else {
                        // Old mixed identifiers can already own a Latin subword.
                        split_identifier(raw, |part| {
                            if !part.contains(han::is_han) {
                                base.count_part(part, 1);
                            }
                        });
                    }
                }
                if mixed {
                    for word in words(chunk) {
                        if han::starts(word) {
                            let hit = extra.han.entry(han::key(word)).or_default();
                            hit.0 = hit.0.saturating_add(1);
                            hit.1 = hit.1.max(field);
                        } else {
                            extra.count_word(word, field);
                        }
                    }
                }
            }
        }
        if mode == IndexMode::Supplement {
            extra.counts.retain(|k, _| !base.counts.contains_key(k));
            extra.length = base.length;
            return extra;
        }
        for (key, value) in extra.counts {
            base.counts.entry(key).or_insert(value);
        }
        base.han = extra.han;
        base
    }

    fn count(&mut self, term: &str, field: u8) {
        let hit = if let Some(hit) = self.counts.get_mut(term) {
            hit
        } else {
            self.counts.entry(term.to_owned()).or_default()
        };
        hit.0 = hit.0.saturating_add(1);
        hit.1 = hit.1.max(field);
    }

    fn count_part(&mut self, raw: &str, field: u8) {
        let token = normalize(raw);
        let term = stem(&token);
        if !term.is_empty() {
            self.count(&term, field);
        }
    }

    fn count_word(&mut self, raw: &str, field: u8) {
        self.count_part(&raw.replace('_', ""), field);
        split_identifier(raw, |part| self.count_part(part, 1));
    }
}

#[derive(Debug, Clone)]
pub(crate) struct Query {
    pub terms: Vec<String>,
    phrases: Vec<Vec<String>>,
    literals: Vec<String>,
    pub han: bool,
    needles: Vec<String>,
    pub labels: Vec<String>,
    identifiers: u64,
    anchors: u64,
    input: String,
    spans: Vec<(std::ops::Range<usize>, u64)>,
}

impl Query {
    pub fn parse(text: &str) -> Result<Self> {
        ensure!(
            !text.trim().is_empty() && text.len() <= 1024,
            "query must be 1 to 1024 UTF-8 bytes"
        );
        let mut terms = Vec::new();
        let mut phrases = Vec::new();
        let mut literals = Vec::new();
        let mut needles = Vec::new();
        let mut labels = Vec::new();
        let mut seen = HashMap::new();
        let han = text.contains(han::is_han);
        let mut spans = Vec::new();
        let mut quoted = false;
        let mut anchors = 0;
        for part in text.split(['"', '“', '”', '「', '」']) {
            let mut phrase = Vec::new();
            let literal = quoted && part.contains(han::is_han);
            if literal {
                literals.push(part.trim().to_owned());
            }
            for raw in query_words(part, literal) {
                let token = query_token(raw);
                if quoted && !literal {
                    phrase.push(token.clone());
                }
                let key = stem(&token).into_owned();
                if !quoted && (STOP.contains(&token.as_str()) || han::particle(&token)) {
                    continue;
                }
                let index = *seen.entry(key.clone()).or_insert(terms.len());
                ensure!(
                    index < MAX_WORDS,
                    "at most {MAX_WORDS} distinct words per query"
                );
                if literal {
                    anchors |= 1 << index;
                }
                if han {
                    han::mark(&mut spans, text, raw, index);
                }
                if index == terms.len() {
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
            for raw in query_words(text, true) {
                let key = stem(&query_token(raw)).into_owned();
                if seen.insert(key.clone(), terms.len()).is_none() {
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
            han,
            literals,
            terms,
            phrases,
            needles,
            labels,
            identifiers,
            anchors,
            input: text.to_owned(),
            spans,
        })
    }

    pub fn weight(&self, i: usize, idf: f64) -> f64 {
        if self.terms.len() > 1
            && han::starts(&self.terms[i])
            && self.terms[i].chars().nth(1).is_none()
        {
            return 0.45 * (1.0 + (idf - 100_f64.ln()).max(0.0));
        }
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
        if self.spans.is_empty() {
            return self
                .labels
                .iter()
                .enumerate()
                .filter_map(|(i, word)| (matched & (1 << i) == 0).then_some(word.as_str()))
                .collect();
        }
        let mut gaps: Vec<std::ops::Range<usize>> = Vec::new();
        for (span, mask) in &self.spans {
            if matched & mask != 0 {
                continue;
            }
            if let Some(last) = gaps.last_mut()
                && last.end == span.start
            {
                last.end = span.end;
            } else {
                gaps.push(span.clone());
            }
        }
        gaps.into_iter().map(|range| &self.input[range]).collect()
    }

    pub fn complete(&self, matched: u64) -> bool {
        matched.count_ones() as usize == self.terms.len()
            || (!self.spans.is_empty() && self.spans.iter().all(|(_, mask)| matched & mask != 0))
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

    pub fn quoted(&self) -> bool {
        !self.phrases.is_empty() || !self.literals.is_empty()
    }

    pub fn accepts(&self, fields: [&str; 3]) -> bool {
        if !self
            .literals
            .iter()
            .all(|s| fields.iter().any(|text| text.contains(s)))
        {
            return false;
        }
        if self.phrases.is_empty() {
            return true;
        }
        let tokens = |text: &str| {
            words(text)
                .map(|s| normalize(&s.replace('_', "")))
                .collect::<Vec<_>>()
        };
        let fields = fields.map(tokens);
        self.phrases.iter().all(|phrase| {
            fields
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
        let t = Terms::collect(
            &[("parseHTTPResponse parsing cached cafés C++", 1)],
            IndexMode::Current,
        );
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
        assert!(phrase.accepts(["a slow, query failed", "", ""]));
        assert!(!phrase.accepts(["query slow", "", ""]));
        Ok(())
    }
    #[test]
    fn overlapping_pairs_report_only_uncovered_text() -> Result<()> {
        for (query, text, missing) in [
            ("中文检索增加依赖", "试试中文。可以增加依赖。", vec!["检索"]),
            ("pi的工具调用精准检索", "pi 工具调用。精准的检索。", vec![]),
            ("断线重连断线提示", "断线后重连，断线时提示。", vec![]),
            ("清理云端备份", "清理本地备份", vec!["云端"]),
            ("检查壞檔案", "检查损坏档案", vec![]),
        ] {
            let f = Focus::parse(query)?;
            let matched = f.locate(text, 128).unwrap().matched;
            assert_eq!(f.query.missing(matched), missing, "{query}");
            assert_eq!(f.query.complete(matched), missing.is_empty());
        }
        assert!(
            Focus::parse("“工具调用精准检索”")?
                .locate("工具调用，精准检索", 128)
                .is_none()
        );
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
