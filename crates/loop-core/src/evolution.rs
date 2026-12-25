//! Desktop review reads evidence on demand. Historical snapshots can contain
//! carried-forward posts, so a reading keeps its own timestamp.
use crate::{
    Store,
    runlog::{new_id, now_ms},
};
use anyhow::{Result, ensure};
use rusqlite::{OptionalExtension, params};
use serde_json::{Value, json};

pub fn history(store: &Store, account: &str) -> Result<Value> {
    let c = store.conn();
    ensure!(
        c.query_row(
            "SELECT EXISTS(SELECT 1 FROM account WHERE id=?1 AND removed_at IS NULL)",
            [account],
            |r| r.get::<_, bool>(0)
        )?,
        "账号不可用"
    );
    let mut q = c.prepare(
        "SELECT m.id,m.kind,m.text,m.source,m.updated_at,m.meta,a.id,a.handle,a.platform
        FROM memory m JOIN account a ON m.account_id=a.id
        WHERE m.account_id=?1 AND m.scope='account' AND m.status='active'
          AND (m.valid_until IS NULL OR m.valid_until>?2)
        ORDER BY m.kind='example',m.updated_at DESC LIMIT 600",
    )?;
    let facts=q.query_map(params![account,now_ms()],|r|{
        let meta:Value=serde_json::from_str(&r.get::<_,String>(5)?).unwrap_or_default();
        Ok(json!({"id":r.get::<_,String>(0)?,"kind":r.get::<_,String>(1)?,
            "text":r.get::<_,String>(2)?,"source":r.get::<_,String>(3)?,"at":r.get::<_,i64>(4)?,
            "account":r.get::<_,String>(6)?,"handle":r.get::<_,String>(7)?,"platform":r.get::<_,String>(8)?,
            "quote":meta["evidence"]["quote"],"run":meta["evidence"]["run"],"thread":meta["evidence"]["thread"],
            "draft":meta["draft"],"finalText":meta["finalText"],"dropReason":meta["dropReason"]}))
    })?.collect::<Result<Vec<_>,_>>()?;
    let mut q=c.prepare("SELECT at,followers,posts FROM snapshot WHERE account_id=?1 AND at>=?2 ORDER BY at DESC LIMIT 360")?;
    let mut snapshots=q.query_map(params![account,now_ms()-90*86_400_000_i64],|r|{
        let posts:Vec<crate::stats::PostStat>=serde_json::from_str(&r.get::<_,String>(2)?).unwrap_or_default();
        Ok(json!({"at":r.get::<_,i64>(0)?,"followers":r.get::<_,Option<i64>>(1)?,"posts":posts}))
    })?.collect::<Result<Vec<_>,_>>()?;
    snapshots.reverse();
    let mut q=c.prepare("SELECT id,trial,title,hypothesis,verdict,note,at FROM experiment_event WHERE account_id=?1 ORDER BY at,rowid")?;
    let events=q.query_map([account],|r|Ok(json!({
        "id":r.get::<_,String>(0)?,"trial":r.get::<_,String>(1)?,"title":r.get::<_,String>(2)?,
        "hypothesis":r.get::<_,String>(3)?,"verdict":r.get::<_,String>(4)?,
        "note":r.get::<_,String>(5)?,"at":r.get::<_,i64>(6)?
    })))?.collect::<Result<Vec<_>,_>>()?;
    let research = crate::research::history(&c, account, now_ms())?;
    let job:Option<Value>=c.query_row("SELECT due,lease,error FROM research_job WHERE account_id=?1 AND due<?2",params![account,i64::MAX],|r|Ok(json!({
        "due":r.get::<_,i64>(0)?,"running":r.get::<_,Option<String>>(1)?.is_some(),"error":r.get::<_,Option<String>>(2)?
    }))).optional()?;
    let mut reports=c.prepare("SELECT at,summary FROM research_analysis WHERE account_id=?1 ORDER BY at DESC,rowid DESC LIMIT 12")?;
    let analyses = reports
        .query_map([account], |r| {
            Ok(json!({"at":r.get::<_,i64>(0)?,"summary":r.get::<_,String>(1)?}))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(
        json!({"facts":facts,"snapshots":snapshots,"events":events,"research":research,"job":job,"analyses":analyses}),
    )
}

pub fn record(store: &Store, account: &str, entry: Value) -> Result<String> {
    let field = |key: &str| entry[key].as_str().unwrap_or("").trim();
    let (verdict, note) = (field("verdict"), field("note"));
    let id = new_id("exp");
    let mut c = store.conn();
    let tx = c.transaction()?;
    ensure!(
        tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM account WHERE id=?1 AND removed_at IS NULL)",
            [account],
            |r| r.get::<_, bool>(0)
        )?,
        "账号不可用"
    );
    let (trial, title, hypothesis) = if verdict == "test" {
        ensure!(
            !field("title").is_empty() && !field("hypothesis").is_empty(),
            "请写明试验和假设"
        );
        (
            id.clone(),
            field("title").to_owned(),
            field("hypothesis").to_owned(),
        )
    } else {
        ensure!(
            matches!(verdict, "extend" | "keep" | "stop") && !note.is_empty(),
            "请写下观察结果"
        );
        let trial = field("trial");
        let row:Option<(String,String,String,String)>=tx.query_row(
            "SELECT id,title,hypothesis,verdict FROM experiment_event WHERE account_id=?1 AND trial=?2 ORDER BY at DESC,rowid DESC LIMIT 1",
            params![account,trial],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?))).optional()?;
        let Some((last, title, hypothesis, state)) = row else {
            anyhow::bail!("找不到该账号的试验")
        };
        ensure!(
            last == field("previous") && matches!(state.as_str(), "test" | "extend"),
            "试验状态已变化，请刷新"
        );
        (trial.to_owned(), title, hypothesis)
    };
    tx.execute("INSERT INTO experiment_event(id,account_id,trial,title,hypothesis,verdict,note,at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8)",
        params![id,account,trial,title,hypothesis,verdict,note,now_ms()])?;
    if matches!(verdict, "keep" | "stop") && crate::memory::learning_policy(&tx)?.experiments {
        use crate::memory::{NewMemory, Scope, add_new_conn};
        let (label, kind) = if verdict == "keep" {
            ("保留", "pattern")
        } else {
            ("停止", "lesson")
        };
        let text = format!("【{label}】{title} · {hypothesis}。观察结果：{note}");
        if !crate::memory::requires_review(&text) {
            add_new_conn(
                &tx,
                &NewMemory {
                    scope: Scope::Account,
                    account_id: Some(account),
                    kind,
                    source: "data",
                    text: &text,
                    meta: json!({"via":"experiment","trial":trial,"event":id,"verdict":verdict,"automatic":true}),
                    ..Default::default()
                },
                "loop",
                "根据该账号已记录的试验结论保存",
            )?;
        }
    }
    if verdict == "stop" {
        let linked = crate::research::history(&tx, account, now_ms())?;
        for row in linked.into_iter().filter(|r| {
            r["trial"] == trial && !matches!(r["status"].as_str(), Some("withdrawn" | "superseded"))
        }) {
            crate::research::revise(&tx, account, row, None, now_ms())?;
        }
    }
    tx.commit()?;
    Ok(id)
}

