use agent_whisker_core::{Context, HARNESS_NAMES, SessionRoot, Tool};
use anyhow::{Result, ensure};
use clap::{Arg, ArgAction, ArgMatches, Command};
use serde_json::{Value, json};
use std::{
    env,
    path::{Path, PathBuf},
};

fn flag(name: &'static str) -> Arg {
    Arg::new(name).long(name).action(ArgAction::SetTrue)
}
fn option(name: &'static str) -> Arg {
    Arg::new(name).long(name).value_name(name.to_uppercase())
}
fn positional(name: &'static str) -> Arg {
    Arg::new(name)
        .required(true)
        .value_name(name.to_uppercase())
}

fn retrieval(tool: Tool) -> Command {
    let definition = tool.definition();
    let name = tool
        .name()
        .split_once('_')
        .map_or(tool.name(), |(_, op)| op);
    let mut cmd = Command::new(name).about(definition["description"].as_str().unwrap());
    if name == "search" {
        cmd = cmd.arg(Arg::new("terms").num_args(0..=8).value_name("QUERY"));
    }
    if tool == Tool::SessionSearch {
        cmd = cmd.arg(flag("no-subagents").conflicts_with("subagents").hide(true));
    }
    for (key, spec) in definition["inputSchema"]["properties"].as_object().unwrap() {
        if key == "cwd" {
            continue;
        }
        if matches!(key.as_str(), "pattern" | "doc" | "sql")
            || (key == "query" && tool == Tool::Retrieve)
            || (key == "session" && tool == Tool::SessionRead)
        {
            cmd = cmd.arg(Arg::new(key.as_str()).required(true));
            continue;
        }
        let mut arg = Arg::new(key.as_str()).long(key.replace('_', "-"));
        if let Some(desc) = spec["description"].as_str() {
            arg = arg.help(desc);
        }
        if let Some(vals) = spec["enum"].as_array() {
            arg = arg.value_parser(clap::builder::PossibleValuesParser::new(
                vals.iter().filter_map(Value::as_str),
            ));
        }
        arg = match spec["type"].as_str() {
            Some("boolean") => arg
                .action(ArgAction::Set)
                .num_args(0..=1)
                .require_equals(true)
                .default_missing_value("true")
                .value_parser(["true", "false"]),
            Some("array") if key == "fields" => arg.action(ArgAction::Append).value_delimiter(','),
            Some("array") => arg.action(ArgAction::Append),
            Some("integer") => arg.value_parser(clap::value_parser!(u64)),
            _ => arg,
        };
        if key == "fixed" {
            arg = arg.short('F');
        }
        if key == "ignore_case" {
            arg = arg.short('i');
        }
        if key == "word" {
            arg = arg.short('w');
        }
        cmd = cmd.arg(arg);
    }
    cmd
}

pub fn tool_args(m: &ArgMatches, tool: Tool) -> Value {
    let mut args = json!({});
    for (key, spec) in tool.definition()["inputSchema"]["properties"]
        .as_object()
        .unwrap()
    {
        // The global --cwd already supplies the project context for retrieve.
        // Keep mixed document retrieval when a CLI caller changes directory.
        if !m.contains_id(key) || (tool == Tool::Retrieve && key == "cwd") {
            continue;
        }
        args[key] = match spec["type"].as_str() {
            Some("integer") => json!(m.get_one::<u64>(key)),
            Some("boolean") => json!(m.get_one::<String>(key).unwrap() == "true"),
            Some("array") => json!(m.get_many::<String>(key).unwrap().collect::<Vec<_>>()),
            _ => json!(m.get_one::<String>(key)),
        };
    }
    if tool == Tool::SessionSearch && m.get_flag("no-subagents") {
        args["subagents"] = false.into();
    }
    if matches!(tool, Tool::LibrarySearch | Tool::SessionSearch)
        && let Some(terms) = m.get_many::<String>("terms")
    {
        let mut queries = terms.cloned().map(Value::from).collect::<Vec<_>>();
        if let Some(extra) = args["queries"].as_array() {
            queries.extend_from_slice(extra);
        }
        args["queries"] = queries.into();
    }
    args
}

fn collection(name: &'static str) -> Command {
    Command::new(name)
        .arg(option("harness").value_parser(HARNESS_NAMES))
        .arg(
            option("root")
                .requires("harness")
                .help("Explicit directory of a single harness"),
        )
}

