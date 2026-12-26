use agent_whisker_core::{Context, DocumentOptions, SessionRoot, Store, Tool};
use anyhow::Result;
use serde_json::json;
use std::{
    fs,
    path::{Path, PathBuf},
};

fn fixture(root: &Path) -> Result<(Store, Context)> {
    let store = Store::new(root.join("data"))?;
    assert!(store.reader().is_err());
    assert!(!store.file().exists());
    assert!(store.init()?);
    assert!(!store.init()?);
    Ok((store, Context::new(root.into(), root.into())))
}

#[test]
fn grep_preserves_display_order_counts_and_lines_across_storage_ranges() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let (store, ctx) = fixture(tmp.path())?;
    let file = tmp.path().join("records.jsonl");
    let doc = |id: &str, kind: &str, time: i64, text: &str| {
        json!({"type":"document","id":id,"scope":"user","path":format!("{id}.md"),
            "title":"Demo","kind":kind,"version":"v1","time":time,"text":text})
    };
    let records = [
        json!({"type":"whisker","format":1}),
        doc("d_old", "note", 1, "target\n"),
        doc("d_other", "web", 4, "target\n"),
        doc(
            "d_new",
            "note",
            3,
            "before\r\ntarget\r\nafter\r\ntarget\r\n",
        ),
        doc(
            "d_long",
            "note",
            2,
            &format!(
                "{}target\n{}crossboundary",
                "# a\n".repeat(16_385),
                "x".repeat(2044)
            ),
        ),
        json!({"type":"complete","records":4}),
    ];
    fs::write(&file, records.map(|r| r.to_string()).join("\n"))?;
    let report = store.import(&file)?;
    let mut reader = store.reader()?;
    let probes = std::cell::Cell::new(0);
    let stopped = reader.call_cancellable(
        &ctx,
        Tool::LibraryGrep,
        json!({"pattern":"target"}),
        &|| {
            probes.set(probes.get() + 1);
            probes.get() == 3
        },
    );
    assert!(stopped.unwrap_err().to_string().contains("cancelled"));
    let grep = |pattern: &str| json!({"pattern":pattern,"kind":"note","limit":2,"per_document":1,"context":1});
    let rows = reader.call(&ctx, Tool::LibraryGrep, grep("^target$"))?;
    assert_eq!(rows["count"], 4);
    assert_eq!(rows["sources"], 3);
    assert_eq!(rows["truncated"], true);
    assert_eq!(rows["hits"][0]["doc"], "d_new");
    assert_eq!(
        rows["hits"][0]["context"],
        json!(["before", "target", "after"])
    );
    assert_eq!(rows["hits"][1]["doc"], "d_long");
    assert_eq!(rows["hits"][1]["line"], 16_386);
    assert_eq!(
        reader.call(&ctx, Tool::LibraryGrep, grep(r"\Atarget\z"))?,
        rows
    );
    assert_eq!(
        reader.call(&ctx, Tool::LibraryGrep, grep("crossboundary"))?["count"],
        1
    );
    let groups = reader.call(
        &ctx,
        Tool::LibraryGrep,
        json!({"pattern":"target","list":"documents","limit":2}),
    )?;
    assert_eq!(groups["hits"][0]["doc"], "d_other");
    assert_eq!(groups["hits"][1]["count"], 2);
    assert_eq!(store.rebuild()?, report.units);
    assert_eq!(
        reader.call(&ctx, Tool::LibraryGrep, grep("^target$"))?,
        rows
    );
    Ok(())
}

#[test]
fn repeated_files_do_not_use_up_the_ranked_prefix_or_hide_a_title() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let (store, ctx) = fixture(tmp.path())?;
    let folder = tmp.path().join("docs");
    fs::create_dir(&folder)?;
    for i in 0..24 {
        fs::write(
            folder.join(format!("copy{i}.txt")),
            "reciprocal rank benchmark",
        )?;
    }
    fs::write(
        folder.join("other.txt"),
        "a different benchmark with reciprocal rank and many details",
    )?;
    store.ingest(&[folder], &DocumentOptions::default())?;
    let mut reader = store.reader()?;
    let query = "reciprocal rank";
    let hits = reader.call(&ctx, Tool::LibrarySearch, json!({"query":query,"limit":2}))?;
    let docs = hits["docs"].as_object().unwrap();
    assert_eq!(docs.len(), 2);
    assert_ne!(hits["hits"][0]["text"], hits["hits"][1]["text"]);
    let grouped = reader.call(
        &ctx,
        Tool::LibrarySearch,
        json!({"queries":[query,"benchmark"],"group":"document"}),
    )?;
    assert_eq!(grouped["documents"].as_array().unwrap().len(), 2);
    let named = reader.call(&ctx, Tool::LibrarySearch, json!({"query":"copy19"}))?;
    assert_eq!(
        named["docs"][named["hits"][0]["doc"].as_str().unwrap()]["title"],
        "copy19"
    );
    let packet = reader.call(
        &ctx,
        Tool::Retrieve,
        json!({"query":query,"corpus":"library","limit":2}),
    )?;
    assert_eq!(packet["hits"].as_array().unwrap().len(), 2);
    assert_eq!(packet["searched"]["documents"], 25);
    let counts = reader.call(&ctx, Tool::LibraryGrep, json!({"pattern":query,"limit":0}))?;
    assert_eq!(counts["count"], 25);
    assert_eq!(counts["hits"], json!([]));
    Ok(())
}

