#![forbid(unsafe_code)]

mod commands;
mod convert;
mod decision;
mod host;
#[cfg(unix)]
mod local;
mod mcp;
mod operation;
use operation::{Client, Operation as Op};

use agent_whisker_core::{Context, DocumentOptions, NotInitialized, Store, Tool};
use anyhow::{Context as _, Result};
use clap::ArgMatches;
use serde_json::{Value, json};
use std::{
    io::{self, IsTerminal, Write},
    process::ExitCode,
};

fn arg<'a>(m: &'a ArgMatches, key: &str) -> &'a str {
    m.get_one::<String>(key).expect("required CLI argument")
}

fn run(args: &ArgMatches) -> Result<Option<Value>> {
    let (name, m) = args.subcommand().context("missing subcommand")?;
    if name == "version" {
        return Ok(Some(
            json!({"version":env!("CARGO_PKG_VERSION"),"engine":"duckdb"}),
        ));
    }
    let (ctx, home) = commands::context(args)?;
    let store = Store::new(home)?;
    if name == "mcp" && m.get_flag("pi-config") {
        return Ok(Some(mcp::pi_config(&store)?));
    }
    let path = |s: &str| commands::absolute(&ctx.cwd, s);
    let execute = |op| Client::new(&store).run(&ctx, op);
    let mut value = match name {
        "init" => execute(Op::Init)?,
        "import" if m.get_flag("file-hashes") => execute(Op::FileHashes(path(arg(m, "archive"))))?,
        "import" => execute(Op::Import(path(arg(m, "archive"))))?,
        "doctor" => execute(Op::Doctor)?,
        "status" => execute(Op::Status)?,
        "project" => {
            let (op, a) = m.subcommand().unwrap();
            if op == "list" {
                execute(Op::Projects)?
            } else {
                let root = a
                    .get_one::<String>("root")
                    .map(|s| path(s))
                    .unwrap_or(ctx.cwd.clone());
                let name = a
                    .try_get_one::<String>("name")
                    .ok()
                    .flatten()
                    .map(String::as_str)
                    .or_else(|| root.file_name()?.to_str())
                    .unwrap_or("project");
                execute(Op::Project(
                    root.clone(),
                    (op == "add").then(|| name.to_owned()),
                ))?
            }
        }
        "exclude" => {
            let (op, a) = m.subcommand().unwrap();
            if op == "list" {
                execute(Op::Exclusions)?
            } else {
                execute(Op::Exclude(path(arg(a, "path")), op == "add"))?
            }
        }
        "document" => {
            let (op, a) = m.subcommand().unwrap();
            execute(Op::Remove(arg(a, "doc").into(), op == "remove"))?
        }
        "index" if m.subcommand_name() == Some("repair") => execute(Op::Repair)?,
        "index" if m.subcommand_name() == Some("upgrade") => execute(Op::Upgrade)?,
        "index" => execute(Op::Status)?,
        "ingest" => {
            let opts = DocumentOptions {
                title: m.get_one::<String>("title").cloned(),
                kind: m.get_one::<String>("kind").cloned(),
                project: (arg(m, "scope") == "project").then(|| ctx.cwd.clone()),
            };
            let paths = m
                .get_many::<String>("paths")
                .unwrap()
                .map(|s| path(s))
                .collect::<Vec<_>>();
            execute(Op::Ingest(paths, opts, m.get_flag("ocr")))?
        }
        "sessions" => {
            let (op, a) = m.subcommand().unwrap();
            match op {
                "wait" => host::wait(&store, &ctx, a)?,
                "link-tools" => execute(Op::LinkTools(commands::roots(&ctx, a)?))?,
                "sync" => execute(Op::Sync(commands::roots(&ctx, a)?))?,
                "status" => execute(Op::Status)?,
                "archive" => {
                    let harness = a.get_one::<String>("harness").cloned();
                    let roots =
                        if harness.as_deref() == Some("antigravity") && !a.contains_id("root") {
                            Vec::new()
                        } else {
                            commands::roots(&ctx, a)?
                        };
                    execute(Op::Archive(
                        a.get_one::<String>("session").cloned(),
                        harness,
                        roots,
                        path(arg(a, "out")),
                    ))?
                }
                "restore" => execute(Op::Restore(path(arg(a, "archive")), path(arg(a, "out"))))?,
                "forget" => execute(Op::Forget(arg(a, "session").into()))?,
                _ => lookup(&store, &ctx, "session", op, a)?,
            }
        }
        "service" => host::service(&store, &ctx, m)?,
        "nudge" => {
            let v = host::nudge(&store)?;
            if !args.get_flag("json") {
                return Ok(None);
            }
            v
        }
        "mcp" => {
            mcp::serve(&store, &ctx)?;
            return Ok(None);
        }
        _ => lookup(&store, &ctx, "library", name, m)?,
    };
    if let Some(obj) = value.as_object_mut() {
        obj.shift_insert(0, "schema".into(), 1.into());
    }
    Ok(Some(value))
}

