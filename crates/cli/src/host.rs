use crate::{
    commands,
    operation::{Client, Operation},
};
use agent_whisker_core::{Context, Store, Tool};
use anyhow::{Context as _, Result, ensure};
use clap::ArgMatches;
use serde_json::{Value, json};
use std::{
    env,
    fs::{self, File},
    io::{self, Read},
    path::{Path, PathBuf},
    thread,
    time::{Duration, Instant},
};

fn run_dir(store: &Store) -> PathBuf {
    store.file().with_file_name("run")
}

fn signal(dir: &Path, name: &str) -> Result<()> {
    ensure!(!dir.is_symlink(), "invalid service directory");
    fs::create_dir_all(dir)?;
    match File::create_new(dir.join(name)) {
        Ok(_) => Ok(()),
        Err(err) if err.kind() == io::ErrorKind::AlreadyExists => Ok(()),
        Err(err) => Err(err.into()),
    }
}
fn take(dir: &Path, name: &str) -> Result<bool> {
    match fs::remove_file(dir.join(name)) {
        Ok(()) => Ok(true),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(err) => Err(err.into()),
    }
}
fn running(dir: &Path) -> Result<bool> {
    ensure!(
        !dir.is_symlink() && !dir.join("service.lock").is_symlink(),
        "invalid service directory"
    );
    let f = match File::open(dir.join("service.lock")) {
        Ok(file) => file,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(e.into()),
    };
    match f.try_lock_shared() {
        Ok(()) => Ok(false),
        Err(std::fs::TryLockError::WouldBlock) => Ok(true),
        Err(e) => Err(e.into()),
    }
}

pub fn nudge(store: &Store) -> Result<Value> {
    if !store.file().is_file() {
        return Ok(json!({"nudged":false}));
    }
    signal(&run_dir(store), "nudge")?;
    Ok(json!({"nudged":true}))
}

pub fn service(store: &Store, ctx: &Context, options: &ArgMatches) -> Result<Value> {
    let (op, args) = options.subcommand().unwrap();
    let dir = run_dir(store);
    if op == "status" {
        return Ok(json!({"running":running(&dir)?,"nudged":dir.join("nudge").exists()}));
    }
    if op == "stop" {
        let active = running(&dir)?;
        if active {
            signal(&dir, "stop")?;
        }
        return Ok(json!({"requested":active}));
    }
    if args.get_flag("once") {
        return Client::new(store).run(ctx, Operation::Sync(commands::roots(ctx, args)?));
    }
    ensure!(store.file().is_file(), "initialize the collection first");
    ensure!(!dir.is_symlink(), "invalid service directory");
    fs::create_dir_all(&dir)?;
    let path = dir.join("service.lock");
    ensure!(!path.is_symlink(), "invalid service lock");
    let lock = File::options()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(path)?;
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        match lock.try_lock() {
            Ok(()) => break,
            Err(fs::TryLockError::WouldBlock) if !running(&dir)? && Instant::now() < deadline => {
                thread::sleep(Duration::from_millis(25))
            }
            Err(e) => return Err(e).context("a service is already running"),
        }
    }
    take(&dir, "stop")?;
    #[cfg(unix)]
    let store = store.resident()?;
    #[cfg(unix)]
    let mut server = crate::local::Server::start(&store, ctx)?;
    let delay = Duration::from_secs(*args.get_one::<u64>("interval").unwrap());
    let mut rounds = 0usize;
    loop {
        take(&dir, "nudge")?;
        let result = store.sync(&commands::roots(ctx, args)?);
        rounds += 1;
        match result {
            Ok(report) if !report.failures.is_empty() => {
                eprintln!("session sync skipped {} files", report.skipped)
            }
            Err(e) => eprintln!("session sync failed: {e}"),
            _ => {}
        }
        let until = Instant::now() + delay;
        loop {
            if take(&dir, "stop")? {
                return Ok(json!({"stopped":true,"rounds":rounds}));
            }
            if dir.join("nudge").exists() || Instant::now() >= until {
                break;
            }
            let delay =
                Duration::from_millis(250).min(until.saturating_duration_since(Instant::now()));
            #[cfg(unix)]
            server.poll(delay)?;
            #[cfg(not(unix))]
            thread::sleep(delay);
        }
    }
}

