//! Private per-collection transport. One round trip per command avoids holding
//! database locks in idle clients. Never replay a command after a broken reply.
use crate::operation::{Cancellation, Client, Operation, scans_text};
use agent_whisker_core::{Context, Store};
use anyhow::{Context as _, Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    fs,
    io::{self, Read, Write},
    net::Shutdown,
    os::unix::{
        fs::{FileTypeExt, MetadataExt, PermissionsExt},
        net::{UnixListener, UnixStream},
    },
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

type Reply = std::result::Result<Value, String>;
const MAX: u64 = 2 * 1024 * 1024;

#[derive(Serialize, Deserialize)]
struct Request(Context, Operation);

fn socket(store: &Store) -> PathBuf {
    store.file().with_file_name("run").join("db.sock")
}

fn private(path: &Path, owner: u32) -> Result<()> {
    let meta = fs::symlink_metadata(path)?;
    ensure!(
        meta.is_dir() && meta.uid() == owner && meta.mode() & 0o077 == 0,
        "service directory must be private"
    );
    Ok(())
}

fn connect(store: &Store, path: &Path) -> Result<Option<UnixStream>> {
    let meta = match fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    let owner = fs::symlink_metadata(store.file())?.uid();
    ensure!(
        meta.file_type().is_socket() && meta.uid() == owner,
        "invalid local service socket"
    );
    private(path.parent().unwrap(), owner)?;
    match UnixStream::connect(path) {
        Ok(stream) => Ok(Some(stream)),
        Err(e)
            if matches!(
                e.kind(),
                io::ErrorKind::ConnectionRefused | io::ErrorKind::NotFound
            ) =>
        {
            Ok(None)
        }
        Err(e) => Err(e.into()),
    }
}

pub enum Route {
    Reply(Value),
    Standalone(Option<fs::File>),
}

pub fn send(
    store: &Store,
    ctx: &Context,
    op: &Operation,
    cancel: Option<&Cancellation>,
) -> Result<Route> {
    let path = socket(store);
    let started = Instant::now();
    let mut stream = loop {
        ensure!(
            !cancel.is_some_and(Cancellation::stopped),
            "request cancelled"
        );
        if let Some(s) = connect(store, &path)? {
            break s;
        }
        // Do not let a standalone reader win DuckDB's lock between service
        // startup and socket publication, including recovery after a crash.
        let lock = path.with_file_name("service.lock");
        ensure!(!lock.is_symlink(), "invalid service lock");
        match fs::File::open(&lock) {
            Ok(f) => match f.try_lock_shared() {
                Ok(()) => return Ok(Route::Standalone(Some(f))),
                Err(fs::TryLockError::WouldBlock) => {}
                Err(e) => return Err(e.into()),
            },
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Route::Standalone(None)),
            Err(e) => return Err(e.into()),
        }
        ensure!(
            started.elapsed() < Duration::from_secs(15),
            "local service is starting or unavailable"
        );
        thread::sleep(Duration::from_millis(25));
    };
    let body = serde_json::to_vec(&(ctx, op))?;
    ensure!(body.len() as u64 <= MAX, "local request too large");
    if let Some(signal) = cancel {
        signal.attach(&stream)?;
    }
    stream.set_write_timeout(Some(Duration::from_secs(10)))?;
    stream.write_all(&body)?;
    stream.shutdown(Shutdown::Write)?;
    let mut reply = Vec::new();
    stream.read_to_end(&mut reply)?;
    let reply: Reply =
        serde_json::from_slice(&reply).context("local service closed before replying")?;
    Ok(Route::Reply(reply.map_err(anyhow::Error::msg)?))
}

fn receive(stream: &UnixStream, host: &Context) -> Result<Request> {
    stream.set_read_timeout(Some(Duration::from_secs(5)))?;
    let mut bytes = Vec::new();
    stream.take(MAX + 1).read_to_end(&mut bytes)?;
    ensure!(bytes.len() as u64 <= MAX, "local request too large");
    let Request(mut ctx, op) = serde_json::from_slice(&bytes)?;
    ensure!(ctx.cwd.is_absolute(), "invalid working directory");
    ctx.home.clone_from(&host.home);
    ctx.agents.retain(|name| host.agents.contains(name));
    Ok(Request(ctx, op))
}

