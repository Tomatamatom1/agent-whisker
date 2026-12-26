use agent_whisker_core::{Context, DocumentOptions, SessionRoot, Store, Tool};
use anyhow::Result;
use serde_json::json;
use std::{fs, path::Path};

fn fixture(root: &Path) -> Result<(Store, Context)> {
    let store = Store::new(root.join("db"))?;
    store.init()?;
    Ok((store, Context::new(root.into(), root.into())))
}

#[test]
fn search_uses_character_keys_but_quotes_only_the_original_bytes() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let root = tmp.path().canonicalize()?;
    let (store, ctx) = fixture(&root)?;
    let file = root.join("handbook.md");
    let text = format!(
        "# 設定\n\n{}🍃音樂會話記錄改由DuckDB增量匯入。請先關閉連線池。\n\n\
         # 反例\n\n音樂會的記錄；會話、話記、記錄。關閉其他連線池。\n\n\
         此處的詞要完整出現在一個段落裡。\n",
        "这是一段没有空格也没有分隔符的超长正文".repeat(25),
    );
    fs::write(&file, &text)?;
    store.ingest(&[file], &DocumentOptions::default())?;
    let mut reader = store.reader()?;
    for query in [
        "音乐会话记录DuckDB",
        "音樂會話記錄",
        "“音樂會話記錄”",
        "“DuckDB增量匯入”",
    ] {
        let packet = reader.call(&ctx, Tool::Retrieve, json!({"query":query,"max_bytes":900}))?;
        assert_eq!(packet["coverage"], "all_terms", "{query} {packet}");
        assert!(serde_json::to_vec(&packet)?.len() <= 900);
        let hits = packet["hits"].as_array().unwrap();
        assert!(
            hits[0]["text"].as_str().unwrap().contains("音樂會話記錄"),
            "{packet}"
        );
        if query.starts_with('“') {
            assert_eq!(hits.len(), 1);
        }
        for hit in hits {
            let start = hit["start"].as_u64().unwrap() as usize;
            let end = hit["end"].as_u64().unwrap() as usize;
            assert_eq!(hit["text"], &text[start..end]);
        }
    }
    let exact = reader.call(&ctx, Tool::Retrieve, json!({"query":"关闭连线池"}))?;
    assert!(
        exact["hits"][0]["text"]
            .as_str()
            .unwrap()
            .contains("關閉連線池")
    );
    for tool in [Tool::LibrarySearch, Tool::Retrieve] {
        for query in ["“音乐会话记录”", "“關閉 連線池”", "“記錄關閉”"] {
            assert_eq!(
                reader.call(&ctx, tool, json!({"query":query}))?["hits"],
                json!([]),
                "{query}"
            );
        }
    }
    let search = reader.call(
        &ctx,
        Tool::LibrarySearch,
        json!({"query":"音乐会话记录","max_excerpt_bytes":72}),
    )?;
    let preview = search["hits"][0]["text"].as_str().unwrap();
    assert!(preview.contains("音樂會話記錄") && preview.len() <= 72);
    Ok(())
}

