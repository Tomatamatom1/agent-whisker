use crate::convert;
use agent_whisker_core::{Context, DocumentOptions, Reader, SessionRoot, Store, Tool};
use anyhow::{Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::path::PathBuf;

pub fn scans_text(tool: Tool, args: &Value) -> bool {
    matches!(tool, Tool::LibraryGrep | Tool::SessionGrep)
        || (tool == Tool::SessionSearch && args.get("file").is_some())
}

// Only Query is reachable from MCP. The local CLI sends typed operations, never SQL or shell commands.
#[derive(Serialize, Deserialize)]
pub enum Operation {
    Query(Tool, Value),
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
    Ingest(Vec<PathBuf>, DocumentOptions, bool),
    Sync(Vec<SessionRoot>),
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
        #[cfg(unix)]
        let _lease = match crate::local::send(&self.store, ctx, &op)? {
            crate::local::Route::Reply(reply) => {
                self.reader = None;
                return Ok(reply);
            }
            crate::local::Route::Standalone(lock) => lock,
        };
        self.execute(ctx, op)
    }

    pub fn query(&mut self, ctx: &Context, tool: Tool, input: Value) -> Result<Value> {
        self.run(ctx, Operation::Query(tool, input))
    }

    fn reader(&mut self) -> Result<&mut Reader> {
        if self.reader.is_none() {
            self.reader = Some(self.store.reader()?);
        }
        Ok(self.reader.as_mut().unwrap())
    }

    pub(super) fn execute(&mut self, ctx: &Context, op: Operation) -> Result<Value> {
        use Operation::*;
        let store = &self.store;
        Ok(match op {
            Query(tool, args) => self.reader()?.call(ctx, tool, args)?,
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
            Ingest(paths, opts, ocr) => {
                json!(store.ingest_with(&paths, &opts, Some(&convert::Local { ocr }))?)
            }
            Sync(roots) => {
                ensure!(
                    roots.iter().all(|r| ctx.agents.contains(&r.harness)),
                    "disabled harness"
                );
                json!(store.sync(&roots)?)
            }
            Forget(id) => json!({"forgotten":store.forget(&id,&ctx.agents)?}),
        })
    }
}