fn respond(mut stream: UnixStream, result: Result<Value>) {
    let reply: Reply = result.map_err(|e| format!("{e:#}"));
    if let Ok(bytes) = serde_json::to_vec(&reply) {
        let _ = stream.set_write_timeout(Some(Duration::from_secs(15)));
        let _ = stream.write_all(&bytes);
    }
}

type Work = (UnixStream, Request);

fn read_requests(store: &Store, queue: mpsc::Receiver<Work>, quit: &AtomicBool) {
    let mut reader = Client::new(store);
    for (stream, Request(ctx, op)) in queue {
        if quit.load(Ordering::Acquire) {
            break;
        }
        // A request always ends with a write half-close. Probe the reply side
        // without sending data, so an abandoned scan can release its reader.
        let cancelled = || {
            quit.load(Ordering::Acquire)
                || matches!(
                    (&stream).write(&[]),
                    Err(e) if matches!(e.kind(), io::ErrorKind::BrokenPipe | io::ErrorKind::ConnectionReset | io::ErrorKind::NotConnected)
                )
        };
        let result = reader.execute(&ctx, op, &cancelled);
        respond(stream, result);
    }
}

pub struct Server {
    path: PathBuf,
    quit: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
    writes: mpsc::Receiver<Work>,
    writer: Client,
}

impl Server {
    pub fn start(store: &Store, host: &Context) -> Result<Self> {
        let path = socket(store);
        let dir = path.parent().unwrap();
        ensure!(
            fs::symlink_metadata(dir)?.is_dir(),
            "invalid service directory"
        );
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700))?;
        private(dir, fs::symlink_metadata(store.file())?.uid())?;
        if let Ok(meta) = fs::symlink_metadata(&path) {
            ensure!(meta.file_type().is_socket(), "not a service socket");
            fs::remove_file(&path)?;
        }
        let socket =
            UnixListener::bind(&path).context("cannot bind the private collection socket")?;
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600))?;
        let quit = Arc::new(AtomicBool::new(false));
        let stop = Arc::clone(&quit);
        let host = host.clone();
        let shared = store.clone();
        let (tx, writes) = mpsc::sync_channel::<Work>(16);
        let handle = thread::spawn(move || {
            thread::scope(|scope| {
                // Keep the hot ranking cache on one reader. Whole-text scans use
                // another connection and never occupy the accept or write loops.
                let (reads, fast) = mpsc::sync_channel(32);
                let (scans, slow) = mpsc::sync_channel(8);
                scope.spawn(|| read_requests(&shared, fast, &stop));
                scope.spawn(|| read_requests(&shared, slow, &stop));
                for incoming in socket.incoming() {
                    if stop.load(Ordering::Acquire) {
                        break;
                    }
                    let Ok(stream) = incoming else { continue };
                    let req = match receive(&stream, &host) {
                        Ok(r) => r,
                        Err(e) => {
                            respond(stream, Err(e));
                            continue;
                        }
                    };
                    use Operation::*;
                    let (queue, name) = match &req.1 {
                        Query(tool, args) if scans_text(*tool, args) => (&scans, "scan"),
                        Doctor => (&scans, "scan"),
                        Query(..) | Review(_) | Status | Projects | Exclusions | Active(_) => {
                            (&reads, "read")
                        }
                        _ => (&tx, "write"),
                    };
                    if let Err(err) = queue.try_send((stream, req)) {
                        let (stream, _) = match err {
                            mpsc::TrySendError::Full(r) | mpsc::TrySendError::Disconnected(r) => r,
                        };
                        respond(stream, Err(anyhow::anyhow!("{name} queue unavailable")));
                    }
                }
            })
        });
        Ok(Self {
            path,
            quit,
            thread: Some(handle),
            writes,
            writer: Client::new(store),
        })
    }

    // The collector drains manual writes between scans. They never compete for
    // the exclusive lock, and the reader keeps serving the last committed view.
    pub fn poll(&mut self, timeout: Duration) -> Result<()> {
        match self.writes.recv_timeout(timeout) {
            Ok((stream, Request(ctx, op))) => {
                respond(stream, self.writer.execute(&ctx, op, &|| false))
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => anyhow::bail!("local service exited"),
        }
        Ok(())
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        self.quit.store(true, Ordering::Release);
        let _ = UnixStream::connect(&self.path);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
        let _ = fs::remove_file(&self.path);
    }
}
