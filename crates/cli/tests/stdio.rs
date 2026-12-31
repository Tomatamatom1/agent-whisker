use serde_json::{Value, json};
use std::{
    fs,
    io::{BufRead, BufReader, Write},
    path::Path,
    process::{Child, ChildStdout, Command, Stdio},
};

fn cmd(home: &Path) -> Command {
    let mut c = Command::new(env!("CARGO_BIN_EXE_agent-whisker"));
    c.env_clear()
        .env("HOME", home)
        .env("USERPROFILE", home)
        .env("AGENT_WHISKER_HOME", home.join("store"));
    for key in ["PATH", "SystemRoot", "TEMP", "TMPDIR", "TMP"] {
        if let Some(value) = std::env::var_os(key) {
            c.env(key, value);
        }
    }
    c
}
fn cli(home: &Path, args: &[&str]) -> Value {
    let out = cmd(home).args(args).arg("--json").output().unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    serde_json::from_slice(&out.stdout).unwrap()
}
struct Client {
    child: Child,
    out: BufReader<ChildStdout>,
}
impl Client {
    fn new(home: &Path) -> Self {
        Self::with_profile(home, "standard")
    }
    fn with_profile(home: &Path, profile: &str) -> Self {
        Self::configured(home, profile, &[])
    }
    fn configured(home: &Path, profile: &str, env: &[(&str, &str)]) -> Self {
        let mut child = cmd(home)
            .env("AGENT_WHISKER_MCP_PROFILE", profile)
            .envs(env.iter().copied())
            .arg("mcp")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let out = BufReader::new(child.stdout.take().unwrap());
        Self { child, out }
    }
    fn send(&mut self, line: &str) {
        let input = self.child.stdin.as_mut().unwrap();
        writeln!(input, "{line}").unwrap();
        input.flush().unwrap();
    }
    fn receive(&mut self) -> Value {
        let mut line = String::new();
        self.out.read_line(&mut line).unwrap();
        serde_json::from_str(&line).unwrap()
    }
    fn rpc(&mut self, method: &str, params: Value) -> Value {
        self.send(&json!({"jsonrpc":"2.0","method":method,"params":params,"id":"req"}).to_string());
        let reply = self.receive();
        assert_eq!(reply["id"], "req");
        reply
    }
    fn call(&mut self, name: &str, arguments: Value) -> Value {
        let result = self.rpc("tools/call", json!({"name":name,"arguments":arguments}));
        assert_eq!(result["result"]["isError"], false, "{result}");
        let parsed: Value =
            serde_json::from_str(result["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
        if matches!(
            name,
            "session_tools" | "session_files" | "session_failures" | "session_sql" | "retrieve"
        ) {
            assert_eq!(result["result"]["structuredContent"], parsed);
        }
        parsed
    }
}
impl Drop for Client {
    fn drop(&mut self) {
        drop(self.child.stdin.take());
        assert!(self.child.wait().unwrap().success());
    }
}

#[test]
fn quick_start_shows_the_original_answer_and_its_possible_revision() {
    for language in ["en", "zh-CN"] {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        let samples = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../examples/rollout")
            .join(language);
        cli(home, &["init"]);
        cli(
            home,
            &[
                "sessions",
                "sync",
                "--harness",
                "claude",
                "--root",
                samples.to_str().unwrap(),
            ],
        );
        let args = ["retrieve", "SHIP-42", "--trace"];
        let packet = cli(home, &args);
        let hit = &packet["hits"][0];
        let answer = &hit["context"][1];
        let correction = &hit["revisions"][0];
        assert_eq!(answer["at"], 2);
        assert_eq!(correction["revises_at"], answer["at"]);
        assert_eq!(correction["at"], 4);
        assert!(correction["text"].as_str().unwrap().contains("5%"));

        let out = cmd(home).args(args).output().unwrap();
        assert!(out.status.success());
        let text = String::from_utf8(out.stdout).unwrap();
        let (before, after) = text
            .split_once("#4 user (possible revision of #2)")
            .unwrap();
        assert!(before.contains(answer["text"].as_str().unwrap()));
        assert!(after.contains(correction["text"].as_str().unwrap()));
    }
}

#[test]
fn read_only_mcp_survives_bad_input_and_refreshes_while_connected() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let mut c = Client::new(root);
    assert_eq!(c.rpc("tools/list", json!({}))["error"]["code"], -32002);
    let handshake = c.rpc("initialize", json!({"protocolVersion":"2025-03-26"}));
    assert_eq!(handshake["result"]["protocolVersion"], "2025-03-26");
    c.send(r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#);
    let tools = c.rpc("tools/list", json!({}));
    let tools = tools["result"]["tools"].as_array().unwrap();
    assert_eq!(tools.len(), 13);
    assert!(
        tools
            .iter()
            .all(|tool| tool["annotations"]["readOnlyHint"] == true
                && tool["inputSchema"]["additionalProperties"] == false)
    );
    assert_eq!(
        c.rpc("tools/call", json!({"name":"query_sql","arguments":{}}))["error"]["code"],
        -32602
    );
    for line in ["{".to_owned(), "x".repeat(1024 * 1024 + 1)] {
        c.send(&line);
        assert!(c.receive()["error"].is_object());
    }
    assert_eq!(
        c.rpc("tools/call", json!({"name":"library_catalog"}))["result"]["isError"],
        true
    );
    assert!(!root.join("store").exists());
    cli(root, &["init"]);
    let file = root.join("guide.txt");
    fs::write(&file, "Stale signal").unwrap();
    cli(root, &["ingest", file.to_str().unwrap()]);
    let database = root.join("store/whisker.duckdb");
    let before = fs::read(&database).unwrap();
    let hits = c.call("library_search", json!({"query":"stale"}));
    assert_eq!(hits["hits"][0]["text"], "Stale signal");
    let response = c.rpc(
        "tools/call",
        json!({"name":"retrieve","arguments":{"query":"stale signal"}}),
    );
    let packet = &response["result"]["structuredContent"];
    assert_eq!(packet["coverage"], "all_terms");
    assert_eq!(response["result"]["content"][0]["text"], packet.to_string());
    assert_eq!(
        packet["hits"],
        cli(root, &["retrieve", "stale signal"])["hits"]
    );
    let doc = hits["hits"][0]["doc"].clone();
    assert_eq!(
        c.call("library_read", json!({"doc":doc}))["text"],
        "Stale signal"
    );
    assert_eq!(
        c.rpc(
            "tools/call",
            json!({"name":"library_read","arguments":{"doc":doc,"path":"/"}})
        )["result"]["isError"],
        true
    );
    assert!(before == fs::read(&database).unwrap());
    fs::write(&file, "Fresh signal").unwrap();
    cli(root, &["ingest", file.to_str().unwrap()]);
    let updated = c.call("retrieve", json!({"query":"fresh signal"}));
    assert_ne!(updated["generation"], packet["generation"]);
    assert_eq!(updated["hits"][0]["text"], "Fresh signal");
    assert_eq!(
        c.call("retrieve", json!({"query":"stale"}))["coverage"],
        "none"
    );
    assert_eq!(
        c.call("library_search", json!({"query":"stale"}))["hits"],
        json!([])
    );
    assert_eq!(
        c.call("library_search", json!({"query":"fresh"}))["hits"][0]["doc"],
        doc
    );
}

#[test]
fn cli_and_mcp_agree_on_hits_and_legacy_home_is_never_converted_in_place() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let legacy = root.join("legacy");
    fs::create_dir(&legacy).unwrap();
    fs::write(legacy.join("store.lock"), "existing data").unwrap();
    let init = cmd(root)
        .arg("init")
        .arg("--home")
        .arg(&legacy)
        .output()
        .unwrap();
    assert!(!init.status.success());
    assert_eq!(fs::read_dir(legacy).unwrap().count(), 1);
    cli(root, &["init"]);
    let source =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/fixtures/sessions/claude/projects");
    cli(
        root,
        &[
            "sessions",
            "sync",
            "--harness",
            "claude",
            "--root",
            source.to_str().unwrap(),
        ],
    );
    let expected = cli(
        root,
        &[
            "sessions",
            "search",
            "wet lube",
            "--role",
            "assistant",
            "--limit",
            "1",
        ],
    );
    let mut c = Client::new(root);
    c.rpc("initialize", json!({}));
    let recent = cli(
        root,
        &["sessions", "search", "--no-subagents", "--limit", "32"],
    );
    assert!(
        recent["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .all(|s| s["cwd"].is_string() && s["subagent"] != true)
    );
    let value = c.call(
        "session_search",
        json!({"query":"wet lube","role":"assistant","limit":1}),
    );
    assert_eq!(expected["hits"], value["hits"]);
    let hit = &value["hits"][0];
    let scoped = cli(
        root,
        &[
            "retrieve",
            "wet lube",
            "--packing",
            "compact",
            "--session",
            hit["session"].as_str().unwrap(),
        ],
    );
    assert_eq!(scoped["searched"]["sessions"], 1);
    assert_eq!(
        scoped,
        c.call(
            "retrieve",
            json!({"query":"wet lube","packing":"compact","session":hit["session"]})
        )
    );
    let entry = c.call(
        "session_read",
        json!({"session":hit["session"],"at":hit["at"]}),
    );
    assert_eq!(entry["entries"][0]["text"], hit["text"]);
    assert_eq!(
        c.call("session_stats", json!({"group":"role"}))["sessions"],
        2
    );
}

#[cfg(unix)]
#[test]
fn a_pending_grep_does_not_block_the_same_mcp_connection() {
    use std::{
        io::Read,
        os::unix::{fs::PermissionsExt, net::UnixListener},
        thread,
        time::{Duration, Instant},
    };
    let tmp = tempfile::Builder::new()
        .prefix("aw-")
        .tempdir_in("/tmp")
        .unwrap();
    let root = tmp.path();
    cli(root, &["init"]);
    let run = root.join("store/run");
    fs::create_dir(&run).unwrap();
    fs::set_permissions(&run, fs::Permissions::from_mode(0o700)).unwrap();
    let listener = UnixListener::bind(run.join("db.sock")).unwrap();
    listener.set_nonblocking(true).unwrap();
    let accept = || {
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            match listener.accept() {
                Ok((mut socket, _)) => {
                    socket
                        .set_read_timeout(Some(Duration::from_secs(5)))
                        .unwrap();
                    let mut body = String::new();
                    socket.read_to_string(&mut body).unwrap();
                    return socket;
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    assert!(
                        Instant::now() < deadline,
                        "MCP did not dispatch the next call"
                    );
                    thread::sleep(Duration::from_millis(5));
                }
                Err(e) => panic!("{e}"),
            }
        }
    };
    let mut c = Client::with_profile(root, "decision");
    c.rpc("initialize", json!({}));
    // Hold the first reply until the other request finishes, independent of machine speed.
    c.send(r#"{"jsonrpc":"2.0","id":"slow","method":"tools/call","params":{"name":"library_grep","arguments":{"pattern":"rank"}}}"#);
    let mut slow = accept();
    c.send(r#"{"jsonrpc":"2.0","id":"review","method":"tools/call","params":{"name":"retrieve","arguments":{"query":"coffee filters"}}}"#);
    let mut review = accept();
    // A ticket has no topic for review. Both the scan and the potential review
    // are still outstanding and must not delay it.
    c.send(r#"{"jsonrpc":"2.0","id":"ticket","method":"tools/call","params":{"name":"retrieve","arguments":{"query":"ABC_123"}}}"#);
    accept().write_all(br#"{"Ok":{"hits":[]}}"#).unwrap();
    let ticket = c.receive();
    assert_eq!(ticket["id"], "ticket");
    assert_eq!(ticket["result"]["isError"], false);
    review
        .write_all(br#"{"Ok":{"packet":{"hits":[]},"pairs":[]}}"#)
        .unwrap();
    drop(review);
    let reply = c.receive();
    assert_eq!(reply["id"], "review");
    assert_eq!(reply["result"]["isError"], false);
    c.send(r#"{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"session_search"}}"#);
    accept().write_all(br#"{"Ok":{"sessions":[]}}"#).unwrap();
    let fast = c.receive();
    assert_eq!(fast["id"], 2);
    assert_eq!(fast["result"]["isError"], false);
    slow.write_all(br#"{"Ok":{"hits":[],"count":0}}"#).unwrap();
    drop(slow);
    let reply = c.receive();
    assert_eq!(reply["id"], "slow");
    assert_eq!(reply["result"]["isError"], false);

    let grep = |id| {
        json!({"jsonrpc":"2.0","method":"tools/call","id":id,
        "params":{"name":"library_grep","arguments":{"pattern":"rank"}}})
        .to_string()
    };
    c.send(&grep(3));
    let abandoned = accept();
    c.send(&grep(4));
    for id in [4, 3] {
        c.send(
            &json!({"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":id}})
                .to_string(),
        );
    }
    c.send(&grep(5));
    // The pending call must close and the queued one must be skipped.
    accept()
        .write_all(br#"{"Ok":{"hits":[],"count":0}}"#)
        .unwrap();
    drop(abandoned);
    let reply = c.receive();
    assert_eq!(reply["id"], 5);
    assert_eq!(reply["result"]["isError"], false);
}

#[cfg(unix)]
#[test]
fn service_keeps_one_file_across_clients_writes_and_a_crash() {
    use std::{
        os::unix::fs::{MetadataExt, PermissionsExt},
        thread,
        time::Duration,
    };
    struct Service(Child);
    impl Drop for Service {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }
    let tmp = tempfile::Builder::new()
        .prefix("aw-")
        .tempdir_in("/tmp")
        .unwrap();
    let root = tmp.path();
    let start = || {
        Service(
            cmd(root)
                .args(["service", "run", "--interval", "600"])
                .stdout(Stdio::null())
                .spawn()
                .unwrap(),
        )
    };
    let db = root.join("store/whisker.duckdb");
    let socket = root.join("store/run/db.sock");
    cli(root, &["init"]);
    let inode = fs::metadata(&db).unwrap().ino();
    let mut client = Client::new(root);
    client.rpc("initialize", json!({}));
    let mut service = start();
    for _ in 0..200 {
        if socket.exists() {
            break;
        }
        thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(
        fs::metadata(&socket).unwrap().permissions().mode() & 0o777,
        0o600
    );
    assert_eq!(
        client.call("retrieve", json!({"query":"sunflower"}))["coverage"],
        "none"
    );
    let mut imports = Vec::new();
    for n in 0..4 {
        let path = root.join(format!("sample{n}.txt"));
        fs::write(&path, format!("sunflower production region {n}")).unwrap();
        imports.push(
            cmd(root)
                .arg("ingest")
                .arg(path)
                .arg("--json")
                .stdout(Stdio::null())
                .spawn()
                .unwrap(),
        );
    }
    cli(root, &["nudge"]);
    for mut child in imports {
        assert!(child.wait().unwrap().success());
    }
    assert_eq!(
        client.call("retrieve", json!({"query":"sunflower"}))["hits"]
            .as_array()
            .unwrap()
            .len(),
        4
    );
    drop(service);
    // Hold a standalone read lease while the service is coming back up.
    let lease = fs::File::open(root.join("store/run/service.lock")).unwrap();
    lease.lock_shared().unwrap();
    service = start();
    thread::sleep(Duration::from_millis(70));
    assert!(service.0.try_wait().unwrap().is_none());
    drop(lease);
    for _ in 0..200 {
        if cli(root, &["service", "status"])["running"] == true {
            break;
        }
        thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(cli(root, &["service", "status"])["running"], true);
    assert_eq!(
        client.call("retrieve", json!({"query":"sunflower"}))["hits"]
            .as_array()
            .unwrap()
            .len(),
        4
    );
    assert_eq!(cli(root, &["doctor"])["ok"], true);
    cli(root, &["service", "stop"]);
    assert!(service.0.wait().unwrap().success());
    assert!(!socket.exists());
    assert_eq!(fs::metadata(db).unwrap().ino(), inode);
    assert_eq!(client.call("library_catalog", json!({}))["total"], 4);
}

#[test]
fn history_and_select_are_read_only_and_backup_is_cli_only() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path();
    let path = home.join(".claude/projects/data");
    fs::create_dir_all(&path).unwrap();
    fs::write(path.join("d.jsonl"),[
        json!({"type":"assistant","sessionId":"abc","cwd":"/example","message":{"content":[{"type":"tool_use","id":"c1","name":"Edit","input":{"file_path":"notes.md"}}]}}),
        json!({"type":"user","message":{"content":[{"type":"tool_result","is_error":true,"tool_use_id":"c1","content":"File missing."}]}})
    ].map(|x|x.to_string()).join("\n")).unwrap();
    cli(home, &["init"]);
    cli(home, &["sessions", "sync"]);
    let mut c = Client::new(home);
    c.rpc("initialize", json!({}));
    for op in ["session_archive", "session_restore", "session_forget"] {
        assert_eq!(
            c.rpc("tools/call", json!({"name":op,"arguments":{}}))["error"]["code"],
            -32602
        );
    }
    let query = "SELECT tool, count(*) AS n FROM failures GROUP BY tool";
    assert_eq!(
        c.call("session_sql", json!({"sql":query}))["rows"],
        cli(home, &["sessions", "sql", query])["rows"]
    );
    let denied = c.rpc(
        "tools/call",
        json!({"name":"session_sql","arguments":{"sql":"SELECT * FROM units"}}),
    );
    assert_eq!(denied["result"]["isError"], true);
    assert_eq!(
        c.call("session_tools", json!({}))["rows"][0]["status"],
        "failed"
    );
    assert_eq!(
        c.call("session_files", json!({"file":"/example/notes.md"}))["rows"][0]["action"],
        "edit"
    );
    assert_eq!(
        c.call("session_failures", json!({"context":0}))["rows"][0]["error"],
        "File missing."
    );
    let traced = c.call("session_failures", json!({"trace":true,"context":0}));
    assert_eq!(
        traced["rows"],
        cli(home, &["sessions", "failures", "--trace", "--context", "0"])["rows"]
    );
    assert_eq!(traced["rows"][0]["trace"]["state"], "no_retry_observed");
    let out = home.join("out.awz");
    assert_eq!(
        cli(
            home,
            &["sessions", "archive", "abc", "--out", out.to_str().unwrap()]
        )["sessions"],
        1
    );
    let other = home.join("other");
    fs::create_dir(&other).unwrap();
    cli(&other, &["init"]);
    let to = other.join("recovered");
    assert_eq!(
        cli(
            &other,
            &[
                "sessions",
                "restore",
                out.to_str().unwrap(),
                "--out",
                to.to_str().unwrap()
            ]
        )["sessions"],
        1
    );
    assert_eq!(
        cli(&other, &["sessions", "failures"])["rows"][0]["tool"],
        "Edit"
    );
}

fn decision_fixture(home: &Path) {
    cli(home, &["init"]);
    let project = home.join(".claude/projects/fixture");
    fs::create_dir_all(&project).unwrap();
    let rows = [
        ("user", "请安排清晨闹钟。"),
        ("assistant", "正在核对。"),
        ("assistant", "明天要六点叫你起床吗？"),
        ("user", "好呀。"),
    ];
    let mut log = String::new();
    for (i, (role, text)) in rows.iter().enumerate() {
        log+=&json!({"type":role,"cwd":home,"sessionId":"fixture","timestamp":1700000000000i64+i as i64,"message":{"role":role,"content":text}}).to_string();
        log.push('\n');
    }
    fs::write(project.join("fixture.jsonl"), log).unwrap();
    assert_eq!(
        cli(home, &["sessions", "sync", "--harness", "claude"])["indexed"],
        1
    );
}

#[test]
fn decision_is_an_operator_choice_and_without_a_gateway_stays_local() {
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path();
    decision_fixture(home);
    for profile in ["standard", "evidence", "decision", "jev"] {
        let reviewed = matches!(profile, "decision" | "jev");
        let mut client = Client::with_profile(home, profile);
        client.rpc("initialize", json!({}));
        let defs = client.rpc("tools/list", json!({}));
        let tool = &defs["result"]["tools"][0];
        assert_eq!(
            tool["inputSchema"]["properties"]["packing"]["default"],
            if profile == "standard" {
                Value::Null
            } else {
                json!("balanced")
            }
        );
        assert_eq!(tool["annotations"]["openWorldHint"], reviewed);
        for flag in ["decision", "jev"] {
            assert_eq!(
                tool["inputSchema"]["properties"].get(flag).is_some(),
                profile == flag
            );
        }
        let call = |client: &mut Client, args: Value| {
            client.rpc("tools/call",json!({"name":"retrieve","arguments":args}))["result"]["isError"].clone()
        };
        assert_eq!(
            call(&mut client, json!({"query":"清晨闹钟","jev":"yes"})),
            true
        );
        assert_eq!(
            call(
                &mut client,
                json!({"query":"清晨闹钟","endpoint":"http://localhost/"})
            ),
            true
        );
        let mut packet = client.call("retrieve", json!({"query":"清晨闹钟"}));
        assert!(packet.get("pairs").is_none());
        assert!(!packet.to_string().contains("叫你起床"));
        if reviewed {
            assert_eq!(packet[profile], "unavailable");
            packet.as_object_mut().unwrap().remove(profile);
            let off = client.call("retrieve", json!({"query":"清晨闹钟","jev":false}));
            assert_eq!(packet, off);
            assert_eq!(
                packet,
                client.call("retrieve", json!({"query":"清晨闹钟","decision":false}))
            );
            assert_eq!(
                packet,
                client.call(
                    "retrieve",
                    json!({"query":"清晨闹钟","decision":true,"jev":false})
                )
            );
            assert_eq!(
                call(&mut client, json!({"query":"清晨闹钟","decision":123})),
                true
            );
            if profile == "decision" {
                assert!(tool["inputSchema"]["properties"].get("jev").is_none());
                assert_eq!(
                    call(&mut client, json!({"query":"清晨闹钟","jev":true})),
                    true
                );
            }
            let users = client.call("retrieve", json!({"query":"清晨闹钟","role":"user"}));
            assert!(users.get(profile).is_none());
        } else {
            assert_eq!(
                call(&mut client, json!({"query":"清晨闹钟","jev":true})),
                true
            );
            assert!(packet.get("jev").is_none());
        }
    }
}

#[test]
fn operator_gateway_handles_routes_and_filters_without_provider_files() {
    use std::{
        io::Read,
        net::TcpListener,
        time::{Duration, Instant},
    };
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path();
    decision_fixture(home);
    for (protocol, field) in [("systemone", "state"), ("decisions", "input")] {
        let socket = TcpListener::bind("127.0.0.1:0").unwrap();
        socket.set_nonblocking(true).unwrap();
        let url = format!("http://{}/custom/choose", socket.local_addr().unwrap());
        let token = if field == "state" {
            "synthetic-token"
        } else {
            ""
        };
        let mut c = Client::configured(
            home,
            "decision",
            &[
                ("AGENT_WHISKER_DECISION_MODEL", "my/route"),
                ("AGENT_WHISKER_DECISION_PROTOCOL", protocol),
                ("AGENT_WHISKER_DECISION_URL", &url),
                ("AGENT_WHISKER_DECISION_API_KEY", token),
            ],
        );
        let init = c.rpc("initialize", json!({}));
        let schema = c.rpc("tools/list", json!({})).to_string();
        assert!(schema.contains("decision") && !schema.contains("jev"));
        for hidden in ["synthetic-token", "my/route", "/custom/choose"] {
            assert!(!schema.contains(hidden) && !init.to_string().contains(hidden));
        }
        let local = c.call("retrieve", json!({"query":"清晨闹钟","decision":false}));
        assert_eq!(
            local,
            c.call("retrieve", json!({"query":"清晨闹钟","jev":false}))
        );
        assert!(!local.to_string().contains("六点"));
        assert!(socket.accept().is_err());
        let server = std::thread::spawn(move || {
            for accepted in [true, false] {
                let start = Instant::now();
                let mut conn = loop {
                    if let Ok((stream, _)) = socket.accept() {
                        break stream;
                    }
                    assert!(start.elapsed() < Duration::from_secs(5));
                    std::thread::sleep(Duration::from_millis(4));
                };
                conn.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
                let mut reader = BufReader::new(&conn);
                let mut headers = String::new();
                while !headers.ends_with("\r\n\r\n") {
                    assert!(reader.read_line(&mut headers).unwrap() > 0);
                }
                let headers = headers.to_ascii_lowercase();
                assert!(headers.starts_with("post /custom/choose "));
                assert_eq!(headers.contains("authorization:"), !token.is_empty());
                if !token.is_empty() {
                    assert!(headers.contains("authorization: bearer synthetic-token"));
                }
                let n = headers
                    .lines()
                    .find_map(|line| line.strip_prefix("content-length: "))
                    .unwrap()
                    .parse::<usize>()
                    .unwrap();
                let mut data = vec![0u8; n];
                reader.read_exact(&mut data).unwrap();
                let body: Value = serde_json::from_slice(&data).unwrap();
                assert_eq!(body.as_object().unwrap().len(), 3);
                assert_eq!(body["model"], "my/route");
                assert_eq!(body[field], "Task: 清晨闹钟\nQ1: 明天要六点叫你起床吗？");
                assert!(!body.to_string().contains("好呀"));
                let reply = if accepted {
                    json!({"model":"resolved-v3","answers":{"q1":{"type":"choice","choice":"same",
                        "probabilities":{"same":1.0,"related":0,"unclear":0}}}})
                    .to_string()
                } else {
                    json!({"error":"hidden failure"}).to_string()
                };
                write!(
                    conn,
                    "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{}",
                    reply.len(),
                    reply
                )
                .unwrap();
            }
            assert!(socket.accept().is_err());
        });
        let matched = c.call("retrieve", json!({"query":"清晨闹钟"}));
        assert_eq!(matched["decision"], "matched", "{matched}");
        assert!(matched.to_string().contains("好呀"));
        let mut lost = c.call("retrieve", json!({"query":"清晨闹钟"}));
        assert_eq!(lost["decision"], "unavailable");
        lost.as_object_mut().unwrap().remove("decision");
        assert_eq!(local, lost);
        server.join().unwrap();
    }
}
