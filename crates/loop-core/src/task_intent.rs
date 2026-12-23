//! Durable coordinator records shared by chat and every execution adapter.

use crate::{
    Store,
    runlog::{new_id, now_ms},
};
use anyhow::{Result, bail};
use rusqlite::params;
use serde::Serialize;
use serde_json::{Value, json};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Intent {
    pub id: String,
    pub thread_id: String,
    pub goal: String,
    pub account_id: Option<String>,
    pub phone_id: Option<String>,
    pub app: Option<String>,
    pub status: String,
    pub created_at: i64,
    pub updated_at: i64,
    pub result: Option<String>,
    pub error: Option<String>,
}

pub fn create(
    store: &Store,
    thread_id: &str,
    goal: &str,
    account_id: Option<&str>,
    phone_id: Option<&str>,
    app: Option<&str>,
) -> Result<String> {
    let mut conn = store.conn();
    let tx = conn.transaction()?;
    let id = create_conn(&tx, thread_id, goal, account_id, phone_id, app)?;
    tx.commit()?;
    Ok(id)
}

pub(crate) fn create_conn(
    c: &rusqlite::Connection,
    thread_id: &str,
    goal: &str,
    account_id: Option<&str>,
    phone_id: Option<&str>,
    app: Option<&str>,
) -> Result<String> {
    if goal.trim().is_empty() {
        bail!("任务目标不能为空")
    }
    let id = new_id("intent");
    let now = now_ms();
    c.execute(
        "INSERT INTO task_intent(id,thread_id,goal,account_id,phone_id,app,created_at,updated_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?7)",
        params![id, thread_id, goal.trim(), account_id, phone_id, app.filter(|x| !x.trim().is_empty()), now],
    )?;
    initialize_step_conn(c, &id)?;
    event_conn(c, &id, "planned", json!({"goal": goal.trim()}))?;
    Ok(id)
}

pub fn event(store: &Store, intent_id: &str, kind: &str, payload: Value) -> Result<()> {
    event_conn(&store.conn(), intent_id, kind, payload)
}

pub fn event_conn(
    c: &rusqlite::Connection,
    intent_id: &str,
    kind: &str,
    payload: Value,
) -> Result<()> {
    c.execute(
        "INSERT INTO task_event(id,intent_id,kind,payload,created_at) VALUES (?1,?2,?3,?4,?5)",
        params![
            new_id("event"),
            intent_id,
            kind,
            payload.to_string(),
            now_ms()
        ],
    )?;
    Ok(())
}

pub fn summarize(store: &Store, id: &str, summary: &str, evidence: &str) -> Result<()> {
    let mut conn = store.conn();
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    summarize_conn(&tx, id, summary, evidence)?;
    tx.commit()?;
    Ok(())
}

pub(crate) fn summarize_conn(tx: &rusqlite::Connection, id: &str, summary: &str, evidence: &str) -> Result<()> {
    let (status, account): (String, Option<String>) = tx.query_row(
        "SELECT status,account_id FROM task_intent WHERE id=?1",
        [id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    anyhow::ensure!(
        matches!(status.as_str(), "completed" | "failed" | "cancelled"),
        "任务仍在执行"
    );
    anyhow::ensure!(!summary.trim().is_empty(), "任务摘要不能为空");
    let recorded: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM task_event WHERE intent_id=?1 AND kind='summarized'
         AND json_extract(payload,'$.summary')=?2 AND json_extract(payload,'$.evidence')=?3
         AND rowid > coalesce((SELECT max(rowid) FROM task_event WHERE intent_id=?1 AND kind='verified'),0))",
        params![id,summary,evidence], |r| r.get(0))?;
    if recorded {
        return Ok(());
    }
    tx.execute(
        "UPDATE task_intent SET summary=?2,updated_at=?3 WHERE id=?1",
        params![id, summary, now_ms()],
    )?;
    event_conn(
        tx,
        id,
        "summarized",
        json!({"summary":summary,"evidence":evidence}),
    )?;
    if status == "completed"
        && !evidence.trim().is_empty()
        && let Some(account_id) = account
    {
        let memory = crate::memory::NewMemory {
            scope: crate::memory::Scope::Account,
            subject: None,
            account_id: Some(&account_id),
            kind: "lesson",
            source: "loop",
            status: "active",
            text: summary,
            meta: json!({"intentId":id,"evidence":evidence}),
            valid_until: None,
        };
        crate::memory::add_new_conn(tx, &memory, "loop", "已验证任务的摘要")?;
    }
    Ok(())
}

