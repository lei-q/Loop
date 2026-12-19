//! 排程已持有 busy，不走对话的 reserve / make_room。只有无提交动作的纯浏览可由排程启动。
use super::*;
use crate::runlog::{Method, StepRecord, StepResult};
use crate::sma::{BROWSE_JOB, Script, queued};

pub struct BrowseRun {
    pub id: String,
    pub account: String,
    pub phone: String,
    pub serial: String,
    pub seconds: u32,
    pub takeover: Takeover,
    pub interrupted: Arc<AtomicBool>,
}
pub type BrowseExecutor =
    Arc<dyn Fn(BrowseRun) -> crate::phone::BoxFut<'static, Result<String>> + Send + Sync>;

impl<A: Agent + 'static> Orchestrator<A> {
    pub fn set_sma_executor(&self, executor: BrowseExecutor) {
        assert!(self.sma.set(executor).is_ok(), "SMA 执行器只能注册一次");
    }

    pub(super) fn sma_match(&self, run: &QueuedRun) -> Option<Result<u32>> {
        if run.skill_id.starts_with("sma.") && run.skill_id != BROWSE_JOB {
            return Some(Err(anyhow::anyhow!("该 SMA 流程不支持无人值守执行")));
        }
        // 已经执行过一部分的旧 YAML 任务必须按原检查点继续，不能重新开始。
        if run.checkpoint.is_some() && run.skill_id == "xhs.warmup" {
            return None;
        }
        queued(&run.skill_id, &run.params)
    }

    pub(super) async fn execute_sma(
        &self,
        phone: &PhoneRow,
        run: &QueuedRun,
        seconds: Result<u32>,
        interrupted: Arc<AtomicBool>,
    ) -> Result<()> {
        let script = Script::Browse;
        // 只领取仍在队列里的任务。把路由和 running 放在同一次写入中，避免崩溃后重放。
        let claimed = self.store.conn().execute(
            "UPDATE run SET status='running',sma_script=?2,started_at=?3 WHERE id=?1 AND status IN ('queued','yielded') AND held=0",
            params![run.id, script.id(), now_ms()],
        )?;
        if claimed != 1 {
            return Ok(());
        }
        let mut log = RunLog::resume(&self.store, &run.id, self.cfg.runs_dir.as_deref())?;
        self.emit("start", Some(&run.id), &phone.id, script.id());
        let takeover = self.takeover(&phone.id);
        let started = std::time::Instant::now();
        let outcome: Result<String> = async {
            let seconds = seconds?;
            let execute = self.sma.get().context("SMA 需要在桌面宿主上执行")?;
            let account = run.account_id.as_deref().context("SMA 需要绑定小红书账号")?;
            let valid: bool = self.store.conn().query_row(
                "SELECT EXISTS(SELECT 1 FROM account a JOIN phone p ON p.id=a.phone_id
                 WHERE a.id=?1 AND p.id=?2 AND a.platform='xhs' AND a.removed_at IS NULL
                 AND p.removed_at IS NULL AND a.status NOT IN ('paused','bad','need') AND p.endpoint=?3)",
                params![account, phone.id, phone.endpoint], |r| r.get(0),
            )?;
            anyhow::ensure!(valid, "手机或小红书账号状态已变更，请核对绑定和登录");
            let serial = phone.endpoint.split_once(':').map(|(_,s)|s).unwrap_or(&phone.endpoint);
            execute(BrowseRun {
                id: run.id.clone(), account: account.into(), phone: phone.id.clone(),
                serial: serial.into(), seconds, takeover: takeover.clone(), interrupted: interrupted.clone(),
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
            step_path: "sma.execute".into(),
            intent: script.title().into(),
            method: Method::Auto,
            action: json!({"kind":"sma","script":script,"summary":text}),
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
        self.emit(status, Some(&run.id), &phone.id, &text);
        if let Some(thread) = &run.thread_id {
            // 不发 run_over：旧流程唤醒时会要求模型再换一种方式去做。
            crate::chat::add_message(
                &self.store,
                thread,
                "loop",
                &text,
                &json!({"kind":"skill_run","runId":run.id,"phoneId":phone.id,"skillId":run.skill_id,"executor":"sma"}),
            )?;
            self.emit("told", Some(&run.id), &phone.id, thread);
        }
        Ok(())
    }
}
