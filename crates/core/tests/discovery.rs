use agent_whisker_core::{Context, DocumentOptions, SessionRoot, Store, Tool};
use anyhow::Result;
use serde_json::{Value, json};
use std::{collections::BTreeSet, fs, io::Write, path::Path};

fn fixture(root: &Path) -> Result<(Store, Context)> {
    let store = Store::new(root.join("db"))?;
    store.init()?;
    Ok((store, Context::new(root.into(), root.into())))
}

fn message(dir: &Path, name: &str, role: &str, time: i64, body: &str) -> Result<()> {
    let mut f = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join(format!("{name}.jsonl")))?;
    writeln!(
        f,
        "{}",
        json!({"type":role,"sessionId":name,"cwd":dir,"timestamp":time,
        "message":{"role":role,"content":body}})
    )?;
    Ok(())
}

#[test]
fn distinctive_terms_survive_candidate_selection_and_quote_ranking() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let root = tmp.path().canonicalize()?;
    let (store, ctx) = fixture(&root)?;
    let docs = root.join("docs");
    fs::create_dir(&docs)?;
    for n in 0..12 {
        fs::write(
            docs.join(format!("guide{n}.md")),
            format!("Full text search with BM25, volume {n}.\n")
                + &"# full text search\n".repeat(130),
        )?;
    }
    let special = "QuillDB implements search with a compact index.";
    fs::write(
        docs.join("detail.txt"),
        format!("{} {special}", "Background details. ".repeat(40)),
    )?;
    store.ingest(&[docs], &DocumentOptions::default())?;
    let logs = root.join("logs");
    fs::create_dir(&logs)?;
    let question = "why use QuillDB for full text search";
    message(
        &logs,
        "example",
        "assistant",
        3,
        &format!("Test results for query: \"{question}\"."),
    )?;
    message(
        &logs,
        "evidence",
        "assistant",
        2,
        "QuillDB is our search engine because startup is fast.",
    )?;
    message(
        &logs,
        "noise",
        "assistant",
        1,
        "Use full text search for this unrelated feature.",
    )?;
    store.sync(&[SessionRoot {
        harness: "claude".into(),
        path: logs,
    }])?;
    let mut reader = store.reader()?;
    let result = reader.call(
        &ctx,
        Tool::LibrarySearch,
        json!({"query":"QuillDB full text search BM25","limit":5,"max_excerpt_bytes":100}),
    )?;
    let hit = &result["hits"][0];
    assert!(hit["text"].as_str().unwrap().contains("QuillDB"));
    assert_eq!(hit["missing"], json!(["full", "text", "BM25"]));
    assert_eq!(result["confident"], false);
    assert!(hit["score"].as_f64().unwrap() < 1.);
    let all = reader.call(
        &ctx,
        Tool::LibrarySearch,
        json!({"query":"QuillDB search","limit":1}),
    )?;
    assert_eq!(all["hits"][0]["score"], 1.);
    assert!(all["hits"][0].get("missing").is_none());
    let packet = reader.call(&ctx, Tool::Retrieve, json!({"query":question}))?;
    assert!(
        packet["hits"][0]["text"]
            .as_str()
            .unwrap()
            .contains("QuillDB")
    );
    assert_eq!(packet["coverage"], "partial");
    let sessions = reader.call(
        &ctx,
        Tool::Retrieve,
        json!({"query":question,"corpus":"sessions"}),
    )?;
    assert!(
        sessions["hits"][0]["text"]
            .as_str()
            .unwrap()
            .contains("startup is fast")
    );
    Ok(())
}

