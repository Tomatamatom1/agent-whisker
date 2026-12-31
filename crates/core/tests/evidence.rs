use agent_whisker_core::{Context, SessionRoot, Store, Tool};
use anyhow::Result;
use serde_json::{Value, json};
use std::{fs, path::PathBuf};

struct Logs {
    temp: tempfile::TempDir,
    path: PathBuf,
    store: Store,
    ctx: Context,
}

impl Logs {
    fn new() -> Result<Self> {
        let temp = tempfile::tempdir()?;
        let root = temp.path().canonicalize()?;
        let store = Store::new(root.join("db"))?;
        store.init()?;
        let path = root.join("logs");
        fs::create_dir(&path)?;
        Ok(Self {
            temp,
            path,
            store,
            ctx: Context::new(root.clone(), root),
        })
    }
    fn log(&self, name: &str, turns: &[(&str, &str)]) -> Result<()> {
        let mut text = String::new();
        for (i, (role, body)) in turns.iter().enumerate() {
            text+=&json!({"type":role,"sessionId":name,"cwd":self.temp.path(),
             "timestamp":1_700_000_000_000_i64+i as i64*1000,"message":{"role":role,"content":body}}).to_string();
            text.push('\n');
        }
        fs::write(self.path.join(format!("{name}.jsonl")), text)?;
        Ok(())
    }
    fn sync(&self) -> Result<()> {
        self.store.sync(&[SessionRoot {
            harness: "claude".into(),
            path: self.path.clone(),
        }])?;
        Ok(())
    }
    fn get(&self, args: Value) -> Result<Value> {
        let limit = args["max_bytes"].as_u64().unwrap_or(4096);
        let r = self.store.reader()?.call(&self.ctx, Tool::Retrieve, args)?;
        assert!(serde_json::to_vec(&r)?.len() <= limit as usize);
        Ok(r)
    }
}
fn quotes(packet: &Value) -> impl Iterator<Item = &Value> {
    packet["hits"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|h| std::iter::once(h).chain(h["context"].as_array().into_iter().flatten()))
}
fn has(packet: &Value, text: &str) -> bool {
    quotes(packet).any(|q| q["text"].as_str().unwrap().contains(text))
}

#[test]
fn mixed_topics_keep_the_right_answer_and_unchanged_default() -> Result<()> {
    let f = Logs::new()?;
    let fixture: Value = serde_json::from_str(include_str!("../../../evals/dialogue/topics.json"))?;
    let turns = fixture["turns"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| (t[0].as_str().unwrap(), t[1].as_str().unwrap()))
        .collect::<Vec<_>>();
    f.log("mixed", &turns)?;
    f.sync()?;
    let query = &fixture["cases"][1]["query"];
    let old = f.get(json!({"query":query}))?;
    let off = f.get(json!({"query":query,"evidence":false,"windows":false}))?;
    assert_eq!(serde_json::to_vec(&old)?, serde_json::to_vec(&off)?);
    assert!(!has(&old, "笔记本"));
    let invoice = f.get(json!({"query":query,"evidence":true}))?;
    assert!(has(&invoice, "笔记本"), "{invoice}");
    assert!(has(&invoice, "that export"));
    assert!(!has(&invoice, "就留这台"));
    let photo = f.get(json!({"query":fixture["cases"][0]["query"],"evidence":true}))?;
    assert!(has(&photo, "photo schedule"));
    assert!(has(&photo, "就留这台"));
    assert!(has(&photo, "falling asleep"), "{photo}");
    assert!(!has(&photo, "笔记本"));
    let mini = f.get(json!({"query":fixture["cases"][2]["query"],"evidence":true}))?;
    assert!(has(&mini, "falling asleep") && has(&mini, "off the photo"));
    assert!(!has(&mini, "笔记本"));
    for p in [&invoice, &photo, &mini] {
        for q in quotes(p) {
            let (role, text) = turns[q["at"].as_u64().unwrap() as usize];
            let i = q["offset"].as_u64().unwrap() as usize;
            let s = q["text"].as_str().unwrap();
            assert_eq!(q["who"], role);
            assert_eq!(s, &text[i..i + s.len()]);
        }
    }
    Ok(())
}

