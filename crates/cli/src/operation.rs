use crate::convert;
use agent_whisker_core::{Context, DocumentOptions, Reader, SessionRoot, Store, Tool};
use anyhow::{Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
#[cfg(unix)]
use std::{net::Shutdown, os::unix::net::UnixStream, sync::Mutex};

pub fn scans_text(tool: Tool, args: &Value) -> bool {
    matches!(
        tool,
        Tool::LibraryGrep
            | Tool::SessionGrep
            | Tool::SessionSql
            | Tool::SessionTools
            | Tool::SessionFiles
            | Tool::SessionFailures
    ) || (tool == Tool::SessionSearch && args.get("file").is_some())
}

#[derive(Default)]
pub struct Cancellation {
    stopped: AtomicBool,
    #[cfg(unix)]
    socket: Mutex<Option<UnixStream>>,
}

impl Cancellation {
    pub fn cancel(&self) {
        self.stopped.store(true, Ordering::Release);
        #[cfg(unix)]
        if let Some(stream) = self.socket.lock().unwrap().take() {
            let _ = stream.shutdown(Shutdown::Both);
        }
    }
    pub fn stopped(&self) -> bool {
        self.stopped.load(Ordering::Acquire)
    }
    #[cfg(unix)]
    pub fn attach(&self, stream: &UnixStream) -> Result<()> {
        let mut slot = self.socket.lock().unwrap();
        ensure!(!self.stopped(), "request cancelled");
        *slot = Some(stream.try_clone()?);
        Ok(())
    }
}

// Only the two read paths Query and Review are reachable from MCP.
#[derive(Serialize, Deserialize)]
pub enum Operation {
    Query(Tool, Value),
    Review(Value),
    Status,
    Doctor,
    Projects,
    Exclusions,
    Active(Option<String>),
    Init,
    Import(PathBuf),
    FileHashes(PathBuf),
    Project(PathBuf, Option<String>),
    Exclude(PathBuf, bool),
    Remove(String, bool),
    Repair,
    Upgrade,
    Ingest(Vec<PathBuf>, DocumentOptions, bool),
    Sync(Vec<SessionRoot>),
    LinkTools(Vec<SessionRoot>),
    Archive(Option<String>, Option<String>, Vec<SessionRoot>, PathBuf),
    Restore(PathBuf, PathBuf),
    Forget(String),
}

pub struct Client {
    store: Store,
    reader: Option<Reader>,
}

impl Client {
    pub fn new(store: &Store) -> Self {
        Self {
            store: store.clone(),
            reader: None,
        }
    }

    pub fn run(&mut self, ctx: &Context, op: Operation) -> Result<Value> {
        self.run_with(ctx, op, None)
    }

    fn run_with(
        &mut self,
        ctx: &Context,
        op: Operation,
        signal: Option<&Cancellation>,
    ) -> Result<Value> {
        #[cfg(unix)]
        let _lease = match crate::local::send(&self.store, ctx, &op, signal)? {
            crate::local::Route::Reply(reply) => {
                self.reader = None;
                return Ok(reply);
            }
            crate::local::Route::Standalone(lock) => lock,
        };
        self.execute(ctx, op, &|| signal.is_some_and(Cancellation::stopped))
    }

    pub fn query(&mut self, ctx: &Context, tool: Tool, input: Value) -> Result<Value> {
        self.query_with(ctx, tool, input, None)
    }

    pub fn query_with(
        &mut self,
        ctx: &Context,
        tool: Tool,
        input: Value,
        signal: Option<&Cancellation>,
    ) -> Result<Value> {
        self.run_with(ctx, Operation::Query(tool, input), signal)
    }

    pub fn review(
        &mut self,
        ctx: &Context,
        input: Value,
        signal: Option<&Cancellation>,
    ) -> Result<Value> {
        self.run_with(ctx, Operation::Review(input), signal)
    }

    fn reader(&mut self) -> Result<&mut Reader> {
        if self.reader.is_none() {
            self.reader = Some(self.store.reader()?);
        }
        Ok(self.reader.as_mut().unwrap())
    }

    pub(super) fn execute(
        &mut self,
        ctx: &Context,
        op: Operation,
        cancelled: &dyn Fn() -> bool,
    ) -> Result<Value> {
        use Operation::*;
        let store = &self.store;
        Ok(match op {
            Review(args) => self.reader()?.retrieve_for_review(ctx, args, cancelled)?,
            Query(tool, args) => self
                .reader()?
                .call_cancellable(ctx, tool, args, cancelled)?,
            Doctor => self.reader()?.check(ctx)?,
            Status | Projects | Exclusions | Active(_) => {
                let r = self.reader()?;
                r.refresh()?;
                match op {
                    Status => r.status(ctx),
                    Projects => json!({"projects":r.projects()}),
                    Exclusions => json!({"paths":r.exclusions()?}),
                    Active(ref harness) => json!(r.main_sessions(ctx, harness.as_deref())),
                    _ => unreachable!(),
                }
            }
            Init => json!({"created":store.init()?,"database":store.file()}),
            Import(path) => json!(store.import(&path)?),
            FileHashes(path) => json!(store.import_file_hashes(&path)?),
            Project(root, name) => {
                store.project(&root, name.as_deref())?;
                json!({"root":root,"action":if name.is_some() {"add"} else {"remove"}})
            }
            Exclude(path, add) => {
                store.exclude(&path, add)?;
                json!({"path":path,"action":if add {"add"} else {"remove"}})
            }
            Remove(doc, remove) => {
                store.set_removed(&doc, &ctx.cwd, remove)?;
                json!({"doc":doc,"action":if remove {"remove"} else {"restore"}})
            }
            Repair => json!({"indexed":store.rebuild()?}),
            Upgrade => json!({"added_postings":store.upgrade_index()?}),
            Ingest(paths, opts, ocr) => {
                json!(store.ingest_with(&paths, &opts, Some(&convert::Local { ocr }))?)
            }
            LinkTools(roots) => {
                ensure!(
                    roots.iter().all(|r| ctx.agents.contains(&r.harness)),
                    "disabled harness"
                );
                store.link_tools(&roots)?
            }
            Sync(roots) => {
                ensure!(
                    roots.iter().all(|r| ctx.agents.contains(&r.harness)),
                    "disabled harness"
                );
                json!(store.sync(&roots)?)
            }
            Archive(id, harness, roots, out) => {
                let enabled = ctx
                    .agents
                    .iter()
                    .filter(|name| harness.as_ref().is_none_or(|h| *name == h))
                    .cloned()
                    .collect::<Vec<_>>();
                store.archive_sessions(&enabled, &roots, id.as_deref(), &out)?
            }
            Restore(path, out) => store.restore_sessions(&ctx.agents, &path, &out)?,
            Forget(id) => json!({"forgotten":store.forget(&id,&ctx.agents)?}),
        })
    }
}