fn lookup(
    store: &Store,
    ctx: &Context,
    scope: &str,
    name: &str,
    args: &ArgMatches,
) -> Result<Value> {
    let tool = if name == Tool::Retrieve.name() {
        Tool::Retrieve
    } else {
        Tool::named(&format!("{scope}_{name}")).context("unknown tool")?
    };
    let mut inputs = commands::tool_args(args, tool);
    if inputs["project"] == true {
        inputs.as_object_mut().unwrap().remove("cwd");
    }
    if inputs.get("cwd").is_some() {
        inputs["cwd"] = json!(ctx.cwd);
    }
    Client::new(store).query(ctx, tool, inputs)
}

fn plain(s: &str) -> String {
    s.chars()
        .map(|c| {
            if c.is_control() && !matches!(c, '\n' | '\t')
                || matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}')
            {
                '?'
            } else {
                c
            }
        })
        .collect()
}

fn render(value: &Value, as_json: bool) -> io::Result<()> {
    let mut out = io::stdout().lock();
    if as_json {
        return writeln!(out, "{value}");
    }
    if let Some(hits) = value["hits"].as_array() {
        if let Some(coverage) = value["coverage"].as_str() {
            writeln!(out, "Term coverage: {coverage}")?;
        }
        if hits.is_empty() {
            if let Some(n) = value["count"].as_u64() {
                writeln!(out, "{n} matches")?;
            } else {
                writeln!(out, "No matches.")?;
            }
        }
        for hit in hits {
            let id = hit
                .get("doc")
                .or_else(|| hit.get("session"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let pos = hit
                .get("at")
                .or_else(|| hit.get("chunk"))
                .or_else(|| hit.get("line"))
                .and_then(Value::as_u64);
            let title = value["docs"][id]["title"]
                .as_str()
                .or_else(|| hit["title"].as_str())
                .or_else(|| {
                    value["sessions"]
                        .as_array()?
                        .iter()
                        .find(|s| s["session"] == id)?["title"]
                        .as_str()
                })
                .unwrap_or("");
            let location = pos.map_or_else(String::new, |i| format!("#{i}"));
            let who = hit["who"]
                .as_str()
                .map_or_else(String::new, |s| format!(" · {s}"));
            let count = hit["count"]
                .as_u64()
                .map_or_else(String::new, |n| format!(" ({n})"));
            writeln!(
                out,
                "{}",
                plain(&format!("{id}{location}  {title}{who}{count}"))
            )?;
            if let Some(text) = hit["text"].as_str() {
                writeln!(out, "  {}\n", plain(text.trim()))?;
            }
            for next in ["context", "revisions"]
                .iter()
                .flat_map(|&field| hit[field].as_array().into_iter().flatten())
            {
                if let Some(text) = next["text"].as_str() {
                    let link = next["revises_at"]
                        .as_u64()
                        .map(|at| format!(" (possible revision of #{at})"))
                        .unwrap_or_default();
                    writeln!(
                        out,
                        "  #{} {}{link}  {}\n",
                        next["at"],
                        plain(next["who"].as_str().unwrap_or("")),
                        plain(text.trim())
                    )?;
                }
            }
        }
        if value["trace_limited"] == true {
            writeln!(
                out,
                "Some revisions did not fit. Increase --max-bytes to see more."
            )?;
        }
    } else if let Some(units) = value["entries"]
        .as_array()
        .or_else(|| value["chunks"].as_array())
    {
        for unit in units {
            let text = unit["text"].as_str().unwrap_or("");
            if let Some(who) = unit["who"].as_str() {
                writeln!(out, "#{}  {}", unit["at"], plain(who))?;
            }
            if out.is_terminal() {
                write!(out, "{}", plain(text))?;
            } else {
                write!(out, "{text}")?;
            }
            if unit.get("who").is_some() {
                writeln!(out)?;
            }
        }
        if let Some(next) = value.get("next") {
            writeln!(
                out,
                "\nContinue with --from {next} --offset {}",
                value["next_offset"].as_u64().unwrap_or(0)
            )?;
        }
    } else {
        writeln!(out, "{value:#}")?;
    }
    Ok(())
}

fn main() -> ExitCode {
    let args = match commands::cli().try_get_matches() {
        Ok(m) => m,
        Err(e) => {
            if e.use_stderr() && std::env::args_os().any(|arg| arg == "--json") {
                let _ = render(
                    &json!({"schema":1,"error":{"code":"Usage","message":e.to_string()}}),
                    true,
                );
            }
            let _ = e.print();
            return ExitCode::from(e.exit_code() as u8);
        }
    };
    let as_json = args.get_flag("json");
    match run(&args).and_then(|answer| {
        let Some(value) = answer else {
            return Ok(false);
        };
        render(&value, as_json)?;
        Ok(value["result"] == "timeout")
    }) {
        Ok(true) => ExitCode::from(124),
        Ok(false) => ExitCode::SUCCESS,
        Err(err)
            if err
                .downcast_ref::<io::Error>()
                .is_some_and(|e| e.kind() == io::ErrorKind::BrokenPipe) =>
        {
            ExitCode::SUCCESS
        }
        Err(err) => {
            let (code, status) = if err.is::<NotInitialized>() {
                ("NotAStore", 3)
            } else {
                ("Failed", 1)
            };
            let message = format!("{err:#}");
            if as_json && args.subcommand_name() != Some("mcp") {
                let _ = render(
                    &json!({"schema":1,"error":{"code":code,"message":message}}),
                    true,
                );
            }
            eprintln!("error: {code}: {}", plain(&message));
            ExitCode::from(status)
        }
    }
}