#[test]
fn answers_obey_time_role_visibility_and_topic_boundaries() -> Result<()> {
    let f = Logs::new()?;
    let query = "WREN_42";
    for (answer, wanted) in [
        ("两台都启用。", true),
        ("另一个项目换成蓝色。", false),
        ("WREN_43 改成绿色。", false),
        ("换个话题，咖啡豆还有吗？", false),
    ] {
        f.log(
            "case",
            &[
                ("user", "安排 WREN_42 的月报归档。"),
                ("assistant", "请确认是否在两台机器启用。"),
                ("user", answer),
            ],
        )?;
        f.sync()?;
        let p = f.get(json!({"query":query,"evidence":true}))?;
        assert_eq!(has(&p, answer), wanted, "{p}");
        for mut args in [
            json!({"role":"user"}),
            json!({"until":"2023-11-14T22:13:22Z"}),
            json!({"except_session":"case"}),
        ] {
            args["query"] = query.into();
            args["evidence"] = true.into();
            args["windows"] = true.into();
            let r = f.get(args)?;
            assert!(!has(&r, answer), "{r}");
        }
    }
    Ok(())
}

#[test]
fn retain_distinct_correction_ranges_and_skip_unrelated_changes() -> Result<()> {
    let f = Logs::new()?;
    let pad = "校验中间产物。".repeat(130);
    let statement = "🟢 SHIP_73 的夜间任务在两台运行。";
    let change = "更正，上述安排取消，只保留一台。";
    let body = format!("另一个项目的打印计划已作废。\n\n{pad}\n\n{statement}\n\n{pad}\n\n{change}");
    f.log("long", &[("assistant", &body)])?;
    f.sync()?;
    for windows in [false, true] {
        let p = f.get(json!({"query":"SHIP_73 夜间任务","evidence":true,"windows":windows}))?;
        assert!(has(&p, statement) && has(&p, change), "{p}");
        assert!(!has(&p, "打印计划"));
        for q in quotes(&p) {
            let i = q["offset"].as_u64().unwrap() as usize;
            assert!(body[i..].starts_with(q["text"].as_str().unwrap()));
        }
    }
    Ok(())
}

#[test]
fn windows_compete_before_the_cut_and_keep_cross_paragraph_ids() -> Result<()> {
    let f = Logs::new()?;
    let query = "harbor copper buffer migration";
    let target = "harbor copper buffer approved for rollout.";
    f.log("answer", &[("assistant", target)])?;
    for i in 0..40 {
        let body = query
            .split_whitespace()
            .map(|w| format!("{w} report {i}. {}", "routine observation. ".repeat(40)))
            .collect::<Vec<_>>()
            .join("\n\n");
        f.log(&format!("noise-{i}"), &[("assistant", &body)])?;
    }
    f.log(
        "cross",
        &[("assistant", "NOVA_15 执行说明\n\n镜像两台都部署。")],
    )?;
    f.sync()?;
    assert!(!has(&f.get(json!({"query":query}))?, target));
    let p = f.get(json!({"query":query,"windows":true}))?;
    assert!(has(&p, target), "{p}");
    let r = f.get(json!({"query":"NOVA_15 镜像","windows":true}))?;
    assert!(has(&r, "NOVA_15") && has(&r, "两台都部署"));
    let r = f.get(json!({"query":"\"harbor copper\"","windows":true}))?;
    assert_eq!(r["hits"].as_array().unwrap().len(), 1);
    Ok(())
}

