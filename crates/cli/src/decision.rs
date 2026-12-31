//! Optional decision review. Only short, filtered questions and the topic
//! reach the selected provider. Database reads finish before any network call.
mod gateway;
mod protocol;
use crate::operation::Cancellation;
use gateway::Gateway;
use regex::Regex;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    sync::{LazyLock, Mutex},
    time::{Duration, Instant},
};

const MAX_QUESTIONS: usize = 6;

static TICKET: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?-u:\b)[A-Za-z]{2,}[-_]?[0-9]+(?-u:\b)").unwrap());
static SENSITIVE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"(?i)password|passphrase|secret|bearer|api[ -]?key|private key|authorization|",
        r"redacted|验证码|口令|密钥|密码|私钥|助记词|银行卡|身份证|手机号|住址|",
        r"sk-|ghp-|https?|www\.|[a-z0-9]\.[a-z0-9]|[a-z0-9-]{22,}|\p{N}{4,}"
    ))
    .unwrap()
});

// Conservative filter for brief natural language. This cannot identify every
// proper name or private fact. Sensitive searches should always set decision=false.
fn plain(text: &str) -> bool {
    !text.is_empty()
        && text.chars().filter(|c| c.is_numeric()).count() < 6
        && text
            .chars()
            .all(|c| c.is_alphanumeric() || " ，。、？！?!.,‘’“”'()-（）".contains(c))
        && !SENSITIVE.is_match(text)
}

pub fn topic(args: &Value) -> Option<String> {
    // The decision profile defaults evidence on. The stdio dispatcher also calls
    // this filter before the defaults have been added.
    if args.get("evidence").is_some_and(|v| v != true)
        || args["corpus"] == "library"
        || args.get("rephrase").is_some()
        || args["include_notices"] == true
        || args["subagents"] == true
        || !matches!(args["role"].as_str(), None | Some("dialogue"))
    {
        return None;
    }
    let raw = args["query"].as_str()?;
    if raw.len() > 120 {
        return None;
    }
    let cleaned = TICKET.replace_all(raw, " ");
    let task = cleaned.trim();
    (task.len() >= 4
        && task.len() <= 96
        && task.chars().filter(|c| c.is_alphabetic()).count() >= 2
        && plain(task))
    .then(|| task.to_owned())
}

pub struct Reviewer {
    gateway: Option<Gateway>,
    legacy: bool,
    ttl: Duration,
    recent: Mutex<Vec<Decision>>,
}

// A short retry on the same MCP connection should not send the same text
// twice. Store only a digest and the verdict, never text or provider errors.
struct Decision {
    digest: [u8; 32],
    at: Instant,
    pick: Option<usize>,
}

impl Reviewer {
    pub fn load(legacy: bool) -> anyhow::Result<Self> {
        let ttl = std::env::var("AGENT_WHISKER_DECISION_CACHE_SECS").unwrap_or_else(|_| "0".into());
        let seconds = ttl
            .parse::<u64>()
            .ok()
            .filter(|s| *s <= 60)
            .ok_or_else(|| anyhow::anyhow!("Decision cache seconds must be 0 through 60"))?;
        Ok(Self {
            gateway: Gateway::load()?,
            legacy,
            ttl: Duration::from_secs(seconds),
            recent: Mutex::default(),
        })
    }

    pub fn field(&self) -> &'static str {
        if self.legacy { "jev" } else { "decision" }
    }

    pub fn disclosure(&self) -> String {
        format!(
            "For unresolved follow-ups the search topic and short assistant questions may go to the configured Decision gateway. Set {}=false for local only.",
            self.field()
        )
    }

    pub fn apply(
        &self,
        result: Value,
        task: &str,
        budget: usize,
        signal: Option<&Cancellation>,
    ) -> Value {
        let scope = &result["packet"];
        let source = &scope["hits"][0];
        let identity = json!([scope["generation"], source["session"], source["at"]]);
        attach(result, task, budget, self.field(), |options| {
            if signal.is_some_and(Cancellation::stopped) {
                return None;
            }
            let gateway = self.gateway.as_ref()?;
            let payload = protocol::request(&gateway.model, gateway.input, task, options);
            let body = serde_json::to_vec(&payload).ok()?;
            self.decide(&identity, &body, || {
                let reply = gateway.send(&body)?;
                protocol::choose(&reply, options.len())
            })
        })
    }

    fn decide(
        &self,
        identity: &Value,
        body: &[u8],
        send: impl FnOnce() -> Option<Option<usize>>,
    ) -> Option<Option<usize>> {
        if self.ttl.is_zero() {
            return send();
        }
        let digest = Sha256::new()
            .chain_update(identity.to_string())
            .chain_update(body)
            .finalize()
            .into();
        if let Ok(recent) = self.recent.lock()
            && let Some(d) = recent
                .iter()
                .find(|d| d.digest == digest && d.at.elapsed() < self.ttl)
        {
            return Some(d.pick);
        }
        let pick = send()?;
        if let Ok(mut recent) = self.recent.lock() {
            if recent.len() == 16 {
                recent.remove(0);
            }
            recent.push(Decision {
                digest,
                at: Instant::now(),
                pick,
            });
        }
        Some(pick)
    }
}

