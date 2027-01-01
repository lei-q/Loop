//! Execute approved plugin calls under the scheduler's existing device reservation.
use super::*;
use crate::runlog::{Method, StepRecord, StepResult};

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct McpCall {
    pub server: String,
    pub tool: String,
    pub arguments: Value,
    pub title: String,
    pub platform: String,
    pub publication: Option<String>,
}
pub struct McpRun {
    pub id: String,
    pub account: String,
    pub phone: String,
    pub serial: String,
    pub call: McpCall,
    pub takeover: Takeover,
    pub interrupted: Arc<AtomicBool>,
}
pub type McpExecutor =
    Arc<dyn Fn(McpRun) -> crate::phone::BoxFut<'static, Result<String>> + Send + Sync>;
pub type ResolveCall =
    fn(&Store, &str, &str, &str, &Value, Option<&Value>) -> Option<Result<McpCall>>;
pub(super) struct Provider {
    pub resolve: ResolveCall,
    pub execute: McpExecutor,
}
impl<A: Agent + 'static> Orchestrator<A> {
    pub fn register_mcp(&self, server: &str, resolve: ResolveCall, execute: McpExecutor) {
        self.providers
            .lock()
            .unwrap()
            .insert(server.into(), Provider { resolve, execute });
    }
    pub(super) fn resolve_call(&self, run: &QueuedRun) -> Option<Result<(McpCall, McpExecutor)>> {
        let providers = self.providers.lock().unwrap();
        let account = run.account_id.as_deref().unwrap_or_default();
        if run.mcp_call.as_deref() == Some("null") {
            return None;
        }
        if let Some(raw) = &run.mcp_call {
            return Some((|| {
                let saved: McpCall = serde_json::from_str(raw)?;
                let provider = providers.get(&saved.server).context("排程插件未安装")?;
                let checked = (provider.resolve)(
                    &self.store,
                    &run.id,
                    account,
                    &run.skill_id,
                    &run.params,
                    run.checkpoint.as_ref(),
                )
                .context("插件不支持此排程")??;
                anyhow::ensure!(checked == saved, "执行参数或授权已变化，请重新确认");
                Ok((saved, provider.execute.clone()))
            })());
        }
        // Only an explicit saved plugin call or a duration-based SMA job overrides a
        // bundled prompt. Older jobs with SQL NULL have no saved provider choice.
        if run.skill_id.starts_with("xhs.")
            && run.params.get("run_seconds").is_none()
            && skill_path(&self.cfg.skills_dir, &run.skill_id).ends_with("SKILL.md")
        {
            return None;
        }
        for (server, provider) in providers.iter() {
            if let Some(result) = (provider.resolve)(
                &self.store,
                &run.id,
                account,
                &run.skill_id,
                &run.params,
                run.checkpoint.as_ref(),
            ) {
                return Some(result.and_then(|call| {
                    anyhow::ensure!(call.server == *server, "执行器不匹配");
                    Ok((call, provider.execute.clone()))
                }));
            }
        }
        None
    }
    pub(super) async fn execute_mcp(
        &self,
        phone: &PhoneRow,
        run: &QueuedRun,
        matched: Result<(McpCall, McpExecutor)>,
        interrupted: Arc<AtomicBool>,
    ) -> Result<()> {
        let (call, execute) = matched?;
        let script = call.arguments["script"].as_str();
        let server = &call.server;
        // 只领取仍在队列里的任务。把路由和 running 放在同一次写入中，避免崩溃后重放。
        let claimed = self.store.conn().execute(
            "UPDATE run SET status='running',sma_script=?2,started_at=?3,mcp_call=?4 WHERE id=?1 AND status IN ('queued','yielded') AND held=0",
            params![run.id,script,now_ms(),serde_json::to_string(&call)?],
        )?;
        if claimed != 1 {
            return Ok(());
        }
        let mut log = RunLog::resume(&self.store, &run.id, self.cfg.runs_dir.as_deref())?;
        self.emit("start", Some(&run.id), &phone.id, &call.tool);
        let takeover = self.takeover(&phone.id);
        let started = std::time::Instant::now();
        let outcome: Result<String> = async {
            let account = run.account_id.as_deref().context("插件任务需要绑定账号")?;
            let valid: bool = self.store.conn().query_row(
                "SELECT EXISTS(SELECT 1 FROM account a JOIN phone p ON p.id=a.phone_id
                 WHERE a.id=?1 AND p.id=?2 AND a.platform=?4 AND a.removed_at IS NULL
                 AND p.removed_at IS NULL AND a.status NOT IN ('paused','bad','need') AND p.endpoint=?3)",
                params![account, phone.id, phone.endpoint,call.platform], |r| r.get(0),
            )?;
            anyhow::ensure!(valid, "手机或账号状态已变更，请核对绑定和登录");
            let serial = phone.endpoint.split_once(':').map(|(_,s)|s).unwrap_or(&phone.endpoint);
            execute(McpRun {
                call:call.clone(),
                id: run.id.clone(), account: account.into(), phone: phone.id.clone(),
                serial: serial.into(), takeover: takeover.clone(), interrupted: interrupted.clone(),
            }).await
        }.await;
        let (status, text) = match outcome {
            Ok(summary) => ("done", summary),
            Err(e) if takeover.is_held() || interrupted.load(Ordering::SeqCst) => {
                ("cancelled", e.to_string())
            }
            Err(e) => ("failed", e.to_string()),
        };
        log.step(&StepRecord {
            step_path: format!("{server}.execute"),
            intent: call.title.clone(),
            method: Method::Auto,
            action: json!({"kind":server,"tool":call.tool,"script":script,"summary":text}),
            result: if status == "done" {
                StepResult::Ok
            } else {
                StepResult::Fail
            },
            reason: if status == "done" {
                String::new()
            } else {
                text.clone()
            },
            confidence: None,
            screenshot: None,
            ms: started.elapsed().as_millis() as u64,
            cost_cny: 0.,
        })?;
        log.end(status, (status != "done").then_some(text.as_str()))?;
        if status == "done"
            && let Some(post) = &call.publication
        {
            self.after(
                run,
                &Outcome::Done {
                    result: json!({"published":post}),
                },
                false,
            )?;
        } else {
            self.emit(status, Some(&run.id), &phone.id, &text);
        }
        if let Some(thread) = &run.thread_id {
            // 不发 run_over：旧流程唤醒时会要求模型再换一种方式去做。
            crate::chat::add_message(
                &self.store,
                thread,
                "loop",
                &text,
                &json!({"kind":"skill_run","runId":run.id,"phoneId":phone.id,"skillId":run.skill_id,"executor":server}),
            )?;
            self.emit("told", Some(&run.id), &phone.id, thread);
        }
        Ok(())
    }
}
