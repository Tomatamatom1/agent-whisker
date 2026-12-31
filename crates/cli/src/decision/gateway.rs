//! The operator supplies a full endpoint and a model or route ID. No provider
//! discovery, filesystem credentials, URL construction or tool-supplied overrides.
use anyhow::{Context, Result, ensure};
use serde_json::Value;
use std::{env, time::Duration};
use ureq::http::Uri;

pub(super) struct Gateway {
    endpoint: Uri,
    key: Option<String>,
    agent: ureq::Agent,
    pub model: String,
    pub input: &'static str,
}

fn endpoint(raw: &str) -> Result<Uri> {
    let uri = raw.parse::<Uri>().ok().context("invalid Decision URL")?;
    let authority = uri.authority().context("missing Decision authority")?;
    ensure!(
        !authority.as_str().contains('@')
            && !raw.contains(['?', '#', '\\'])
            && !uri.host().unwrap_or_default().is_empty()
            && (uri.scheme_str() == Some("https")
                || (uri.scheme_str() == Some("http")
                    && matches!(uri.host(), Some("127.0.0.1" | "[::1]")))),
        "Decision URL requires HTTPS or literal loopback HTTP without credentials, query or fragment"
    );
    Ok(uri)
}

pub(super) fn identifier(s: &str) -> bool {
    (1..=192).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.:/@-".contains(&b))
}

impl Gateway {
    pub fn load() -> Result<Option<Self>> {
        let read = |k| env::var(k).ok().filter(|s| !s.is_empty());
        let (Some(url), Some(model)) = (
            read("AGENT_WHISKER_DECISION_URL"),
            read("AGENT_WHISKER_DECISION_MODEL"),
        ) else {
            return Ok(None);
        };
        let input = match read("AGENT_WHISKER_DECISION_PROTOCOL").as_deref() {
            None | Some("systemone") => "state",
            Some("decisions") => "input",
            _ => anyhow::bail!("invalid Decision protocol"),
        };
        let endpoint = endpoint(&url)?;
        ensure!(identifier(&model), "invalid Decision model or route");
        let key = read("AGENT_WHISKER_DECISION_API_KEY");
        ensure!(
            key.as_ref()
                .is_none_or(|s| s.len() <= 4096 && s.bytes().all(|b| b.is_ascii_graphic())),
            "invalid Decision bearer token"
        );
        let agent = ureq::Agent::config_builder()
            .https_only(endpoint.scheme_str() == Some("https"))
            .max_redirects(0)
            .proxy(None)
            .timeout_global(Some(Duration::from_millis(1800)))
            .build()
            .into();
        Ok(Some(Self {
            endpoint,
            key,
            agent,
            model,
            input,
        }))
    }

    pub fn send(&self, bytes: &[u8]) -> Option<Value> {
        let mut req = self
            .agent
            .post(self.endpoint.clone())
            .header("Content-Type", "application/json")
            .header("Accept", "application/json");
        if let Some(key) = &self.key {
            req = req.header("Authorization", format!("Bearer {key}"));
        }
        let mut reply = req.send(bytes).ok()?;
        if reply.status().as_u16() != 200 {
            return None;
        }
        let data = reply
            .body_mut()
            .with_config()
            .limit(32768)
            .read_to_vec()
            .ok()?;
        serde_json::from_slice(&data).ok()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn operator_supplies_a_complete_endpoint() {
        for url in [
            "https://gateway.example/v2/choose",
            "http://127.0.0.1:123/route",
            "http://[::1]/",
        ] {
            assert!(endpoint(url).is_ok(), "{url}");
        }
        for url in [
            "",
            "file:///tmp/model",
            "http://remote.example/",
            "http://127.0.0.1.example",
            "http://127.0.0.1@evil.example",
            "https://key@host/",
            "https://host/a?key=1",
            "https://host/#key",
            "relative/path",
        ] {
            assert!(endpoint(url).is_err(), "{url}");
        }
    }
}