#[test]
fn documents_have_stable_ids_versions_and_project_boundaries() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let root = tmp.path().canonicalize()?;
    let (store, mut ctx) = fixture(&root)?;
    let project = root.join("work");
    fs::create_dir(&project)?;
    store.project(&project, Some("Test"))?;
    let secret = project.join("secret.md");
    fs::write(
        &secret,
        "# Project only\nThe violet badger updates parseHTTPResponse.",
    )?;
    let opts = DocumentOptions {
        project: Some(project.clone()),
        ..Default::default()
    };
    let id = store
        .ingest(std::slice::from_ref(&secret), &opts)?
        .ids
        .remove(0);
    let mut reader = store.reader()?;
    assert_eq!(
        reader.call(&ctx, Tool::LibraryCatalog, json!({}))?["total"],
        0
    );
    assert!(
        reader
            .call(&ctx, Tool::LibraryRead, json!({"doc":id}))
            .is_err()
    );
    ctx.cwd = project.clone();
    let hits = reader.call(
        &ctx,
        Tool::LibrarySearch,
        json!({"query":"parse_http_response"}),
    )?;
    assert_eq!(hits["hits"][0]["doc"], id);
    let version = hits["docs"][&id]["version"].clone();
    assert_eq!(
        reader.call(
            &ctx,
            Tool::LibrarySearch,
            json!({"query":"\"badger violet\""})
        )?["hits"],
        json!([])
    );
    assert_eq!(
        reader.call(
            &ctx,
            Tool::LibrarySearch,
            json!({"query":"\"violet badger\""})
        )?["hits"][0]["chunk"],
        0
    );
    assert_eq!(
        store
            .ingest(std::slice::from_ref(&secret), &opts)?
            .unchanged,
        1
    );
    fs::write(
        &secret,
        "# Project only\nNew otters cache documents.\n## Configuration\nRelease checklist.",
    )?;
    assert_eq!(store.ingest(&[secret], &opts)?.ids[0], id);
    assert_eq!(
        reader.call(&ctx, Tool::LibrarySearch, json!({"query":"badger"}))?["hits"],
        json!([])
    );
    assert_eq!(
        reader.call(&ctx, Tool::LibrarySearch, json!({"query":"caching otter"}))?["confident"],
        true
    );
    let old = reader.call(&ctx, Tool::LibraryRead, json!({"doc":id,"version":version}))?;
    assert!(
        old["chunks"][0]["text"]
            .as_str()
            .unwrap()
            .contains("badger")
    );
    assert_eq!(
        reader.call(&ctx, Tool::LibraryRead, json!({"doc":id,"section":1}))?["chunks"][0]["heading"],
        "Configuration"
    );
    store.set_removed(&id, &project, true)?;
    assert!(
        reader
            .call(&ctx, Tool::LibraryRead, json!({"doc":id,"version":version}))
            .is_err()
    );
    store.set_removed(&id, &project, false)?;
    assert_eq!(store.rebuild()?, 2);
    assert_eq!(
        reader.call(
            &ctx,
            Tool::LibraryGrep,
            json!({"pattern":"checklist","limit":0})
        )?["count"],
        1
    );
    assert_eq!(reader.check(&ctx)?["ok"], true);
    Ok(())
}