#[test]
fn history_keeps_decisions_scoped_and_rejects_stale_edits() {
    let s = Store::memory().unwrap();
    s.conn().execute_batch("INSERT INTO persona(id,name) VALUES ('p','测试');
        INSERT INTO phone(id,name,region,endpoint,persona_id) VALUES ('B','手机','cn','adb:one','p');
        INSERT INTO account(id,phone_id,persona_id,platform,handle,status) VALUES ('a','B','p','xhs','@甲','ok'),('b','B','p','xhs','@乙','ok');").unwrap();
    let id = record(
        &s,
        "a",
        json!({"title":"早餐","hypothesis":"清单可能更适合收藏","verdict":"test"}),
    )
    .unwrap();
    let change = json!({"trial":id,"previous":id,"note":"连续两条高于中位数","verdict":"keep"});
    assert!(record(&s, "b", change.clone()).is_err());
    record(&s, "a", change.clone()).unwrap();
    assert!(record(&s, "a", change).is_err());
    assert_eq!(history(&s, "a").unwrap()["events"][1]["verdict"], "keep");
    assert_eq!(history(&s, "b").unwrap()["events"], json!([]));
    let facts = history(&s, "a").unwrap()["facts"].clone();
    assert_eq!(facts.as_array().unwrap().len(), 1);
    assert_eq!(facts[0]["kind"], "pattern");
    assert_eq!(history(&s, "b").unwrap()["facts"], json!([]));
    let stop = |title: &str| {
        let t = record(
            &s,
            "b",
            json!({"verdict":"test","title":title,"hypothesis":"提高收藏"}),
        )
        .unwrap();
        record(
            &s,
            "b",
            json!({"trial":t,"previous":t,"verdict":"stop","note":"本周没有增长"}),
        )
        .unwrap();
    };
    stop("付费投放");
    assert_eq!(history(&s, "b").unwrap()["facts"], json!([]));
    stop("图文形式");
    assert_eq!(history(&s, "b").unwrap()["facts"][0]["kind"], "lesson");
    crate::memory::configure_learning(
        &s,
        Some(crate::memory::LearningPolicy {
            preferences: true,
            experiments: false,
        }),
    )
    .unwrap();
    stop("新封面");
    assert_eq!(
        history(&s, "b").unwrap()["facts"].as_array().unwrap().len(),
        1
    );
}

#[test]
fn research_is_scoped_versioned_and_expires_on_goal_change() -> Result<()> {
    let store = Store::memory()?;
    store.conn().execute_batch("INSERT INTO persona(id,name) VALUES ('p','测试');
        INSERT INTO phone(id,name,region,endpoint) VALUES ('B','手机','cn','adb:one');
        INSERT INTO account(id,phone_id,persona_id,platform,handle,status) VALUES('a','B','p','xhs','@甲','ok'),('b','B','p','xhs','@乙','ok');")?;
    let tid = crate::chat::new_thread(&store, "同行研究", &["a".into()])?;
    let message =
        crate::chat::add_message(&store, &tid, "user", "读者反复问跨城费用", &Value::Null)?;
    let save = |args: &Value| {
        crate::assistant::chat_tool(
            &store,
            std::path::Path::new("skills"),
            "save_research",
            args,
        )
    };
    let mut args = json!({"_thread":tid,"account":"b","question":"跨城费用怎么解释", "finding":"缺少差旅说明", "scope":"婚礼客片", "counter":"异地需求也可能来自推荐", "next":"补充服务范围", "sources":[message], "reviewDays":7});
    assert!(save(&args).is_err());
    args["account"] = json!("a");
    let first = save(&args)?;
    assert_eq!(save(&args)?["id"], first["id"]);
    assert!(crate::chat::turn_context(&store, Some("a"), "跨城费用")?.contains("缺少差旅说明"));
    assert!(!crate::chat::turn_context(&store, Some("b"), "跨城费用")?.contains("缺少差旅说明"));
    args["previous"] = first["id"].clone();
    args["finding"] = json!("报价说明还需要明确里程范围");
    let next = save(&args)?;
    assert_ne!(next["id"], first["id"]);
    args["finding"] = json!("旧页面同时提交");
    assert!(save(&args).is_err());
    assert_eq!(
        history(&store, "a")?["research"].as_array().unwrap().len(),
        2
    );
    let now = now_ms();
    assert_eq!(
        crate::research::history(&store.conn(), "a", now + 8 * 86_400_000)?[0]["status"],
        "stale"
    );
    assert!(
        crate::research::related(&store.conn(), "a", "跨城费用", now + 8 * 86_400_000)?.is_empty()
    );
    let previous = next["id"].as_str().unwrap();
    assert!(crate::research::correct(&store, "b", previous, Some("改成别的")).is_err());
    let corrected = crate::research::correct(&store, "a", previous, Some("市内免差旅费"))?;
    assert!(crate::chat::turn_context(&store, Some("a"), "跨城费用")?.contains("市内免差旅费"));
    assert!(crate::research::correct(&store, "a", previous, None).is_err());
    assert!(
        history(&store, "a")?["research"][1]["sourceLabels"][0]
            .as_str()
            .unwrap_or_default()
            .contains("读者反复问")
    );
    crate::assistant::set_goal(&store, "a", "改做培训")?;
    assert!(!crate::chat::turn_context(&store, Some("a"), "跨城费用")?.contains("里程范围"));
    assert_eq!(history(&store, "a")?["research"][0]["status"], "stale");
    crate::assistant::set_goal(&store, "a", "")?;
    assert!(!crate::chat::turn_context(&store, Some("a"), "跨城费用")?.contains("市内免差旅费"));
    crate::research::correct(&store, "a", &corrected, None)?;
    assert_eq!(history(&store, "a")?["research"][0]["status"], "withdrawn");
    Ok(())
}