pub fn cli() -> Command {
    Command::new("agent-whisker")
        .about("Local Chinese and English retrieval for documents and coding sessions, powered by DuckDB")
        .version(env!("CARGO_PKG_VERSION"))
        .subcommand_required(true)
        .arg_required_else_help(true)
        .arg(
            option("home")
                .global(true)
                .env("AGENT_WHISKER_HOME")
                .help("DuckDB directory, default ~/.agent-whisker-duckdb"),
        )
        .arg(
            option("cwd")
                .global(true)
                .help("Working directory and session scope"),
        )
        .arg(flag("json").global(true).help("Emit a single JSON object"))
        .subcommand(Command::new("init").about("Create an empty collection"))
        .subcommand(Command::new("version").about("Print the native version"))
        .subcommand(Command::new("status").about("Show visible document and session counts"))
        .subcommand(
            Command::new("import")
                .about("Read an offline 0.3 transfer file into an empty collection")
                .arg(flag("file-hashes").help(
                    "Only link missing source hashes for matching imported document versions",
                ))
                .arg(positional("archive")),
        )
        .subcommand(Command::new("doctor").about("Check collection consistency"))
        .subcommand(
            Command::new("project")
                .about("Manage project roots")
                .subcommand_required(true)
                .subcommand(
                    Command::new("add")
                        .arg(Arg::new("root"))
                        .arg(option("name")),
                )
                .subcommand(Command::new("remove").arg(Arg::new("root")))
                .subcommand(Command::new("list")),
        )
        .subcommand(
            Command::new("exclude")
                .about("Exclude a path from future collection")
                .subcommand_required(true)
                .subcommand(Command::new("add").arg(positional("path")))
                .subcommand(Command::new("remove").arg(positional("path")))
                .subcommand(Command::new("list")),
        )
        .subcommand(
            Command::new("ingest")
                .about("Index text, PDF, HTML and office files or directories")
                .arg(flag("ocr").help("Also read images with local English Tesseract"))
                .arg(positional("paths").num_args(1..))
                .arg(option("kind").value_parser(["note", "paper", "skill", "web"]))
                .arg(option("title"))
                .arg(
                    option("scope")
                        .value_parser(["project", "user"])
                        .default_value("user"),
                ),
        )
        .subcommand(
            Command::new("document")
                .about("Hide or restore a document")
                .subcommand_required(true)
                .subcommand(Command::new("remove").arg(positional("doc")))
                .subcommand(Command::new("restore").arg(positional("doc"))),
        )
        .subcommand(
            Command::new("index")
                .about("Inspect, upgrade or repair the search index")
                .subcommand(Command::new("upgrade").about("Add missing Chinese and tool indexes to stored text in place"))
                .subcommand(Command::new("repair"))
                .subcommand(Command::new("status")),
        )
        .subcommands(
            [
                Tool::Retrieve,
                Tool::LibrarySearch,
                Tool::LibraryCatalog,
                Tool::LibraryRead,
                Tool::LibraryGrep,
            ]
            .map(retrieval),
        )
        .subcommand(
            Command::new("sessions")
                .about("Collect and search coding sessions")
                .subcommand_required(true)
                .subcommand(collection("sync").about("Collect changed logs"))
                .subcommand(collection("link-tools").about("Recover pairing IDs from matching logs without reindexing text"))
                .subcommand(collection("archive")
                    .about("Back up exact unredacted local logs, including child sessions, to a new private zstd file")
                    .arg(Arg::new("session").required_unless_present("all").conflicts_with("all"))
                    .arg(flag("all").help("All enabled sessions, limited by --harness if given"))
                    .arg(option("out").required(true)))
                .subcommand(Command::new("restore")
                    .about("Verify a backup, extract to a new private directory and index without replacing sessions")
                    .arg(positional("archive")).arg(option("out").required(true)))
                .subcommand(
                    Command::new("wait")
                        .about("Wait for a change in the published collection")
                        .arg(
                            Arg::new("session")
                                .required_unless_present("new")
                                .conflicts_with("new"),
                        )
                        .arg(flag("new"))
                        .arg(
                            option("harness")
                                .requires("new")
                                .value_parser(HARNESS_NAMES),
                        )
                        .arg(
                            option("from")
                                .requires("session")
                                .value_parser(clap::value_parser!(u64)),
                        )
                        .arg(
                            option("quiet")
                                .requires("session")
                                .value_parser(clap::value_parser!(u64).range(1..=7200)),
                        )
                        .arg(
                            option("timeout")
                                .default_value("600")
                                .value_parser(clap::value_parser!(u64).range(1..=7200)),
                        ),
                )
                .subcommand(
                    Command::new("forget")
                        .arg(positional("session"))
                        .arg(flag("yes").required(true)),
                )
                .subcommand(Command::new("status"))
                .subcommands(
                    [
                        Tool::SessionSearch,
                        Tool::SessionRead,
                        Tool::SessionGrep,
                        Tool::SessionStats,
                        Tool::SessionTools,
                        Tool::SessionFiles,
                        Tool::SessionFailures,
                        Tool::SessionSql,
                    ]
                    .map(retrieval),
                ),
        )
        .subcommand(Command::new("nudge").about("Signal the running session collector"))
        .subcommand(
            Command::new("service")
                .about("Foreground session collector")
                .subcommand_required(true)
                .subcommand(
                    collection("run").arg(flag("once")).arg(
                        option("interval")
                            .default_value("60")
                            .value_parser(clap::value_parser!(u64).range(1..=86400)),
                    ),
                )
                .subcommand(Command::new("status"))
                .subcommand(Command::new("stop")),
        )
        .subcommand(
            Command::new("mcp")
                .about("Serve read-only retrieval on stdio")
                .arg(
                    flag("pi-config")
                        .help("Print a pi mcp.json entry for this executable and store, then exit"),
                ),
        )
}