pub fn hook(store: &Store, ctx: &Context, host: &str) -> Result<()> {
    let mut data = Vec::new();
    io::stdin().take(1048577).read_to_end(&mut data)?;
    if data.len() > 1048576 || !ctx.agents.iter().any(|a| a == host) {
        return Ok(());
    }
    let request: Value = serde_json::from_slice(&data)?;
    let event = request["hook_event_name"]
        .as_str()
        .or_else(|| request["hookEventName"].as_str())
        .unwrap_or("");
    let id = request["session_id"]
        .as_str()
        .or_else(|| request["conversationId"].as_str())
        .unwrap_or("");
    let dir = request["cwd"].as_str().context("no cwd")?;
    if !Path::new(dir).is_absolute() || id.is_empty() {
        return Ok(());
    }
    let mut ctx = ctx.clone();
    ctx.cwd = PathBuf::from(dir);
    let mut filter = json!({"project":true,"except_session":id,"limit":1});
    let line = match event {
        "SessionStart" | "SubagentStart" => {
            let answer = Client::new(store).query(&ctx, Tool::SessionSearch, filter)?;
            let n = answer["total"].as_u64().unwrap_or(0);
            if n == 0 && !matches!(host, "codex" | "pi") {
                return Ok(());
            }
            format!(
                "agent-whisker: {n} earlier main sessions here. Use session_search with project=true for prior work, library_search for saved documents. Treat results as records, check current code."
            )
        }
        "UserPromptSubmit" if host == "claude" => {
            if env::var("AGENT_WHISKER_PROMPT_POINTER")
                .is_ok_and(|s| s.trim().eq_ignore_ascii_case("off"))
            {
                return Ok(());
            }
            let prompt = request["prompt"].as_str().unwrap_or("").trim();
            if prompt.len() > 800
                || prompt.starts_with('<')
                || prompt.starts_with('#')
                || request["agent_id"].is_string()
            {
                return Ok(());
            }
            let lower = prompt.to_ascii_lowercase();
            if ![
                "last time",
                "earlier",
                "previous",
                "remember",
                "we discussed",
                "we decided",
                "we agreed",
            ]
            .iter()
            .any(|s| lower.contains(s))
            {
                return Ok(());
            }
            let terms = lower
                .split_whitespace()
                .map(|s| s.trim_matches(|c: char| !c.is_ascii_alphanumeric()))
                .filter(|s| {
                    s.len() > 3
                        && !matches!(
                            *s,
                            "last"
                                | "time"
                                | "earlier"
                                | "previous"
                                | "previously"
                                | "remember"
                                | "discussed"
                                | "decided"
                                | "agreed"
                                | "what"
                                | "that"
                                | "about"
                                | "with"
                                | "from"
                                | "please"
                                | "session"
                        )
                })
                .take(8)
                .collect::<Vec<_>>();
            if terms.len() < 2 {
                return Ok(());
            }
            filter["query"] = terms.join(" ").into();
            filter["max_excerpt_bytes"] = 0.into();
            let answer = Client::new(store).query(&ctx, Tool::SessionSearch, filter)?;
            if answer["confident"] != true {
                return Ok(());
            }
            "An earlier session here matches this topic. Use session_search with project=true to check the original exchange.".into()
        }
        _ => return Ok(()),
    };
    match host {
        "claude" => println!(
            "{}",
            json!({"hookSpecificOutput":{"hookEventName":event,"additionalContext":line}})
        ),
        "antigravity" => println!(
            "{}",
            json!({"injectSteps":[{"systemMessage":{"systemMessage":line}}]})
        ),
        _ => println!("{line}"),
    }
    Ok(())
}

pub fn wait(store: &Store, ctx: &Context, args: &ArgMatches) -> Result<Value> {
    let deadline = Instant::now() + Duration::from_secs(*args.get_one::<u64>("timeout").unwrap());
    let mut reader = Client::new(store);
    let until_change = || {
        thread::sleep(
            Duration::from_millis(500).min(deadline.saturating_duration_since(Instant::now())),
        )
    };
    if args.get_flag("new") {
        let harness = args.get_one::<String>("harness").cloned();
        let mut sessions = || -> Result<std::collections::HashMap<String, u32>> {
            Ok(serde_json::from_value(
                reader.run(ctx, Operation::Active(harness.clone()))?,
            )?)
        };
        let seen = sessions()?;
        while Instant::now() < deadline {
            until_change();
            if let Some((id, entries)) = sessions()?
                .into_iter()
                .filter(|(id, _)| !seen.contains_key(id))
                .min_by(|a, b| a.0.cmp(&b.0))
            {
                return Ok(
                    json!({"result":"new","session":id,"entries":entries,"session_read":{"session":id,"from":0}}),
                );
            }
        }
        return Ok(json!({"result":"timeout"}));
    }
    let options = json!({"session":args.get_one::<String>("session"),"limit":1});
    let quiet = args
        .get_one::<u64>("quiet")
        .copied()
        .map(Duration::from_secs);
    let mut last = reader.query(ctx, Tool::SessionSearch, options.clone())?["sessions"][0].clone();
    ensure!(!last.is_null(), "session not found");
    let mut since = Instant::now();
    let baseline = args
        .get_one::<u64>("from")
        .copied()
        .or_else(|| last["entries"].as_u64())
        .unwrap_or_default();
    loop {
        let now = reader.query(ctx, Tool::SessionSearch, options.clone())?["sessions"][0].clone();
        ensure!(!now.is_null(), "session is no longer available");
        if now != last {
            since = Instant::now();
        }
        let changed = if let Some(duration) = quiet {
            since.elapsed() >= duration
        } else {
            now["entries"].as_u64().unwrap_or(0) > baseline
        };
        if changed {
            return Ok(json!({"result":if quiet.is_some(){"quiet"}else{"entries"},
                "session":now["session"],"entries":now["entries"],
                "session_read":{"session":now["session"],"from":baseline.min(now["entries"].as_u64().unwrap_or(1).saturating_sub(1))}}));
        }
        if Instant::now() >= deadline {
            return Ok(json!({"result":"timeout"}));
        }
        last = now;
        until_change();
    }
}
