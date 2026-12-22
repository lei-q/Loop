//! Hidden built-in Agent profiles and the single-level delegation seam.

use crate::{Store, runlog::{new_id, now_ms}};
use anyhow::{Result, bail};
use rusqlite::params;
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Profile {
    pub id: String, pub name: String, pub role: String, pub backend: String,
    pub model: Option<String>, pub skills: Vec<String>, pub plugins: Vec<String>,
    pub memory_scopes: Vec<String>, pub permissions: Vec<String>,
    pub output_schema: Value, pub can_delegate: bool, pub enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResultEnvelope {
    pub status: String, pub summary: String,
    pub artifacts: Vec<Value>, pub evidence: Vec<String>,
    pub warnings: Vec<String>, pub recommendations: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRequest {
    pub run_id: String, pub intent_id: String, pub agent_id: String, pub backend: String,
    pub model: Option<String>, pub role: String, pub skills: Vec<String>, pub plugins: Vec<String>,
    pub memory_scopes: Vec<String>, pub permissions: Vec<String>, pub input: Value,
}

pub trait Backend: Send + Sync {
    fn run(&self, request: AgentRequest) -> crate::phone::BoxFut<'static, Result<ResultEnvelope>>;
}

pub fn install_builtin(store: &Store) -> Result<()> {
    let now = now_ms();
    for (id, name, role, skills, plugins, permissions) in [
        ("content", "内容 Agent", "内容策划与写作", vec!["content.topic-planning", "content.copywriting"], vec!["web-search", "asset-library"], vec!["read_account", "create_draft"]),
        ("operations", "运营 Agent", "账号运营与执行", vec!["ops.planning", "ops.review"], vec!["phone-operations", "analytics"], vec!["read_account", "execute_authorized"]),
        ("analytics", "数据 Agent", "账号数据分析", vec!["analytics.report"], vec!["analytics"], vec!["read_account", "read_project"]),
    ] {
        store.conn().execute("INSERT INTO agent_profile(id,name,role,backend,skills,plugins,permissions,output_schema,created_at,updated_at) VALUES (?1,?2,?3,'loop',?4,?5,?6,'{}',?7,?7) ON CONFLICT(id) DO UPDATE SET name=excluded.name,role=excluded.role,skills=excluded.skills,plugins=excluded.plugins,permissions=excluded.permissions,updated_at=excluded.updated_at", params![id,name,role,serde_json::to_string(&skills)?,serde_json::to_string(&plugins)?,serde_json::to_string(&permissions)?,now])?;
    }
    Ok(())
}

pub fn delegate(store: &Store, intent_id: &str, agent_id: &str, input: Value, parent_agent_id: Option<&str>) -> Result<String> {
    if parent_agent_id.is_some() { bail!("子 Agent 不能继续委派，避免递归调用") }
    let enabled: bool = store.conn().query_row("SELECT enabled != 0 FROM agent_profile WHERE id=?1", [agent_id], |r| r.get(0)).map_err(|_| anyhow::anyhow!("Agent 不存在或未启用"))?;
    if !enabled { bail!("Agent 未启用") }
    let id = new_id("agent");
    store.conn().execute("INSERT INTO agent_run(id,intent_id,agent_id,parent_agent_id,input,created_at,updated_at) VALUES (?1,?2,?3,?4,?5,?6,?6)", params![id,intent_id,agent_id,parent_agent_id,input.to_string(),now_ms()])?;
    crate::task_intent::event(store, intent_id, "started", serde_json::json!({"agentRunId":id,"agentId":agent_id}))?;
    Ok(id)
}

pub fn finish(store: &Store, run_id: &str, result: &ResultEnvelope) -> Result<()> {
    let status = if result.status == "completed" { "completed" } else { "failed" };
    let intent: String = store.conn().query_row("SELECT intent_id FROM agent_run WHERE id=?1", [run_id], |r| r.get(0))?;
    store.conn().execute("UPDATE agent_run SET status=?2,output=?3,updated_at=?4 WHERE id=?1 AND status IN ('queued','running')", params![run_id,status,serde_json::to_string(result)?,now_ms()])?;
    crate::task_intent::set_result(store, &intent, status, Some(&result.summary), (status == "failed").then_some(&result.summary))?;
    crate::task_intent::event(store, &intent, "summarized", serde_json::json!({"agentRunId":run_id,"summary":result.summary,"evidence":result.evidence}))?;
    Ok(())
}

pub fn claim(store: &Store, run_id: &str) -> Result<bool> {
    Ok(store.conn().execute("UPDATE agent_run SET status='running',updated_at=?2 WHERE id=?1 AND status='queued'", params![run_id,now_ms()])? == 1)
}

pub fn request(store: &Store, run_id: &str) -> Result<AgentRequest> {
    let c = store.conn();
    c.query_row("SELECT r.id,r.intent_id,r.agent_id,p.backend,p.model,p.role,p.skills,p.plugins,p.memory_scopes,p.permissions,r.input FROM agent_run r JOIN agent_profile p ON p.id=r.agent_id WHERE r.id=?1", [run_id], |r| {
        Ok(AgentRequest { run_id:r.get(0)?, intent_id:r.get(1)?, agent_id:r.get(2)?, backend:r.get(3)?, model:r.get(4)?, role:r.get(5)?, skills:serde_json::from_str(&r.get::<_,String>(6)?).unwrap_or_default(), plugins:serde_json::from_str(&r.get::<_,String>(7)?).unwrap_or_default(), memory_scopes:serde_json::from_str(&r.get::<_,String>(8)?).unwrap_or_default(), permissions:serde_json::from_str(&r.get::<_,String>(9)?).unwrap_or_default(), input:serde_json::from_str(&r.get::<_,String>(10)?).unwrap_or(Value::Null) })
    }).map_err(Into::into)
}

pub async fn execute(store: &Store, run_id: &str, backend: &dyn Backend) -> Result<ResultEnvelope> {
    if !claim(store, run_id)? { bail!("Agent 运行已被领取或不在队列中") }
    let request = request(store, run_id)?;
    match backend.run(request).await {
        Ok(result) => { finish(store, run_id, &result)?; Ok(result) }
        Err(error) => {
            let result = ResultEnvelope { status:"failed".into(), summary:error.to_string(), artifacts:vec![], evidence:vec![], warnings:vec![], recommendations:vec![] };
            finish(store, run_id, &result)?;
            Err(error)
        }
    }
}

pub fn queued(store: &Store) -> Result<Vec<(String, String, String)>> {
    let conn = store.conn();
    let mut st = conn.prepare("SELECT id,intent_id,agent_id FROM agent_run WHERE status='queued' ORDER BY created_at")?;
    Ok(st.query_map([], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?)))?.collect::<Result<Vec<_>, _>>()?)
}

