use crate::Store;
use anyhow::{Result, bail};
use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComputerTask {
    #[serde(skip)]
    pub source_tasks: Vec<String>,
    pub id: String,
    pub thread_id: String,
    pub message_id: String,
    pub goal: String,
    pub workdir: String,
    pub intent_id: Option<String>,
    pub status: String,
    pub codex_thread_id: Option<String>,
    pub model: Option<String>,
    pub sandbox: String,
    pub network: bool,
    pub steps: Vec<String>,
    pub result: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub output_files: Vec<String>,
    pub error: Option<String>,
    pub cost_cny: f64,
    pub created_at: i64,
    pub started_at: Option<i64>,
    pub ended_at: Option<i64>,
}

fn row(r: &rusqlite::Row<'_>) -> rusqlite::Result<ComputerTask> {
    let steps: String = r.get(11)?;
    let mut output_files = Vec::new();
    let mut source_tasks = Vec::new();
    if let Some(receipt) = r.get::<_, Option<String>>(18)? {
        let payload = serde_json::from_str::<Value>(&receipt).unwrap_or_default();
        source_tasks = serde_json::from_value(payload["sourceTasks"].clone()).unwrap_or_default();
        if let Some(path) = payload["video"]["path"].as_str() {
            output_files.push(path.to_owned());
        }
        if let Some(paths) = payload["outputFiles"].as_array() {
            output_files.extend(paths.iter().filter_map(Value::as_str).map(str::to_owned));
        }
    }
    Ok(ComputerTask {
        source_tasks,
        output_files,
        id: r.get(0)?,
        thread_id: r.get(1)?,
        message_id: r.get(2)?,
        goal: r.get(3)?,
        workdir: r.get(4)?,
        intent_id: r.get(5)?,
        status: r.get(6)?,
        codex_thread_id: r.get(7)?,
        model: r.get(8)?,
        sandbox: r.get(9)?,
        network: r.get::<_, i64>(10)? != 0,
        steps: serde_json::from_str(&steps).unwrap_or_default(),
        result: r.get(12)?,
        error: r.get(13)?,
        cost_cny: r.get(14)?,
        created_at: r.get(15)?,
        started_at: r.get(16)?,
        ended_at: r.get(17)?,
    })
}

const COLS: &str = "id,thread_id,message_id,goal,workdir,intent_id,status,codex_thread_id,model,sandbox,network,steps,result,error,cost_cny,created_at,started_at,ended_at,
 CASE WHEN status='done' THEN (SELECT payload FROM computer_task_event e
 WHERE e.task_id=computer_task.id AND e.kind='finished' ORDER BY e.seq DESC LIMIT 1) END";

pub fn create(
    store: &Store,
    thread: &str,
    goal: &str,
    workdir: &str,
    sandbox: &str,
    network: bool,
    model: Option<&str>,
) -> Result<String> {
    let id = crate::runlog::new_id("computer");
    let mut conn = store.conn();
    let tx = conn.transaction()?;
    let intent = crate::task_intent::create_conn(&tx, thread, goal, None, None, None)?;
    tx.execute("INSERT INTO computer_task(id,thread_id,goal,workdir,sandbox,network,model,intent_id,created_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)", params![id,thread,goal.trim(),workdir,sandbox,network as i64,model,intent,crate::runlog::now_ms()])?;
    tx.commit()?;
    Ok(id)
}
pub fn get(store: &Store, id: &str) -> Result<ComputerTask> {
    store
        .conn()
        .query_row(
            &format!("SELECT {COLS} FROM computer_task WHERE id=?1"),
            [id],
            row,
        )
        .map_err(Into::into)
}
/// Only include task metadata and verified structured file receipts. Free-form
/// assistant output is not an artifact and cannot declare an earlier export valid.
pub fn latest_receipt(store: &Store, thread: &str) -> Result<Option<Value>> {
    let conn = store.conn();
    let latest = conn
        .query_row(
            "SELECT t.id,t.status,t.created_at,substr(t.goal,1,120),
         (SELECT json_extract(e.payload,'$.video') FROM computer_task_event e
          WHERE e.task_id=t.id AND e.kind='finished' ORDER BY e.seq DESC LIMIT 1)
         FROM computer_task t WHERE t.thread_id=?1 ORDER BY t.created_at DESC,t.rowid DESC LIMIT 1",
            [thread],
            |r| {
                let status: String = r.get(1)?;
                let video = if status == "done" {
                    r.get::<_, Option<String>>(4)?
                        .and_then(|v| serde_json::from_str::<Value>(&v).ok())
                } else {
                    None
                };
                Ok(serde_json::json!({
                    "id":r.get::<_,String>(0)?, "status":status, "at":r.get::<_,i64>(2)?,
                    "goal":r.get::<_,String>(3)?, "video":video
                }))
            },
        )
        .optional()?;
    Ok(latest)
}

