//! Compile a deliberately small SELECT grammar. The user's SQL is never
//! prepared. Identifiers come from a closed list, values become parameters.
use super::{Plan, Table};
use anyhow::{Context, Result, bail, ensure};
use duckdb::types::Value;
use regex::Regex;
use std::sync::LazyLock;

struct Tokens<'a>(&'a str);
impl<'a> Tokens<'a> {
    fn peek(&self) -> &'a str {
        static TOKEN: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(
                r"\A(?:[A-Za-z_][A-Za-z_0-9]*|'(?:''|[^'])*'|-?[0-9]+|<>|!=|<=|>=|[=<>*(),;])",
            )
            .unwrap()
        });
        TOKEN.find(self.0.trim_start()).map_or("", |m| m.as_str())
    }
    fn next(&mut self) -> Result<&'a str> {
        let tok = self.peek();
        ensure!(!tok.is_empty(), "unsupported or incomplete SELECT");
        self.0 = &self.0.trim_start()[tok.len()..];
        Ok(tok)
    }
    fn eat(&mut self, t: &str) -> bool {
        if !self.peek().eq_ignore_ascii_case(t) {
            return false;
        }
        self.0 = &self.0.trim_start()[t.len()..];
        true
    }
    fn require(&mut self, t: &str) -> Result<()> {
        ensure!(self.eat(t), "expected {t} in restricted SELECT");
        Ok(())
    }
    fn ident(&mut self) -> Result<String> {
        let name = self.next()?;
        ensure!(
            name.len() <= 48 && name.as_bytes()[0].is_ascii_alphabetic(),
            "expected a simple column name"
        );
        Ok(name.to_ascii_lowercase())
    }
    fn literal(&mut self) -> Result<Value> {
        let t = self.next()?;
        Ok(if t.starts_with('\'') {
            Value::Text(t[1..t.len() - 1].replace("''", "'"))
        } else if t.eq_ignore_ascii_case("true") || t.eq_ignore_ascii_case("false") {
            Value::Boolean(t.eq_ignore_ascii_case("true"))
        } else {
            Value::BigInt(
                t.parse()
                    .context("expected an integer, boolean or quoted string")?,
            )
        })
    }
}

fn quoted(name: &str) -> String {
    debug_assert!(name.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_'));
    format!("\"{name}\"")
}

pub(super) fn compile(sql: &str) -> Result<Plan> {
    let mut input = Tokens(sql);
    input.require("select")?;
    let mut columns = Vec::new();
    let mut aliases = Vec::new();
    let mut fields = Vec::new();
    if !input.eat("*") {
        loop {
            ensure!(columns.len() < 16, "at most 16 selected columns");
            let name = input.ident()?;
            let expr = if input.eat("(") {
                ensure!(
                    matches!(name.as_str(), "count" | "avg" | "sum" | "min" | "max"),
                    "unknown aggregate"
                );
                let argument = if name == "count" && input.eat("*") {
                    "*".to_owned()
                } else {
                    let distinct = name == "count" && input.eat("distinct");
                    let field = input.ident()?;
                    fields.push(field.clone());
                    format!(
                        "{}{}",
                        if distinct { "DISTINCT " } else { "" },
                        quoted(&field)
                    )
                };
                input.require(")")?;
                format!("{name}({argument})")
            } else {
                fields.push(name.clone());
                quoted(&name)
            };
            columns.push(if input.eat("as") {
                let alias = input.ident()?;
                aliases.push(alias.clone());
                format!("{expr} AS {}", quoted(&alias))
            } else {
                expr
            });
            if !input.eat(",") {
                break;
            }
        }
    }
    input.require("from")?;
    let table = match input.ident()?.as_str() {
        "sessions" => Table::Sessions,
        "messages" => Table::Messages,
        "tool_calls" => Table::Calls,
        "file_history" => Table::Files,
        "failures" => Table::Failures,
        _ => bail!("choose sessions, messages, tool_calls, file_history or failures"),
    };
    let check = |s: &str| -> Result<()> {
        ensure!(
            table.columns().contains(&s),
            "column not available in this view"
        );
        Ok(())
    };
    for field in fields {
        check(&field)?;
    }
    let mut plan = Plan::new(table);
    if !columns.is_empty() {
        plan.columns = columns.join(", ");
    }
    if input.eat("where") {
        loop {
            ensure!(plan.filters.len() < 16, "at most 16 comparisons");
            let col = input.ident()?;
            check(&col)?;
            let name = quoted(&col);
            if input.eat("is") {
                let modifier = if input.eat("not") { "NOT " } else { "" };
                input.require("null")?;
                plan.filters.push(format!("{name} IS {modifier}NULL"));
            } else {
                let op = input.next()?;
                ensure!(
                    matches!(op, "=" | "!=" | "<>" | "<" | ">" | ">=" | "<="),
                    "unsupported comparison"
                );
                plan.filters.push(format!("{name} {op} ?"));
                plan.params.push(input.literal()?);
            }
            if !input.eat("and") {
                break;
            }
        }
    }
    if input.eat("group") {
        input.require("by")?;
        loop {
            ensure!(plan.group.len() < 8, "at most 8 grouping columns");
            let col = input.ident()?;
            check(&col)?;
            plan.group.push(quoted(&col));
            if !input.eat(",") {
                break;
            }
        }
    }
    if input.eat("order") {
        input.require("by")?;
        loop {
            ensure!(plan.order.len() < 8, "at most 8 sort columns");
            let col = input.ident()?;
            if !aliases.contains(&col) {
                check(&col)?;
            }
            let order = if input.eat("desc") {
                "DESC"
            } else {
                input.eat("asc");
                "ASC"
            };
            plan.order.push(format!("{} {order}", quoted(&col)));
            if !input.eat(",") {
                break;
            }
        }
    }
    if input.eat("limit") {
        plan.limit = input.next()?.parse()?;
        ensure!((1..=200).contains(&plan.limit), "LIMIT must be 1 to 200");
    }
    input.eat(";");
    ensure!(
        input.0.trim().is_empty(),
        "only one restricted SELECT is allowed"
    );
    Ok(plan)
}