fn fits(packet: &Value, budget: usize) -> bool {
    serde_json::to_vec(packet).is_ok_and(|data| data.len() <= budget)
}

fn attach(
    mut result: Value,
    task: &str,
    budget: usize,
    field: &str,
    decide: impl FnOnce(&[&str]) -> Option<Option<usize>>,
) -> Value {
    let packet = result["packet"].take();
    let hit = &packet["hits"][0];
    let Some(rows) = result["pairs"].as_array() else {
        return packet;
    };
    if rows.is_empty()
        || packet["coverage"] != "all_terms"
        || hit["who"] != "user"
        || hit["context_limited"] == true
        || hit["subagent"] == true
        || hit.get("origin").is_some()
    {
        return packet;
    }
    let already = hit["context"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|r| r["relation"] == "later_question");
    if already.is_some_and(|q| {
        q["text"]
            .as_str()
            .is_some_and(|s| s.to_lowercase().contains(&task.to_lowercase()))
    }) {
        return packet;
    }
    // Copy only the short question string to the serializer. Answers and
    // locators remain in this process. Don't duplicate other visible hits.
    let mut options = Vec::new();
    let mut pairs = Vec::new();
    for row in rows.iter().rev() {
        let Some(q) = row[0]["text"].as_str() else {
            continue;
        };
        if q.len() > 240
            || !plain(q)
            || TICKET.is_match(q)
            || packet["hits"].as_array().unwrap().iter().skip(1).any(|h| {
                h["session"] == hit["session"]
                    && std::iter::once(h)
                        .chain(h["context"].as_array().into_iter().flatten())
                        .any(|r| r["at"] == row[0]["at"] || r["at"] == row[1]["at"])
            })
        {
            continue;
        }
        if options.contains(&q) {
            return packet;
        }
        options.push(q);
        pairs.push(row);
    }
    if options.is_empty()
        || options.len() > MAX_QUESTIONS
        || already.is_some_and(|q| !pairs.iter().any(|row| row[0]["at"] == q["at"]))
    {
        return packet;
    }
    // A weak lexical link can concern the right object but the wrong action.
    // Replace or remove it only after a well-formed decision.
    let mut base = packet.clone();
    if let Some(q) = already {
        let context = base["hits"][0]["context"].as_array_mut().unwrap();
        context.retain(|r| r["at"] != q["at"] && r["reply_to"] != q["at"]);
        if context.is_empty() {
            base["hits"][0].as_object_mut().unwrap().remove("context");
        }
    }
    let add = |row: &Value| {
        let mut out = base.clone();
        let target = &mut out["hits"][0];
        if !target["context"].is_array() {
            target["context"] = json!([]);
        }
        target["context"]
            .as_array_mut()
            .unwrap()
            .extend([row[0].clone(), row[1].clone()]);
        out[field] = "matched".into();
        out
    };
    if !pairs.iter().any(|row| fits(&add(row), budget)) {
        return packet;
    }
    let Some(decision) = decide(&options) else {
        let mut fallback = packet.clone();
        fallback[field] = "unavailable".into();
        return if fits(&fallback, budget) {
            fallback
        } else {
            packet
        };
    };
    let reviewed = if let Some(i) = decision {
        match pairs.get(i) {
            Some(pair) => add(pair),
            None => return packet,
        }
    } else {
        base[field] = "abstained".into();
        base
    };
    if fits(&reviewed, budget) {
        reviewed
    } else {
        packet
    }
}

fn choice(answer: &Value, labels: &[&str]) -> Option<usize> {
    let scores = answer["probabilities"].as_object()?;
    if answer["type"] != "choice" || scores.len() != labels.len() {
        return None;
    }
    let selected = labels.iter().position(|&s| answer["choice"] == s)?;
    let mut sum = 0.;
    let mut high: f64 = 0.;
    for &key in labels {
        let value = scores
            .get(key)?
            .as_f64()
            .filter(|p| (0.0..=1.0).contains(p))?;
        high = high.max(value);
        sum += value;
    }
    // The endpoint rounds individual probabilities to two decimal places.
    if (sum - 1.).abs() > 0.005 * labels.len() as f64 + 1e-6
        || scores[labels[selected]].as_f64()? < high
    {
        return None;
    }
    Some(selected)
}

