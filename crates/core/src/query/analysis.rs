//! All four entry points share the same filtered snapshot and projections.
mod select;
mod trace;

use super::{Args, Context, Selection, Tool, View, entry, store};
use crate::{activity, iso, prefix};
use anyhow::{Context as _, Result, bail, ensure};
use duckdb::{params, params_from_iter, types::Value as Db};
use serde_json::{Value, json};
use std::{sync::mpsc, time::Duration};

#[derive(Clone, Copy, PartialEq)]
enum Table {
    Sessions,
    Messages,
    Calls,
    Files,
    Failures,
}

impl Table {
    fn columns(self) -> &'static [&'static str] {
        match self {
            Self::Sessions => &[
                "session",
                "harness",
                "cwd",
                "native_id",
                "subagent",
                "parent",
                "first_ms",
                "last_ms",
                "entries",
            ],
            Self::Messages => &[
                "session", "harness", "cwd", "at", "ts_ms", "role", "origin", "clipped", "bytes",
            ],
            Self::Files => &[
                "session",
                "harness",
                "cwd",
                "at",
                "ts_ms",
                "tool",
                "call_id",
                "status",
                "call_at",
                "failure_at",
                "result_ms",
                "file_path",
                "action",
            ],
            Self::Calls | Self::Failures => &[
                "session",
                "harness",
                "cwd",
                "at",
                "ts_ms",
                "tool",
                "call_id",
                "status",
                "call_at",
                "failure_at",
                "result_ms",
            ],
        }
    }

    fn relation(self, sel: &Selection) -> String {
        let slots = if sel.slots.is_empty() {
            "0".to_owned()
        } else {
            sel.slots
                .iter()
                .map(u32::to_string)
                .collect::<Vec<_>>()
                .join(",")
        };
        let source=format!("SELECT slot,id AS session,harness,cwd,native_id,child AS subagent,parent,first_ms,last_ms,total AS entries
            FROM sources WHERE active AND NOT removed AND harness<>'' AND slot IN ({slots})");
        if self == Self::Sessions {
            return format!("SELECT * EXCLUDE(slot) FROM ({source})");
        }
        let from = sel.since;
        let to = sel.until;
        if self == Self::Messages {
            return format!(
                r#"SELECT s.session,s.harness,s.cwd,(u.uid & 4294967295) AS "at",u.ts_ms,u.role,u.origin,u.clipped,strlen(u.body) AS bytes
                FROM units u JOIN ({source}) s ON s.slot=(u.uid >> 32)
                WHERE u.role IN ('user','assistant','tool') AND u.ts_ms >= {from} AND u.ts_ms < {to}"#
            );
        }
        let (file, join) = if self == Self::Files {
            (
                ",p.file_path,p.action",
                "JOIN tool_paths p ON p.slot=e.slot AND p.pos=e.pos",
            )
        } else {
            ("", "")
        };
        let (kind, tool, status, call, fail, result) = if self == Self::Failures {
            (
                "failed",
                "k.name",
                "'failed'",
                "k.call_pos",
                "e.pos",
                "e.ts_ms",
            )
        } else {
            (
                "call",
                "e.tool",
                "CASE WHEN k.n_calls>1 OR k.n_results>1 THEN 'ambiguous' ELSE coalesce(k.outcome,'unknown') END",
                "e.pos",
                "k.error_pos",
                "k.result_time",
            )
        };
        // Pair before applying the time window so that calls which started before
        // a failure filter can be identified. Ambiguous IDs never identify a peer.
        format!(
            r#"WITH scoped AS ({source}),
            events AS (SELECT e.* FROM tool_events e SEMI JOIN scoped USING(slot)),
            keyed AS (
                SELECT slot,call_id,count(*) FILTER(kind='call') AS n_calls,
                    count(*) FILTER(kind<>'call') AS n_results,
                    min(tool) AS name,min(pos) FILTER(kind='call') AS call_pos,
                    min(pos) FILTER(kind='failed') AS error_pos,
                    min(ts_ms) FILTER(kind<>'call') AS result_time,
                    min(kind) FILTER(kind<>'call') AS outcome
                FROM events WHERE call_id IS NOT NULL GROUP BY slot,call_id
            )
            SELECT s.session,s.harness,s.cwd,e.pos AS "at",e.ts_ms,
                {tool} AS tool,e.call_id,{status} AS status,
                {call} AS call_at,{fail} AS failure_at,{result} AS result_ms{file}
            FROM events e JOIN scoped s ON s.slot=e.slot {join}
            LEFT JOIN (SELECT slot,call_id,n_calls,n_results,
                IF(n_calls=1 AND n_results=1,name,NULL) AS name,
                IF(n_calls=1 AND n_results=1,call_pos,NULL) AS call_pos,
                IF(n_calls=1 AND n_results=1,error_pos,NULL) AS error_pos,
                IF(n_calls=1 AND n_results=1,result_time,NULL) AS result_time,outcome FROM keyed) k
                ON k.slot=e.slot AND k.call_id=e.call_id
            WHERE e.kind='{kind}' AND e.ts_ms >= {from} AND e.ts_ms < {to}"#
        )
    }
}

