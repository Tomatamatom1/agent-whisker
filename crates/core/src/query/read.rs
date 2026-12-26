use super::{Args, Reader, Selection, Tool, entry, metadata, store};
use crate::{Source, Unit, prefix};
use anyhow::{Context, Result, ensure};
use duckdb::params;
use serde_json::{Value, json};

fn render(session: bool, uid: i64, unit: &Unit, text: &str) -> Value {
    let mut value = if session {
        entry(uid, unit)
    } else {
        json!({"chunk":uid as u32,"section":unit.section,"start_byte":unit.byte_start,"heading":unit.heading})
    };
    value["text"] = text.into();
    value
}

impl Reader {
    pub(super) fn read(&self, tool: Tool, args: &Args, sel: &Selection) -> Result<Value> {
        let session = tool.sessions();
        let id = sel.slots.iter().next().context("not found in this scope")?;
        let current = &self.sources[id];
        let historical;
        let source = if let Some(version) = args.version.as_ref().filter(|v| *v != &current.version)
        {
            historical = store::load_sources(&self.db, false)?;
            historical
                .values()
                .filter(|s| s.id == current.id && s.version == *version && s.scope == current.scope)
                .max_by_key(|s| s.slot)
                .context("unknown document version")?
        } else {
            current
        };
        let mut result = metadata(source);
        ensure!(args.page.is_none() || source.pdf(), "page requires a PDF");
        let section = args.page.map(|n| n - 1).or(args.section);
        if !session && args.outline {
            result["outline"] = json!(self.outline(source)?);
            if args.chunk.is_none() && args.from.is_none() && section.is_none() {
                return Ok(result);
            }
        }
        let start = args.at.or(args.from).or(args.chunk).unwrap_or_default();
        ensure!(start < source.total, "position exceeds the available units");
        let last = source.total - 1;
        let (lo, hi) = if let Some(section) = section {
            let (first, end): (Option<i64>, Option<i64>) = self.db.query_row(
                "SELECT min(uid),max(uid) FROM units WHERE uid BETWEEN ? AND ? AND section=?",
                params![source.uid(0), source.uid(last), section],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            (
                first.context("no such section")? as u32,
                end.context("no such section")? as u32,
            )
        } else if let Some(n) = args.tail {
            let mut rows = self.db.prepare_cached(
                "SELECT uid,role,origin FROM units WHERE uid BETWEEN ? AND ? ORDER BY uid DESC",
            )?;
            let mut rows = rows.query(params![source.uid(0), source.uid(last)])?;
            let mut found = 0;
            let mut lo = last;
            while let Some(row) = rows.next()? {
                let speaker = super::speaker(&row.get::<_, String>(1)?, &row.get::<_, String>(2)?);
                if sel.accepts(speaker, 0) {
                    lo = row.get::<_, i64>(0)? as u32;
                    found += 1;
                    if found == n {
                        break;
                    }
                }
            }
            (lo, last)
        } else if args.whole || args.from.is_some() || (session && args.at.is_none()) {
            (
                start,
                args.after
                    .map_or(last, |n| start.saturating_add(n).min(last)),
            )
        } else {
            (start, start)
        };
        let (lo, hi) = (
            lo.saturating_sub(args.before.unwrap_or(0)),
            if args.from.is_some() || args.whole || (session && args.at.is_none()) {
                hi
            } else {
                hi.saturating_add(args.after.unwrap_or(0)).min(last)
            },
        );
        let mut budget = args.max_bytes.unwrap_or(if session { 8192 } else { 16384 });
        let focus = args.at.or(args.chunk).or_else(|| args.tail.map(|_| hi));
        let mut at = lo;
        if let Some(focus) = focus.filter(|&n| n > lo) {
            // Reserve the requested hit before fitting earlier context.
            let mut remaining = budget;
            let mut stmt=self.db.prepare_cached(
                "SELECT uid,role,origin,strlen(body) FROM units WHERE uid BETWEEN ? AND ? ORDER BY uid DESC"
            )?;
            let mut rows = stmt.query(params![source.uid(lo), source.uid(focus)])?;
            let mut kept = 0;
            while let Some(row) = rows.next()? {
                let ordinal = row.get::<_, i64>(0)? as u32;
                let speaker = super::speaker(&row.get::<_, String>(1)?, &row.get::<_, String>(2)?);
                if args.at != Some(ordinal) && !sel.accepts(speaker, 0) {
                    continue;
                }
                let mut size = row.get::<_, i64>(3)? as usize;
                if session && args.outline {
                    size = size.min(120);
                }
                if size > remaining || kept == 1000 {
                    at = if kept == 0 { ordinal } else { ordinal + 1 };
                    result["omitted_before"] = (at - lo).into();
                    break;
                }
                kept += 1;
                remaining -= size;
            }
        }
        let mut items = Vec::new();
        let mut next = None;
        'page: while at <= hi {
            let end = at.saturating_add(255).min(hi);
            let mut stmt = self
                .db
                .prepare_cached("SELECT * FROM units WHERE uid BETWEEN ? AND ? ORDER BY uid")?;
            let rows = stmt.query_map(params![source.uid(at), source.uid(end)], store::unit_row)?;
            for row in rows {
                let (uid, unit) = row?;
                let ordinal = uid as u32;
                if unit.role == "hidden"
                    || (args.at != Some(ordinal) && !sel.accepts(unit.speaker(), unit.ts_ms))
                {
                    continue;
                }
                let body = if session && args.outline {
                    prefix(&unit.body, 120)
                } else {
                    &unit.body
                };
                let offset = if ordinal == start { args.offset } else { 0 };
                let rest = body.get(offset..).context("invalid UTF-8 offset")?;
                ensure!(offset == 0 || !rest.is_empty(), "offset at end of entry");
                let part = prefix(rest, budget);
                if items.len() >= 1000 || (part.is_empty() && !rest.is_empty()) {
                    ensure!(!items.is_empty(), "max_bytes cannot fit one character");
                    next = Some((ordinal, offset));
                    break 'page;
                }
                let mut item = render(session, uid, &unit, part);
                if source.pdf() {
                    item["page"] = (unit.section + 1).into();
                }
                if offset > 0 {
                    item["offset"] = offset.into();
                }
                budget -= part.len();
                if part.len() < rest.len() {
                    item["cut"] = true.into();
                    item["bytes"] = unit.body.len().into();
                    items.push(item);
                    next = Some((ordinal, offset + part.len()));
                    break 'page;
                }
                items.push(item);
            }
            at = end + 1;
        }
        if let Some((ordinal, offset)) = next {
            result["next"] = if session {
                ordinal.into()
            } else {
                ordinal.to_string().into()
            };
            if offset != 0 {
                result["next_offset"] = offset.into();
            }
            result["truncated"] = true.into();
        }
        if session {
            result["total"] = source.total.into();
            result["entries"] = items.into();
        } else {
            result["total"] = source.total.into();
            result["chunks"] = items.into();
        }
        Ok(result)
    }

    fn outline(&self, source: &Source) -> Result<Vec<Value>> {
        Ok(self
            .db
            .prepare_cached(
                "SELECT section,min(uid),first(heading ORDER BY uid) FROM units
                WHERE uid BETWEEN ? AND ? GROUP BY section ORDER BY section LIMIT 1000",
            )?
            .query_map(params![source.uid(0), source.uid(u32::MAX)], |r| {
                let at = r.get::<_, i64>(1)? as u32;
                Ok(json!({"section":r.get::<_,u32>(0)?,"chunk":at,"title":r.get::<_,String>(2)?}))
            })?
            .collect::<duckdb::Result<_>>()?)
    }
}