pub fn replan(store: &Store, id: &str, next_goal: &str) -> Result<String> {
    let mut conn = store.conn();
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let (thread, account, phone, app): (String, Option<String>, Option<String>, Option<String>) =
        tx.query_row(
            "SELECT thread_id,account_id,phone_id,app FROM task_intent WHERE id=?1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )?;
    use rusqlite::OptionalExtension;
    let prior = tx.query_row("SELECT json_extract(payload,'$.nextIntentId') FROM task_event WHERE intent_id=?1 AND kind='replanned' AND json_extract(payload,'$.goal')=?2 ORDER BY rowid DESC LIMIT 1",
        params![id,next_goal.trim()], |r| r.get::<_,String>(0)).optional()?;
    if let Some(next) = prior {
        return Ok(next);
    }
    let next = create_conn(
        &tx,
        &thread,
        next_goal,
        account.as_deref(),
        phone.as_deref(),
        app.as_deref(),
    )?;
    event_conn(
        &tx,
        id,
        "replanned",
        json!({"nextIntentId":next,"goal":next_goal.trim()}),
    )?;
    tx.commit()?;
    Ok(next)
}

pub fn attach_errand(store: &Store, intent_id: &str, errand_id: &str) -> Result<()> {
    let n = store.conn().execute(
        "UPDATE errand SET intent_id=?2 WHERE id=?1",
        params![errand_id, intent_id],
    )?;
    if n != 1 {
        bail!("找不到手机任务")
    }
    initialize_step(store, intent_id)?;
    Ok(())
}

pub fn initialize_step(store: &Store, intent_id: &str) -> Result<()> {
    initialize_step_conn(&store.conn(), intent_id)
}

fn initialize_step_conn(c: &rusqlite::Connection, intent_id: &str) -> Result<()> {
    c.execute("INSERT OR IGNORE INTO task_plan_step(id,intent_id,seq,description,updated_at) VALUES (?1,?2,1,(SELECT goal FROM task_intent WHERE id=?2),?3)", params![new_id("step"), intent_id, now_ms()])?;
    Ok(())
}

pub fn mark_running(store: &Store, intent_id: &str) -> Result<()> {
    set_result(store, intent_id, "running", None, None)
}

pub fn set_result(
    store: &Store,
    id: &str,
    status: &str,
    result: Option<&str>,
    error: Option<&str>,
) -> Result<()> {
    let mut conn = store.conn();
    let tx = conn.transaction()?;
    set_result_conn(&tx, id, status, result, error)?;
    tx.commit()?;
    Ok(())
}

/// The adapter row, intent, step and event share the caller's transaction.
pub fn set_result_conn(
    c: &rusqlite::Connection,
    id: &str,
    status: &str,
    result: Option<&str>,
    error: Option<&str>,
) -> Result<()> {
    let (state, step) = match status {
        "done" | "completed" => ("completed", "completed"),
        "stopped" | "cancelled" => ("cancelled", "blocked"),
        "asking" | "need_you" | "paused" | "waiting" => ("waiting", "blocked"),
        "failed" => ("failed", "failed"),
        "running" => ("running", "running"),
        _ => bail!("未知的任务状态：{status}"),
    };
    let previous: String =
        c.query_row("SELECT status FROM task_intent WHERE id=?1", [id], |r| {
            r.get(0)
        })?;
    let at = now_ms();
    let evidence = if matches!(state, "cancelled" | "failed") {
        error.filter(|s| !s.trim().is_empty()).or(result)
    } else {
        result
    };
    let changed = c.execute(
        "UPDATE task_intent SET status=?2,result=?3,error=?4,summary=?5,updated_at=?6
         WHERE id=?1 AND (status<>?2 OR result IS NOT ?3 OR error IS NOT ?4)",
        params![id, state, result, error, evidence, at],
    )?;
    if changed == 0 {
        return Ok(());
    }
    initialize_step_conn(c, id)?;
    c.execute("UPDATE task_plan_step SET status=?2,evidence=?3,updated_at=?4 WHERE intent_id=?1 AND seq=1", params![id,step,evidence,at])?;
    if previous != state {
        match state {
            "running" => event_conn(c, id, "started", json!({}))?,
            "failed" | "completed" => event_conn(
                c,
                id,
                "verified",
                json!({"status":state,"passed":state=="completed","evidence":evidence}),
            )?,
            _ => {}
        }
    }
    Ok(())
}

pub fn summary(store: &Store, id: &str) -> Result<Option<String>> {
    use rusqlite::OptionalExtension;
    Ok(store
        .conn()
        .query_row(
            "SELECT summary FROM task_intent WHERE id=?1",
            params![id],
            |r| r.get(0),
        )
        .optional()?
        .flatten())
}

pub fn goal(store: &Store, id: &str) -> Result<String> {
    Ok(store.conn().query_row(
        "SELECT goal FROM task_intent WHERE id=?1",
        params![id],
        |r| r.get(0),
    )?)
}

pub fn queued(store: &Store) -> Result<Vec<(String, String)>> {
    let conn = store.conn();
    let mut st = conn.prepare(
        "SELECT id,goal FROM task_intent WHERE status IN ('queued','running') ORDER BY created_at",
    )?;
    Ok(st
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<Result<Vec<_>, _>>()?)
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
    anyhow::ensure!(!evidence.trim().is_empty(), "验证证据不能为空");
    set_result(
        store,
        id,
        status,
        passed.then_some(evidence),
        (!passed).then_some(evidence),
    )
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
        let row: (
            String,
            Option<String>,
            Option<String>,
            Option<String>,
            String,
        ) = s
            .conn()
            .query_row(
                "SELECT thread_id,account_id,phone_id,app,goal FROM task_intent WHERE id=?1",
                params![next],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )
            .unwrap();
        assert_eq!(
            row,
            (
                t,
                None,
                None,
                Some("app.example".into()),
                "换一种方式打开页面".into()
            )
        );
    }

    #[test]
    fn only_completed_intents_become_account_lessons() {
        let s = Store::memory().unwrap();
        let t = crate::chat::new_thread(&s, "记忆", &[]).unwrap();
        let failed = create(&s, &t, "失败任务", None, None, None).unwrap();
        set_result(&s, &failed, "failed", None, Some("失败")).unwrap();
        summarize(&s, &failed, "失败摘要", "没有完成证据").unwrap();
        assert!(
            crate::memory::list(&s, crate::memory::Scope::Account, &["active"])
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn completed_intent_writes_a_lesson_to_the_correct_account() {
        let s = Store::memory().unwrap();
        s.conn().execute_batch("INSERT INTO phone(id,name,region,endpoint) VALUES ('p1','手机','cn','adb:p1'); INSERT INTO persona(id,name,voice) VALUES ('persona1','人设',''); INSERT INTO account(id,phone_id,persona_id,platform,handle) VALUES ('a1','p1','persona1','xhs','@账号');").unwrap();
        let t = crate::chat::new_thread(&s, "账号任务", &[]).unwrap();
        let id = create(
            &s,
            &t,
            "读取主页",
            Some("a1"),
            Some("p1"),
            Some("com.example"),
        )
        .unwrap();
        set_result(&s, &id, "done", Some("主页读取完成"), None).unwrap();
        summarize(&s, &id, "主页读取完成", "页面标题与账号信息匹配").unwrap();
        let memories = crate::memory::list(&s, crate::memory::Scope::Account, &["active"]).unwrap();
        assert_eq!(memories.len(), 1);
        assert_eq!(memories[0].account_id.as_deref(), Some("a1"));
        assert_eq!(memories[0].text, "主页读取完成");
    }
    #[test]
    fn verified_receipt_advances_once_and_rolls_back_on_event_failure() {
        let s = Store::memory().unwrap();
        let t = crate::chat::new_thread(&s, "回执", &[]).unwrap();
        let id = create(&s, &t, "读取资料", None, None, None).unwrap();
        mark_running(&s, &id).unwrap();
        mark_running(&s, &id).unwrap();
        s.conn().execute_batch("CREATE TEMP TRIGGER reject_event BEFORE INSERT ON task_event BEGIN SELECT RAISE(ABORT,'interrupted'); END;").unwrap();
        assert!(verify(&s, &id, true, "已读").is_err());
        assert_eq!(queued(&s).unwrap().len(), 1);
        s.conn().execute_batch("DROP TRIGGER reject_event").unwrap();
        verify(&s, &id, true, "已读").unwrap();
        verify(&s, &id, true, "已读").unwrap();
        assert!(queued(&s).unwrap().is_empty());
        let row: (String,String,i64) = s.conn().query_row("SELECT i.status,p.status,(SELECT count(*) FROM task_event) FROM task_intent i JOIN task_plan_step p ON p.intent_id=i.id", [], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?))).unwrap();
        assert_eq!(row, ("completed".into(), "completed".into(), 3));
    }
}
