//! Optional product counters, independent of local QA and the phone learning protocol.
use anyhow::Result;
use loop_core::Store;
use rusqlite::{OptionalExtension, params};
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};
use tokio::sync::watch;

const VERSION: &str = env!("CARGO_PKG_VERSION");
const SCHEMA: &str = include_str!("experience.sql");
const INTERVAL: Duration = Duration::from_secs(15 * 60);

fn origin(value: &str, debug: bool) -> Option<String> {
    let url = reqwest::Url::parse(value.trim()).ok()?;
    if !(url.scheme() == "https"
        || (debug && url.scheme() == "http" && url.host_str() == Some("127.0.0.1")))
        || url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return None;
    }
    Some(url.origin().ascii_serialization())
}

fn install(s: &Store, dest: &str) -> Result<()> {
    let mut db = s.conn();
    let tx = db.transaction()?;
    tx.execute_batch(SCHEMA)?;
    if tx.query_row(
        "SELECT destination<>?1 FROM experience_control",
        [dest],
        |r| r.get::<_, bool>(0),
    )? {
        tx.execute_batch("DELETE FROM experience_batch; DELETE FROM experience_count; UPDATE experience_control SET sent=NULL, failed=0;")?;
    }
    tx.execute(
        "UPDATE experience_control SET destination=?1,release=?2",
        params![dest, VERSION],
    )?;
    tx.commit()?;
    Ok(())
}

fn preference(s: &Store, change: Option<bool>) -> Result<Value> {
    let mut db = s.conn();
    let tx = db.transaction()?;
    if let Some(enabled) = change {
        tx.execute(
            "UPDATE experience_control SET enabled=?1,failed=0",
            [enabled],
        )?;
        if !enabled {
            tx.execute_batch("DELETE FROM experience_count; DELETE FROM experience_batch;")?;
        }
    }
    let value = tx.query_row(
        "SELECT enabled,destination,sent,failed FROM experience_control",
        [],
        |r| {
            Ok(
                json!({"enabled":r.get::<_,bool>(0)?,"destination":r.get::<_,String>(1)?,
            "lastSent":r.get::<_,Option<i64>>(2)?,"failed":r.get::<_,bool>(3)?}),
            )
        },
    )?;
    tx.commit()?;
    Ok(value)
}

// Keep a single immutable retry batch. New observations go to fresh counters.
// An acknowledgement for a discarded batch can never remove newer data.
fn prepare(s: &Store, dest: &str) -> Result<Option<(String, String)>> {
    let mut db = s.conn();
    let tx = db.transaction()?;
    if dest.is_empty()
        || !tx.query_row(
            "SELECT enabled AND destination=?1 FROM experience_control",
            [dest],
            |r| r.get::<_, bool>(0),
        )?
    {
        return Ok(None);
    }
    tx.execute_batch(
        "DELETE FROM experience_batch WHERE day<unixepoch()/86400-6;
        DELETE FROM experience_count WHERE day<unixepoch()/86400-6;",
    )?;
    if let Some(pair) = tx
        .query_row("SELECT id,body FROM experience_batch LIMIT 1", [], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .optional()?
    {
        tx.commit()?;
        return Ok(Some(pair));
    }
    let first = tx
        .query_row(
            "SELECT day,version FROM experience_count ORDER BY day,version LIMIT 1",
            [],
            |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)),
        )
        .optional()?;
    let Some((day, version)) = first else {
        tx.commit()?;
        return Ok(None);
    };
    let rows=tx.prepare("SELECT metric,n,ms,cents FROM experience_count WHERE day=?1 AND version=?2 ORDER BY metric")?
        .query_map(params![day,version],|r|Ok(json!({"key":r.get::<_,String>(0)?,"count":r.get::<_,i64>(1)?,
            "ms":r.get::<_,i64>(2)?,"cents":r.get::<_,i64>(3)?})))?.collect::<rusqlite::Result<Vec<_>>>()?;
    let id = format!("{:032x}", rand::random::<u128>());
    let body = json!({"schema":1,"batch":id,"version":version,"day":day,"rows":rows}).to_string();
    tx.execute(
        "INSERT INTO experience_batch VALUES(?1,?2,?3)",
        params![id, day, body],
    )?;
    tx.execute(
        "DELETE FROM experience_count WHERE day=?1 AND version=?2",
        params![day, version],
    )?;
    tx.commit()?;
    Ok(Some((id, body)))
}