#[cfg(test)]
mod tests {
    use super::*;
    const MODEL: &str = "synthetic-v1";
    fn choose(reply: &Value, count: usize) -> Option<Option<usize>> {
        protocol::choose(reply, count)
    }

    fn review(
        result: Value,
        task: &str,
        budget: usize,
        send: impl FnOnce(Value) -> Option<Value>,
    ) -> Value {
        attach(result, task, budget, "decision", |options| {
            choose(
                &send(protocol::request(MODEL, "state", task, options))?,
                options.len(),
            )
        })
    }

    #[test]
    fn short_retries_only_reuse_the_same_request_and_source_generation() {
        let mut r = Reviewer {
            gateway: None,
            legacy: false,
            ttl: Duration::ZERO,
            recent: Mutex::default(),
        };
        let scope = json!([8, "one", 1]);
        let body = b"query one";
        assert_eq!(r.decide(&scope, body, || Some(Some(0))), Some(Some(0)));
        assert_eq!(r.decide(&scope, body, || None), None);
        assert!(r.recent.lock().unwrap().is_empty());
        r.ttl = Duration::from_secs(60);
        assert_eq!(r.decide(&scope, body, || None), None);
        assert_eq!(r.decide(&scope, body, || Some(Some(0))), Some(Some(0)));
        assert_eq!(
            r.decide(&scope, body, || panic!("sent twice")),
            Some(Some(0))
        );
        for other in [
            json!([9, "one", 1]),
            json!([8, "two", 1]),
            json!([8, "one", 3]),
        ] {
            assert_eq!(r.decide(&other, body, || None), None);
        }
        assert_eq!(r.decide(&scope, b"new question", || None), None);
        r.recent.lock().unwrap()[0].at -= Duration::from_secs(61);
        assert_eq!(r.decide(&scope, body, || None), None);
    }

    fn envelope() -> Value {
        json!({
        "packet":{"generation":9,"coverage":"all_terms","hits":[{
            "at":1,"session":"private-session","text":"private request","who":"user",
            "context":[{"who":"assistant","at":2,"text":"private update","relation":"reply"}]
        }]},
        "pairs":[
            [{"at":55,"text":"Should we use a new folder?","who":"assistant","relation":"later_question"},
             {"at":56,"who":"user","reply_to":55,"text":"other reply","relation":"possible_answer"}],
            [{"at":9,"text":"要每天晚上存一份吗？","who":"assistant","relation":"later_question"},
             {"at":10,"who":"user","reply_to":9,"text":"private answer","relation":"possible_answer"}]
        ]})
    }

    fn scores(ps: &[f64]) -> Value {
        let mut v = json!({"model": MODEL,"answers":{}});
        for (i, p) in ps.iter().enumerate() {
            v["answers"][format!("q{}", i + 1)] = json!({"type":"choice","choice":if *p>=0.5 {"same"} else {"related"},
                "probabilities":{"same":p,"unclear":0.,"related":1.-p}});
        }
        if ps.len() == 2 {
            let key = if ps[0] > ps[1] { "q1" } else { "q2" };
            v["answers"]["pick"] =
                json!({"type":"choice","choice":key,"probabilities":{"none":0.,"q1":0.,"q2":0.}});
            v["answers"]["pick"]["probabilities"][key] = 1.0.into();
        }
        v
    }

    #[test]
    fn guard_request_scope_and_filter_sensitive_terms() {
        for q in [
            "ABC_123",
            "host.local",
            "user@example.com",
            "姓名 /private",
            "Bearer test",
            "手机号怎么换",
            "验证码是什么",
            "文件\n原文",
            "密码",
            "13 1234 6789",
            "025-321-133",
            "https://example.org",
            "[redacted]",
        ] {
            assert!(topic(&json!({"evidence":true,"query":q})).is_none(), "{q}");
        }
        let args = json!({"query":"ABC_123 夜间备份","evidence":true});
        assert_eq!(topic(&args).as_deref(), Some("夜间备份"));
        for (key, v) in [
            ("role", json!("all")),
            ("corpus", json!("library")),
            ("subagents", json!(true)),
            ("include_notices", json!(true)),
            ("rephrase", json!("other")),
            ("evidence", json!(false)),
        ] {
            let mut scoped = args.clone();
            scoped[key] = v;
            assert_eq!(topic(&scoped), None);
        }
    }