pub fn in_thread(store: &Store, thread: &str) -> Result<Vec<ComputerTask>> {
    let conn = store.conn();
    let mut s = conn.prepare(&format!(
        "SELECT {COLS} FROM computer_task WHERE thread_id=?1 ORDER BY created_at,rowid"
    ))?;
    Ok(s.query_map([thread], row)?.collect::<Result<_, _>>()?)
}
pub fn attach_message(store: &Store, id: &str, mid: &str) -> Result<()> {
    store.conn().execute(
        "UPDATE computer_task SET message_id=?2 WHERE id=?1",
        params![id, mid],
    )?;
    Ok(())
}
pub fn attach_codex_thread(store: &Store, id: &str, thread_id: &str) -> Result<()> {
    store.conn().execute(
        "UPDATE computer_task SET codex_thread_id=?2 WHERE id=?1",
        params![id, thread_id],
    )?;
    Ok(())
}
pub fn set_status(
    store: &Store,
    id: &str,
    status: &str,
    result: Option<&str>,
    error: Option<&str>,
) -> Result<bool> {
    let mut conn = store.conn();
    let tx = conn.transaction()?;
    let updated = transition(&tx, id, status, result, error)?;
    tx.commit()?;
    Ok(updated)
}

fn transition(
    tx: &rusqlite::Transaction<'_>,
    id: &str,
    status: &str,
    result: Option<&str>,
    error: Option<&str>,
) -> Result<bool> {
    let updated = tx.execute(
        "UPDATE computer_task SET status=?2,result=?3,error=?4,
         started_at=CASE WHEN ?2='running' THEN coalesce(started_at,?5) ELSE started_at END,
         ended_at=CASE WHEN ?2 IN ('done','failed','stopped') THEN ?5 END
         WHERE id=?1 AND status NOT IN ('done','failed','stopped')",
        params![id, status, result, error, crate::runlog::now_ms()],
    )?;
    if updated == 0 {
        return Ok(false);
    }
    let intent: Option<String> = tx.query_row(
        "SELECT intent_id FROM computer_task WHERE id=?1",
        [id],
        |r| r.get(0),
    )?;
    if let Some(intent) = intent {
        crate::task_intent::set_result_conn(tx, &intent, status, result, error)?;
    }
    Ok(true)
}

/// Ignore late worker output after cancellation, including a second completion notification.
pub fn append_event(store: &Store, id: &str, kind: &str, payload: &Value) -> Result<bool> {
    let mut conn = store.conn();
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let active: bool = tx.query_row(
        "SELECT status NOT IN ('done','failed','stopped') FROM computer_task WHERE id=?1",
        [id],
        |r| r.get(0),
    )?;
    if !active {
        return Ok(false);
    }
    match kind {
        "finished" => {
            let status = payload["status"].as_str().unwrap_or("failed");
            if !matches!(status, "done" | "failed" | "stopped") {
                bail!("无效的电脑任务结束状态");
            }
            transition(
                &tx,
                id,
                status,
                payload["summary"].as_str(),
                payload["error"].as_str(),
            )?;
        }
        "started" => {
            if let Some(thread_id) = payload["threadId"].as_str() {
                tx.execute(
                    "UPDATE computer_task SET codex_thread_id=?2 WHERE id=?1",
                    params![id, thread_id],
                )?;
            }
            transition(&tx, id, "running", None, None)?;
        }
        "step" => {
            tx.execute(
                "UPDATE computer_task SET steps=json_insert(steps,'$[#]',?2) WHERE id=?1",
                params![id, payload["text"].as_str().unwrap_or(kind)],
            )?;
        }
        _ => {}
    }
    tx.execute(
        "INSERT INTO computer_task_event(task_id,seq,kind,payload,created_at)
        SELECT ?1,coalesce(max(seq),0)+1,?2,?3,?4 FROM computer_task_event WHERE task_id=?1",
        params![id, kind, payload.to_string(), crate::runlog::now_ms()],
    )?;
    tx.commit()?;
    Ok(true)
}