struct Plan {
    table: Table,
    columns: String,
    filters: Vec<String>,
    params: Vec<Db>,
    group: Vec<String>,
    order: Vec<String>,
    limit: usize,
    skip: usize,
}
impl Plan {
    fn new(table: Table) -> Self {
        Self {
            table,
            columns: "*".into(),
            filters: vec![],
            params: vec![],
            group: vec![],
            order: vec![],
            limit: 100,
            skip: 0,
        }
    }
    fn list(ctx: &Context, tool: Tool, args: &Args) -> Self {
        let table = match tool {
            Tool::SessionFiles => Table::Files,
            Tool::SessionTools => Table::Calls,
            Tool::SessionFailures => Table::Failures,
            _ => unreachable!(),
        };
        let mut plan = Self::new(table);
        for (key, v) in [
            ("lower(tool)=lower(?)", args.tool.clone()),
            ("status=?", args.status.clone()),
            ("action=?", args.action.clone()),
            (
                "file_path=?",
                args.file
                    .as_ref()
                    .map(|p| activity::normalize(&ctx.expand(p).to_string_lossy(), &ctx.cwd)),
            ),
        ] {
            if let Some(v) = v {
                plan.filters.push(key.into());
                plan.params.push(Db::Text(v));
            }
        }
        plan.order.push(
            if table == Table::Files {
                r#"ts_ms,session,"at",file_path,action"#
            } else {
                r#"ts_ms DESC,session,"at" DESC"#
            }
            .into(),
        );
        plan.limit = args.limit.unwrap_or(20);
        plan.skip = args.skip;
        plan
    }
    fn statement(&self, sel: &Selection) -> String {
        let mut sql = format!(
            "SELECT {} FROM ({}) AS data",
            self.columns,
            self.table.relation(sel)
        );
        if !self.filters.is_empty() {
            sql += &format!(" WHERE {}", self.filters.join(" AND "));
        }
        if !self.group.is_empty() {
            sql += &format!(" GROUP BY {}", self.group.join(", "));
        }
        if !self.order.is_empty() {
            sql += &format!(" ORDER BY {}", self.order.join(", "));
        }
        format!("{sql} LIMIT {} OFFSET {}", self.limit + 1, self.skip)
    }
}

fn cell(v: Db) -> Result<Value> {
    Ok(match v {
        Db::Null => Value::Null,
        Db::Boolean(x) => json!(x),
        Db::BigInt(x) => json!(x),
        Db::UInt(x) => json!(x),
        Db::Int(x) => json!(x),
        Db::UBigInt(x) => json!(x),
        Db::Double(x) => json!(x),
        Db::HugeInt(x) => serde_json::to_value(x).unwrap_or_else(|_| json!(x.to_string())),
        Db::Text(x) => Value::String(x),
        _ => bail!("unsupported result type"),
    })
}

