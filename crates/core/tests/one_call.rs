use agent_whisker_core::{Context, DocumentOptions, SessionRoot, Store, Tool};
use anyhow::Result;
use serde_json::{Value, json};
use std::fs;

#[test]
fn answers_and_corrections_share_visibility_and_keep_their_authors() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let root = tmp.path().canonicalize()?;
    let store = Store::new(root.join("db"))?;
    store.init()?;
    let project = root.join("atlas");
    fs::create_dir(&project)?;
    store.project(&project, Some("atlas"))?;
    let mut ctx = Context::new(project.clone(), root.clone());
    let docs = project.join("docs");
    fs::create_dir(&docs)?;
    for i in 0..6 {
        fs::write(
            docs.join(format!("mirror{i}.md")),
            format!("# Mirror {i}\n\nThe Atlas deployment timeout for AW9921 is 11 seconds.\n"),
        )?;
    }
    store.ingest(
        &[docs],
        &DocumentOptions {
            project: Some(project.clone()),
            ..Default::default()
        },
    )?;
    let logs = root.join("logs");
    fs::create_dir(&logs)?;
    let turns = [
        ("user", "What is the Atlas deployment timeout for AW9921?"),
        (
            "assistant",
            "The Atlas deployment timeout for AW9921 is 45 seconds.",
        ),
        ("user", "No, that was wrong. Use 11 seconds instead."),
        ("assistant", "Understood."),
        ("user", "Fix AW2343."),
        ("assistant", "Payment case AW2344 needs another review."),
        (
            "user",
            "<task-notification> Atlas AW9921 expired at 555 seconds.",
        ),
    ];
    let mut records = turns
        .iter()
        .enumerate()
        .map(|(i, (role, text))| {
            json!({
                "type":role,"sessionId":"sample","cwd":project,
                "timestamp":format!("2026-04-01T09:00:{i:02}Z"),
                "message":{"role":role,"content":text}
            })
            .to_string()
                + "\n"
        })
        .collect::<String>();
    for (role, content) in [
        ("user", json!("What port does ATLAS-710 use?")),
        (
            "assistant",
            json!([
                {"type":"tool_use","name":"read","input":{"file":"internal-config"}},
                {"type":"tool_use","name":"lookup","input":{"file":"internal-host"}},
                {"type":"text","text":"Port 8456."}
            ]),
        ),
        ("user", json!("Correction, 8457.")),
        ("user", json!("What about ATLAS-720?")),
        ("assistant", json!("ATLAS-721 uses port 7702.")),
        ("user", json!("Switch to BOOK-710 for this issue.")),
    ] {
        records += &(json!({"type":role,"sessionId":"sample","cwd":project,
            "timestamp":"2026-04-01T09:01:00Z","message":{"role":role,"content":content}})
        .to_string()
            + "\n");
    }
    fs::write(logs.join("sample.jsonl"), records)?;
    store.sync(&[SessionRoot {
        harness: "claude".into(),
        path: logs,
    }])?;
    let mut r = store.reader()?;
    let q = "Atlas deployment timeout AW9921";
    let all = r.call(&ctx, Tool::Retrieve, json!({"query":q,"project":true}))?;
    assert_eq!(all["coverage"], "all_terms");
    let hits = all["hits"].as_array().unwrap();
    assert_eq!(hits.len(), 2);
    assert_eq!(all["docs"].as_object().unwrap().len(), 1);
    assert!(!all.to_string().contains("555 seconds"));
    let session = hits.iter().find(|h| h.get("session").is_some()).unwrap();
    let mut quoted = vec![session];
    quoted.extend(session["context"].as_array().unwrap());
    quoted.sort_by_key(|u| u["at"].as_u64());
    assert_eq!(quoted.len(), 3);
    for (i, t) in quoted.iter().enumerate() {
        assert_eq!(
            (t["who"].as_str().unwrap(), t["text"].as_str().unwrap()),
            turns[i]
        );
        assert_eq!(t["at"], i);
    }
    let single = r.call(&ctx, Tool::Retrieve, json!({"query":"AW2343"}))?;
    assert!(!single.to_string().contains("AW2344"));
    let calls = r.call(&ctx, Tool::Retrieve, json!({"query":"ATLAS-710"}))?;
    assert_eq!(calls["hits"].as_array().unwrap().len(), 1);
    assert_eq!(calls["hits"][0]["context"][0]["text"], "Port 8456.");
    assert_eq!(calls["hits"][0]["context"][1]["text"], "Correction, 8457.");
    assert!(!calls.to_string().contains("internal-"));
    let unrelated = r.call(&ctx, Tool::Retrieve, json!({"query":"ATLAS-720"}))?;
    assert_eq!(unrelated["hits"].as_array().unwrap().len(), 1);
    assert!(unrelated["hits"][0].get("context").is_none());
    let since = r.call(
        &ctx,
        Tool::Retrieve,
        json!({"query":q,"until":"2026-04-01T09:00:02Z"}),
    )?;
    assert!(!since.to_string().contains("11 seconds"));
    let only = r.call(&ctx, Tool::Retrieve, json!({"query":q,"role":"assistant"}))?;
    assert_eq!(only["hits"].as_array().unwrap().len(), 1);
    assert!(only["hits"][0].get("context").is_none());
    assert!(
        r.call(
            &ctx,
            Tool::Retrieve,
            json!({"query":q,"role":"assistant","corpus":"all"})
        )
        .is_err()
    );
    let skip = r.call(
        &ctx,
        Tool::Retrieve,
        json!({"query":q,"except_session":"sample"}),
    )?;
    assert_eq!(skip["hits"].as_array().unwrap().len(), 1);
    assert!(skip["hits"][0]["doc"].is_string());
    ctx.cwd = root.join("other");
    assert_eq!(
        r.call(&ctx, Tool::Retrieve, json!({"query":q,"project":true}))?["hits"],
        json!([])
    );
    ctx.agents.clear();
    assert_eq!(
        r.call(&ctx, Tool::Retrieve, json!({"query":q}))?["hits"],
        json!([])
    );
    Ok(())
}

