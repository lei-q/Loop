use anyhow::{Result, bail};
use rusqlite::params;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use crate::Store;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComputerTask {
    pub id: String, pub thread_id: String, pub message_id: String, pub goal: String, pub workdir: String, pub intent_id: Option<String>,
    pub status: String, pub codex_thread_id: Option<String>, pub model: Option<String>, pub sandbox: String,
    pub network: bool, pub steps: Vec<String>, pub result: Option<String>, pub error: Option<String>,
    pub cost_cny: f64, pub created_at: i64, pub started_at: Option<i64>, pub ended_at: Option<i64>,
}

fn row(r: &rusqlite::Row<'_>) -> rusqlite::Result<ComputerTask> {
    let steps: String = r.get(11)?;
    Ok(ComputerTask { id:r.get(0)?, thread_id:r.get(1)?, message_id:r.get(2)?, goal:r.get(3)?, workdir:r.get(4)?, intent_id:r.get(5)?, status:r.get(6)?, codex_thread_id:r.get(7)?, model:r.get(8)?, sandbox:r.get(9)?, network:r.get::<_,i64>(10)? != 0, steps:serde_json::from_str(&steps).unwrap_or_default(), result:r.get(12)?, error:r.get(13)?, cost_cny:r.get(14)?, created_at:r.get(15)?, started_at:r.get(16)?, ended_at:r.get(17)? })
}

const COLS: &str = "id,thread_id,message_id,goal,workdir,intent_id,status,codex_thread_id,model,sandbox,network,steps,result,error,cost_cny,created_at,started_at,ended_at";

pub fn create(store: &Store, thread: &str, goal: &str, workdir: &str, sandbox: &str, network: bool, model: Option<&str>) -> Result<String> {
    let id = crate::runlog::new_id("computer");
    let intent = crate::task_intent::create(store, thread, goal, None, None, None)?;
    store.conn().execute("INSERT INTO computer_task(id,thread_id,goal,workdir,sandbox,network,model,intent_id,created_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)", params![id,thread,goal.trim(),workdir,sandbox,network as i64,model,intent,crate::runlog::now_ms()])?;
    crate::task_intent::initialize_step(store, &intent)?;
    crate::task_intent::mark_running(store, &intent)?;
    Ok(id)
}
pub fn get(store: &Store, id: &str) -> Result<ComputerTask> { store.conn().query_row(&format!("SELECT {COLS} FROM computer_task WHERE id=?1"), [id], row).map_err(Into::into) }
pub fn in_thread(store: &Store, thread: &str) -> Result<Vec<ComputerTask>> { let conn=store.conn(); let mut s=conn.prepare(&format!("SELECT {COLS} FROM computer_task WHERE thread_id=?1 ORDER BY created_at,rowid"))?; Ok(s.query_map([thread],row)?.collect::<Result<_,_>>()?) }
pub fn attach_message(store: &Store, id: &str, mid: &str) -> Result<()> { store.conn().execute("UPDATE computer_task SET message_id=?2 WHERE id=?1",params![id,mid])?; Ok(()) }
pub fn attach_codex_thread(store: &Store, id: &str, thread_id: &str) -> Result<()> { store.conn().execute("UPDATE computer_task SET codex_thread_id=?2 WHERE id=?1",params![id,thread_id])?; Ok(()) }
pub fn set_status(store: &Store, id: &str, status: &str, result: Option<&str>, error: Option<&str>) -> Result<()> { let now=crate::runlog::now_ms(); store.conn().execute("UPDATE computer_task SET status=?2,result=?3,error=?4,started_at=CASE WHEN ?2='running' AND started_at IS NULL THEN ?5 ELSE started_at END,ended_at=CASE WHEN ?2 IN ('done','failed','stopped') THEN ?5 ELSE ended_at END WHERE id=?1",params![id,status,result,error,now])?; if let Ok(t)=get(store,id) { if let Some(intent)=t.intent_id { crate::task_intent::set_result(store,&intent,status,result,error)?; } } Ok(()) }
pub fn append_event(store: &Store, id: &str, kind: &str, payload: &Value) -> Result<()> { let seq:i64=store.conn().query_row("SELECT coalesce(max(seq),0)+1 FROM computer_task_event WHERE task_id=?1",[id],|r|r.get(0))?; store.conn().execute("INSERT INTO computer_task_event(task_id,seq,kind,payload,created_at) VALUES (?1,?2,?3,?4,?5)",params![id,seq,kind,payload.to_string(),crate::runlog::now_ms()])?; if kind=="step" { let mut t=get(store,id)?; t.steps.push(payload["text"].as_str().unwrap_or(kind).to_string()); store.conn().execute("UPDATE computer_task SET steps=?2 WHERE id=?1",params![id,serde_json::to_string(&t.steps)?])?; } Ok(()) }
pub fn stop(store: &Store, id: &str) -> Result<()> { let n=store.conn().execute("UPDATE computer_task SET status='stopped',error='用户停止了任务',ended_at=?2 WHERE id=?1 AND status NOT IN ('done','failed','stopped')",params![id,crate::runlog::now_ms()])?; if n==0 { bail!("电脑任务不存在或已经结束") } Ok(()) }

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn computer_task_updates_its_intent() {
        let s = Store::memory().unwrap();
        let thread = crate::chat::new_thread(&s, "电脑", &[]).unwrap();
        let id = create(&s, &thread, "整理文件", "/tmp", "workspace-write", false, None).unwrap();
        let task = get(&s, &id).unwrap();
        assert!(task.intent_id.is_some());
        set_status(&s, &id, "done", Some("已整理"), None).unwrap();
        let intent = crate::task_intent::summary(&s, task.intent_id.as_deref().unwrap()).unwrap();
        assert_eq!(intent.as_deref(), Some("已整理"));
    }
}
