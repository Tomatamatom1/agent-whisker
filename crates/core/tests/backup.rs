use agent_whisker_core::{Context, SessionRoot, Store, Tool};
use anyhow::Result;
use serde_json::json;
use std::{fs, path::Path};

fn collection(root: &Path, name: &str) -> Result<Store> {
    let store = Store::new(root.join(name))?;
    store.init()?;
    Ok(store)
}

#[test]
fn exact_logs_include_children_successes_long_lines_and_compressed_sessions() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let root = tmp.path().canonicalize()?;
    let ctx = Context::new(root.clone(), root.clone());
    let source = collection(&root, "one")?;
    let dir = root.join("claude");
    let child = dir.join("main/subagents/agent-a.jsonl");
    fs::create_dir_all(child.parent().unwrap())?;
    let log = dir.join("main.jsonl");
    let secret = format!("ghp_{}", "8".repeat(36));
    let body=[
        json!({"type":"user","sessionId":"main","cwd":"/fake","message":{"content":format!("长内容 {} {secret} lost_tail","x".repeat(90000))}}),
        json!({"type":"assistant","message":{"content":[{"type":"tool_use","name":"Read","id":"read","input":{"file_path":"read.txt"}}]}}),
        json!({"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"read","content":"raw-only-output"}]}}),
        json!({"type":"assistant","message":{"content":[{"type":"thinking","thinking":"provider-private"},{"type":"text","text":"done"}]}}),
    ].map(|x|x.to_string()).join("\r\n");
    fs::write(&log, &body)?;
    let slave=json!({"sessionId":"main","type":"assistant","agentId":"a","isSidechain":true,"message":{"content":"child entry"}}).to_string();
    fs::write(&child, &slave)?;
    let codex = root.join("codex");
    fs::create_dir(&codex)?;
    let zipped=zstd::encode_all(&b"{\"type\":\"response_item\",\"payload\":{\"type\":\"message\",\"role\":\"user\",\"content\":\"test\"}}\n"[..],1)?;
    fs::write(codex.join("rollout-probe.jsonl.zst"), &zipped)?;
    let roots = vec![
        SessionRoot {
            harness: "claude".into(),
            path: dir.clone(),
        },
        SessionRoot {
            harness: "codex".into(),
            path: codex.clone(),
        },
    ];
    assert_eq!(source.sync(&roots)?.indexed, 3);
    let family = root.join("family.awz");
    let all = root.join("all.awz");
    assert_eq!(
        source.archive_sessions(&ctx.agents, &roots, Some("main"), &family)?["sessions"],
        2
    );
    assert_eq!(
        source.archive_sessions(&ctx.agents, &roots, None, &all)?["sessions"],
        3
    );
    assert!(
        source
            .archive_sessions(&ctx.agents, &roots, None, &all)
            .is_err()
    );
    fs::remove_dir_all(dir)?;
    fs::remove_dir_all(codex)?;
    let missing = root.join("missing.awz");
    assert!(
        source
            .archive_sessions(&ctx.agents, &roots, None, &missing)
            .is_err()
    );
    assert!(!missing.exists());
    let db = collection(&root, "two")?;
    let dest = root.join("restored");
    assert_eq!(
        db.restore_sessions(&ctx.agents, &all, &dest)?["sessions"],
        3
    );
    assert_eq!(fs::read_to_string(dest.join("claude/main.jsonl"))?, body);
    assert_eq!(
        fs::read_to_string(dest.join("claude/main/subagents/agent-a.jsonl"))?,
        slave
    );
    assert_eq!(
        fs::read(dest.join("codex/rollout-probe.jsonl.zst"))?,
        zipped
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        for file in [&dest, &all, &dest.join("claude/main.jsonl")] {
            assert_eq!(fs::metadata(file)?.permissions().mode() & 0o077, 0);
        }
    }
    let mut reader = db.reader()?;
    let v = reader.call(
        &ctx,
        Tool::SessionRead,
        json!({"session":"main","whole":true,"max_bytes":80000}),
    )?;
    assert_eq!(v["entries"][0]["cut"], "retained");
    for text in ["lost_tail", "raw-only-output", "provider-private", &secret] {
        assert!(!v.to_string().contains(text));
    }
    assert_eq!(
        reader.call(&ctx, Tool::SessionTools, json!({"session":"main"}))?["rows"][0]["status"],
        "returned"
    );
    assert_eq!(reader.check(&ctx)?["sessions"], 3);
    assert_eq!(
        db.archive_sessions(&ctx.agents, &[], None, &root.join("again.awz"))?["sessions"],
        3
    );
    let duplicate = root.join("duplicate");
    assert!(
        db.restore_sessions(&ctx.agents, &family, &duplicate)
            .is_err()
    );
    assert!(!duplicate.exists());
    assert_eq!(db.forget("main", &ctx.agents)?, 2);
    assert!(
        db.restore_sessions(&ctx.agents, &family, &duplicate)
            .is_err()
    );
    assert!(!duplicate.exists());
    assert_eq!(reader.check(&ctx)?["sessions"], 1);
    Ok(())
}

#[test]
fn invalid_archives_and_late_conflicts_leave_no_rows_or_files() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let root = tmp.path().canonicalize()?;
    let ctx = Context::new(root.clone(), root.clone());
    let db = collection(&root, "one")?;
    let logs = SessionRoot {
        harness: "claude".into(),
        path: root.join("records"),
    };
    fs::create_dir(&logs.path)?;
    for i in 0..2 {
        fs::write(
            logs.path.join(format!("test{i}.jsonl")),
            json!({"type":"user","sessionId":format!("test{i}"),"message":{"content":"abc"}})
                .to_string(),
        )?;
    }
    let report = db.sync(std::slice::from_ref(&logs))?;
    let archive = root.join("archive.awz");
    db.archive_sessions(&ctx.agents, &[], None, &archive)?;
    let target = collection(&root, "two")?;
    let dest = root.join("output");
    let disabled = vec!["pi".into()];
    assert!(target.restore_sessions(&disabled, &archive, &dest).is_err());
    assert!(!dest.exists());
    let bytes = fs::read(&archive)?;
    let uncompressed = zstd::decode_all(&bytes[..])?;
    let bad = root.join("damaged.awz");
    for tag in ["truncated", "checksum", "path", "trailing"] {
        let mut body = uncompressed.clone();
        match tag {
            "truncated" => {
                body.truncate(body.len() / 2);
            }
            "checksum" => {
                *body.last_mut().unwrap() ^= 1;
            }
            "trailing" => body.push(0),
            _ => {
                // A well-formed but unsafe name must be rejected before extraction.
                let field = b"\"rel\":\"test0.jsonl\"";
                let i = body.windows(field.len()).position(|s| s == field).unwrap();
                body[i..i + field.len()].copy_from_slice(b"\"rel\":\"../xx.jsonl\"");
            }
        }
        fs::write(&bad, zstd::encode_all(&body[..], 1)?)?;
        let error = target
            .restore_sessions(&ctx.agents, &bad, &dest)
            .expect_err(tag);
        if tag == "path" {
            assert!(
                error.to_string().contains("invalid archive path"),
                "{error}"
            );
        }
        assert!(!dest.exists());
        assert_eq!(target.reader()?.check(&ctx)?["sessions"], 0);
    }
    let last = report.ids.iter().max().unwrap();
    let extra = root.join("last.awz");
    db.archive_sessions(&ctx.agents, &[], Some(last), &extra)?;
    target.restore_sessions(&ctx.agents, &extra, &root.join("prior"))?;
    assert!(
        target
            .restore_sessions(&ctx.agents, &archive, &dest)
            .is_err()
    );
    assert!(!dest.exists());
    assert_eq!(target.reader()?.check(&ctx)?["sessions"], 1);
    Ok(())
}