#[test]
fn session_search_read_stats_and_forget_use_the_same_generation() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let (store, mut ctx) = fixture(tmp.path())?;
    let fixtures = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../tests/fixtures/sessions");
    let roots = [
        ("claude", "claude/projects"),
        ("pi", "pi/agent/sessions"),
        ("codex", "codex/sessions"),
    ]
    .into_iter()
    .map(|(harness, dir)| SessionRoot {
        harness: harness.into(),
        path: fixtures.join(dir),
    })
    .collect::<Vec<_>>();
    let report = store.sync(&roots)?;
    assert_eq!(report.indexed, 4);
    assert!(report.malformed > 0);
    assert_eq!(store.sync(&roots)?.unchanged, 4);
    let mut reader = store.reader()?;
    let hits = reader.call(
        &ctx,
        Tool::SessionSearch,
        json!({"query":"tomato leaves curling"}),
    )?;
    assert_eq!(hits["sessions"][0]["harness"], "codex");
    let hit = &hits["hits"][0];
    let result = reader.call(
        &ctx,
        Tool::SessionRead,
        json!({"session":hit["session"],"at":hit["at"]}),
    )?;
    assert_eq!(result["entries"][0]["text"], hit["text"]);
    for missing in [
        "pangolin", "narwhal", "quokka", "marmoset", "axolotl", "capybara", "tapir",
    ] {
        assert_eq!(
            reader.call(
                &ctx,
                Tool::SessionSearch,
                json!({"query":missing,"role":"all"})
            )?["hits"],
            json!([]),
            "{missing}"
        );
    }
    let stats = reader.call(&ctx, Tool::SessionStats, json!({}))?;
    assert_eq!(stats["sessions"], 4);
    assert!(stats["tool_calls"].as_u64().unwrap() >= 3);
    assert_eq!(
        reader.call(
            &ctx,
            Tool::SessionStats,
            json!({"group":"day","harness":"pi"})
        )?["groups"][0]["key"],
        "2026-04-02"
    );
    assert_eq!(
        reader.call(
            &ctx,
            Tool::SessionSearch,
            json!({"query":"spoke tension","subagents":true})
        )?["sessions"][0]["subagent"],
        true
    );
    assert_eq!(
        reader.call(
            &ctx,
            Tool::SessionSearch,
            json!({"file":"garden/watering-log.txt"})
        )?["total"],
        1
    );
    assert_eq!(
        reader.call(
            &ctx,
            Tool::SessionGrep,
            json!({"pattern":"compost","harness":"pi"})
        )?["sources"],
        1
    );
    ctx.agents.retain(|agent| agent != "codex");
    assert!(
        reader
            .call(&ctx, Tool::SessionRead, json!({"session":hit["session"]}))
            .is_err()
    );
    ctx.agents.push("codex".into());
    assert_eq!(
        store.forget(hit["session"].as_str().unwrap(), &ctx.agents)?,
        1
    );
    assert_eq!(store.sync(&roots)?.indexed, 0);
    assert!(
        reader
            .call(&ctx, Tool::SessionRead, json!({"session":hit["session"]}))
            .is_err()
    );
    assert_eq!(
        reader.call(&ctx, Tool::SessionStats, json!({}))?["sessions"],
        3
    );
    Ok(())
}

#[test]
fn partial_failure_keeps_previous_snapshot_and_pagination_is_lossless() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let (store, ctx) = fixture(tmp.path())?;
    let source = tmp.path().join("words.txt");
    let input = "clock 🦊 café ".repeat(310);
    fs::write(&source, &input)?;
    let options = DocumentOptions::default();
    let doc = store
        .ingest(std::slice::from_ref(&source), &options)?
        .ids
        .remove(0);
    let mut r = store.reader()?;
    let initial = r.status(&ctx);
    fs::write(&source, "changed")?;
    assert!(
        store
            .ingest(&[source, tmp.path().join("missing.txt")], &options)
            .is_err()
    );
    r.refresh()?;
    assert_eq!(initial, r.status(&ctx));
    let mut read = json!({"doc":doc,"from":"0","max_bytes":199});
    let mut body = String::new();
    loop {
        let page = r.call(&ctx, Tool::LibraryRead, read.clone())?;
        for chunk in page["chunks"].as_array().unwrap() {
            body.push_str(chunk["text"].as_str().unwrap());
        }
        if page["next"].is_null() {
            break;
        }
        read["from"] = page["next"].clone();
        read["offset"] = page["next_offset"].as_u64().unwrap_or(0).into();
    }
    assert_eq!(body, input);
    assert!(
        r.call(&ctx, Tool::LibrarySearch, json!({"query":"hi","limit":-1}))
            .is_err()
    );
    assert!(
        r.call(&ctx, Tool::LibrarySearch, json!({"sql":"SELECT 1"}))
            .is_err()
    );
    Ok(())
}

