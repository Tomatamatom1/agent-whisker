use regex::Regex;
use std::{borrow::Cow, ops::Range, sync::LazyLock};

// Adjacent pairs overlap. Either matching pair covers their shared character.
pub fn mark(spans: &mut Vec<(Range<usize>, u64)>, text: &str, raw: &str, index: usize) {
    let start = raw.as_ptr() as usize - text.as_ptr() as usize;
    let end = start + raw.len();
    let bit = 1 << index;
    if !starts(raw) {
        spans.push((start..end, bit));
        return;
    }
    for (offset, c) in raw.char_indices() {
        let pos = start + offset;
        if let Some((prev, mask)) = spans.last_mut()
            && prev.start == pos
        {
            *mask |= bit;
        } else {
            spans.push((pos..pos + c.len_utf8(), bit));
        }
    }
}

// Only keys are folded. The original text and all offsets stay in source bytes.
fn simple(c: char) -> char {
    static SIMPLE: LazyLock<Vec<char>> = LazyLock::new(|| {
        let mut table = vec!['\0'; 0x32400];
        for line in zhhz::data::dict_text("TSCharacters").unwrap().lines() {
            if let Some((from, to)) = line.split_once('\t')
                && let Ok(c) = from.parse::<char>()
                && let Some(v) = to.chars().next()
                && let Some(slot) = table.get_mut(c as usize)
            {
                *slot = v;
            }
        }
        // A simplified form can itself be the traditional form of an unrelated
        // character, e.g. 壞 → 坏 → 坯. Keep the middle form stable.
        for idx in 0..table.len() {
            let target = table[idx] as usize;
            if target != 0 && target < table.len() {
                table[target] = '\0';
            }
        }
        table
    });
    match SIMPLE.get(c as usize) {
        Some(&v) if v != '\0' => v,
        _ => c,
    }
}

pub fn key(word: &str) -> u64 {
    debug_assert!(word.chars().count() <= 2);
    word.chars()
        .fold(0, |key, c| (key << 21) | u64::from(simple(c)))
}

pub fn fold(word: &str) -> Cow<'_, str> {
    if word.chars().any(|c| simple(c) != c) {
        Cow::Owned(word.chars().map(simple).collect())
    } else {
        Cow::Borrowed(word)
    }
}

pub fn is_han(c: char) -> bool {
    matches!(c as u32, 0x3007 | 0x3400..=0x4dbf | 0x4e00..=0x9fff | 0xf900..=0xfaff
        | 0x20000..=0x2ffff | 0x30000..=0x323af)
}

pub fn starts(s: &str) -> bool {
    s.chars().next().is_some_and(is_han)
}

// Emit in right-edge order so a quote can contain overlapping pairs.
pub fn grams(run: &str, singles: bool) -> impl Iterator<Item = &str> {
    let mut prev = 0;
    run.char_indices().flat_map(move |(i, c)| {
        let end = i + c.len_utf8();
        let pair = (i > 0).then_some(&run[prev..end]);
        prev = i;
        pair.into_iter()
            .chain((singles || c.len_utf8() == run.len()).then_some(&run[i..end]))
    })
}

pub fn particle(s: &str) -> bool {
    s.chars().nth(1).is_none()
        && "的了呢吗嗎吧呀啊哦喵嘛着是和与與把被给給还還会會能你我他它而要都让讓里有这這那"
            .contains(s)
}

// Boundaries apply to questions only. Nothing is removed from the index or literals.
pub fn segments(run: &str) -> Vec<&str> {
    static BREAKS: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
        "为什么|為什麼|为啥|為啥|什么|什麼|怎么样|怎麼樣|怎么|怎麼|怎样|怎樣|如何|",
        "多少|多[长長]|多久|多大|几[点时]|幾[點時]|有没有|有沒有|会不会|會不會|哪些|哪[个里裡個]|是否|",
        "一个|一個|正在|一下|时候|時候|一次|之后|之後|之前|我们|我們|这个|這個|那个|那個|",
        "请问|請問|可以|现在|現在|这样|這樣|还能|還能|[的了呢吗嗎吧呀啊哦喵嘛着把被与與或让讓]"
    )).unwrap()
    });
    if run.chars().nth(2).is_none() && !BREAKS.find(run).is_some_and(|m| m.as_str() == run) {
        return vec![run];
    }
    BREAKS.split(run).flat_map(|s| grams(s, false)).collect()
}
