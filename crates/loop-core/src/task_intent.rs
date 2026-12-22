//! Durable coordinator records shared by chat and every execution adapter.

use crate::{Store, runlog::{new_id, now_ms}};
use anyhow::{Result, bail};
use rusqlite::params;
use serde::Serialize;
use serde_json::{Value, json};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Intent {
    pub id: String, pub thread_id: String, pub goal: String,
    pub account_id: Option<String>, pub phone_id: Option<String>, pub app: Option<String>,
    pub status: String, pub created_at: i64, pub updated_at: i64,
    pub result: Option<String>, pub error: Option<String>,
}

pub fn create(store: &Store, thread_id: &str, goal: &str, account_id: Option<&str>, phone_id: Option<&str>, app: Option<&str>) -> Result<String> {
    if goal.trim().is_empty() { bail!("任务目标不能为空") }
    let id = new_id("intent"); let now = now_ms();
    store.conn().execute(
        "INSERT INTO task_intent(id,thread_id,goal,account_id,phone_id,app,created_at,updated_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?7)",
        params![id, thread_id, goal.trim(), account_id, phone_id, app.filter(|x| !x.trim().is_empty()), now],
    )?;
    event(store, &id, "planned", json!({"goal": goal.trim()}))?;
    Ok(id)
}

pub fn event(store: &Store, intent_id: &str, kind: &str, payload: Value) -> Result<()> {
    event_conn(&store.conn(), intent_id, kind, payload)
}

pub fn event_conn(c: &rusqlite::Connection, intent_id: &str, kind: &str, payload: Value) -> Result<()> {
    c.execute("INSERT INTO task_event(id,intent_id,kind,payload,created_at) VALUES (?1,?2,?3,?4,?5)", params![new_id("event"), intent_id, kind, payload.to_string(), now_ms()])?;
    Ok(())
}

pub fn summarize(store: &Store, id: &str, summary: &str, evidence: &str) -> Result<()> {
    let (status, account): (String, Option<String>) = store.conn().query_row("SELECT status,account_id FROM task_intent WHERE id=?1", params![id], |r| Ok((r.get(0)?,r.get(1)?)))?;
    store.conn().execute("UPDATE task_intent SET summary=?2,updated_at=?3 WHERE id=?1", params![id, summary, now_ms()])?;
    event(store, id, "summarized", json!({"summary":summary,"evidence":evidence}))?;
    if status == "completed" {
        if let Some(account_id) = account {
            let memory = crate::memory::NewMemory { scope: crate::memory::Scope::Account, subject: None, account_id: Some(&account_id), kind: "lesson", source: "loop", status: "active", text: summary, meta: json!({"intentId":id,"evidence":evidence}), valid_until: None };
            crate::memory::add_new(store, &memory, "loop", "已验证任务的摘要")?;
        }
    }
    Ok(())
}

pub fn replan(store: &Store, id: &str, next_goal: &str) -> Result<String> {
    let (thread, account, phone, app): (String, Option<String>, Option<String>, Option<String>) = store.conn().query_row("SELECT thread_id,account_id,phone_id,app FROM task_intent WHERE id=?1", params![id], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?)))?;
    let next = create(store, &thread, next_goal, account.as_deref(), phone.as_deref(), app.as_deref())?;
    event(store, id, "replanned", json!({"nextIntentId":next,"goal":next_goal}))?;
    Ok(next)
}

pub fn attach_errand(store: &Store, intent_id: &str, errand_id: &str) -> Result<()> {
    let n = store.conn().execute("UPDATE errand SET intent_id=?2 WHERE id=?1", params![errand_id, intent_id])?;
    if n != 1 { bail!("找不到手机任务") }
    initialize_step(store, intent_id)?;
    Ok(())
}

pub fn initialize_step(store: &Store, intent_id: &str) -> Result<()> {
    store.conn().execute("INSERT OR IGNORE INTO task_plan_step(id,intent_id,seq,description,updated_at) VALUES (?1,?2,1,(SELECT goal FROM task_intent WHERE id=?2),?3)", params![new_id("step"), intent_id, now_ms()])?;
    Ok(())
}

pub fn mark_running(store: &Store, intent_id: &str) -> Result<()> {
    store.conn().execute("UPDATE task_intent SET status='running',updated_at=?2 WHERE id=?1", params![intent_id, now_ms()])?;
    store.conn().execute("UPDATE task_plan_step SET status='running',updated_at=?2 WHERE intent_id=?1 AND seq=1 AND status='todo'", params![intent_id, now_ms()])?;
    event(store, intent_id, "started", json!({}))?;
    Ok(())
}

pub fn set_result(store: &Store, id: &str, status: &str, result: Option<&str>, error: Option<&str>) -> Result<()> {
    set_result_conn(&store.conn(), id, status, result, error)
}