/// Codex subprocesses from a previous desktop instance cannot answer this host.
pub fn recover(store: &Store) -> Result<usize> {
    let mut conn = store.conn();
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let ids = {
        let mut st = tx.prepare(
            "SELECT id FROM computer_task WHERE status IN ('queued','running','waiting')",
        )?;
        st.query_map([], |row| row.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?
    };
    for id in &ids {
        transition(
            &tx,
            id,
            "stopped",
            None,
            Some("Loop 重启前电脑任务中断，请核对已生成的文件"),
        )?;
    }
    tx.commit()?;
    Ok(ids.len())
}

pub fn stop(store: &Store, id: &str) -> Result<()> {
    if !set_status(store, id, "stopped", None, Some("用户停止了任务"))? {
        bail!("电脑任务不存在或已经结束")
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn latest_export_is_scoped_and_a_new_task_supersedes_it() -> Result<()> {
        let s = Store::memory()?;
        let t = crate::chat::new_thread(&s, "视频", &[])?;
        let other = crate::chat::new_thread(&s, "其他", &[])?;
        let start = || create(&s, &t, "做动画", "", "workspace-write", false, None);
        let id = start()?;
        let receipt =
            serde_json::json!({"status":"done","video":{"path":"clip/output.mp4","seconds":3}});
        append_event(&s, &id, "finished", &receipt)?;
        assert_eq!(latest_receipt(&s, &t)?.unwrap()["video"]["seconds"], 3);
        assert_eq!(in_thread(&s, &t)?[0].output_files, ["clip/output.mp4"]);
        assert!(latest_receipt(&s, &other)?.is_none());
        let next = start()?;
        assert_eq!(latest_receipt(&s, &t)?.unwrap()["status"], "queued");
        stop(&s, &next)?;
        assert!(!append_event(&s, &next, "finished", &receipt)?);
        assert!(latest_receipt(&s, &t)?.unwrap()["video"].is_null());
        Ok(())
    }
    #[test]
    fn computer_task_updates_its_intent() {
        let s = Store::memory().unwrap();
        let thread = crate::chat::new_thread(&s, "电脑", &[]).unwrap();
        let id = create(
            &s,
            &thread,
            "整理文件",
            "/tmp",
            "workspace-write",
            false,
            None,
        )
        .unwrap();
        let task = get(&s, &id).unwrap();
        assert!(task.intent_id.is_some());
        set_status(&s, &id, "done", Some("已整理"), None).unwrap();
        let intent = crate::task_intent::summary(&s, task.intent_id.as_deref().unwrap()).unwrap();
        assert_eq!(intent.as_deref(), Some("已整理"));
    }
    #[test]
    fn cancellation_wins_against_late_worker_completion() {
        let s = Store::memory().unwrap();
        let thread = crate::chat::new_thread(&s, "电脑", &[]).unwrap();
        let id = create(
            &s,
            &thread,
            "整理文件",
            "/tmp",
            "workspace-write",
            false,
            None,
        )
        .unwrap();
        append_event(&s, &id, "started", &serde_json::json!({})).unwrap();
        stop(&s, &id).unwrap();
        assert!(!append_event(&s, &id, "finished", &serde_json::json!({"status":"done"})).unwrap());
        assert_eq!(get(&s, &id).unwrap().status, "stopped");
        assert_eq!(
            s.conn()
                .query_row("SELECT status FROM task_intent", [], |r| r
                    .get::<_, String>(0))
                .unwrap(),
            "cancelled"
        );
    }
    #[test]
    fn recovery_stops_inflight_tasks_and_cancels_their_intents() {
        let s = Store::memory().unwrap();
        let thread = crate::chat::new_thread(&s, "电脑", &[]).unwrap();
        let id = create(&s, &thread, "恢复测试", "/tmp", "read-only", false, None).unwrap();
        append_event(
            &s,
            &id,
            "started",
            &serde_json::json!({"threadId":"codex-recovery"}),
        )
        .unwrap();
        assert_eq!(recover(&s).unwrap(), 1);
        let task = get(&s, &id).unwrap();
        assert_eq!(task.status, "stopped");
        assert_eq!(task.codex_thread_id.as_deref(), Some("codex-recovery"));
        assert_eq!(
            s.conn()
                .query_row(
                    "SELECT status FROM task_intent WHERE id=?1",
                    [task.intent_id.unwrap()],
                    |r| { r.get::<_, String>(0) }
                )
                .unwrap(),
            "cancelled"
        );
        assert_eq!(recover(&s).unwrap(), 0);
    }
}