#[test]
fn rephrasing_only_fills_spare_slots_without_changing_primary_quotes() -> Result<()> {
    let f = Logs::new()?;
    f.log(
        "source",
        &[
            ("user", "交付前需要校对清单。"),
            ("assistant", "要检查装箱记录吗？"),
            ("user", "只查托盘标签。"),
        ],
    )?;
    f.log(
        "other",
        &[("assistant", "Inspect manifest before shipping.")],
    )?;
    f.sync()?;
    let q = "inspect manifest";
    let original = f.get(json!({"query":q,"evidence":true}))?;
    let extended = f.get(json!({"query":q,"evidence":true,"rephrase":"校对清单"}))?;
    assert_eq!(original["hits"][0], extended["hits"][0]);
    assert!(has(&extended, "托盘标签"));
    assert_eq!(extended["hits"][1]["via"], "rephrase");
    let one = f.get(json!({"query":q,"evidence":true,"rephrase":"校对清单","limit":1}))?;
    assert_eq!(one["hits"].as_array().unwrap().len(), 1);
    let alt=f.get(json!({"query":"inspection","rephrase":"校对清单","except_session":"other","evidence":true}))?;
    assert_eq!(alt["coverage_query"], "rephrase");
    assert!(has(&alt, "托盘标签"));
    for query in ["WREN_42", "\"exact text\"", "version 777"] {
        assert!(f.get(json!({"query":query,"rephrase":"校对清单"})).is_err());
    }
    let skip =
        f.get(json!({"query":q,"rephrase":"校对清单","except_session":"source","evidence":true}))?;
    assert!(!has(&skip, "清单"));
    for budget in [768, 810, 900, 1024] {
        f.get(json!({"query":q,"rephrase":"校对清单","max_bytes":budget,"evidence":true}))?;
    }
    Ok(())
}