fn settle(s: &Store, id: &str, ok: bool) -> Result<()> {
    let mut db = s.conn();
    let tx = db.transaction()?;
    tx.execute("UPDATE experience_control SET failed=NOT ?1, sent=CASE WHEN ?1 THEN unixepoch()*1000 ELSE sent END
        WHERE EXISTS(SELECT 1 FROM experience_batch WHERE id=?2)",params![ok,id])?;
    if ok {
        tx.execute("DELETE FROM experience_batch WHERE id=?1", [id])?;
    }
    tx.commit()?;
    Ok(())
}

async fn submit(store: &Store, client: &reqwest::Client, dest: &str) -> Result<()> {
    let Some((id, body)) = prepare(store, dest)? else {
        return Ok(());
    };
    let result = client
        .post(format!("{dest}/v1/experience"))
        .header("Content-Type", "application/json")
        .body(body)
        .send()
        .await;
    let ok = result.is_ok_and(|r| r.status() == reqwest::StatusCode::NO_CONTENT);
    settle(store, &id, ok)
}

pub struct Reports {
    store: Arc<Store>,
    cancel: watch::Sender<()>,
}

pub fn start(store: Arc<Store>) -> Reports {
    let mut raw = option_env!("LOOP_EXPERIENCE_ORIGIN")
        .unwrap_or("")
        .to_owned();
    if cfg!(debug_assertions) {
        raw = std::env::var("LOOP_EXPERIENCE_ORIGIN").unwrap_or(raw);
    }
    let dest = origin(&raw, cfg!(debug_assertions)).unwrap_or_default();
    let (cancel, mut rx) = watch::channel(());
    let state = Reports {
        store: store.clone(),
        cancel,
    };
    if install(&store, &dest).is_err() {
        log::warn!("体验统计初始化失败，未启动发送");
        return state;
    }
    if !dest.is_empty() {
        tauri::async_runtime::spawn(async move {
            let _ = rustls::crypto::ring::default_provider().install_default();
            let Ok(client) = reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .timeout(Duration::from_secs(12))
                .build()
            else {
                return;
            };
            let mut delay = Duration::from_secs(60);
            loop {
                tokio::select! {
                    _=tokio::time::sleep(delay)=>{},
                    result=rx.changed()=>{if result.is_err(){return} continue}
                }
                delay = INTERVAL;
                tokio::select! {
                    biased;
                    result=rx.changed()=>{if result.is_err(){return}},
                    result=submit(&store,&client,&dest)=>{
                        if result.is_err(){ log::warn!("体验统计本地队列暂不可用"); }
                    }
                }
            }
        });
    }
    state
}

#[tauri::command]
pub fn loop_experience(
    state: tauri::State<'_, Reports>,
    enabled: Option<bool>,
) -> Result<Value, String> {
    let status =
        preference(&state.store, enabled).map_err(|_| "体验信息设置暂不可用".to_owned())?;
    if enabled.is_some() {
        state.cancel.send_replace(());
    }
    Ok(status)
}

#[cfg(test)]
mod tests {
    use super::*;
    const URL: &str = "https://metrics.example.org";
    fn add(s: &Store, tid: &str) -> Result<()> {
        crate::experience::install(s, URL)?;
        loop_core::chat::add_message(
            s,
            tid,
            "user",
            "不对，私人信息 private@example.org",
            &json!([]),
        )?;
        loop_core::runlog::record_chat_trace(
            s,
            tid,
            "",
            "private-model",
            0.25,
            &json!({
              "ms":123,"patches":{"flow":{"steps":[{"kind":"policy","id":"private"},
                {"kind":"tool","id":"private-tool","status":"failed"},
                {"kind":"tool","id":"phone_task","status":"called"},
                {"kind":"skill","id":"private-name","status":"loaded"}]}}
            }),
        )?;
        Ok(())
    }
    #[test]
    fn private_by_shape_off_discards_pending_and_restart_does_not_backfill() -> Result<()> {
        let s = Store::memory()?;
        let tid = loop_core::chat::new_thread(&s, "private", &[])?;
        install(&s, "")?;
        assert_eq!(preference(&s, None)?["enabled"], true);
        loop_core::chat::add_message(&s, &tid, "user", "old", &json!([]))?;
        add(&s, &tid)?;
        let batch = prepare(&s, URL)?.unwrap();
        assert!(!batch.1.contains("private") && !batch.1.contains(&tid));
        let v: Value = serde_json::from_str(&batch.1)?;
        assert_eq!(v["rows"].as_array().unwrap().len(), 5);
        assert!(
            batch.1.contains("tool.failed")
                && batch.1.contains("correction")
                && !batch.1.contains("request")
        );
        settle(&s, &batch.0, false)?;
        add(&s, &tid)?;
        assert_eq!(prepare(&s, URL)?.unwrap(), batch);
        preference(&s, Some(false))?;
        add(&s, &tid)?;
        assert_eq!(preference(&s, None)?["enabled"], false);
        preference(&s, Some(true))?;
        assert!(prepare(&s, URL)?.is_none());
        add(&s, &tid)?;
        let second = prepare(&s, URL)?.unwrap();
        settle(&s, &batch.0, true)?;
        assert_eq!(prepare(&s, URL)?.unwrap(), second);
        settle(&s, &second.0, true)?;
        assert!(prepare(&s, URL)?.is_none());
        assert!(preference(&s, None)?["lastSent"].is_number());
        Ok(())
    }
    #[test]
    fn completed_tasks_are_counted_once_and_destination_changes_drop_old_data() -> Result<()> {
        let s = Store::memory()?;
        install(&s, URL)?;
        let tid = loop_core::chat::new_thread(&s, "private", &[])?;
        let id = loop_core::computer_task::create(
            &s,
            &tid,
            "private",
            "",
            "workspace-write",
            false,
            None,
        )?;
        loop_core::computer_task::append_event(
            &s,
            &id,
            "finished",
            &json!({"status":"done","video":{"path":"private.mp4"}}),
        )?;
        s.conn()
            .execute("UPDATE computer_task SET status=status", [])?;
        let body = prepare(&s, URL)?.unwrap().1;
        assert!(!body.contains("private"));
        assert!(body.contains("pc.done") && body.contains("video.verified"));
        assert!(
            serde_json::from_str::<Value>(&body)?["rows"]
                .as_array()
                .unwrap()
                .iter()
                .all(|r| r["count"] == 1)
        );
        install(&s, "https://other.example.org")?;
        assert!(prepare(&s, "https://other.example.org")?.is_none());
        Ok(())
    }
    // Offline integration only. No real installation data or non-local destinations.
    #[tokio::test]
    #[ignore = "requires an isolated loopback receiver"]
    async fn send_fixture() -> Result<()> {
        let dest = origin(&std::env::var("LOOP_EXPERIENCE_ORIGIN")?, true).unwrap();
        assert!(dest.starts_with("http://127.0.0.1:"));
        let s = Store::memory()?;
        install(&s, &dest)?;
        let tid = loop_core::chat::new_thread(&s, "test", &[])?;
        loop_core::chat::add_message(&s, &tid, "user", "不对，只做测试", &json!([]))?;
        loop_core::runlog::record_chat_trace(
            &s,
            &tid,
            "",
            "model",
            0.1,
            &json!({"ms":900,"patches":{"flow":{"steps":[{"kind":"tool","id":"get_phone","status":"failed"}]}}}),
        )?;
        let _ = rustls::crypto::ring::default_provider().install_default();
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .build()?;
        submit(&s, &client, &dest).await?;
        assert!(preference(&s, None)?["lastSent"].is_number());
        Ok(())
    }
    #[test]
    fn production_only_accepts_an_https_origin() {
        for bad in [
            "",
            "https://u:p@host",
            "http://127.0.0.1",
            "https://host/path",
            "https://host/?token=1",
        ] {
            assert!(origin(bad, false).is_none());
        }
        assert!(origin(URL, false).is_some());
        assert!(origin("http://127.0.0.1:8991", true).is_some());
    }
}
