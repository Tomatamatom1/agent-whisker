use agent_whisker_core::{Context, SessionRoot, Store, Tool};
use anyhow::Result;
use serde_json::{Value, json};
use std::{fs, io::Write, path::Path};

fn setup(root: &Path) -> Result<(Store, Context, SessionRoot)> {
    let store = Store::new(root.join("db"))?;
    store.init()?;
    let folder = root.join("logs");
    fs::create_dir(&folder)?;
    let ctx = Context::new(root.into(), root.into());
    Ok((
        store,
        ctx,
        SessionRoot {
            harness: "claude".into(),
            path: folder,
        },
    ))
}
fn lines(v: &[Value]) -> String {
    v.iter().map(|v| format!("{v}\n")).collect()
}

#[test]
fn paired_by_id_within_one_session_across_appends_and_rewrites() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let root = tmp.path().canonicalize()?;
    let (store, ctx, logs) = setup(&root)?;
    let dir = &logs.path;
    let file = dir.join("trace.jsonl");
    let secret = format!("ghp_{}", "2".repeat(36));
    let original = lines(&[
        json!({"type":"user","sessionId":"one","cwd":root,"timestamp":1000,"message":{"content":"A mention of src/main.rs is not an edit"}}),
        json!({"type":"assistant","timestamp":2000,"message":{"content":[
            {"type":"tool_use","id":"a","name":"Read","input":{"file_path":"src/../src/main.rs"}},
            {"type":"tool_use","id":"b","name":"Write","input":{"file_path":"src/main.rs.bak"}},
            {"type":"tool_use","name":"Read","input":{"file_path":secret}}]}}),
    ]);
    fs::write(&file, &original)?;
    fs::write(
        dir.join("other.jsonl"),
        lines(&[
            json!({"type":"assistant","sessionId":"two","cwd":"/elsewhere","message":{"content":[{"type":"tool_use","id":"a","name":"Edit","input":{"file_path":"src/main.rs"}}]}}),
        ]),
    )?;
    let sync = || store.sync(std::slice::from_ref(&logs));
    assert_eq!(sync()?.indexed, 2);
    let mut r = store.reader()?;
    let files = || json!({"file":"src/main.rs"});
    assert_eq!(
        r.call(&ctx, Tool::SessionFiles, files())?["rows"][0]["status"],
        "unknown"
    );
    let suffix = lines(&[
        json!({"type":"user","timestamp":3000,"message":{"content":[
            {"type":"tool_result","tool_use_id":"b","content":"never in the index"},
            {"type":"tool_result","tool_use_id":"a","is_error":true,"content":format!("denied {secret}")}]}}),
        json!({"type":"user","timestamp":4000,"message":{"content":"<system-reminder>hidden"}}),
        json!({"type":"assistant","timestamp":5000,"message":{"content":"Used the backup."}}),
    ]);
    fs::OpenOptions::new()
        .append(true)
        .open(&file)?
        .write_all(suffix.as_bytes())?;
    assert_eq!(sync()?.units, 2);
    let path = r.call(&ctx, Tool::SessionFiles, files())?;
    assert_eq!(path["rows"].as_array().unwrap().len(), 1);
    assert_eq!(path["rows"][0]["action"], "read");
    assert_eq!(path["rows"][0]["status"], "failed");
    assert_eq!(path["rows"][0]["failure_at"], 4);
    let failure = r.call(
        &ctx,
        Tool::SessionFailures,
        json!({"tool":"read","since":"1970-01-01T00:00:03Z"}),
    )?;
    assert_eq!(failure["rows"][0]["call_at"], 1);
    assert_eq!(failure["rows"][0]["error"], "denied [redacted]");
    assert_eq!(failure["rows"][0]["context"][0]["text"], "Used the backup.");
    let filtered = r.call(
        &ctx,
        Tool::SessionFailures,
        json!({"until":"1970-01-01T00:00:05Z"}),
    )?;
    assert_eq!(filtered["rows"][0]["context"], json!([]));
    let returned = r.call(&ctx, Tool::SessionTools, json!({"status":"returned"}))?;
    assert_eq!(returned["rows"][0]["tool"], "Write");
    assert!(!returned.to_string().contains("never in"));
    assert_eq!(
        r.call(&ctx, Tool::SessionTools, json!({"session":"two"}))?["rows"][0]["status"],
        "unknown"
    );
    assert_eq!(
        r.call(&ctx, Tool::SessionTools, json!({"project":true,"limit":1}))?["next_skip"],
        1
    );
    assert_eq!(
        r.call(&ctx, Tool::SessionTools, json!({"project":true,"skip":1}))?["rows"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    assert_eq!(
        r.call(&ctx, Tool::SessionFiles, json!({}))?["rows"]
            .as_array()
            .unwrap()
            .len(),
        3
    );
    assert_eq!(sync()?.unchanged, 2);
    fs::write(
        &file,
        format!("{original}{suffix}").replace("main.rs", "other.rs"),
    )?;
    assert_eq!(sync()?.indexed, 1);
    assert_eq!(
        r.call(&ctx, Tool::SessionFiles, files())?["rows"],
        json!([])
    );
    assert_eq!(
        r.call(&ctx, Tool::SessionFailures, json!({}))?["rows"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    store.forget("one", &ctx.agents)?;
    assert_eq!(
        r.call(&ctx, Tool::SessionFailures, json!({}))?["rows"],
        json!([])
    );
    assert_eq!(r.check(&ctx)?["ok"], true);
    Ok(())
}

#[test]
fn codex_patch_paths_and_duplicate_call_ids_do_not_invent_a_link() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let (store, ctx, mut logs) = setup(tmp.path())?;
    logs.harness = "codex".into();
    let patch = format!(
        "*** Begin Patch\n*** Add File: a.rs\n+{}\n*** Update File: b.rs\n*** Move to: c.rs\n*** Delete File: old.rs\n*** End Patch",
        "X".repeat(4000)
    );
    fs::write(
        logs.path.join("rollout-1.jsonl"),
        lines(&[
            json!({"type":"session_meta","payload":{"id":"run","cwd":"/work"}}),
            json!({"type":"turn_context","payload":{"cwd":"/work/other"}}),
            json!({"type":"response_item","payload":{"type":"custom_tool_call","name":"apply_patch","call_id":"same","input":patch}}),
            json!({"type":"response_item","payload":{"type":"function_call","name":"read_file","call_id":"same","arguments":"{\"path\":\"file.rs\"}"}}),
            json!({"type":"response_item","payload":{"type":"function_call_output","call_id":"same","output":"Process exited with code 1\nOutput:\nerror"}}),
        ]),
    )?;
    store.sync(&[logs])?;
    let mut r = store.reader()?;
    let files = r.call(&ctx, Tool::SessionFiles, json!({"tool":"apply_patch"}))?;
    assert_eq!(files["rows"].as_array().unwrap().len(), 4);
    let moved = r.call(&ctx, Tool::SessionFiles, json!({"file":"/work/other/c.rs"}))?;
    assert_eq!(moved["rows"][0]["action"], "move");
    assert_eq!(moved["rows"][0]["status"], "ambiguous");
    assert!(moved["rows"][0]["failure_at"].is_null());
    let failure = r.call(&ctx, Tool::SessionFailures, json!({}))?;
    assert_eq!(failure["rows"][0]["at"], 2);
    assert!(failure["rows"][0]["tool"].is_null());
    assert!(failure["rows"][0]["call_at"].is_null());
    Ok(())
}

#[test]
fn bounded_select_compiles_only_scoped_columns_and_values() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let (store, mut ctx, logs) = setup(tmp.path())?;
    for i in 0..3 {
        fs::write(
            logs.path.join(format!("{i}.jsonl")),
            lines(&[
                json!({"type":"assistant","sessionId":format!("s{i}"),"cwd":if i==0 {ctx.cwd.to_str().unwrap()} else {"/unrelated"},"isSidechain":i==2,
                "message":{"content":[{"type":"tool_use","name":"Read","id":"tool","input":{"file_path":"a.txt"}}]}}),
                json!({"type":"user","message":{"content":"hidden from SQL"}}),
            ]),
        )?;
    }
    store.sync(&[logs])?;
    let before = fs::read(store.file())?;
    let mut reader = store.reader()?;
    let mut sql = |args| reader.call(&ctx, Tool::SessionSql, args);
    let q = "SELECT harness, count(DISTINCT session) AS n FROM tool_calls WHERE tool='Read' GROUP BY harness ORDER BY n DESC LIMIT 10;";
    assert_eq!(
        sql(json!({"sql":q}))?["rows"],
        json!([{"harness":"claude","n":3}])
    );
    assert_eq!(sql(json!({"sql":q,"subagents":false}))?["rows"][0]["n"], 2);
    assert_eq!(sql(json!({"sql":q,"project":true}))?["rows"][0]["n"], 1);
    assert_eq!(
        sql(json!({"sql":"select * from messages limit 1"}))?["truncated"],
        true
    );
    assert_eq!(
        sql(json!({"sql":"select count(*) as n from failures"}))?["rows"][0]["n"],
        0
    );
    assert_eq!(
        sql(json!({"sql":"select count(*) as n from file_history where action = 'read'"}))?["rows"]
            [0]["n"],
        3
    );
    assert_eq!(
        sql(json!({"sql":"SELECT * FROM sessions WHERE session='x''; SELECT * FROM units; --'"}))?
            ["rows"],
        json!([])
    );
    for query in [
        "SELECT * FROM sources",
        "SELECT * FROM forgotten",
        "select body from messages",
        "select text from messages",
        "DROP TABLE units",
        "COPY (select * from sessions) TO 'file'",
        "SELECT * FROM read_csv('file')",
        "SELECT * FROM sessions; SELECT * FROM messages",
        "WITH x AS (SELECT 1) SELECT * FROM x",
        "SELECT * FROM sessions UNION SELECT * FROM messages",
        "SELECT * FROM messages JOIN sessions USING(session)",
        "SELECT * FROM sessions WHERE session IN (SELECT id FROM sources)",
        "SELECT * FROM messages LIMIT 201",
        "select * from sessions --test",
        "SELECT current_setting('threads') FROM sessions",
        "SELECT a.b FROM messages",
        "SELECT * FROM sessions WHERE cwd=$x$test$x$",
        "SELECT * FROM messages WHERE role=1 /*x*/",
        "SELECT count(*) as \"bad\" from messages",
        "SELECT * FROM messages where origin=?",
    ] {
        assert!(sql(json!({"sql":query})).is_err(), "{query}");
    }
    ctx.agents.clear();
    assert_eq!(
        reader.call(&ctx, Tool::SessionSql, json!({"sql":q}))?["rows"],
        json!([])
    );
    assert_eq!(before, fs::read(store.file())?);
    Ok(())
}

#[test]
fn upgrading_retained_history_does_not_require_the_logs_or_renumber_entries() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let (store, ctx, logs) = setup(tmp.path())?;
    let path = logs.path.join("r.jsonl");
    fs::write(
        &path,
        lines(&[
            json!({"type":"assistant","sessionId":"one","cwd":"/w","message":{"content":[{"type":"tool_use","name":"Edit","id":"a","input":{"file_path":"now.txt"}}]}}),
            json!({"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"a","is_error":true,"content":"denied"}]}}),
        ]),
    )?;
    store.sync(&[logs])?;
    fs::remove_file(&path)?;
    duckdb::Connection::open(store.file())?
        .execute_batch("DROP TABLE tool_events; DROP TABLE tool_paths")?;
    let mut r = store.reader()?;
    assert!(r.call(&ctx, Tool::SessionTools, json!({})).is_err());
    let before = r.call(&ctx, Tool::SessionRead, json!({"session":"one"}))?;
    store.upgrade_index()?;
    assert_eq!(
        r.call(&ctx, Tool::SessionFiles, json!({"file":"/w/now.txt"}))?["rows"][0]["status"],
        "unknown"
    );
    let v = r.call(&ctx, Tool::SessionFailures, json!({}))?;
    assert_eq!(v["rows"][0]["at"], 1);
    assert!(v["rows"][0]["tool"].is_null());
    assert_eq!(
        before,
        r.call(&ctx, Tool::SessionRead, json!({"session":"one"}))?
    );
    let rev = r.check(&ctx)?["generation"].clone();
    store.upgrade_index()?;
    assert_eq!(r.check(&ctx)?["generation"], rev);
    Ok(())
}

#[test]
fn verified_backfill_preserves_ordinals_and_skips_changed_inputs() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let (store, ctx, logs) = setup(tmp.path())?;
    let root = std::slice::from_ref(&logs);
    for i in 1..=2 {
        fs::write(
            logs.path.join(format!("s{i}.jsonl")),
            lines(&[
                json!({"type":"assistant","sessionId":format!("s{i}"),"timestamp":1000,"cwd":"/w","message":{"content":[{"type":"tool_use","name":"Edit","id":"a","input":{"file_path":"f.txt"}}]}}),
                json!({"type":"user","timestamp":2000,"message":{"content":[{"type":"tool_result","tool_use_id":"a","is_error":true,"content":"denied"}]}}),
            ]),
        )?;
    }
    store.sync(root)?;
    duckdb::Connection::open(store.file())?
        .execute_batch("DROP TABLE tool_events; DROP TABLE tool_paths")?;
    store.upgrade_index()?;
    let mut reader = store.reader()?;
    let before = reader.call(&ctx, Tool::SessionRead, json!({"session":"s1"}))?;
    let file = logs.path.join("s2.jsonl");
    let modified = fs::metadata(&file)?.modified()?;
    fs::write(&file, fs::read_to_string(&file)?.replace("f.txt", "g.txt"))?;
    fs::OpenOptions::new()
        .write(true)
        .open(&file)?
        .set_modified(modified)?;
    let report = store.link_tools(root)?;
    assert_eq!(report["linked_sessions"], 1);
    assert_eq!(
        reader.call(&ctx, Tool::SessionRead, json!({"session":"s1"}))?,
        before
    );
    assert_eq!(
        reader.call(&ctx, Tool::SessionFailures, json!({"session":"s1"}))?["rows"][0]["tool"],
        "Edit"
    );
    assert!(
        reader.call(&ctx, Tool::SessionFailures, json!({"session":"s2"}))?["rows"][0]["tool"]
            .is_null()
    );
    assert_eq!(store.link_tools(root)?["linked_sessions"], 0);
    assert_eq!(reader.check(&ctx)?["ok"], true);
    Ok(())
}

#[test]
fn pi_and_dsh_pair_results_without_leaking_success_payloads() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let (store, ctx, mut logs) = setup(tmp.path())?;
    logs.harness = "dsh".into();
    let dsh = lines(&[
        json!({"type":"session","version":4,"id":"d","cwd":"/test","time":10}),
        json!({"type":"assistant/message","time":20,"data":{"message":{"content":[{"type":"tool-call","id":"d1","name":"read","arguments":"{\"path\":\"a.txt\"}"}]}}}),
        json!({"type":"tool/call","time":21,"data":{"name":"read","callId":"d1","arguments":"{\"path\":\"a.txt\"}"}}),
        json!({"type":"tool/result","time":22,"data":{"message":{"source":{"callId":"d1"},"isError":true,"content":[{"type":"tool-result","content":[{"type":"text","text":"not permitted"}]}]}}}),
        json!({"type":"tool/ptc-dispatch","time":24,"data":{"name":"read","subCallId":"inner","arguments":{"file_path":"b.txt"},"content":"not in the index","isError":false}}),
    ]);
    fs::write(
        logs.path.join("session.v4.jsonl.zstd"),
        zstd::encode_all(dsh.as_bytes(), 1)?,
    )?;
    let pi = SessionRoot {
        harness: "pi".into(),
        path: logs.path.join("pi"),
    };
    fs::create_dir(&pi.path)?;
    fs::write(
        pi.path.join("pi.jsonl"),
        lines(&[
            json!({"type":"session","id":"p","cwd":"/test"}),
            json!({"type":"message","message":{"role":"assistant","content":[{"type":"toolCall","id":"d1","name":"read","arguments":{"path":"t"}}]}}),
            json!({"type":"message","message":{"role":"toolResult","toolCallId":"d1","isError":false,"content":"not in the index"}}),
        ]),
    )?;
    store.sync(&[logs, pi])?;
    let mut reader = store.reader()?;
    assert_eq!(
        reader.call(&ctx, Tool::SessionTools, json!({"status":"returned"}))?["rows"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    let fail = reader.call(&ctx, Tool::SessionFailures, json!({}))?;
    assert_eq!(fail["rows"][0]["tool"], "read");
    assert_eq!(fail["rows"][0]["error"], "not permitted");
    assert!(!fail.to_string().contains("not in the index"));
    assert_eq!(
        reader.call(&ctx, Tool::SessionStats, json!({}))?["tool_calls"],
        3
    );
    Ok(())
}

#[test]
fn legacy_extra_web_results_keep_original_ordinals_and_ambiguous_events_stay_unlinked() -> Result<()>
{
    let tmp = tempfile::tempdir()?;
    let root = tmp.path().canonicalize()?;
    let (store, ctx, logs) = setup(&root)?;
    let file = logs.path.join("old.jsonl");
    let mut input = vec![
        json!({"type":"assistant","timestamp":10,"sessionId":"old","message":{"content":[{"type":"tool_use","name":"Edit","id":"unique","input":{"path":"a"}}]}}),
        json!({"type":"user","timestamp":20,"message":{"content":[{"type":"tool_result","tool_use_id":"unique","is_error":true,"content":"denied"}]}}),
    ];
    for id in ["dup1", "dup2"] {
        input.push(json!({"type":"assistant","timestamp":30,"message":{"content":[{"type":"tool_use","name":"Read","id":id,"input":{"path":"b"}}]}}));
    }
    fs::write(&file, lines(&input))?;
    let info = fs::metadata(&file)?;
    let micros = info
        .modified()?
        .duration_since(std::time::UNIX_EPOCH)?
        .as_micros();
    use sha2::{Digest, Sha256};
    let sid = format!(
        "claude-{}",
        &hex::encode(Sha256::digest(b"old.jsonl"))[..16]
    );
    let transfer = root.join("legacy");
    fs::write(
        &transfer,
        lines(&[
            json!({"type":"whisker","format":1}),
            json!({"type":"observed","id":sid,"path":file,"size":info.len(),"mtime_us":micros}),
            json!({"type":"session","id":sid,"native":"old","harness":"claude","cwd":"","title":"old","child":false,"parent":"","first":1,"last":30}),
            json!({"type":"entry","at":0,"time":1,"role":"tool","origin":"result","text":"old web result","clipped":false}),
            json!({"type":"entry","at":1,"time":10,"role":"tool","origin":"call","text":"Edit {\"path\":\"a\"}","clipped":false}),
            json!({"type":"entry","at":2,"time":20,"role":"tool","origin":"failed","text":"denied","clipped":false}),
            json!({"type":"entry","at":3,"time":30,"role":"tool","origin":"call","text":"Read {\"path\":\"b\"}","clipped":false}),
            json!({"type":"end","count":4}),
            json!({"type":"complete","records":1}),
        ]),
    )?;
    store.import(&transfer)?;
    assert_eq!(store.link_tools(&[logs])?["linked_sessions"], 1);
    let mut r = store.reader()?;
    let fail = r.call(&ctx, Tool::SessionFailures, json!({}))?;
    assert_eq!(fail["rows"][0]["at"], 2);
    assert_eq!(fail["rows"][0]["call_at"], 1);
    let dup = r.call(&ctx, Tool::SessionTools, json!({"tool":"Read"}))?;
    assert_eq!(dup["rows"][0]["status"], "unknown");
    assert_eq!(r.check(&ctx)?["ok"], true);
    Ok(())
}

fn request(id: &str, tool: &str, path: &str, t: i64) -> Value {
    json!({"type":"assistant","sessionId":"trace","cwd":"/work","timestamp":t,
        "message":{"content":[{"type":"tool_use","id":id,"name":tool,"input":{"file_path":path}}]}})
}
fn response(id: &str, bad: bool, t: i64) -> Value {
    json!({"type":"user","timestamp":t,"message":{"content":[{"type":"tool_result","tool_use_id":id,
    "is_error":bad,"content":if bad {"missing"}else{"private success payload"}}]}})
}

#[test]
fn trace_preserves_failure_order_and_observed_changes_only() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let (store, ctx, dir) = setup(&tmp.path().canonicalize()?)?;
    let p = dir.path.join("trace.jsonl");
    let mut events = vec![
        request("one", "Read", "a.rs", 1000),
        response("one", true, 2000),
        request("other", "Edit", "b.rs", 3000),
        response("other", false, 4000),
        request("two", "Read", "a.rs", 5000),
        response("two", true, 6000),
        request("modify", "Edit", "a.rs", 7000),
        response("modify", false, 8000),
        request("r", "Read", "a.rs", 9000),
    ];
    fs::write(&p, lines(&events))?;
    store.sync(std::slice::from_ref(&dir))?;
    let mut reader = store.reader()?;
    let ask =
        |args: Value| -> Result<Value> { store.reader()?.call(&ctx, Tool::SessionFailures, args) };
    let options = json!({"trace":true,"session":"trace","context":0});
    let before = reader.call(&ctx, Tool::SessionFailures, options.clone())?;
    assert_eq!(
        before["rows"][1]["trace"]["state"], "inconclusive",
        "{before}"
    );
    events.push(response("r", false, 10000));
    fs::write(&p, lines(&events))?;
    store.sync(std::slice::from_ref(&dir))?;
    let got = reader.call(&ctx, Tool::SessionFailures, options)?;
    assert_ne!(before["generation"], got["generation"]);
    assert_eq!(got["rows"][0]["at"], 4);
    assert_eq!(got["rows"][1]["context"], json!([]));
    assert_eq!(
        got["rows"][1]["trace"],
        json!({
           "state":"retry_returned",
           "attempts":[{"call_at":3,"result_ms":6000,"status":"failed","failure_at":4},
                       {"call_at":6,"result_ms":10000,"status":"returned"}],
           "changes":[{"call_at":5,"result_ms":8000,"action":"edit","link":"same_path","file_path":"/work/a.rs"}]
        })
    );
    assert!(!got.to_string().contains("private success payload"));
    assert!(ask(json!({}))?["rows"][0].get("trace").is_none());
    let early = ask(json!({"trace":true,"until":"1970-01-01T00:00:09Z"}))?;
    assert_eq!(early["rows"][1]["trace"]["state"], "failed_again");
    let late = ask(json!({"trace":true,"since":"1970-01-01T00:00:02Z"}))?;
    assert_eq!(late["rows"][1]["trace"]["state"], "unlinked");
    Ok(())
}

#[test]
fn trace_never_pairs_a_nearby_tool_or_a_new_turn() -> Result<()> {
    let user = json!({"type":"user","timestamp":4000,"message":{"content":"a different request"}});
    for (tail, expected) in [
        (
            vec![
                request("b", "Read", "sibling", 3000),
                response("b", false, 4000),
            ],
            "no_retry_observed",
        ),
        (
            vec![
                user.clone(),
                request("b", "Read", "a", 5000),
                response("b", false, 6000),
            ],
            "no_retry_observed",
        ),
        (
            vec![
                request("b", "Read", "a", 3000),
                user,
                response("b", false, 6000),
            ],
            "inconclusive",
        ),
        (
            vec![
                request("b", "Read", "a", 3000),
                request("b", "Read", "a", 4000),
                response("b", false, 5000),
            ],
            "inconclusive",
        ),
        (
            vec![request("a", "Read", "a", 3000), response("a", false, 4000)],
            "unlinked",
        ),
    ] {
        let tmp = tempfile::tempdir()?;
        let (store, ctx, dir) = setup(&tmp.path().canonicalize()?)?;
        let p = dir.path.join("trace.jsonl");
        let mut entries = vec![request("a", "Read", "a", 1000), response("a", true, 2000)];
        entries.extend(tail);
        fs::write(&p, lines(&entries))?;
        store.sync(std::slice::from_ref(&dir))?;
        let got = store
            .reader()?
            .call(&ctx, Tool::SessionFailures, json!({"trace":true}))?;
        assert_eq!(got["rows"][0]["trace"]["state"], expected, "{got}");
    }
    Ok(())
}
