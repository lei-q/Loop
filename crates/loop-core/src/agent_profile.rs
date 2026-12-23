//! Hidden built-in Agent profiles and the single-level delegation seam.

use crate::{
    Store,
    runlog::{new_id, now_ms},
};
use anyhow::{Result, bail};
use rusqlite::params;
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Profile {
    pub id: String,
    pub name: String,
    pub role: String,
    pub backend: String,
    pub model: Option<String>,
    pub skills: Vec<String>,
    pub plugins: Vec<String>,
    pub memory_scopes: Vec<String>,
    pub permissions: Vec<String>,
    pub output_schema: Value,
    pub can_delegate: bool,
    pub enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResultEnvelope {
    pub status: String,
    pub summary: String,
    pub artifacts: Vec<Value>,
    pub evidence: Vec<String>,
    pub warnings: Vec<String>,
    pub recommendations: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRequest {
    pub run_id: String,
    pub intent_id: String,
    pub agent_id: String,
    pub backend: String,
    pub model: Option<String>,
    pub role: String,
    pub skills: Vec<String>,
    pub plugins: Vec<String>,
    pub memory_scopes: Vec<String>,
    pub permissions: Vec<String>,
    pub input: Value,
}

pub trait Backend: Send + Sync {
    fn run(&self, request: AgentRequest) -> crate::phone::BoxFut<'static, Result<ResultEnvelope>>;
}

pub fn install_builtin(store: &Store) -> Result<()> {
    let now = now_ms();
    for (id, name, role, skills, plugins, permissions) in [
        (
            "content",
            "内容 Agent",
            "内容策划与写作",
            vec!["content.topic-planning", "content.copywriting"],
            vec!["web-search", "asset-library"],
            vec!["read_account", "create_draft"],
        ),
        (
            "operations",
            "运营 Agent",
            "账号运营与执行",
            vec!["ops.planning", "ops.review"],
            vec!["phone-operations", "analytics"],
            vec!["read_account", "execute_authorized"],
        ),
        (
            "analytics",
            "数据 Agent",
            "账号数据分析",
            vec!["analytics.report"],
            vec!["analytics"],
            vec!["read_account", "read_project"],
        ),
        (
            "design", "视觉助手", "视觉方案与素材需求", vec!["dynamic-ui"], vec![], vec!["read_account"],
        ),
        (
            "research", "研究助手", "资料分析与来源核对", vec!["web-search"], vec![], vec!["read_project"],
        ),
        (
            "publishing", "分发助手", "逐账号核对分发稿与发布时区", vec!["review", "xhs-copy"], vec![], vec!["read_account", "create_draft"],
        ),
    ] {
        store.conn().execute("INSERT INTO agent_profile(id,name,role,backend,skills,plugins,permissions,output_schema,created_at,updated_at) VALUES (?1,?2,?3,'loop',?4,?5,?6,'{}',?7,?7) ON CONFLICT(id) DO UPDATE SET name=excluded.name,role=excluded.role,skills=excluded.skills,plugins=excluded.plugins,permissions=excluded.permissions,updated_at=excluded.updated_at", params![id,name,role,serde_json::to_string(&skills)?,serde_json::to_string(&plugins)?,serde_json::to_string(&permissions)?,now])?;
    }
    Ok(())
}

pub fn delegate(
    store: &Store,
    intent_id: &str,
    agent_id: &str,
    input: Value,
    parent_agent_id: Option<&str>,
) -> Result<String> {
    if parent_agent_id.is_some() {
        bail!("子 Agent 不能继续委派，避免递归调用")
    }
    let mut conn = store.conn();
    let tx = conn.transaction()?;
    let id = enqueue(&tx, intent_id, agent_id, input)?;
    tx.commit()?;
    Ok(id)
}

pub fn delegate_from_chat(
    store: &Store,
    thread: &str,
    goal: &str,
    agent_id: &str,
    input: Value,
) -> Result<(String, String)> {
    let mut conn = store.conn();
    let tx = conn.transaction()?;
    let intent = crate::task_intent::create_conn(&tx, thread, goal, None, None, None)?;
    let run = enqueue(&tx, &intent, agent_id, input)?;
    tx.commit()?;
    Ok((intent, run))
}

fn enqueue(
    tx: &rusqlite::Transaction<'_>,
    intent_id: &str,
    agent_id: &str,
    input: Value,
) -> Result<String> {
    let id = new_id("agent");
    let changed = tx.execute(
        "INSERT INTO agent_run(id,intent_id,agent_id,input,created_at,updated_at)
        SELECT ?1,i.id,p.id,?4,?5,?5 FROM task_intent i,agent_profile p
        WHERE i.id=?2 AND i.status IN ('queued','planning','running') AND p.id=?3 AND p.enabled=1",
        params![id, intent_id, agent_id, input.to_string(), now_ms()],
    )?;
    if changed == 0 {
        bail!("任务已结束或 Agent 不可用")
    }
    Ok(id)
}

fn checked_result(mut checked: ResultEnvelope) -> ResultEnvelope {
    if checked.status == "completed"
        && (checked.summary.trim().is_empty()
            || !checked.evidence.iter().any(|line| !line.trim().is_empty()))
    {
        checked.status = "failed".into();
        checked.summary = "Agent 缺少完成证据或摘要".into();
    }
    checked
}

pub fn finish(store: &Store, run_id: &str, result: &ResultEnvelope) -> Result<()> {
    finish_billed(store, run_id, result, None)
}

pub struct Charge {
    pub model: String,
    pub usage: crate::agent::Usage,
    pub cost_cny: f64,
    pub ms: i64,
}

pub fn finish_billed(
    store: &Store,
    run_id: &str,
    result: &ResultEnvelope,
    charge: Option<Charge>,
) -> Result<()> {
    let mut conn = store.conn();
    let tx = conn.transaction()?;
    let checked = checked_result(result.clone());
    let result = &checked;
    let status = match result.status.as_str() {
        "completed" => "completed",
        "cancelled" => "cancelled",
        _ => "failed",
    };
    let changed = tx.execute(
        "UPDATE agent_run SET status=?2,output=?3,updated_at=?4 WHERE id=?1 AND status='running'",
        params![run_id, status, serde_json::to_string(result)?, now_ms()],
    )?;
    if changed == 0 {
        return Ok(());
    }
    let intent: String = tx.query_row(
        "SELECT intent_id FROM agent_run WHERE id=?1",
        [run_id],
        |r| r.get(0),
    )?;
    if let Some(charge) = charge {
        let usage = charge.usage;
        tx.execute("INSERT INTO ledger(account_id,run_id,cap,model,tokens_in,tokens_out,tokens_cached,cost_cny,ms)
            SELECT account_id,?1,'chat',?2,?3,?4,?5,?6,?7 FROM task_intent WHERE id=?8",
            params![run_id,charge.model,usage.input_tokens.unwrap_or(0),usage.output_tokens.unwrap_or(0),usage.cached_tokens.unwrap_or(0),charge.cost_cny,charge.ms,intent])?;
    }
    let (pending,failed,cancelled): (i64,i64,i64) = tx.query_row(
        "SELECT sum(status IN ('queued','running')),sum(status='failed'),sum(status='cancelled') FROM agent_run WHERE intent_id=?1",
        [&intent], |row| Ok((row.get(0)?,row.get(1)?,row.get(2)?)))?;
    if pending == 0 {
        let state = if failed > 0 {
            "failed"
        } else if cancelled > 0 {
            "cancelled"
        } else {
            "completed"
        };
        let summary: String = tx.query_row(
            "SELECT group_concat(line, char(10)) FROM (SELECT json_extract(output,'$.summary') AS line FROM agent_run WHERE intent_id=?1 ORDER BY created_at,rowid)",
            [&intent], |row| row.get(0))?;
        crate::task_intent::set_result_conn(
            &tx,
            &intent,
            state,
            (state == "completed").then_some(summary.as_str()),
            (state != "completed").then_some(summary.as_str()),
        )?;
        let heading = match state {
            "completed" => "专业分析已完成",
            "cancelled" => "专业分析已取消",
            _ => "专业分析未完成",
        };
        tx.execute(
            "INSERT INTO message(id, thread_id, role, text, refs, at)
            SELECT ?1,thread_id,'loop',?2,'null',?3 FROM task_intent WHERE id=?4",
            params![
                new_id("msg"),
                format!("{heading}\n{summary}"),
                now_ms(),
                intent
            ],
        )?;
    }
    crate::task_intent::event_conn(
        &tx,
        &intent,
        "summarized",
        serde_json::json!({"agentRunId":run_id,"summary":result.summary,"evidence":result.evidence}),
    )?;
    tx.commit()?;
    Ok(())
}

pub fn claim(store: &Store, run_id: &str) -> Result<bool> {
    let mut conn = store.conn();
    let tx = conn.transaction()?;
    let changed = tx.execute("UPDATE agent_run SET status='running',updated_at=?2 WHERE id=?1 AND status='queued'
        AND intent_id IN (SELECT id FROM task_intent WHERE status IN ('queued','planning','running'))
        AND agent_id IN (SELECT id FROM agent_profile WHERE enabled=1)", params![run_id,now_ms()])?;
    if changed == 0 {
        return Ok(false);
    }
    let intent: String = tx.query_row(
        "SELECT intent_id FROM agent_run WHERE id=?1",
        [run_id],
        |r| r.get(0),
    )?;
    crate::task_intent::set_result_conn(&tx, &intent, "running", None, None)?;
    tx.commit()?;
    Ok(true)
}

pub fn request(store: &Store, run_id: &str) -> Result<AgentRequest> {
    let c = store.conn();
    c.query_row("SELECT r.id,r.intent_id,r.agent_id,p.backend,p.model,p.role,p.skills,p.plugins,p.memory_scopes,p.permissions,r.input FROM agent_run r JOIN agent_profile p ON p.id=r.agent_id WHERE r.id=?1", [run_id], |r| {
        Ok(AgentRequest { run_id:r.get(0)?, intent_id:r.get(1)?, agent_id:r.get(2)?, backend:r.get(3)?, model:r.get(4)?, role:r.get(5)?, skills:serde_json::from_str(&r.get::<_,String>(6)?).unwrap_or_default(), plugins:serde_json::from_str(&r.get::<_,String>(7)?).unwrap_or_default(), memory_scopes:serde_json::from_str(&r.get::<_,String>(8)?).unwrap_or_default(), permissions:serde_json::from_str(&r.get::<_,String>(9)?).unwrap_or_default(), input:serde_json::from_str(&r.get::<_,String>(10)?).unwrap_or(Value::Null) })
    }).map_err(Into::into)
}

pub async fn execute(store: &Store, run_id: &str, backend: &dyn Backend) -> Result<ResultEnvelope> {
    if !claim(store, run_id)? {
        bail!("Agent 运行已被领取或不在队列中")
    }
    let request = request(store, run_id)?;
    match backend.run(request).await {
        Ok(result) => {
            let result = checked_result(result);
            finish(store, run_id, &result)?;
            Ok(result)
        }
        Err(error) => {
            let result = ResultEnvelope {
                status: "failed".into(),
                summary: error.to_string(),
                artifacts: vec![],
                evidence: vec![],
                warnings: vec![],
                recommendations: vec![],
            };
            finish(store, run_id, &result)?;
            Err(error)
        }
    }
}

pub fn queued(store: &Store) -> Result<Vec<(String, String, String)>> {
    let conn = store.conn();
    let mut st = conn.prepare(
        "SELECT r.id,r.intent_id,r.agent_id FROM agent_run r JOIN task_intent i ON i.id=r.intent_id JOIN agent_profile p ON p.id=r.agent_id WHERE r.status='queued' AND i.status IN ('queued','planning','running') AND p.enabled=1 ORDER BY r.created_at,r.rowid",
    )?;
    Ok(st
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
        .collect::<Result<Vec<_>, _>>()?)
}

pub fn recover(store: &Store) -> Result<usize> {
    let mut conn = store.conn();
    let tx = conn.transaction()?;
    let n = tx.execute(
        "UPDATE agent_run SET status='queued',updated_at=?1 WHERE status='running'
        AND intent_id IN (SELECT id FROM task_intent WHERE status='running')",
        [now_ms()],
    )?;
    tx.execute("UPDATE task_intent SET status='queued',updated_at=?1 WHERE id IN (SELECT intent_id FROM agent_run WHERE status='queued') AND status='running'", [now_ms()])?;
    tx.execute("UPDATE task_plan_step SET status='todo',updated_at=?1 WHERE status='running' AND intent_id IN
        (SELECT i.id FROM task_intent i JOIN agent_run r ON i.id=r.intent_id WHERE i.status='queued' AND r.status='queued')", [now_ms()])?;
    tx.commit()?;
    Ok(n)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn all_children_finish_before_the_parent_and_late_replies_are_ignored() {
        let s = Store::memory().unwrap();
        install_builtin(&s).unwrap();
        let thread = crate::chat::new_thread(&s, "协作", &[]).unwrap();
        assert!(delegate_from_chat(&s, &thread, "分析", "missing", Value::Null).is_err());
        assert!(crate::task_intent::queued(&s).unwrap().is_empty());
        let (intent, first) =
            delegate_from_chat(&s, &thread, "分析", "content", Value::Null).unwrap();
        let second = delegate(&s, &intent, "analytics", Value::Null, None).unwrap();
        let mut result = ResultEnvelope {
            status: "completed".into(),
            summary: "已分析".into(),
            artifacts: vec![],
            evidence: vec![],
            warnings: vec![],
            recommendations: vec![],
        };
        assert!(claim(&s, &first).unwrap());
        finish(&s, &first, &result).unwrap();
        assert_eq!(crate::task_intent::queued(&s).unwrap().len(), 1);
        result.evidence.push("读到数据".into());
        finish(&s, &first, &result).unwrap();
        assert!(claim(&s, &second).unwrap());
        finish(&s, &second, &result).unwrap();
        let state: String = s
            .conn()
            .query_row(
                "SELECT status FROM task_intent WHERE id=?1",
                [&intent],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(state, "failed");
        assert!(
            crate::task_intent::summary(&s, &intent)
                .unwrap()
                .unwrap()
                .contains("缺少完成证据")
        );
    }
    #[test]
    fn recovered_worker_commits_one_charge_and_one_chat_receipt() -> Result<()> {
        let store = Store::memory()?;
        install_builtin(&store)?;
        let thread = crate::chat::new_thread(&store, "后台恢复", &[])?;
        let (_, run) = delegate_from_chat(&store, &thread, "统计数据", "analytics", Value::Null)?;
        assert!(claim(&store, &run)?);
        assert_eq!(recover(&store)?, 1);
        assert!(claim(&store, &run)?);
        let result = ResultEnvelope {
            status: "completed".into(),
            summary: "粉丝 321".into(),
            evidence: vec!["主页读数".into()],
            artifacts: vec![],
            warnings: vec![],
            recommendations: vec![],
        };
        let charge = || {
            Some(Charge {
                model: "test".into(),
                usage: Default::default(),
                cost_cny: 0.25,
                ms: 10,
            })
        };
        store.conn().execute_batch("CREATE TEMP TRIGGER interrupt BEFORE INSERT ON message BEGIN SELECT RAISE(ABORT,'interrupted'); END;")?;
        assert!(finish_billed(&store, &run, &result, charge()).is_err());
        store.conn().execute_batch("DROP TRIGGER interrupt")?;
        finish_billed(&store, &run, &result, charge())?;
        finish_billed(&store, &run, &result, charge())?;
        assert_eq!(recover(&store)?, 0);
        let messages = crate::chat::messages(&store, &thread)?;
        assert_eq!(messages.len(), 1);
        assert!(messages[0].text.contains("321"));
        let cost: f64 = store.conn().query_row(
            "SELECT sum(cost_cny) FROM ledger WHERE run_id=?1",
            [run],
            |row| row.get(0),
        )?;
        assert_eq!(cost, 0.25);
        Ok(())
    }
    struct Fake;
    impl Backend for Fake {
        fn run(
            &self,
            request: AgentRequest,
        ) -> crate::phone::BoxFut<'static, Result<ResultEnvelope>> {
            Box::pin(async move {
                assert_eq!(request.agent_id, "content");
                assert!(request.skills.iter().any(|x| x == "content.copywriting"));
                assert!(request.plugins.iter().any(|x| x == "web-search"));
                Ok(ResultEnvelope {
                    status: "completed".into(),
                    summary: "完成".into(),
                    artifacts: vec![],
                    evidence: vec!["fake".into()],
                    warnings: vec![],
                    recommendations: vec![],
                })
            })
        }
    }
    #[tokio::test]
    async fn backend_execution_claims_before_running_and_finishes() {
        let s = Store::memory().unwrap();
        install_builtin(&s).unwrap();
        let t = crate::chat::new_thread(&s, "团队", &[]).unwrap();
        let i = crate::task_intent::create(&s, &t, "分析数据", None, None, None).unwrap();
        let r = delegate(&s, &i, "content", serde_json::json!({"goal":"分析"}), None).unwrap();
        assert_eq!(request(&s, &r).unwrap().backend, "loop");
        assert!(execute(&s, &r, &Fake).await.is_ok());
        assert!(queued(&s).unwrap().is_empty());
    }
    #[tokio::test]
    async fn builtins_are_installable_and_delegation_is_single_level() {
        let s = Store::memory().unwrap();
        install_builtin(&s).unwrap();
        let t = crate::chat::new_thread(&s, "团队", &[]).unwrap();
        let i = crate::task_intent::create(&s, &t, "准备内容", None, None, None).unwrap();
        let r = delegate(
            &s,
            &i,
            "content",
            serde_json::json!({"goal":"写标题"}),
            None,
        )
        .unwrap();
        let result = execute(&s, &r, &Fake).await.unwrap();
        assert_eq!(result.status, "completed");
        assert!(
            finish(
                &s,
                &r,
                &ResultEnvelope {
                    status: "completed".into(),
                    summary: "已完成".into(),
                    artifacts: vec![],
                    evidence: vec!["草稿已生成".into()],
                    warnings: vec![],
                    recommendations: vec![]
                }
            )
            .is_ok()
        );
        assert!(queued(&s).unwrap().is_empty());
        assert!(delegate(&s, &i, "content", serde_json::json!({}), Some("content")).is_err());
    }
}
