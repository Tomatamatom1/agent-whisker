//! Trace observations in a single read snapshot. Call identity is established
//! by the metadata tables. Ordering or path overlap alone never proves a fix.
use super::{Selection, Table, View, entry};
use crate::{Unit, prefix};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::collections::{BTreeSet, HashMap};

const HORIZON: u32 = 64;
const ATTEMPTS: usize = 6;
const CHANGES: usize = 6;

#[derive(Default)]
struct Call {
    status: String,
    failure: Option<u32>,
    result: Option<i64>,
    paths: BTreeSet<(String, String)>,
}

struct Target {
    uid: i64,
    first: i64,
    end: i64,
}

fn visible(u: &Unit, sel: &Selection) -> bool {
    u.role != "hidden" && u.ts_ms >= sel.since && u.ts_ms < sel.until
}

fn usable(u: &Unit) -> bool {
    u.role == "tool"
        && u.origin == "call"
        && !u.clipped
        && !u.body.contains("[redacted]")
        && u.body
            .split_once(char::is_whitespace)
            .is_some_and(|(_, args)| !matches!(args.trim(), "" | "{}" | "null" | "[]"))
}

impl View<'_> {
    fn trace_calls(&self, sel: &Selection, targets: &[Target]) -> Result<HashMap<i64, Call>> {
        let mut calls: HashMap<i64, Call> = HashMap::new();
        // Use only numeric IDs derived from visible rows. Pair across the
        // whole selected session before narrowing to a particular turn.
        let ranges = targets
            .iter()
            .filter(|t| t.first < t.uid)
            .map(|t| format!("({},{},{})", t.uid >> 32, t.first as u32, t.end as u32))
            .collect::<Vec<_>>();
        if ranges.is_empty() {
            return Ok(calls);
        }
        let scope = Selection {
            slots: targets.iter().map(|t| (t.uid >> 32) as u32).collect(),
            since: sel.since,
            until: sel.until,
            summaries: None,
            speaker: None,
            notices: crate::query::Notices::Exclude,
        };
        let sql = format!(
            r#"WITH targets(slot,lo,hi) AS (VALUES {}),
            calls AS ({})
            SELECT s.slot,c.call_at,c.status,c.failure_at,c.result_ms,p.file_path,p.action
            FROM calls c JOIN sources s ON c.session=s.id
            SEMI JOIN targets t ON s.slot=t.slot AND c.call_at BETWEEN t.lo AND t.hi
            LEFT JOIN tool_paths p ON p.slot=s.slot AND p.pos=c.call_at"#,
            ranges.join(","),
            Table::Calls.relation(&scope)
        );
        let mut stmt = self.db.prepare(&sql)?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            ensure!(!(self.cancelled)(), "request cancelled");
            let slot: u32 = row.get(0)?;
            let pos: u32 = row.get(1)?;
            let uid = self.sources[&slot].uid(pos);
            let call = calls.entry(uid).or_default();
            call.status = row.get(2)?;
            call.failure = row.get(3)?;
            call.result = row.get(4)?;
            if let Some(path) = row.get::<_, Option<String>>(5)? {
                call.paths.insert((path, row.get(6)?));
            }
        }
        Ok(calls)
    }

    pub(super) fn failure_details(
        &self,
        sel: &Selection,
        records: &mut [Value],
        count: usize,
        trace: bool,
    ) -> Result<()> {
        let by_id = sel
            .slots
            .iter()
            .map(|slot| {
                let source = &self.sources[slot];
                (source.id.as_str(), source)
            })
            .collect::<HashMap<_, _>>();
        let span = if trace { HORIZON } else { count as u32 };
        let targets = records
            .iter()
            .map(|row| -> Result<Target> {
                let s = by_id
                    .get(row["session"].as_str().context("missing session")?)
                    .context("session unavailable")?;
                let at = row["at"].as_u64().context("missing failure position")? as u32;
                let first = row["call_at"]
                    .as_u64()
                    .map(|i| i as u32)
                    .filter(|&i| i < at && at - i <= HORIZON)
                    .unwrap_or(at);
                Ok(Target {
                    uid: s.uid(at),
                    first: s.uid(if trace { first } else { at }),
                    end: s.uid(at.saturating_add(span).min(s.total.saturating_sub(1))),
                })
            })
            .collect::<Result<Vec<_>>>()?;
        let calls = self.trace_calls(sel, &targets)?;
        // The common case reads the whole page in one batch. Cap transient
        // body storage for overlapping trace windows on large pages.
        let batch = if trace { 4 } else { 100 };
        for (group, output) in targets.chunks(batch).zip(records.chunks_mut(batch)) {
            ensure!(!(self.cancelled)(), "request cancelled");
            let mut ids = group
                .iter()
                .flat_map(|t| {
                    // One sentinel bounds results whose calls are near the end of the window.
                    let more =
                        trace && (t.end as u32) + 1 < self.sources[&((t.uid >> 32) as u32)].total;
                    t.first..=t.end + i64::from(more)
                })
                .collect::<Vec<_>>();
            ids.sort_unstable();
            ids.dedup();
            let units = self.bodies(&ids)?;
            for (target, row) in group.iter().zip(output) {
                let Some(u) = units.get(&target.uid).filter(|u| visible(u, sel)) else {
                    self.failure_context(sel, row, count)?;
                    if trace {
                        row["trace"] = json!({"state":"unlinked"});
                    }
                    continue;
                };
                row["error"] = prefix(&u.body, 1024).into();
                row["clipped"] = (u.clipped || u.body.len() > 1024).into();
                let mut context = Vec::new();
                for id in target.uid + 1..=target.end {
                    if context.len() == count {
                        break;
                    }
                    if let Some(next) = units.get(&id).filter(|u| visible(u, sel)) {
                        let mut item = entry(id, next);
                        item["text"] = prefix(&next.body, 320).into();
                        if next.body.len() > 320 {
                            item["cut"] = "preview".into();
                        }
                        context.push(item);
                    }
                }
                if context.len() < count
                    && (target.end as u32) + 1 < self.sources[&((target.uid >> 32) as u32)].total
                {
                    // Old imported logs may have gaps or filtered timestamps.
                    self.failure_context(sel, row, count)?;
                } else {
                    row["context"] = context.into();
                }
                if trace {
                    row["trace"] = chain(target, sel, &units, &calls);
                }
            }
        }
        Ok(())
    }
}

