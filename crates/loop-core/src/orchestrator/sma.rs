//! 排程已持有 busy，不走对话的 reserve / make_room。发布只消费已审核的内容快照。
use super::*;
use crate::runlog::{Method, StepRecord, StepResult};
use crate::sma::{BROWSE_JOB, Script, queued};

pub struct BrowseRun {
    pub id: String,
    pub account: String,
    pub phone: String,
    pub serial: String,
    pub seconds: u32,
    pub script: Script,
    pub params: Value,
    pub takeover: Takeover,
    pub interrupted: Arc<AtomicBool>,
}
pub type BrowseExecutor =
    Arc<dyn Fn(BrowseRun) -> crate::phone::BoxFut<'static, Result<String>> + Send + Sync>;

impl<A: Agent + 'static> Orchestrator<A> {
    pub fn set_sma_executor(&self, executor: BrowseExecutor) {
        assert!(self.sma.set(executor).is_ok(), "SMA 执行器只能注册一次");
    }

    pub(super) fn sma_match(&self, run: &QueuedRun) -> Option<Result<(Script, Value)>> {
        if run.skill_id == "xhs.publish" {
            let kind = run
                .checkpoint
                .as_ref()
                .and_then(|cp| cp["send"]["content"]["kind"].as_str());
            let script = kind.and_then(|k| Script::publisher("com.xingin.xhs", k));
            return Some(
                script
                    .map(|s| (s, Value::Null))
                    .context("发布缺少已确认素材类型"),
            );
        }
        if run.checkpoint.is_some() {
            return None;
        }
        if run.skill_id == "xhs.read_stats" {
            let notes = run
                .params
                .get("notes")
                .map(|n| n.as_u64().or_else(|| n.as_str()?.parse().ok()).unwrap_or(0))
                .unwrap_or(10);
            return Some(
                (1..=50)
                    .contains(&notes)
                    .then(|| (Script::Metrics, json!({"analyze_n_posts":notes})))
                    .context("请指定 1–50 条笔记"),
            );
        }
        if run.skill_id == "xhs.warmup"
            && let Some(job) = crate::sma::warmup(&run.params)
        {
            return Some(Ok(job));
        }
        if run.skill_id.starts_with("sma.") && run.skill_id != BROWSE_JOB {
            return Some(Err(anyhow::anyhow!("该 SMA 流程不支持无人值守执行")));
        }
        queued(&run.skill_id, &run.params)
            .map(|seconds| seconds.map(|n| (Script::Browse, json!({"run_seconds":n}))))
    }

    pub(super) async fn execute_sma(
        &self,
        phone: &PhoneRow,
        run: &QueuedRun,
        matched: Result<(Script, Value)>,
        interrupted: Arc<AtomicBool>,
    ) -> Result<()> {
        let post = run.checkpoint.as_ref().map(|cp| &cp["send"]["content"]);
        let (script, params) = matched?;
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
            let seconds = params["run_seconds"].as_u64().unwrap_or_default() as u32;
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
            let params = if script.is_publish() {
                let post = post.context("缺少已确认发布内容")?;
                let id = post["id"].as_str().context("缺少发布内容编号")?;
                let content = crate::publish::get(&self.store, id)?;
                let linked: bool = self.store.conn().query_row(
                    "SELECT EXISTS(SELECT 1 FROM content WHERE id=?1 AND run_id=?2 AND status='scheduled')",
                    params![id,run.id], |r| r.get(0))?;
                anyhow::ensure!(linked && content.account_id == account && content.kind == script.spec().media
                    && post["title"] == content.title && post["body"] == content.body
                    && post["count"] == content.media.len() && !content.media.is_empty()
                    && content.device_media.len() == content.media.len() && post["device_media"] == json!(content.device_media),
                    "发布授权、素材或内容已变化，请重新确认");
                let folder = format!("LoopPost-{id}");
                anyhow::ensure!(content.device_media.iter().all(|f| f.starts_with(&format!("/sdcard/Pictures/{folder}/"))),
                    "旧排期未隔离素材，请重新确认素材");
                crate::sma::publication(script, &content.title, &content.body, content.media.len(), &folder)
            } else { params };
            execute(BrowseRun {
                script, params,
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
        if status == "done" && script.is_publish() {
            self.after(
                run,
                &Outcome::Done {
                    result: json!({"published":post.unwrap()["id"]}),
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
                &json!({"kind":"skill_run","runId":run.id,"phoneId":phone.id,"skillId":run.skill_id,"executor":"sma"}),
            )?;
            self.emit("told", Some(&run.id), &phone.id, thread);
        }
        Ok(())
    }
}