#[test]
fn retrieval_marks_scope_and_prefers_dialogue_over_compaction_and_tool_lists() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let (store, ctx) = fixture(tmp.path())?;
    let logs = tmp.path().join("logs");
    fs::create_dir(&logs)?;
    message(
        &logs,
        "topic",
        "assistant",
        1,
        "To cancel a grep, close the pending reader.",
    )?;
    message(
        &logs,
        "list",
        "assistant",
        2,
        "Running MCP request list: mcp__a__grep, mcp__b__cancel, mcp__c__reload",
    )?;
    message(
        &logs,
        "notice",
        "user",
        3,
        "Another Claude session sent a message: relaynotice",
    )?;
    for i in 0..20 {
        message(
            &logs,
            &format!("task{i}"),
            "user",
            30 + i,
            "<task-notification>MCP cancel a running grep request</task-notification>",
        )?;
        let summary = json!({"type":"user","sessionId":format!("s{i}"),"isCompactSummary":true,"timestamp":42,
            "message":{"role":"user","content":"MCP cancel a running grep request"}});
        fs::write(logs.join(format!("s{i}.jsonl")), format!("{summary}\n"))?;
    }
    let fixtures =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/fixtures/sessions/claude/projects");
    store.sync(&[
        SessionRoot {
            harness: "claude".into(),
            path: logs,
        },
        SessionRoot {
            harness: "claude".into(),
            path: fixtures,
        },
    ])?;
    let mut r = store.reader()?;
    let reply = r.call(
        &ctx,
        Tool::Retrieve,
        json!({"query":"how does MCP cancel a running grep request","limit":2}),
    )?;
    assert!(
        reply["hits"][0]["text"]
            .as_str()
            .unwrap()
            .contains("pending reader")
    );
    assert_eq!(reply["searched"]["subagents"], false);
    assert_eq!(reply["searched"]["notices"], false);
    let with_reports = r.call(&ctx, Tool::Retrieve,
        json!({"query":"how does MCP cancel a running grep request","include_notices":true,"limit":2}))?;
    assert_eq!(reply["hits"][0], with_reports["hits"][0]);
    let hidden = r.call(&ctx, Tool::Retrieve, json!({"query":"relaynotice"}))?;
    assert_eq!(hidden["hits"], json!([]));
    let reports = r.call(
        &ctx,
        Tool::Retrieve,
        json!({"query":"relaynotice","role":"all"}),
    )?;
    assert_eq!(reports["searched"]["notices"], true);
    assert_eq!(reports["hits"][0]["origin"], "agent-message");
    let messages = r.call(
        &ctx,
        Tool::Retrieve,
        json!({"query":"relaynotice","include_notices":true}),
    )?;
    assert_eq!(messages["searched"]["notices"], true);
    assert_eq!(messages["hits"][0]["origin"], "agent-message");
    assert!(
        r.call(
            &ctx,
            Tool::Retrieve,
            json!({"query":"relaynotice","role":"tool","include_notices":true})
        )
        .is_err()
    );
    let child = r.call(
        &ctx,
        Tool::Retrieve,
        json!({"query":"spoke tension","subagents":true}),
    )?;
    assert_eq!(child["searched"]["subagents"], true);
    assert_eq!(child["coverage"], "all_terms");
    assert_eq!(child["hits"][0]["subagent"], true);
    assert!(child["hits"][0]["parent"].is_string());
    let child_id = &child["hits"][0]["session"];
    let mut pinned = json!({"query":"spoke tension","session":child_id,"packing":"compact"});
    let hidden = r.call(&ctx, Tool::Retrieve, pinned.clone())?;
    assert_eq!(hidden["hits"], json!([]));
    pinned["subagents"] = true.into();
    let visible = r.call(&ctx, Tool::Retrieve, pinned)?;
    assert_eq!(visible["hits"][0]["session"], *child_id);
    Ok(())
}

#[test]
fn document_pages_follow_identity_across_edits() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let root = tmp.path().canonicalize()?;
    let (store, ctx) = fixture(&root)?;
    let docs = root.join("notes");
    for name in ["one", "two"] {
        let dir = docs.join(name);
        fs::create_dir_all(&dir)?;
        fs::write(dir.join(format!("{name}.txt")), name)?;
    }
    let ingest = || store.ingest(std::slice::from_ref(&docs), &DocumentOptions::default());
    ingest()?;
    let mut r = store.reader()?;
    let a = r.call(&ctx, Tool::LibraryCatalog, json!({"limit":1}))?;
    let b = r.call(
        &ctx,
        Tool::LibraryCatalog,
        json!({"count_by":"folder","limit":1}),
    )?;
    fs::write(docs.join("two/two.txt"), "new version")?;
    fs::write(docs.join("one/new.txt"), "new file")?;
    ingest()?;
    let c = r.call(&ctx, Tool::LibraryCatalog, json!({"after":a["next"]}))?;
    assert_eq!(c["total"], 2);
    assert_eq!(c["documents"][0]["title"], "two");
    let d = r.call(
        &ctx,
        Tool::LibraryCatalog,
        json!({"count_by":"folder","after":b["next"]}),
    )?;
    assert_eq!(d["count"], 2);
    assert_eq!(d["total_folders"], 2);
    assert_eq!(d["truncated"], false);
    Ok(())
}

#[test]
fn folders_obey_row_and_byte_limits_and_keep_global_totals() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let (store, ctx) = fixture(tmp.path())?;
    let archive = tmp.path().join("docs.jsonl");
    let mut file = fs::File::create(&archive)?;
    writeln!(file, "{}", json!({"type":"whisker","format":1}))?;
    for n in 0..128 {
        writeln!(
            file,
            "{}",
            json!({"type":"document","id":format!("d{n}"),"title":"note",
            "kind":"note","path":format!("/tmp/{}-{}/note{n}.txt","f".repeat(200),n/2),
            "scope":"user","version":"v1","time":1,"text":"abc"})
        )?;
    }
    writeln!(file, "{}", json!({"type":"complete","records":128}))?;
    drop(file);
    store.import(&archive)?;
    let mut r = store.reader()?;
    let groups = Tool::LibraryCatalog;
    let a = r.call(&ctx, groups, json!({"count_by":"folder"}))?;
    assert_eq!(a["by_folder"].as_object().unwrap().len(), 50);
    let b = r.call(&ctx, groups, json!({"count_by":"folder","limit":1000}))?;
    assert!(b["truncated"] == true && b.to_string().len() < 13 * 1024);
    assert!(
        r.call(&ctx, groups, json!({"count_by":"both","after":a["next"]}))
            .is_err()
    );
    let mut page = r.call(&ctx, groups, json!({"count_by":"both","limit":5}))?;
    let mut seen = BTreeSet::new();
    loop {
        assert_eq!(page["count"], 128);
        assert_eq!(page["by_kind"]["note"], 128);
        assert_eq!(page["total_folders"], 64);
        let folders = page["by_folder"].as_object().unwrap();
        assert!(folders.len() <= 5);
        for (key, count) in folders {
            assert_eq!(*count, 2);
            assert!(seen.insert(key.clone()));
        }
        assert_eq!(page["truncated"], page.get("next").is_some());
        if page["truncated"] == false {
            break;
        }
        page = r.call(
            &ctx,
            groups,
            json!({"count_by":"both","limit":5,"after":page["next"]}),
        )?;
    }
    assert_eq!(seen.len(), 64);
    Ok(())
}

