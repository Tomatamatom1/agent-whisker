use super::{Args, Reader, Selection, Tool, entry, metadata, store};
use crate::prefix;
use anyhow::{Context, Result};
use duckdb::params;
use regex::RegexBuilder;
use serde_json::{Value, json};

impl Reader {
    pub(super) fn stats(&self, args: &Args, sel: &Selection) -> Result<Value> {
        let group = args.group.as_deref().unwrap_or("harness");
        if sel.slots.is_empty() {
            return Ok(
                json!({"group":group,"groups":[],"sessions":0,"entries":0,"tool_calls":0,"recorded_failures":0}),
            );
        }
        let key = match group {
            "day" => "strftime(epoch_ms(ts_ms),'%Y-%m-%d')",
            "role" => "role",
            _ => "harness",
        };
        let allowed = sel
            .slots
            .iter()
            .map(u32::to_string)
            .collect::<Vec<_>>()
            .join(",");
        let sql=format!("WITH selected AS (SELECT slot,harness,role,origin,ts_ms FROM units JOIN sources
            ON slot=(uid >> 32) WHERE role <> 'hidden' AND slot IN ({allowed}) AND ts_ms>=? AND ts_ms<?)
            SELECT {key},count(DISTINCT slot),count(*),count(*) FILTER(WHERE role='tool' AND origin='call'),
                count(*) FILTER(WHERE role='tool' AND origin='failed') FROM selected GROUP BY GROUPING SETS (({key}),()) ORDER BY 1");
        let mut stmt = self.db.prepare(&sql)?;
        let mut rows = stmt.query(params![sel.since, sel.until])?;
        let mut total = json!({});
        let mut groups = Vec::new();
        while let Some(row) = rows.next()? {
            let mut counts = json!({"sessions":row.get::<_,i64>(1)?,"entries":row.get::<_,i64>(2)?,
                "tool_calls":row.get::<_,i64>(3)?,"recorded_failures":row.get::<_,i64>(4)?});
            if let Some(key) = row.get::<_, Option<String>>(0)? {
                counts["key"] = key.into();
                groups.push(counts);
            } else {
                total = counts;
            }
        }
        total["group"] = group.into();
        total["groups"] = groups.into();
        Ok(total)
    }
    pub(super) fn grep(&self, tool: Tool, args: &Args, sel: &Selection) -> Result<Value> {
        let raw = args.pattern.as_deref().context("missing pattern")?;
        let pattern = if args.fixed {
            regex::escape(raw)
        } else {
            raw.replace(' ', r"\s+")
        };
        let pattern = if args.word {
            format!(r"\b(?:{pattern})\b")
        } else {
            pattern
        };
        let regex = RegexBuilder::new(&pattern)
            .case_insensitive(
                args.ignore_case
                    .unwrap_or(!raw.chars().any(char::is_uppercase)),
            )
            .size_limit(2 * 1024 * 1024)
            .build()?;
        let session = tool.sessions();
        let limit = args.limit.unwrap_or(100);
        let per = args.per_session.or(args.per_document).unwrap_or(limit);
        let grouped = matches!(args.list.as_deref(), Some("documents" | "sessions"));
        let mut sources = sel
            .slots
            .iter()
            .map(|slot| &self.sources[slot])
            .collect::<Vec<_>>();
        sources.sort_unstable_by_key(|s| (std::cmp::Reverse(s.last_ms), &s.id));
        let mut hits = Vec::new();
        let mut count = 0usize;
        let mut matched = 0usize;
        let mut found = 0usize;
        let mut body = String::new();
        let mut offsets = Vec::new();
        store::visit_units(&self.db, &sources, |s, uid, u| {
            if !session {
                offsets.push(body.len());
                body.push_str(&u.body);
            } else if sel.accepts(u.speaker(), u.ts_ms)
                && let Some(m) = regex.find(&u.body)
            {
                found += 1;
                if !grouped && hits.len() < limit && found <= per {
                    let mut hit = entry(uid, &u);
                    hit["session"] = s.id.clone().into();
                    let start = u.body.floor_char_boundary(m.start().saturating_sub(200));
                    hit["text"] = prefix(&u.body[start..], 1024).into();
                    hits.push(hit);
                }
            }
            if uid as u32 + 1 != s.total {
                return Ok(());
            }
            if !session {
                let lines = body.lines().collect::<Vec<_>>();
                for (i, line) in lines.iter().enumerate() {
                    if !regex.is_match(line) {
                        continue;
                    }
                    found += 1;
                    if !grouped && hits.len() < limit && found <= per {
                        let offset = line.as_ptr() as usize - body.as_ptr() as usize;
                        let chunk = offsets.partition_point(|n| *n <= offset).saturating_sub(1);
                        let mut row =
                            json!({"doc":s.id,"chunk":chunk,"line":i+1,"text":prefix(line,1024)});
                        if args.context > 0 {
                            let lo = i.saturating_sub(args.context);
                            let hi = (i + args.context + 1).min(lines.len());
                            row["context"] = json!(
                                lines[lo..hi]
                                    .iter()
                                    .map(|s| prefix(s, 300))
                                    .collect::<Vec<_>>()
                            );
                        }
                        hits.push(row);
                    }
                }
            }
            if found > 0 {
                count += found;
                matched += 1;
                if grouped && hits.len() < limit {
                    let mut row = metadata(s);
                    row["count"] = found.into();
                    hits.push(row);
                }
            }
            offsets.clear();
            body.clear();
            found = 0;
            Ok(())
        })?;
        let truncated = hits.len() < if grouped { matched } else { count };
        Ok(json!({"count":count,"sources":matched,"hits":hits,"truncated":truncated}))
    }
}