#[test]
fn late_decisions_need_their_own_subject_and_visible_pair() -> Result<()> {
    let f = Logs::new()?;
    let mut turns = vec![("user", "计划为 WREN_42 配置夜间备份，启用两个节点。")];
    turns.extend(vec![("assistant", "准备工作进行中。"); 200]);
    turns.extend([
        ("assistant", "夜间备份的远端也要启动吗？"),
        ("user", "就留这台吧。"),
        ("assistant", "另一个项目的夜间备份也启动吗？"),
        ("user", "只在外面跑。"),
    ]);
    f.log("one", &turns)?;
    f.sync()?;
    let q = "WREN_42 夜间备份";
    let get = |params: Value| {
        let mut args = params;
        args["query"] = q.into();
        args["evidence"] = true.into();
        f.get(args)
    };
    let all = get(json!({}))?;
    assert!(has(&all, "就留这台"), "{all}");
    assert!(has(&all, "远端"));
    assert!(!has(&all, "外面"));
    assert!(!has(
        &get(json!({"until":"2023-11-14T22:16:42Z"}))?,
        "就留这台"
    ));
    assert!(!has(&get(json!({"role":"user"}))?, "就留这台"));
    let tight = get(json!({"max_bytes":768}))?;
    assert_eq!(has(&tight, "就留这台"), has(&tight, "远端"));
    f.store.forget("one", &f.ctx.agents)?;
    assert!(
        get(json!({"windows":true}))?["hits"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    Ok(())
}

#[test]
fn mixed_tickets_do_not_inherit_answers_and_tiny_budgets_keep_pairs_atomic() -> Result<()> {
    let f = Logs::new()?;
    let title = "NOVA_15 请确认部署计划";
    let q = "NOVA_15";
    f.log(
        "a",
        &[
            ("user", title),
            ("assistant", "NOVA_16 也同步上线吗？"),
            ("user", "两台都启动。"),
        ],
    )?;
    f.sync()?;
    let p = f.get(json!({"query":q,"evidence":true,"windows":true}))?;
    assert!(!has(&p, "NOVA_16") && !has(&p, "两台"));
    let prompt = format!("{}是否两台都启动？", "请检查备份。".repeat(20));
    f.log(
        "b",
        &[
            ("user", "NOVA_17 明天如何处理？"),
            ("assistant", &prompt),
            ("user", "只启用一台。"),
        ],
    )?;
    f.sync()?;
    let p = f.get(json!({"query":"NOVA_17","max_bytes":768,"evidence":true}))?;
    assert!(has(&p, "NOVA_17"));
    assert!(!has(&p, "只启用一台"));
    assert_eq!(p["budget_limited"], true);
    assert_eq!(p["hits"][0]["context_limited"], true);
    Ok(())
}

#[test]
fn window_mode_honors_source_boundaries_and_cancellation() -> Result<()> {
    let f = Logs::new()?;
    let mut turns = vec![
        (
            "assistant",
            "aurora\n\nfirst\n\nsailing\n\nlast\n\nmanifest"
        );
        540
    ];
    turns.push(("assistant", "unrelated"));
    f.log("queue", &turns)?;
    f.sync()?;
    let calls = std::cell::Cell::new(0);
    let err = f
        .store
        .reader()?
        .call_cancellable(
            &f.ctx,
            Tool::Retrieve,
            json!({"query":"aurora sailing","windows":true}),
            &|| {
                calls.set(calls.get() + 1);
                calls.get() > 1
            },
        )
        .unwrap_err();
    assert!(err.to_string().contains("cancelled"));
    let p = f.get(json!({"query":"aurora sailing","windows":true}))?;
    assert_eq!(p["window_limited"], true);
    let r = f.get(json!({"query":"aurora sailing","windows":true,"except_session":"queue"}))?;
    assert_eq!(r["hits"], json!([]));
    Ok(())
}

#[test]
fn review_obeys_scope_and_keeps_subtitle_offsets() -> Result<()> {
    let f = Logs::new()?;
    let zh = "明天早上六点要叫你起床吗？";
    let subtitle =
        json!({"lines":[{"ja":"おはよう。","zh":zh}],"motion":"x".repeat(500)}).to_string();
    f.log(
        "main",
        &[
            ("user", "请安排 WREN_42 的清晨闹钟。"),
            ("assistant", "正在核对日历。"),
            ("assistant", &subtitle),
            ("user", "可以，推迟十分钟。"),
            ("assistant", "另外，这个也要吗？"),
            ("user", "好。"),
            ("assistant", "WREN_43 也要吗？"),
            ("user", "可以。"),
            ("assistant", "明天要去海边吗？"),
            ("assistant", "正在查询。"),
            ("user", "收到。"),
            ("assistant", "要继续吗？"),
            ("user", "<task-notification>private</task-notification>"),
        ],
    )?;
    f.log(
        "other",
        &[
            ("user", "其他任务。"),
            ("assistant", "别处的追问？"),
            ("user", "是。"),
        ],
    )?;
    f.sync()?;
    let mut reader = f.store.reader()?;
    let get = |reader: &mut agent_whisker_core::Reader, mut args: Value| -> Result<Value> {
        args["query"] = "WREN_42 清晨闹钟".into();
        args["evidence"] = true.into();
        reader.retrieve_for_review(&f.ctx, args, &|| false)
    };
    let r = get(&mut reader, json!({}))?;
    assert_eq!(
        r["packet"],
        f.get(json!({"query":"WREN_42 清晨闹钟","evidence":true}))?
    );
    assert_eq!(r["pairs"].as_array().unwrap().len(), 1);
    let q = &r["pairs"][0][0];
    let start = q["offset"].as_u64().unwrap() as usize;
    assert_eq!(&subtitle[start..start + zh.len()], zh);
    assert_eq!(q["text"], zh);
    assert_eq!(r["pairs"][0][1]["reply_to"], q["at"]);
    assert_eq!(r["pairs"][0][1]["text"], "可以，推迟十分钟。");
    for args in [
        json!({"role":"user"}),
        json!({"role":"assistant"}),
        json!({"harness":"codex"}),
        json!({"until":"2023-11-14T22:13:23Z"}),
        json!({"except_session":"main"}),
    ] {
        assert_eq!(get(&mut reader, args)?["pairs"], json!([]));
    }
    assert!(
        reader
            .retrieve_for_review(&f.ctx, json!({"query":"WREN_42","evidence":true}), &|| true)
            .is_err()
    );
    for q in [
        json!({"lines":[{"ja":"確認","zh":"这里有\"引号\"吗？"}]}),
        json!({"lines":[{"ja":"確認","zh":zh}],"metadata":zh}),
        json!({"lines":[{"ja":"確認","zh":"另外，去喝咖啡吗？"}]}),
    ] {
        // The collector deliberately retains the longer version of a log.
        let sample = Logs::new()?;
        sample.log(
            "main",
            &[
                ("user", "请安排 WREN_42 的清晨闹钟。"),
                ("assistant", "核对中。"),
                ("assistant", &q.to_string()),
                ("user", "确认。"),
            ],
        )?;
        sample.sync()?;
        let packet = sample.store.reader()?.retrieve_for_review(
            &sample.ctx,
            json!({"query":"WREN_42 清晨闹钟","evidence":true}),
            &|| false,
        )?;
        assert_eq!(packet["packet"]["hits"][0]["at"], 0);
        assert_eq!(packet["pairs"], json!([]));
    }
    Ok(())
}

#[test]
fn retrieve_scopes_are_intersections_and_never_expand_to_documents() -> Result<()> {
    let f = Logs::new()?;
    f.log("alpha", &[("user", "FORK_407 只改第一台。")])?;
    f.log("beta", &[("user", "FORK_407 放到第二台。")])?;
    f.sync()?;
    let args =
        json!({"query":"FORK_407","packing":"balanced","session":"alpha","cwd":f.temp.path()});
    let p = f.get(args.clone())?;
    assert_eq!(p["searched"]["sessions"], 1);
    assert!(p["searched"].get("documents").is_none());
    assert!(has(&p, "第一台") && !has(&p, "第二台"));
    for extra in [
        json!({"except_session":"alpha"}),
        json!({"session":"missing"}),
        json!({"cwd":f.temp.path().join("sibling")}),
        json!({"since":"2023-11-15T00:00:00Z"}),
    ] {
        let mut changed = args.clone();
        changed
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        assert_eq!(f.get(changed)?["hits"], json!([]));
    }
    for invalid in [
        json!({"cwd":"relative"}),
        json!({"project":true}),
        json!({"corpus":"library"}),
        json!({"corpus":"all"}),
        json!({"packing":"unknown"}),
        json!({"evidence":false}),
    ] {
        let mut changed = args.clone();
        changed
            .as_object_mut()
            .unwrap()
            .extend(invalid.as_object().unwrap().clone());
        assert!(f.get(changed).is_err());
    }
    Ok(())
}

#[test]
fn compact_preserves_standalone_revisions_and_conflicting_reports() -> Result<()> {
    let f = Logs::new()?;
    let turns = [
        ("user", "DOCK_303 调整导出时间。"),
        ("assistant", "周五几点开始？"),
        ("user", "早上八点。"),
        ("assistant", "收到。"),
        ("assistant", "DOCK_303 周五早上八点通过。"),
        ("assistant", "收到。"),
        ("user", "DOCK_303 更正，周五下午三点。"),
        ("assistant", "嗯。"),
        ("assistant", "DOCK_303 正在检查。"),
        ("assistant", "收到。"),
        ("assistant", "DOCK_303 复测成功。"),
        ("assistant", "收到。"),
        ("assistant", "DOCK_303 最终重跑失败，日志含有 \"🌧\"。"),
    ];
    f.log("dock", &turns)?;
    f.sync()?;
    let args = json!({"query":"DOCK_303","packing":"compact"});
    let p = f.get(args.clone())?;
    let ranked = f.get(json!({"query":"DOCK_303","evidence":true}))?;
    assert_eq!(p["hits"][0], ranked["hits"][0]);
    for text in ["早上八点。", "周五几点", "更正", "复测成功", "重跑失败"] {
        assert!(has(&p, text), "{text}: {p}");
    }
    assert!(p["hits"].as_array().unwrap().len() < ranked["hits"].as_array().unwrap().len());
    for budget in [768, 920, 1024, 1280, 1536, 1900, 2048, 3072] {
        let mut trial = args.clone();
        trial["max_bytes"] = budget.into();
        let p = f.get(trial)?;
        assert_eq!(has(&p, "早上八点。"), has(&p, "周五几点"));
        for q in quotes(&p) {
            let (role, src) = turns[q["at"].as_u64().unwrap() as usize];
            assert_eq!(role, q["who"]);
            let start = q["offset"].as_u64().unwrap() as usize;
            assert!(src[start..].starts_with(q["text"].as_str().unwrap()));
        }
    }
    f.log("another", &[("user", "DOCK_303 另一段记录。")])?;
    f.sync()?;
    let both = f.get(json!({"query":"DOCK_303","packing":"compact","limit":12}))?;
    assert_eq!(both["searched"]["sessions"], 2);
    assert!(has(&both, "另一段记录"));
    assert_eq!(
        both,
        f.get(json!({"query":"DOCK_303","evidence":true,"limit":12}))?
    );
    Ok(())
}

#[test]
fn a_single_session_cache_cannot_answer_for_a_sibling_or_an_old_generation() -> Result<()> {
    let f = Logs::new()?;
    f.log(
        "one",
        &[
            ("user", "琥珀 harbor alpha"),
            ("assistant", "harbor 琥珀 first"),
        ],
    )?;
    f.log(
        "two",
        &[
            ("user", "琥珀 harbor beta"),
            ("assistant", "harbor 琥珀 second"),
        ],
    )?;
    f.sync()?;
    let mut reader = f.store.reader()?;
    let call = |r: &mut agent_whisker_core::Reader, args: Value| -> Result<Value> {
        let scoped = r.call(&f.ctx, Tool::Retrieve, args.clone())?;
        assert_eq!(scoped, f.get(args)?);
        Ok(scoped)
    };
    let query = "harbor 琥珀";
    let first = json!({"query":query,"session":"one","windows":true});
    let other = json!({"query":query,"session":"two","windows":true});
    let both = json!({"query":query,"corpus":"sessions","windows":true});
    let a = call(&mut reader, first.clone())?;
    assert!(has(&a, "alpha") && !has(&a, "beta"));
    let ab = call(&mut reader, both.clone())?;
    assert!(has(&ab, "alpha") && has(&ab, "beta"));
    let b = call(&mut reader, other.clone())?;
    assert!(has(&b, "beta") && !has(&b, "alpha"));
    let user = call(
        &mut reader,
        json!({"query":query,"session":"two","role":"user"}),
    )?;
    assert!(has(&user, "beta") && !has(&user, "second"));
    let phrase = call(
        &mut reader,
        json!({"query":"\"harbor beta\"","session":"one"}),
    )?;
    assert_eq!(phrase["hits"], json!([]));
    let new = [
        ("user", "琥珀 harbor alpha"),
        ("assistant", "harbor 琥珀 first"),
        ("user", "琥珀 harbor appended"),
    ];
    f.log("one", &new)?;
    f.sync()?;
    let changed = call(&mut reader, both)?;
    assert_ne!(changed["generation"], ab["generation"]);
    assert!(has(&changed, "appended"));
    assert!(!has(&call(&mut reader, other)?, "appended"));
    assert!(has(&call(&mut reader, first)?, "appended"));
    Ok(())
}

#[test]
fn a_buried_exchange_survives_progress_without_changing_the_anchor() -> Result<()> {
    let f = Logs::new()?;
    let mut lines = vec![
        (
            "user",
            "Could you arrange a morning review for BIRD_400 log archive by Friday?".to_owned(),
        ),
        ("assistant", "Should we use the blue disk?".into()),
        ("user", "Yes, only that disk.".into()),
        ("assistant", "Noted.".into()),
        (
            "user",
            "BIRD_400 log archive. Correction. Use the green disk only after the dry run.".into(),
        ),
        ("assistant", "Noted.".into()),
        (
            "assistant",
            "BIRD_400 log archive. The green disk failed the final verification in the dry run."
                .into(),
        ),
        ("assistant", "Noted.".into()),
    ];
    for i in 0..630 {
        lines.push((
            "assistant",
            format!("BIRD_400 log archive. Still running {i}."),
        ));
    }
    lines.push((
        "user",
        "BIRD_401 log archive. Correction. Never include this ticket.".into(),
    ));
    let borrowed = lines
        .iter()
        .map(|(k, t)| (*k, t.as_str()))
        .collect::<Vec<_>>();
    f.log("busy", &borrowed)?;
    f.sync()?;
    let args = json!({"query":"BIRD_400 log archive","evidence":true,"windows":true,
                      "session":"busy","max_bytes":2048,"limit":4});
    let ranked = f.get(args.clone())?;
    assert_eq!(ranked["window_limited"], true);
    assert!(!has(&ranked, "blue disk"));
    for policy in ["balanced", "compact"] {
        let mut request = args.clone();
        request["packing"] = policy.into();
        let result = f.get(request.clone())?;
        assert_eq!(ranked["hits"][0], result["hits"][0]);
        assert_eq!(result["window_limited"], true);
        assert!(result["hits"].as_array().unwrap().len() <= 4);
        for required in [
            "blue disk",
            "only that disk",
            "green disk only",
            "failed the final",
        ] {
            assert!(has(&result, required), "{required}: {result}");
        }
        assert!(!has(&result, "BIRD_401"));
        for q in quotes(&result) {
            let (role, source) = borrowed[q["at"].as_u64().unwrap() as usize];
            assert_eq!(q["who"], role);
            let start = q["offset"].as_u64().unwrap() as usize;
            assert!(source[start..].starts_with(q["text"].as_str().unwrap()));
        }
        let mut scope = request.clone();
        scope["since"] = "2023-11-14T22:13:30Z".into();
        let filtered = f.get(scope)?;
        assert!(!has(&filtered, "green disk") && !has(&filtered, "blue disk"));
        request["role"] = "assistant".into();
        assert!(!has(&f.get(request)?, "only that disk"));
    }
    Ok(())
}

#[test]
fn overlapping_ticket_topics_do_not_form_a_single_timeline() -> Result<()> {
    let f = Logs::new()?;
    let mut turns = vec![
        (
            "user",
            "FORK_73 copper relay. Decide the release.".to_owned(),
        ),
        ("assistant", "May I publish it?".into()),
        ("user", "Wait for the next build.".into()),
        ("assistant", "Noted.".into()),
    ];
    for i in 0..20 {
        turns.push((
            "assistant",
            format!("FORK_74 copper relay. Still running {i}."),
        ));
    }
    turns.push((
        "assistant",
        "FORK_74 copper relay. Published successfully.".into(),
    ));
    f.log(
        "split",
        &turns
            .iter()
            .map(|(who, text)| (*who, text.as_str()))
            .collect::<Vec<_>>(),
    )?;
    f.sync()?;
    let args = json!({"query":"copper relay","session":"split","windows":true,"evidence":true,"max_bytes":2048,"limit":3});
    let ranked = f.get(args.clone())?;
    for policy in ["balanced", "compact"] {
        let mut call = args.clone();
        call["packing"] = policy.into();
        assert_eq!(ranked, f.get(call)?);
    }
    let exact =
        f.get(json!({"query":"FORK_73 copper relay","packing":"balanced","windows":true}))?;
    assert!(has(&exact, "next build") && !has(&exact, "FORK_74"));
    Ok(())
}

#[test]
fn trace_keeps_direct_answer_and_locates_consecutive_user_revisions() -> Result<()> {
    let f = Logs::new()?;
    let turns = [
        ("user", "安排 WREN_42 的月报归档。"),
        ("assistant", "两台机器都启用吗？"),
        ("user", "两台都启用。"),
        ("assistant", "我会处理。"),
        ("user", "更正，先只开笔记本。"),
        ("assistant", "收到。"),
        ("user", "Scratch that, keep both off."),
        ("user", "看看文档。"),
        ("user", "改成绿色。"),
    ];
    f.log("revision", &turns)?;
    f.sync()?;
    let q = "WREN_42";
    let plain = f.get(json!({"query":q,"evidence":true}))?;
    let traced = f.get(json!({"query":q,"trace":true,"packing":"balanced"}))?;
    assert!(plain["hits"][0].get("revisions").is_none());
    let hit = &traced["hits"][0];
    assert_eq!(hit["context"], plain["hits"][0]["context"]);
    assert_eq!(hit["context"][1]["at"], 2);
    let steps = hit["revisions"].as_array().unwrap();
    assert_eq!(steps.len(), 2, "{traced}");
    for (i, step) in steps.iter().enumerate() {
        let pos = 4 + i * 2;
        assert_eq!(step["relation"], "possible_revision");
        assert_eq!(step["revises_at"], pos - 2);
        assert_eq!(step["at"], pos);
        assert_eq!(step["who"], "user");
        assert_eq!(step["offset"], 0);
        assert_eq!(step["text"], turns[pos].1);
    }
    let early = f.get(json!({"query":q,"trace":true,"until":"2023-11-14T22:13:26Z"}))?;
    assert_eq!(early["hits"][0]["revisions"].as_array().unwrap().len(), 1);
    for bytes in [768, 850, 950, 1024, 1100, 1200] {
        let limited = f.get(json!({"query":q,"trace":true,"max_bytes":bytes}))?;
        if let Some(items) = limited["hits"][0]["revisions"].as_array() {
            assert_eq!(&steps[..items.len()], items);
            assert_eq!(limited["hits"][0]["context"][1]["at"], 2);
        }
    }
    for mut args in [
        json!({"role":"user"}),
        json!({"subagents":true}),
        json!({"rephrase":"other"}),
        json!({"evidence":false}),
        json!({"corpus":"library"}),
        json!({"include_notices":true}),
    ] {
        args["query"] = q.into();
        args["trace"] = true.into();
        assert!(f.get(args).is_err());
    }
    Ok(())
}

#[test]
fn trace_stops_at_different_requests_and_intervening_questions() -> Result<()> {
    let f = Logs::new()?;
    let cases = [
        ("assistant", "是否在手机上启用？"),
        ("assistant", "换个话题，谈谈成本。"),
        ("user", "更正 WREN_43 的方案。"),
        ("user", "收到。"),
        ("user", "Use a different program."),
        ("user", "改成单机吗？"),
        ("user", "更正，另一个项目需要两个。"),
    ];
    for (i, row) in cases.iter().enumerate() {
        f.log(
            &format!("barrier{i}"),
            &[
                ("user", "WREN_42"),
                ("assistant", "确认在两台都启用吗？"),
                ("user", "两台都启用。"),
                *row,
                ("user", "改成蓝色。"),
            ],
        )?;
    }
    f.sync()?;
    for i in 0..cases.len() {
        let out = f.get(json!({"session":format!("barrier{i}"),"query":"WREN_42","trace":true}))?;
        assert_eq!(out["hits"][0]["context"][1]["at"], 2, "{out}");
        assert!(out["hits"][0].get("revisions").is_none(), "{out}");
    }
    Ok(())
}