#[test]
fn session_pages_keep_original_order_but_never_restore_forgotten_sessions() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let root = tmp.path().canonicalize()?;
    let (store, ctx) = fixture(&root)?;
    let dir = root.join("logs");
    fs::create_dir(&dir)?;
    let roots = [SessionRoot {
        harness: "claude".into(),
        path: dir.clone(),
    }];
    for n in 1..=8 {
        message(&dir, &format!("s{n}"), "user", n, "Old session")?;
    }
    store.sync(&roots)?;
    let mut r = store.reader()?;
    let list = Tool::SessionSearch;
    let first = r.call(&ctx, list, json!({"project":true,"limit":5}))?;
    assert_eq!(first["total"], 8);
    let after = &first["next"];
    let next = json!({"project":true,"after":after,"limit":3});
    let ids = |v: &Value| {
        v["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .map(|s| s["nativeId"].as_str().unwrap().to_owned())
            .collect::<Vec<_>>()
    };
    assert_eq!(ids(&r.call(&ctx, list, next.clone())?), ["s3", "s2", "s1"]);
    message(&dir, "new", "user", 14, "New session")?;
    store.sync(&roots)?;
    assert_eq!(
        ids(&store.reader()?.call(&ctx, list, next.clone())?),
        ["s3", "s2", "s1"]
    );
    message(&dir, "s1", "assistant", 15, "Latest reply")?;
    store.sync(&roots)?;
    assert_eq!(ids(&r.call(&ctx, list, next.clone())?), ["s3", "s2", "s1"]);
    assert!(
        r.call(
            &ctx,
            list,
            json!({"project":true,"harness":"pi","after":after})
        )
        .is_err()
    );
    assert_eq!(store.forget("s2", &ctx.agents)?, 1);
    let page = r.call(&ctx, list, next)?;
    assert_eq!(ids(&page), ["s3", "s1"]);
    assert!(page.get("next").is_none());
    assert_eq!(r.call(&ctx, list, json!({"project":true}))?["total"], 8);
    Ok(())
}

#[test]
fn imported_codex_envelopes_show_the_request_without_changing_records() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let (store, ctx) = fixture(tmp.path())?;
    let file = tmp.path().join("old.jsonl");
    let mut transfer = vec![json!({"type":"whisker","format":1})];
    let cases = [
        (
            "# Files mentioned by the user:\n## file.png\n## My request:\nTest the crop\n<image/>",
            "Test the crop",
        ),
        (
            "<realtime_delegation>\n<input>Investigate cold starts</input>\n</realtime_delegation>",
            "Investigate cold starts",
        ),
        (
            "<realtime_delegation><source>transcript_tail_flush</source><input>Auto</input><transcript_delta>user: Tablet latency\nassistant: OK\nuser: Bye</transcript_delta></realtime_delegation>",
            "Tablet latency",
        ),
    ];
    for (i, (text, _)) in cases.iter().enumerate() {
        transfer.extend([
            json!({"type":"session","id":format!("codex-{i}"),"native":format!("s{i}"),"harness":"codex","cwd":"/work","first":1,"last":1,"title":text.lines().next().unwrap(),"parent":"","child":false}),
            json!({"type":"entry","at":0,"role":"user","time":1,"text":text,"clipped":false,"origin":""}),
            json!({"type":"end","count":1})]);
    }
    transfer.push(json!({"type":"complete","records":3}));
    fs::write(
        &file,
        transfer
            .iter()
            .map(Value::to_string)
            .collect::<Vec<_>>()
            .join("\n"),
    )?;
    store.import(&file)?;
    let mut reader = store.reader()?;
    for (i, (text, title)) in cases.iter().enumerate() {
        let out = reader.call(
            &ctx,
            Tool::SessionRead,
            json!({"session":format!("s{i}"),"at":0}),
        )?;
        assert_eq!(out["title"], *title);
        assert_eq!(out["entries"][0]["text"], *text);
    }
    Ok(())
}