#[test]
fn append_only_after_prefix_check_and_preserve_truncated_history() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let (store, ctx) = fixture(tmp.path())?;
    let folder = tmp.path().join("logs");
    fs::create_dir(&folder)?;
    let log = folder.join("topic.jsonl");
    let roots = [SessionRoot {
        harness: "claude".into(),
        path: folder,
    }];
    let record = |t: &str| {
        format!(
            "{}\n",
            json!({"type":"user","sessionId":"topic","cwd":"/work","message":{"content":t}})
        )
    };
    let secret = format!("ghp_{}", "K".repeat(36));
    let one = record(&format!("violet luggage {secret}"));
    let two = record("apple orchard");
    fs::write(&log, &one)?;
    store.sync(&roots)?;
    let mut r = store.reader()?;
    let read = |r: &mut agent_whisker_core::Reader| {
        r.call(
            &ctx,
            Tool::SessionRead,
            json!({"session":"topic","whole":true}),
        )
    };
    let value = read(&mut r)?;
    assert!(!value.to_string().contains(&secret));
    assert!(value["title"].as_str().unwrap().contains("[redacted]"));
    fs::write(&log, format!("{one}{two}"))?;
    assert_eq!(store.sync(&roots)?.units, 1);
    assert_eq!(read(&mut r)?["entries"][1]["at"], 1);
    let focused = r.call(
        &ctx,
        Tool::SessionRead,
        json!({"session":"topic","at":1,"before":1,"max_bytes":13}),
    )?;
    assert_eq!(focused["entries"][0]["text"], "apple orchard");
    assert_eq!(focused["omitted_before"], 1);
    let edited = one.replace("violet", "orange");
    let three = record("pin carrier");
    fs::write(&log, format!("{edited}{two}{three}"))?;
    assert_eq!(store.sync(&roots)?.units, 3);
    assert_eq!(
        r.call(&ctx, Tool::SessionSearch, json!({"query":"violet"}))?["hits"],
        json!([])
    );
    assert_eq!(
        r.call(&ctx, Tool::SessionSearch, json!({"query":"orange"}))?["hits"][0]["at"],
        0
    );
    let title = json!({"type":"custom-title","customTitle":"Dispatch dashboard"});
    fs::write(&log, format!("{edited}{two}{three}{title}\n"))?;
    store.sync(&roots)?;
    assert_eq!(
        r.call(&ctx, Tool::SessionSearch, json!({"query":"dashboard"}))?["sessions"][0]["title"],
        "Dispatch dashboard"
    );
    fs::write(&log, &edited)?;
    assert_eq!(store.sync(&roots)?.retained, 1);
    fs::remove_file(log)?;
    store.sync(&roots)?;
    assert_eq!(read(&mut r)?["total"], 3);
    assert_eq!(r.check(&ctx)?["entries"], 3);
    Ok(())
}

#[test]
fn compressed_sources_and_partial_failure_do_not_leak_internal_steps() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let (store, ctx) = fixture(tmp.path())?;
    let codex = tmp.path().join("codex");
    let dsh = tmp.path().join("dsh");
    fs::create_dir(&codex)?;
    fs::create_dir(&dsh)?;
    let rollout = [
        json!({"type":"session_meta","payload":{"id":"agent","cwd":"/work/cat"}}),
        json!({"type":"response_item","payload":{"type":"message","role":"developer","content":[{"type":"input_text","text":"private walrus"}]}}),
        json!({"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Updated bridge bearings"}]}}),
    ];
    let pack = |lines: &[serde_json::Value]| {
        zstd::encode_all(
            lines
                .iter()
                .map(|s| format!("{s}\n"))
                .collect::<String>()
                .as_bytes(),
            1,
        )
    };
    fs::write(codex.join("rollout-test.jsonl.zst"), pack(&rollout)?)?;
    fs::write(codex.join("rollout-bad.jsonl.zst"), "truncated")?;
    let header =
        json!({"type":"session","version":4,"id":"dsh","cwd":"/work/catalog","createdAt":42});
    let question = json!({"type":"user/message","time":50,"data":{"source":{"kind":"user"},"content":[{"type":"text","text":"Bridge load rating"}]}});
    let failure = json!({"type":"tool/result","time":51,"data":{"message":{"isError":true,"content":[{"type":"text","text":"Dry proof failure"}]}}});
    let compressed = [pack(&[header])?, pack(&[question, failure])?].concat();
    fs::write(dsh.join("session.v4.jsonl.zstd"), compressed)?;
    let report = store.sync(&[
        SessionRoot {
            harness: "codex".into(),
            path: codex,
        },
        SessionRoot {
            harness: "dsh".into(),
            path: dsh,
        },
    ])?;
    assert_eq!(report.indexed, 2);
    assert_eq!(report.failures.len(), 1);
    let mut r = store.reader()?;
    assert_eq!(
        r.call(
            &ctx,
            Tool::SessionSearch,
            json!({"query":"walrus","role":"all"})
        )?["hits"],
        json!([])
    );
    let answer = r.call(
        &ctx,
        Tool::SessionSearch,
        json!({"query":"bridge","group":"session"}),
    )?;
    assert_eq!(answer["groups"].as_array().unwrap().len(), 2);
    assert_eq!(
        r.call(
            &ctx,
            Tool::SessionSearch,
            json!({"query":"bridge","cwd":"/work/cat"})
        )?["hits"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        r.call(&ctx, Tool::SessionStats, json!({"harness":"dsh"}))?["recorded_failures"],
        1
    );
    Ok(())
}