#[test]
fn issue_numbers_and_corrections_survive_mixed_dialogue_and_appends() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let root = tmp.path().canonicalize()?;
    let (store, ctx) = fixture(&root)?;
    let logs = root.join("claude");
    fs::create_dir(&logs)?;
    let session = logs.join("test.jsonl");
    let mut lines = String::new();
    let mut add = |role: &str, content: &str| -> Result<()> {
        lines += &format!(
            "{}\n",
            json!({"type":role,"sessionId":"test","cwd":root,"timestamp":"2026-09-12T03:00:00Z",
             "message":{"role":role,"content":content}})
        );
        fs::write(&session, &lines)?;
        Ok(())
    };
    add("user", "海棠AW-714的部署时间是什么？")?;
    add("assistant", "海棠AW-715的部署时间是周二。")?;
    add("user", "请核对AW-714的部署时间。")?;
    add("assistant", "海棠AW-714的部署时间定在周三。")?;
    let roots = [SessionRoot {
        harness: "claude".into(),
        path: logs,
    }];
    store.sync(&roots)?;
    let mut reader = store.reader()?;
    let q = json!({"query":"海棠AW-714部署时间"});
    let first = reader.call(&ctx, Tool::Retrieve, q.clone())?;
    assert!(!first.to_string().contains("AW-715"));
    assert!(first.to_string().contains("周三"));
    add("user", "更正，最终改成周四。")?;
    assert_eq!(store.sync(&roots)?.units, 1);
    let packet = reader.call(&ctx, Tool::Retrieve, q.clone())?;
    assert_ne!(packet["generation"], first["generation"]);
    assert!(!packet.to_string().contains("AW-715"));
    assert!(packet.to_string().contains("周四"), "{packet}");
    assert!(
        reader.call(&ctx, Tool::Retrieve, json!({"query":"海棠AW-716部署时间"}))?["hits"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    assert!(
        !reader
            .call(
                &ctx,
                Tool::Retrieve,
                json!({"query":q["query"],"role":"assistant"})
            )?
            .to_string()
            .contains("周四")
    );
    let id = packet["hits"][0]["session"].as_str().unwrap();
    store.forget(id, &ctx.agents)?;
    assert_eq!(reader.call(&ctx, Tool::Retrieve, q)?["hits"], json!([]));
    assert_eq!(reader.check(&ctx)?["ok"], true);
    Ok(())
}

#[test]
fn supplement_is_atomic_idempotent_and_equivalent_to_fresh_ingest() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let root = tmp.path().canonicalize()?;
    let (store, ctx) = fixture(&root)?;
    let file = root.join("work.md");
    let input = "# 线索\n\n快照和快照，DuckDB快照覆盖事务回滚。向量化读写AW7632。\n\n# 回滾\n\n数据库故障恢复。";
    fs::write(&file, input)?;
    let source = [file.clone()];
    let opts = DocumentOptions {
        title: Some("寒山專案".into()),
        ..Default::default()
    };
    let (fresh, _) = fixture(&root.join("fresh"))?;
    fresh.ingest(&source, &opts)?;
    let db_path = store.file();
    let db = duckdb::Connection::open(&db_path)?;
    db.execute_batch("DROP TABLE han_postings")?;
    drop(db);
    store.ingest(&source, &opts)?;
    fs::remove_file(file)?;
    let mut reader = store.reader()?;
    let before = reader.status(&ctx);
    assert_eq!(before["index"]["han"], false);
    let err = reader
        .call(&ctx, Tool::LibrarySearch, json!({"query":"事务回滚"}))
        .unwrap_err();
    assert!(err.to_string().contains("index upgrade"));
    assert_eq!(reader.status(&ctx), before);
    #[cfg(unix)]
    use std::os::unix::fs::MetadataExt;
    #[cfg(unix)]
    let identity = db_path.metadata()?.ino();
    // An interrupted projection must not advertise partial coverage.
    duckdb::Connection::open(&db_path)?.execute_batch("UPDATE sources SET total=total+1")?;
    assert!(store.upgrade_index().is_err());
    duckdb::Connection::open(&db_path)?.execute_batch("UPDATE sources SET total=total-1")?;
    assert_eq!(store.reader()?.status(&ctx), before);
    assert!(store.upgrade_index()? > 0);
    assert_eq!(store.upgrade_index()?, 0);
    let status = reader.check(&ctx)?;
    assert_eq!(status["index"]["han"], true);
    assert_eq!(
        status["generation"].as_i64().unwrap(),
        before["generation"].as_i64().unwrap() + 1
    );
    #[cfg(unix)]
    assert_eq!(db_path.metadata()?.ino(), identity);
    let mut fresh = fresh.reader()?;
    let probes = [
        "快照",
        "DuckDB",
        "AW7632",
        "向量化读写",
        "回滚",
        "寒山专案",
        "“事务回滚”",
    ];
    for q in probes {
        let args = json!({"query":q});
        let result = reader.call(&ctx, Tool::LibrarySearch, args.clone())?;
        assert!(!result["hits"].as_array().unwrap().is_empty(), "{q}");
        assert_eq!(result, fresh.call(&ctx, Tool::LibrarySearch, args)?);
    }
    let db = duckdb::Connection::open(&db_path)?;
    for table in ["postings", "han_postings"] {
        let duplicates: i64 = db.query_row(
            &format!("SELECT count(*) FROM (SELECT term, uid FROM {table} GROUP BY ALL HAVING count(*)>1)"),
            [],
            |r| r.get(0),
        )?;
        assert_eq!(duplicates, 0);
    }
    drop(db);
    assert_eq!(store.rebuild()? as u64, status["chunks"].as_u64().unwrap());
    assert_eq!(store.upgrade_index()?, 0);
    Ok(())
}

#[test]
fn related_evidence_keeps_its_own_locator_and_cannot_change_the_leading_quote() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let root = tmp.path().canonicalize()?;
    let (store, ctx) = fixture(&root)?;
    let file = root.join("manual.md");
    let text = "# 故障\n云桥上传文件中断会返回 `BridgeGone`。\n\
              # 介绍\n云桥上传文件须使用专用客户端。\n\
              # 程序\n出现 `BridgeGone` 时，上传可以从断点继续。\n";
    fs::write(&file, text)?;
    store.ingest(&[file], &DocumentOptions::default())?;
    let mut reader = store.reader()?;
    let q = "云桥上传文件中断";
    let first = reader.call(&ctx, Tool::Retrieve, json!({"query":q,"limit":1}))?;
    let packet = reader.call(&ctx, Tool::Retrieve, json!({"query":q}))?;
    assert_eq!(packet["hits"][0], first["hits"][0]);
    let rule = &packet["hits"][2];
    assert_eq!(rule["related_by"], "`BridgeGone`", "{packet}");
    assert!(rule["text"].as_str().unwrap().contains("断点继续"));
    let range = rule["start"].as_u64().unwrap() as usize..rule["end"].as_u64().unwrap() as usize;
    assert_eq!(rule["text"], &text[range]);
    let exact = reader.call(
        &ctx,
        Tool::Retrieve,
        json!({"query":"「云桥上传文件中断」"}),
    )?;
    assert_eq!(exact["hits"].as_array().unwrap().len(), 1);
    Ok(())
}