fn chain(
    t: &Target,
    sel: &Selection,
    units: &HashMap<i64, Unit>,
    calls: &HashMap<i64, Call>,
) -> Value {
    let unlinked = || json!({"state":"unlinked"});
    if t.first >= t.uid {
        return unlinked();
    }
    let Some(original) = units.get(&t.first).filter(|u| visible(u, sel) && usable(u)) else {
        return unlinked();
    };
    let Some(start) = calls
        .get(&t.first)
        .filter(|c| c.status == "failed" && c.failure == Some(t.uid as u32))
    else {
        return unlinked();
    };
    let barrier = |u: &Unit| !visible(u, sel) || u.role == "user" || u.origin == "summary";
    if original.ts_ms > units[&t.uid].ts_ms
        || (t.first + 1..t.uid).any(|id| units.get(&id).is_none_or(&barrier))
    {
        return unlinked();
    }
    // Successful results have a timestamp but no retained ordinal. Do not
    // count a late response that crossed the next visible request.
    let boundary = (t.uid + 1..=t.end).find(|id| units.get(id).is_none_or(&barrier));
    let before = match boundary {
        Some(id) => units.get(&id).map_or(0, |u| u.ts_ms),
        None => units.get(&(t.end + 1)).map_or(sel.until, |u| u.ts_ms),
    }
    .min(sel.until);
    let mut attempts = Vec::new();
    let mut edits = Vec::new();
    let mut state = "no_retry_observed";
    let mut after = t.uid;
    let mut capped = false;
    for id in t.uid + 1..=t.end {
        let Some(u) = units.get(&id).filter(|u| !barrier(u)) else {
            break;
        };
        let Some(call) = calls.get(&id) else { continue };
        if u.ts_ms < units[&after].ts_ms || id <= after {
            continue;
        }
        let Some(time) = call.result.filter(|&ts| ts >= u.ts_ms && ts < before) else {
            if u.body == original.body {
                state = "inconclusive";
                break;
            }
            continue;
        };
        if u.body == original.body && usable(u) && call.paths == start.paths {
            // A change issued before this retry but finished later is not a
            // preceding intervention.
            edits.retain(|v: &Value| v["result_ms"].as_i64().is_some_and(|x| x <= u.ts_ms));
            if attempts.len() == ATTEMPTS {
                capped = true;
                break;
            }
            let mut step = json!({"call_at":id as u32,"result_ms":time,"status":call.status});
            match call.status.as_str() {
                "failed" => {
                    let Some(stop) = call
                        .failure
                        .map(|at| (id & !0xffff_ffff) | i64::from(at))
                        .filter(|&stop| stop > id && stop <= t.end)
                    else {
                        state = "inconclusive";
                        break;
                    };
                    if (id + 1..=stop).any(|at| units.get(&at).is_none_or(&barrier)) {
                        state = "inconclusive";
                        break;
                    }
                    step["failure_at"] = (stop as u32).into();
                    after = stop;
                    state = "failed_again";
                }
                "returned" => {
                    state = "retry_returned";
                }
                _ => {
                    state = "inconclusive";
                    break;
                }
            }
            attempts.push(step);
            if state == "retry_returned" {
                break;
            }
        } else if call.status == "returned" {
            for (path, action) in &call.paths {
                if !matches!(
                    action.as_str(),
                    "add" | "edit" | "write" | "delete" | "move"
                ) || (!start.paths.is_empty()
                    && !start.paths.iter().any(|(file, _)| file == path))
                {
                    continue;
                }
                if edits.len() >= CHANGES {
                    capped = true;
                    break;
                }
                edits.push(json!({"call_at":id as u32,"result_ms":time,"action":action,
                    "file_path":path,"link":if start.paths.is_empty() {"intervening"}else{"same_path"}}));
            }
        }
    }
    let mut out = json!({"state":state,"attempts":attempts,"changes":edits});
    if capped || t.end - t.uid == i64::from(HORIZON) {
        out["bounded"] = true.into();
    }
    out
}