#[test]
fn incomplete_transfer_is_atomic_and_forgotten_logs_stay_hidden() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let (store, ctx) = fixture(tmp.path())?;
    let file = tmp.path().join("transfer.jsonl");
    let header = json!({"type":"whisker","format":1});
    let doc = json!({"type":"document","id":"do_pinned","scope":"user","path":"handbook.pdf","kind":"paper","title":"Fruit","version":"v1","time":1,"text":"First page\u{c}Second page: lemons"});
    let forget = json!({"type":"forgotten","harness":"claude","id":"claude-gone","native":"old"});
    let end = json!({"type":"complete","records":1});
    fs::write(&file, format!("{header}\n{doc}\n{forget}\n"))?;
    assert!(store.import(&file).is_err());
    assert_eq!(store.reader()?.status(&ctx)["documents"], 0);
    fs::write(&file, format!("{header}\n{doc}\n{forget}\n{end}\n"))?;
    assert_eq!(store.import(&file)?.indexed, 1);
    assert!(store.import(&file).is_err());
    let session = tmp.path().join("sessions");
    fs::create_dir(&session)?;
    fs::write(
        session.join("moved.jsonl"),
        format!(
            "{}\n",
            json!({"type":"user","sessionId":"old","message":{"content":"forgotten"}})
        ),
    )?;
    assert_eq!(
        store
            .sync(&[SessionRoot {
                harness: "claude".into(),
                path: session
            }])?
            .indexed,
        0
    );
    let mut reader = store.reader()?;
    assert_eq!(
        reader.call(&ctx, Tool::LibrarySearch, json!({"query":"lemon"}))?["hits"][0]["page"],
        2
    );
    assert_eq!(
        reader.call(&ctx, Tool::LibraryRead, json!({"doc":"do_pinned","page":2}))?["chunks"][0]["text"],
        "Second page: lemons"
    );
    Ok(())
}

#[test]
fn markers_and_document_removal_survive_directory_ingest() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let (store, ctx) = fixture(tmp.path())?;
    let folder = tmp.path().join("notes");
    let private = folder.join("private");
    let ignored = folder.join("excluded");
    fs::create_dir_all(&private)?;
    fs::create_dir(&ignored)?;
    fs::write(private.join(".agent-whisker-exclude"), "")?;
    fs::write(private.join("secret.md"), "private aardvark")?;
    fs::write(ignored.join("hidden.md"), "not for the index")?;
    fs::write(folder.join("public.md"), "public orchard")?;
    store.exclude(&ignored, true)?;
    let opts = DocumentOptions::default();
    let id = store
        .ingest(std::slice::from_ref(&folder), &opts)?
        .ids
        .remove(0);
    assert!(store.ingest(&[private.join("secret.md")], &opts).is_err());
    assert_eq!(store.reader()?.status(&ctx)["documents"], 1);
    store.set_removed(&id, &ctx.cwd, true)?;
    assert_eq!(
        store.ingest(std::slice::from_ref(&folder), &opts)?.indexed,
        0
    );
    assert_eq!(store.reader()?.status(&ctx)["documents"], 0);
    store.set_removed(&id, &ctx.cwd, false)?;
    store.exclude(&ignored, false)?;
    assert_eq!(store.ingest(&[folder], &opts)?.indexed, 1);
    let mut r = store.reader()?;
    let list = r.call(
        &ctx,
        Tool::LibraryCatalog,
        json!({"limit":1,"fields":["title"]}),
    )?;
    assert_eq!(list["total"], 2);
    let page = r.call(&ctx, Tool::LibraryCatalog, json!({"after":list["next"]}))?;
    assert_ne!(list["documents"][0]["doc"], page["documents"][0]["doc"]);
    assert_eq!(
        r.call(&ctx, Tool::LibraryGrep, json!({"pattern":"aardvark"}))?["count"],
        0
    );
    Ok(())
}