impl View<'_> {
    pub(super) fn analyze(
        &self,
        ctx: &Context,
        tool: Tool,
        args: &Args,
        sel: &Selection,
    ) -> Result<Value> {
        let plan = if let Some(sql) = &args.sql {
            select::compile(sql)?
        } else {
            Plan::list(ctx, tool, args)
        };
        ensure!(
            self.activity || matches!(plan.table, Table::Sessions | Table::Messages),
            "run agent-whisker index upgrade to add tool history"
        );
        let statement = plan.statement(sel);
        let interrupt = self.db.interrupt_handle();
        let (done, wait) = mpsc::channel::<()>();
        // The handle belongs to this reader connection, never to the writer.
        std::thread::scope(|scope| {
            scope.spawn(move || {
                if matches!(
                    wait.recv_timeout(Duration::from_secs(5)),
                    Err(mpsc::RecvTimeoutError::Timeout)
                ) {
                    interrupt.interrupt()
                }
            });
            let result = self.run_plan(tool, args, sel, &plan, &statement);
            drop(done);
            result
        })
    }

    fn run_plan(
        &self,
        tool: Tool,
        args: &Args,
        sel: &Selection,
        plan: &Plan,
        statement: &str,
    ) -> Result<Value> {
        let mut stmt = self.db.prepare(statement)?;
        let mut rows = stmt.query(params_from_iter(plan.params.iter()))?;
        let columns = rows
            .as_ref()
            .context("missing result schema")?
            .column_names();
        ensure!(
            !columns
                .iter()
                .enumerate()
                .any(|(i, n)| columns[..i].contains(n)),
            "duplicate columns, use AS"
        );
        let mut records = Vec::new();
        let mut bytes = 0;
        let mut more = false;
        while let Some(r) = rows.next()? {
            ensure!(!(self.cancelled)(), "request cancelled");
            if records.len() == plan.limit {
                more = true;
                break;
            }
            let mut record = json!({});
            for (i, name) in columns.iter().enumerate() {
                record[name] = cell(r.get(i)?)?;
            }
            if tool != Tool::SessionSql {
                record["time"] = iso(record["ts_ms"].as_i64().context("missing time")?).into();
            }
            bytes += serde_json::to_vec(&record)?.len();
            if bytes > 65536 {
                ensure!(
                    !records.is_empty(),
                    "row exceeds 64 KiB, select fewer fields"
                );
                more = true;
                break;
            }
            records.push(record);
        }
        drop(rows);
        if tool == Tool::SessionFailures && !records.is_empty() {
            self.failure_details(sel, &mut records, args.context, args.trace)?;
            let mut total = 0;
            for (i, row) in records.iter().enumerate() {
                total += serde_json::to_vec(row)?.len();
                if total > 65536 {
                    ensure!(i > 0, "row exceeds 64 KiB, select fewer fields");
                    records.truncate(i);
                    more = true;
                    break;
                }
            }
        }
        let mut result = json!({"generation":self.generation,"rows":records,"truncated":more});
        if tool == Tool::SessionSql {
            result["columns"] = columns.into();
        }
        if more && tool != Tool::SessionSql {
            result["next_skip"] = (plan.skip + records.len()).into();
        }
        Ok(result)
    }
    fn failure_context(&self, sel: &Selection, record: &mut Value, count: usize) -> Result<()> {
        let session = record["session"].as_str().context("missing session")?;
        let source = sel
            .slots
            .iter()
            .map(|k| &self.sources[k])
            .find(|s| s.id == session)
            .context("session unavailable")?;
        let at = record["at"].as_u64().context("missing position")? as u32;
        let mut stmt=self.db.prepare_cached("SELECT * FROM units WHERE uid BETWEEN ? AND ? AND role<>'hidden' AND ts_ms>=? AND ts_ms<? ORDER BY uid LIMIT ?")?;
        let mut following = Vec::new();
        for row in stmt.query_map(
            params![
                source.uid(at),
                source.uid(u32::MAX),
                sel.since,
                sel.until,
                (count + 1) as i64
            ],
            store::unit_row,
        )? {
            let (uid, u) = row?;
            if uid as u32 == at {
                record["error"] = prefix(&u.body, 1024).into();
                record["clipped"] = (u.clipped || u.body.len() > 1024).into();
            } else {
                let mut item = entry(uid, &u);
                item["text"] = prefix(&u.body, 320).into();
                if u.body.len() > 320 {
                    item["cut"] = "preview".into();
                }
                following.push(item);
            }
        }
        record["context"] = following.into();
        Ok(())
    }
}