pub fn absolute(root: &Path, s: &str) -> PathBuf {
    root.join(s)
}

fn variable(key: &str) -> Option<String> {
    env::var(key).ok().filter(|s| !s.trim().is_empty())
}

pub fn context(args: &ArgMatches) -> Result<(Context, PathBuf)> {
    let user = env::home_dir().ok_or_else(|| anyhow::anyhow!("missing home directory"))?;
    let current = env::current_dir()?;
    let cwd = args
        .get_one::<String>("cwd")
        .map(|s| absolute(&current, s))
        .unwrap_or_else(|| current.clone());
    let data = match args.get_one::<String>("home") {
        Some(s) if args.value_source("home") == Some(clap::parser::ValueSource::EnvVariable) => {
            ensure!(
                Path::new(s).is_absolute(),
                "AGENT_WHISKER_HOME must be absolute"
            );
            PathBuf::from(s)
        }
        Some(s) => absolute(&current, s),
        None => user.join(".agent-whisker-duckdb"),
    };
    let mut ctx = Context::new(cwd, user);
    if let Some(list) = variable("AGENT_WHISKER_AGENTS").filter(|s| s != "all") {
        let mut enabled = Vec::new();
        for name in list.split(',').map(str::trim) {
            ensure!(HARNESS_NAMES.contains(&name), "unknown agent: {name}");
            if !enabled.iter().any(|s| s == name) {
                enabled.push(name.into());
            }
        }
        ctx.agents = enabled;
    }
    Ok((ctx, data))
}

pub fn roots(ctx: &Context, args: &ArgMatches) -> Result<Vec<SessionRoot>> {
    let filter = args.get_one::<String>("harness");
    if let Some(h) = filter {
        ensure!(ctx.agents.contains(h), "this harness is disabled");
    }
    if let Some(path) = args.get_one::<String>("root") {
        return Ok(vec![SessionRoot {
            harness: filter.unwrap().clone(),
            path: absolute(&ctx.cwd, path),
        }]);
    }
    let mut roots = Vec::new();
    for agent in &ctx.agents {
        if filter.is_some_and(|f| f != agent) {
            continue;
        }
        let expand = |s: &str| {
            if let Some(rel) = s.strip_prefix("~/") {
                ctx.home.join(rel)
            } else {
                ctx.home.join(s)
            }
        };
        let base = |key: &str, default: &str| {
            variable(key)
                .map(|s| expand(&s))
                .unwrap_or_else(|| ctx.home.join(default))
        };
        let path = match agent.as_str() {
            "claude" => base("CLAUDE_CONFIG_DIR", ".claude").join("projects"),
            "codex" => base("CODEX_HOME", ".codex").join("sessions"),
            "pi" => variable("PI_CODING_AGENT_SESSION_DIR")
                .map(|s| expand(&s))
                .unwrap_or_else(|| base("PI_CODING_AGENT_DIR", ".pi/agent").join("sessions")),
            "dsh" => base("DSH_HOME", ".dsh").join("sessions"),
            "antigravity" if filter.is_some() => {
                anyhow::bail!("use --root for exported Antigravity JSONL")
            }
            _ => continue,
        };
        if path.is_dir() || filter.is_some() {
            roots.push(SessionRoot {
                harness: agent.clone(),
                path,
            });
        }
    }
    Ok(roots)
}