pub fn set_result_conn(c: &rusqlite::Connection, id: &str, status: &str, result: Option<&str>, error: Option<&str>) -> Result<()> {
    let intent_status = match status { "done" => "completed", "stopped" => "cancelled", "asking" | "need_you" | "paused" => "waiting", "failed" => "failed", _ => "running" };
    let summary = result.or(error);
    c.execute("UPDATE task_intent SET status=?2,result=?3,error=?4,summary=?5,updated_at=?6 WHERE id=?1", params![id,intent_status,result,error,summary,now_ms()])?;
    let step_status = match intent_status { "completed" => "completed", "failed" => "failed", "waiting" => "blocked", _ => "running" };
    c.execute("UPDATE task_plan_step SET status=?2,evidence=?3,updated_at=?4 WHERE intent_id=?1 AND seq=1", params![id, step_status, result.or(error), now_ms()])?;
    event_conn(c, id, "verified", json!({"status":intent_status,"evidence":result.or(error)}))?;
    Ok(())
}

pub fn summary(store: &Store, id: &str) -> Result<Option<String>> {
    Ok(store.conn().query_row("SELECT summary FROM task_intent WHERE id=?1", params![id], |r| r.get(0)).ok())
}

pub fn goal(store: &Store, id: &str) -> Result<String> {
    Ok(store.conn().query_row("SELECT goal FROM task_intent WHERE id=?1", params![id], |r| r.get(0))?)
}

pub fn queued(store: &Store) -> Result<Vec<(String, String)>> {
    let conn = store.conn();
    let mut st = conn.prepare("SELECT id,goal FROM task_intent WHERE status IN ('queued','running') ORDER BY created_at")?;
    Ok(st.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<Result<Vec<_>, _>>()?)
}

/// Claim a queued intent exactly once. The caller then dispatches its adapter.
pub fn claim(store: &Store, id: &str) -> Result<bool> {
    let n = store.conn().execute(
        "UPDATE task_intent SET status='planning',updated_at=?2 WHERE id=?1 AND status='queued'",
        params![id, now_ms()],
    )?;
    Ok(n == 1)
}

/// The verifier writes the evidence it actually observed, then advances the
/// plan step. Model self-reports are passed in as evidence but do not bypass
/// the state transition.
pub fn verify(store: &Store, id: &str, passed: bool, evidence: &str) -> Result<()> {
    let status = if passed { "completed" } else { "failed" };
    set_result(store, id, status, Some(evidence), (!passed).then_some(evidence))?;
    event(store, id, "verified", json!({"passed":passed,"evidence":evidence}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn intent_is_durable_and_has_a_queue_state() {
        let s = Store::memory().unwrap();
        let t = crate::chat::new_thread(&s, "任务", &[]).unwrap();
        let id = create(&s, &t, "读账号数据", None, None, Some("app")).unwrap();
        assert_eq!(queued(&s).unwrap()[0].0, id);
        assert!(claim(&s, &id).unwrap());
        assert!(!claim(&s, &id).unwrap());
    }

    #[test]
    fn failed_intent_can_replan_without_losing_asset_scope() {
        let s = Store::memory().unwrap();
        let t = crate::chat::new_thread(&s, "重试", &[]).unwrap();
        let first = create(&s, &t, "打开页面", None, None, Some("app.example")).unwrap();
        set_result(&s, &first, "failed", None, Some("页面不匹配")).unwrap();
        let next = replan(&s, &first, "换一种方式打开页面").unwrap();
        let row: (String, Option<String>, Option<String>, Option<String>, String) = s.conn().query_row("SELECT thread_id,account_id,phone_id,app,goal FROM task_intent WHERE id=?1", params![next], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?))).unwrap();
        assert_eq!(row, (t, None, None, Some("app.example".into()), "换一种方式打开页面".into()));
    }

    #[test]
    fn only_completed_intents_become_account_lessons() {
        let s = Store::memory().unwrap();
        let t = crate::chat::new_thread(&s, "记忆", &[]).unwrap();
        let failed = create(&s, &t, "失败任务", None, None, None).unwrap();
        set_result(&s, &failed, "failed", None, Some("失败")).unwrap();
        summarize(&s, &failed, "失败摘要", "没有完成证据").unwrap();
        assert!(crate::memory::list(&s, crate::memory::Scope::Account, &["active"]).unwrap().is_empty());
    }

    #[test]
    fn completed_intent_writes_a_lesson_to_the_correct_account() {
        let s = Store::memory().unwrap();
        s.conn().execute_batch("INSERT INTO phone(id,name,region,endpoint) VALUES ('p1','手机','cn','adb:p1'); INSERT INTO persona(id,name,voice) VALUES ('persona1','人设',''); INSERT INTO account(id,phone_id,persona_id,platform,handle) VALUES ('a1','p1','persona1','xhs','@账号');").unwrap();
        let t = crate::chat::new_thread(&s, "账号任务", &[]).unwrap();
        let id = create(&s, &t, "读取主页", Some("a1"), Some("p1"), Some("com.example")).unwrap();
        set_result(&s, &id, "done", Some("主页读取完成"), None).unwrap();
        summarize(&s, &id, "主页读取完成", "页面标题与账号信息匹配").unwrap();
        let memories = crate::memory::list(&s, crate::memory::Scope::Account, &["active"]).unwrap();
        assert_eq!(memories.len(), 1);
        assert_eq!(memories[0].account_id.as_deref(), Some("a1"));
        assert_eq!(memories[0].text, "主页读取完成");
    }
}