    #[test]
    fn request_only_contains_a_topic_and_vetted_questions() {
        let mut e = envelope();
        e["pairs"][0][0]["text"] = "API key sk-test123?".into();
        let out = review(e, "夜间备份", 4096, |body| {
            assert_eq!(body["state"], "Task: 夜间备份\nQ1: 要每天晚上存一份吗？");
            assert!(!body.to_string().contains("private"));
            assert_eq!(body["questions"].as_object().unwrap().len(), 1);
            let mut reply = scores(&[0.96]);
            reply["text"] = "Never quote remote text".into();
            Some(reply)
        });
        assert_eq!(out["decision"], "matched");
        assert!(!out.to_string().contains("remote text"));
        assert_eq!(out["hits"][0]["context"][1]["at"], 9);
        assert_eq!(out["hits"][0]["context"][2]["text"], "private answer");
        assert!(out.get("pairs").is_none());
    }

    #[test]
    fn no_call_for_partial_duplicate_large_or_unusable_results() {
        let skip = |e: Value, budget: usize| {
            let before = e["packet"].clone();
            assert_eq!(
                review(e, "backup", budget, |_| panic!("unexpected review")),
                before
            );
        };
        skip(envelope(), 230);
        for field in ["origin", "subagent", "context_limited"] {
            let mut e = envelope();
            e["packet"]["hits"][0][field] = true.into();
            skip(e, 4096);
        }
        let mut e = envelope();
        e["packet"]["coverage"] = "partial".into();
        skip(e, 4096);
        let mut e = envelope();
        e["pairs"][0][0]["text"] = e["pairs"][1][0]["text"].clone();
        skip(e, 4096);
        let mut e = envelope();
        for n in 0..MAX_QUESTIONS {
            e["pairs"]
                .as_array_mut()
                .unwrap()
                .push(json!([{"at":20+n*2, "text":format!("Other topic {n}?")},{"at":21+n*2}]));
        }
        skip(e, 4096);
    }

    #[test]
    fn multiple_candidates_require_a_consistent_independent_pick() {
        let mut reply = scores(&[0.99, 0.1]);
        reply["answers"]["pick"] =
            json!({"type":"choice","choice":"none","probabilities":{"none":1.0,"q1":0.0,"q2":0.0}});
        assert_eq!(choose(&reply, 2), Some(None));
        reply["answers"]["pick"] =
            json!({"type":"choice","choice":"q1","probabilities":{"none":0.21,"q1":0.79,"q2":0.0}});
        assert_eq!(choose(&reply, 2), Some(None));
        reply["answers"]["pick"]["probabilities"]["note"] = "text".into();
        assert_eq!(choose(&reply, 2), None);
        assert_eq!(choose(&reply, MAX_QUESTIONS + 1), None);
    }

    #[test]
    fn abstention_and_invalid_replies_are_distinct() {
        for ps in [[0.57, 0.1], [0.78, 0.71], [0.62, 0.55], [0., 0.]] {
            assert_eq!(choose(&scores(&ps), 2), Some(None));
        }
        assert_eq!(choose(&scores(&[0.1, 0.9]), 2), Some(Some(1)));
        let mut malformed = scores(&[0.9, 0.1]);
        malformed["answers"]["q1"]["probabilities"]["related"] = 0.9.into();
        let mut wrong_model = scores(&[0.9, 0.1]);
        wrong_model["model"] = "invalid model".into();
        for response in [
            None,
            Some(malformed),
            Some(wrong_model),
            Some(scores(&[1.1, 0.2])),
            Some(scores(&[0.8])),
            Some(json!({"error":"private error"})),
        ] {
            let mut expected = envelope()["packet"].take();
            expected["decision"] = "unavailable".into();
            assert_eq!(review(envelope(), "backup", 4096, |_| response), expected);
        }
        let mut e = envelope();
        let local = e["pairs"][0].as_array().unwrap().clone();
        e["packet"]["hits"][0]["context"]
            .as_array_mut()
            .unwrap()
            .extend(local);
        let offline = review(e.clone(), "backup", 4096, |_| None);
        assert_eq!(offline["hits"][0]["context"][2]["at"], 56);
        let skipped = review(e.clone(), "backup", 4096, |_| Some(scores(&[0.2, 0.4])));
        assert_eq!(skipped["decision"], "abstained");
        assert_eq!(skipped["hits"][0]["context"].as_array().unwrap().len(), 1);
        let corrected = review(e, "backup", 4096, |_| Some(scores(&[0.99, 0.2])));
        assert_eq!(corrected["hits"][0]["context"][2]["at"], 10);
        assert!(!corrected.to_string().contains("other reply"));
    }
}