pub fn recover(store: &Store) -> Result<usize> {
    let n = store.conn().execute("UPDATE agent_run SET status='queued',updated_at=?1 WHERE status='running'", [now_ms()])?;
    store.conn().execute("UPDATE task_intent SET status='queued',updated_at=?1 WHERE id IN (SELECT intent_id FROM agent_run WHERE status='queued') AND status='running'", [now_ms()])?;
    Ok(n)
}

#[cfg(test)]
mod tests {
    use super::*;
    struct Fake;
    impl Backend for Fake {
        fn run(&self, request: AgentRequest) -> crate::phone::BoxFut<'static, Result<ResultEnvelope>> {
            Box::pin(async move {
                assert_eq!(request.agent_id, "content");
                assert!(request.skills.iter().any(|x| x == "content.copywriting"));
                assert!(request.plugins.iter().any(|x| x == "web-search"));
                Ok(ResultEnvelope { status:"completed".into(), summary:"完成".into(), artifacts:vec![], evidence:vec!["fake".into()], warnings:vec![], recommendations:vec![] })
            })
        }
    }
    #[tokio::test]
    async fn backend_execution_claims_before_running_and_finishes() {
        let s = Store::memory().unwrap(); install_builtin(&s).unwrap();
        let t = crate::chat::new_thread(&s, "团队", &[]).unwrap();
        let i = crate::task_intent::create(&s, &t, "分析数据", None, None, None).unwrap();
        let r = delegate(&s, &i, "content", serde_json::json!({"goal":"分析"}), None).unwrap();
        assert_eq!(request(&s, &r).unwrap().backend, "loop");
        assert!(execute(&s, &r, &Fake).await.is_ok());
        assert!(queued(&s).unwrap().is_empty());
    }
    #[tokio::test]
    async fn builtins_are_installable_and_delegation_is_single_level() {
        let s = Store::memory().unwrap(); install_builtin(&s).unwrap();
        let t = crate::chat::new_thread(&s, "团队", &[]).unwrap();
        let i = crate::task_intent::create(&s, &t, "准备内容", None, None, None).unwrap();
        let r = delegate(&s, &i, "content", serde_json::json!({"goal":"写标题"}), None).unwrap();
        let result = execute(&s, &r, &Fake).await.unwrap();
        assert_eq!(result.status, "completed");
        assert!(finish(&s, &r, &ResultEnvelope { status:"completed".into(), summary:"已完成".into(), artifacts:vec![], evidence:vec!["草稿已生成".into()], warnings:vec![], recommendations:vec![] }).is_ok());
        assert!(queued(&s).unwrap().is_empty());
        assert!(delegate(&s, &i, "content", serde_json::json!({}), Some("content")).is_err());
    }
}
