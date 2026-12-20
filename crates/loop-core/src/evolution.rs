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
    Ok(json!({"facts":facts,"snapshots":snapshots,"events":events}))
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
}
