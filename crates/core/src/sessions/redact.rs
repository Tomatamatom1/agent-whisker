use regex::Regex;
use std::{borrow::Cow, sync::LazyLock};

static SECRET: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"(?s)-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|\z)",
        r"|sk-[A-Za-z0-9_-]{20,}|gh[porsu]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,}",
        r"|npm_[A-Za-z0-9]{36,}|[rs]k_live_[A-Za-z0-9]{24,}|xox[a-np-z]-[A-Za-z0-9-]{10,}",
        r"|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|(?i:Bearer)\s+[A-Za-z0-9._~+/=-]{20,}",
    ))
    .expect("static token patterns")
});

pub(crate) fn redact(text: &str) -> Cow<'_, str> {
    let mut last = 0;
    let mut out = String::new();
    for m in SECRET.find_iter(text) {
        let token = m.as_str();
        let bearer = token.as_bytes()[..6].eq_ignore_ascii_case(b"bearer");
        if (bearer || token.starts_with("sk-")) && !token.bytes().any(|b| b.is_ascii_digit()) {
            continue;
        }
        out.push_str(&text[last..m.start()]);
        if bearer {
            out.push_str(&token[..6]);
            out.push(' ');
        }
        out.push_str("[redacted]");
        last = m.end();
    }
    if last == 0 {
        return Cow::Borrowed(text);
    }
    out.push_str(&text[last..]);
    Cow::Owned(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn redact_before_clipping() {
        let fake = format!("ghp_{}", "B".repeat(36));
        let example = format!(
            r#"{{"content":"\n{fake}","note":"Bearer 1{}"}}"#,
            "a".repeat(22)
        );
        assert_eq!(
            redact(&example),
            r#"{"content":"\n[redacted]","note":"Bearer [redacted]"}"#
        );
        assert_eq!(
            redact("-----BEGIN PRIVATE KEY-----\nunfinished"),
            "[redacted]"
        );
        assert_eq!(
            redact("sk-this-is-just-a-hyphenated-word"),
            "sk-this-is-just-a-hyphenated-word"
        );
    }
}