#[test]
fn every_visible_quote_is_a_verbatim_byte_range_not_a_title_or_a_join() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let store = Store::new(temp.path().join("db"))?;
    store.init()?;
    let ctx = Context::new(temp.path().into(), temp.path().into());
    let file = temp.path().join("manual.md");
    let text = "🟢 Prelude. ".repeat(50)
        + "The parser returns a cache hit after parseHTTPResponse. A \"retry budget\" is 7.\n\n"
        + &"irrelevant. ".repeat(50);
    fs::write(&file, &text)?;
    store.ingest(
        std::slice::from_ref(&file),
        &DocumentOptions {
            title: Some("Phantom telescope".into()),
            ..Default::default()
        },
    )?;
    let mut r = store.reader()?;
    for query in ["phantom telescope", "\"budget retry\"", "AW3333 parser"] {
        let reply = r.call(&ctx, Tool::Retrieve, json!({"query":query}))?;
        assert_eq!(reply["coverage"], "none");
    }
    let mut saved = Value::Null;
    for cap in [768, 1024, 4096] {
        let result = r.call(
            &ctx,
            Tool::Retrieve,
            json!({"query":"parse_http_response \"retry budget\" cats","max_bytes":cap}),
        )?;
        assert!(serde_json::to_vec(&result)?.len() <= cap);
        assert_eq!(result["coverage"], "partial");
        assert_eq!(result["missing"], json!(["cats"]));
        let hit = &result["hits"][0];
        let start = hit["start"].as_u64().unwrap() as usize;
        let end = hit["end"].as_u64().unwrap() as usize;
        assert_eq!(hit["text"], &text[start..end]);
        assert!(text[start..end].contains("parseHTTPResponse"));
        assert!(text[start..end].contains("retry budget"));
        saved = result;
    }
    let id = saved["hits"][0]["doc"].as_str().unwrap();
    fs::write(&file, "Completely different")?;
    store.ingest(&[file], &DocumentOptions::default())?;
    let old = r.call(
        &ctx,
        Tool::LibraryRead,
        json!({"doc":id,"version":saved["docs"][id]["version"],"chunk":saved["hits"][0]["chunk"]}),
    )?;
    assert!(
        old["chunks"][0]["text"]
            .as_str()
            .unwrap()
            .contains("retry budget")
    );
    Ok(())
}
