//! 手机任务的宿主会话。仅接收执行事件、管理交互和记账，不决定下一步动作。
use super::*;
use tokio::sync::mpsc;

fn verified_write_receipt(task: &PhoneTask, summary: &Value) -> Option<String> {
    if task.is_read_collection() {
        return None;
    }
    let goal = task.goal.split("背景和限制").next().unwrap_or(&task.goal);
    let write_goal = [
        "发布", "发帖", "发送", "回复", "评论", "点赞", "收藏", "关注", "私信",
    ]
    .iter()
    .any(|word| goal.contains(word));
    if !write_goal {
        return None;
    }
    let result = summary["result"].as_str().unwrap_or_default();
    let progress = summary["progress"].as_str().unwrap_or_default();
    let claims = crate::engine_host::claims(summary);
    let evidence = [result, progress, claims.as_str()].join("\n");
    if evidence.is_empty()
        || [
            "结果未知",
            "未确认",
            "尚未核实",
            "未完整核实",
            "不能确认",
            "无法确认",
        ]
        .iter()
        .any(|word| evidence.contains(word))
    {
        return None;
    }
    let commit = [
        "已发布",
        "发布成功",
        "已发送",
        "已回复",
        "已评论",
        "已点赞",
        "已收藏",
        "已关注",
    ]
    .iter()
    .any(|word| evidence.contains(word));
    let visible = [
        "主页可见",
        "列表中出现",
        "笔记已出现",
        "作品已出现",
        "详情页可见",
        "已出现",
        "可见",
    ]
    .iter()
    .any(|word| evidence.contains(word));
    (commit && visible).then(|| {
        if !claims.trim().is_empty() {
            claims
        } else {
            result.to_owned()
        }
    })
}

pub struct TaskSession<'a> {
    _active: Active,
    ctl: Arc<Ctl>,
    store: &'a Store,
    task: PhoneTask,
    log: RunLog<'a>,
    pending: Option<Value>,
    submitted_clicks: usize,
    dispatched_steps: usize,
    submitting: bool,
    rate: f64,
    tz: i64,
    package: String,
    timing: Value,
}

impl<'a> TaskSession<'a> {
    pub fn begin(store: &'a Store, id: &str, package: &str, rate: f64, tz: i64) -> Result<Self> {
        let (_active, ctl) = Active::new(id)?;
        let mut task = get(store, id)?;
        let continuing_depth = matches!(task.status.as_str(), "paused" | "asking")
            && task
                .question
                .as_ref()
                .is_some_and(|q| q["assistance"] == "execution_depth");
        anyhow::ensure!(task.mode != "browser", "浏览器任务不能交给手机执行");
        if task.mode == "sma" {
            anyhow::ensure!(
                task.status == "running" && task.run_id.is_none(),
                "SMA 尚未领取、已取消或已经执行"
            );
        }
        anyhow::ensure!(task.status != "done", "这件事已经做完了");
        crate::billing::check(store, None, tz)?;
        let log = RunLog::start(
            store,
            NewRun {
                phone_id: &task.phone_id,
                account_id: task.account_id.as_deref(),
                job_id: None,
                skill_id: "errand",
                skill_version: 0,
                priority: 0,
            },
            None,
        )?;
        // Keep the attempt tied to the errand. A failed intermediate attempt
        // that is followed by a successful retry is a recovered attempt, not
        // an unresolved failure in 今日统计。
        let brief = task
            .brief
            .as_deref()
            .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
            .unwrap_or_default();
        let recovery_of = brief["recoveryOf"].as_str().map(str::to_owned);
        let recovery_from = brief["recoveryFrom"].as_str().map(str::to_owned);
        let lineage = recovery_of.unwrap_or_else(|| task.id.clone());
        let previous_run = task.run_id.clone().or_else(|| {
            recovery_from.as_deref().and_then(|previous| {
                store
                    .conn()
                    .query_row("SELECT run_id FROM errand WHERE id=?1", [previous], |row| {
                        row.get::<_, Option<String>>(0)
                    })
                    .optional()
                    .ok()
                    .flatten()
                    .flatten()
            })
        });
        let binding = json!({"errandId": lineage}).to_string();
        if let Some(previous) = previous_run.as_deref() {
            store.conn().execute(
                "UPDATE run SET origin_thread=?2, thread_id=?2, params=?3 WHERE id=?1",
                params![previous, task.thread_id, binding],
            )?;
        }
        store.conn().execute(
            "UPDATE run SET origin_thread=?2, thread_id=?2, params=?3 WHERE id=?1",
            params![log.run_id, task.thread_id, binding],
        )?;
        if task.mode == "sma"
            && let Some(brief) = &task.brief
        {
            let binding: Value = serde_json::from_str(brief)?;
            if let Some(script) = binding["job"]["script"]
                .as_str()
                .and_then(crate::sma::Script::find)
            {
                store.conn().execute(
                    "UPDATE run SET sma_script=?2, account_id=?3 WHERE id=?1",
                    params![log.run_id, script.id(), binding["job"]["account"].as_str()],
                )?;
            }
        }
        task.run_id = Some(log.run_id.clone());
        if !continuing_depth {
            task.steps.clear();
            task.history.clear();
            task.result = None;
        }
        task.status = "running".into();
        task.error = None;
        task.question = None;
        task.answer = None;
        task.ended_at = None;
        task.cost_cny = 0.0;
        save(store, &task)?;
        let timing = crate::chat::message_action(store, &task.message_id)
            .ok()
            .filter(|(thread, card)| thread == &task.thread_id && card["errandId"] == task.id)
            .map(|(_, card)| card["timing"].clone())
            .unwrap_or_default();
        Ok(Self {
            timing,
            _active,
            ctl,
            store,
            task,
            log,
            pending: None,
            submitted_clicks: 0,
            dispatched_steps: 0,
            submitting: false,
            rate,
            tz,
            package: package.into(),
        })
    }

    /// 仅转交本轮协助请求之后的回答，停止信号优先于继续。
    pub fn control(
        &self,
        tx: mpsc::UnboundedSender<String>,
    ) -> impl Future<Output = ()> + Send + 'static {
        let ctl = self.ctl.clone();
        async move {
            loop {
                let notified = ctl.notify.notified();
                if ctl.stop.load(Ordering::SeqCst) {
                    return;
                }
                if let Some(answer) = ctl.answer.lock().unwrap().take()
                    && tx.send(answer).is_err()
                {
                    return;
                }
                notified.await;
            }
        }
    }

    /// Keep the active guard, original run, ledger, stop signal and completed
    /// steps while the user holds this device. Explicit questions stay open.
    pub fn pause_for_takeover(&mut self) -> Result<bool> {
        if self.task.status != "running" || self.task.question.is_some() {
            return Ok(false);
        }
        self.task.status = "paused".into();
        save(self.store, &self.task)?;
        Ok(true)
    }

    pub fn resume_after_takeover(&mut self) -> Result<(usize, Value)> {
        anyhow::ensure!(self.task.status == "paused", "当前任务未因接管暂停");
        anyhow::ensure!(!self.ctl.stop.load(Ordering::SeqCst), "任务已停止");
        self.task.status = "running".into();
        save(self.store, &self.task)?;
        // A missing receipt must never be treated as permission to click again.
        let uncertain = self.submitting
            || self.submitted_clicks > 0
            || self.pending.as_ref().is_some_and(|action| {
                matches!(
                    action["primitive"].as_str(),
                    Some("act.input" | "act.clear_input" | "act.key")
                )
            });
        let pending = self
            .pending
            .take()
            .as_ref()
            .and_then(crate::engine_host::action_summary);
        let checkpoint = json!({"steps":self.task.steps,"pending":pending,
            "submitted":self.submitted_clicks,"verifyOnly":uncertain});
        self.submitting = false;
        Ok((self.dispatched_steps, checkpoint))
    }

    pub fn run_id(&self) -> &str {
        &self.log.run_id
    }

    /// SMA 不模拟 AI 点击事件；只记录宿主确认过的阶段，不将脚本输出或评论正文写进日志。
    pub fn sma_step(&mut self, label: &str) -> Result<()> {
        anyhow::ensure!(self.task.mode == "sma", "不是 SMA 任务");
        self.log.step(&StepRecord {
            step_path: format!("sma.{}", self.task.steps.len()),
            intent: label.into(),
            method: Method::Auto,
            action: json!({"kind":"sma","summary":label}),
            result: StepResult::Ok,
            reason: String::new(),
            confidence: None,
            screenshot: None,
            ms: 0,
            cost_cny: 0.,
        })?;
        self.task.steps.push(label.to_owned());
        save(self.store, &self.task)
    }

    pub fn event(&mut self, ev: &Value) -> Result<bool> {
        let p = &ev["payload"];
        let task = &mut self.task;
        if self.timing.is_object() {
            let timing = &mut self.timing;
            let now = now_ms();
            match ev["type"].as_str() {
                Some("AppForeground" | "ActionExecuted") => {
                    if timing["firstDispatchMs"].is_null() && p["dispatch_at_ms"].is_i64() {
                        timing["firstDispatchMs"] = p["dispatch_at_ms"].clone();
                    }
                    if timing["firstChangeMs"].is_null()
                        && !timing["firstDispatchMs"].is_null()
                        && (p["screen_changed"] == true || ev["type"] == "AppForeground")
                    {
                        let observed = p["first_change_ms"].as_i64().filter(|at| {
                            (timing["firstDispatchMs"].as_i64().unwrap_or(now)..=now).contains(at)
                        });
                        timing["firstChangeMs"] = json!(observed.unwrap_or(now));
                        timing["changeSource"] = json!(if observed.is_some() {
                            "stream"
                        } else {
                            "observation"
                        });
                    }
                }
                Some("SubgoalAccepted") => timing["targetMs"] = json!(now),
                Some("RunFinished") => timing["verifiedMs"] = json!(now),
                _ => {}
            }
        }
        match ev["type"].as_str() {
            Some("ModelCalled") => {
                let usage = Usage {
                    input_tokens: p["tokens"]["input"].as_i64(),
                    output_tokens: p["tokens"]["output"].as_i64(),
                    cached_tokens: None,
                };
                let cost = p["cost"].as_f64().unwrap_or_default() * self.rate;
                anyhow::ensure!(cost.is_finite() && cost >= 0., "引擎费用异常");
                self.log.ledger(
                    "phone",
                    p["model"].as_str().unwrap_or_default(),
                    Some(&usage),
                    cost,
                    p["latency_ms"].as_u64().unwrap_or_default(),
                )?;
                task.cost_cny += cost;
                save(self.store, task)?;
                crate::billing::check(self.store, task.account_id.as_deref(), self.tz)?;
                return Ok(false);
            }
            Some("ActionRequested") => {
                self.submitting = false;
                self.pending = Some(p.clone());
                return Ok(false);
            }
            Some("GuardDecided") if p["reason"] == "task_commit" => {
                // 任务已授权时没有 asking 卡片，仍需追踪提交后核验失败的情况。
                self.submitting = true;
                return Ok(false);
            }
            Some("ActionExecuted") => {
                let Some(action) = self.pending.take() else {
                    return Ok(false);
                };
                self.dispatched_steps += 1;
                let label = crate::engine_host::action_summary(&action).or_else(|| {
                    (action["primitive"] == "act.wait" && p["ok"] == false)
                        .then(|| "等待页面就绪".to_owned())
                });
                let Some(label) = label else {
                    return Ok(false);
                };
                let ok = p["ok"] == true;
                // The action was deliberately not treated as a definitive
                // failure. It either needs a safe re-check or the shared
                // execution loop already moved to another route.
                let recoverable = p["outcome_unknown"] == true
                    || p["error_code"]
                        .as_str()
                        .is_some_and(|code| code.ends_with("_recoverable"));
                let submitted = self.submitting && ok;
                if submitted {
                    self.submitted_clicks += 1;
                }
                self.submitting = false;
                let step = if p["outcome_unknown"] == true {
                    format!("{label}，结果待核对，请先查看手机")
                } else if recoverable {
                    format!("{label}，本次未核实，已换用其他路径")
                } else if submitted {
                    format!("已点击提交 {} 次，正在核验", self.submitted_clicks)
                } else if ok {
                    label
                } else {
                    format!("未完成：{label}")
                };
                let kind = action["primitive"]
                    .as_str()
                    .unwrap_or_default()
                    .trim_start_matches("act.");
                let mut item = json!({"kind":kind, "summary":step, "target":action["target"], "direction":action["args"]["direction"]});
                for field in [
                    "outcome_unknown",
                    "via",
                    "device_ms",
                    "duration_ms",
                    "error_code",
                    "suggestion",
                    "dispatch_at_ms",
                    "first_change_ms",
                    "queue_ms",
                    "write_ms",
                    "preflight_ms",
                    "post_reads",
                ] {
                    if let Some(value) = p.get(field) {
                        item[field] = value.clone();
                    }
                }
                self.log.step(&StepRecord {
                    step_path: format!("engine.{}", task.steps.len()),
                    intent: step.clone(),
                    method: Method::Ai,
                    action: item.clone(),
                    result: if ok {
                        StepResult::Ok
                    } else if recoverable {
                        StepResult::Retry
                    } else {
                        StepResult::Fail
                    },
                    reason: p["error"].as_str().unwrap_or_default().to_owned(),
                    confidence: None,
                    screenshot: None,
                    ms: p["duration_ms"].as_u64().unwrap_or_default(),
                    cost_cny: 0.,
                })?;
                task.history
                    .push(json!({"package":self.package, "action":item, "result":step}));
                task.steps.push(step);
            }
            Some("AssistanceRequested") if p["runId"].is_string() => {
                self.ctl.answer.lock().unwrap().take();
                let clarify = p["kind"] == "clarify";
                task.status = if clarify { "asking" } else { "need_you" }.into();
                let what = if p["kind"] == "knowledge" {
                    format!("需要协助：{}", clip(&task.goal, 80))
                } else {
                    clip(
                        p["what"]
                            .as_str()
                            .unwrap_or("请协助处理手机画面")
                            .split("\n背景和限制")
                            .next()
                            .unwrap_or(""),
                        300,
                    )
                };
                task.question = Some(json!({
                    "kind": if clarify { "ask" } else { "need_you" },
                    "assistance":p["kind"], "askId":new_id("ask"), "requestId":p["requestId"],
                    "text":what, "options": if clarify { vec!["继续这一步","不需要，跳过","结束本次"] } else { vec!["已处理，继续","不需要，结束本次"] },
                    "why":clip(p["why"].as_str().unwrap_or(""), 300),
                    "completionCondition":p["completionCondition"]
                }));
            }
            Some("AssistanceResolved") => {
                task.status = "running".into();
                task.question = None;
            }
            _ => return Ok(false),
        }
        save(self.store, task)?;
        Ok(true)
    }

    pub fn finish(mut self, result: Result<Value>) -> Result<()> {
        let task = &mut self.task;
        // Serialize the terminal save with a simultaneous decision on another client.
        let _inbox = self.ctl.answer.lock().unwrap();
        let pending = task.question.take();
        task.ended_at = Some(now_ms());
        // 运行日志留原始原因（排障用），卡片和对话只放用户能懂的那一句。
        let mut raw_error: Option<String> = None;
        match result {
            Ok(summary) => {
                let mut status = crate::engine_host::engine_status(summary["outcome"].as_str());
                let verified_write = verified_write_receipt(&task, &summary);
                if status != "done" && verified_write.is_some() {
                    // A write task can finish after a bounded run when the
                    // platform record is visible. Optional follow-up data,
                    // such as a copied link, must not keep the task alive.
                    status = "done";
                }
                task.status = status.into();
                let claims = crate::engine_host::claims(&summary);
                // 子目标声明先于最终核验到达，核验未通过时不能把声明当成任务结果。
                task.result = if status == "done" {
                    Some(if !claims.is_empty() {
                        claims.clone()
                    } else if let Some(receipt) = verified_write.clone() {
                        receipt
                    } else {
                        String::new()
                    })
                } else {
                    None
                };
                if task.intent_id.is_some() && status == "done" && claims.trim().is_empty() {
                    task.status = "failed".into();
                    task.result = None;
                    let reason = if summary["result"] == "submitted" {
                        "已点击提交，尚未核实实际结果和剩余步骤。恢复时将先核对实际结果。"
                    } else {
                        "引擎没有提供可核验的完成证据"
                    };
                    task.error = Some(reason.into());
                    raw_error = task.error.clone();
                }
                let partial =
                    summary["outcome"] == "partial" && summary["pendingActionId"].is_null();
                let exhausted = status == "stopped"
                    && summary["result"] == "budget_exceeded"
                    && summary["phoneStepLimit"].is_u64();
                let depth_checkpoint = task.mode != "sma" && task.is_read_collection();
                if (partial || exhausted)
                    && depth_checkpoint
                    && self.ctl.stop_reason.get().is_none()
                {
                    // A model budget is a checkpoint, not a failed task. Preserve the receipt and
                    // ask whether the user wants another bounded attempt.
                    let progress = if partial {
                        &summary["result"]
                    } else {
                        &summary["progress"]
                    };
                    let progress = progress
                        .as_str()
                        .filter(|p| !p.trim().is_empty())
                        .unwrap_or("尚未核实最终结果");
                    let limit = summary["phoneStepLimit"].as_u64();
                    let reason = limit.map_or_else(
                        || "手机已取得部分进展，仍有内容待核实。".to_owned(),
                        |n| format!("本轮手机模型已执行 {n} 步，先暂停等待你选择是否继续。"),
                    );
                    task.status = "asking".into();
                    task.question = Some(json!({
                        "kind":"ask",
                        "assistance":"execution_depth",
                        "text": if limit.is_some() { "已保留本轮读到的内容。要继续读取，还是停止并直接分析已有内容？" } else { "已保留当前进展。要继续尝试其他读取方式，还是停止并整理已有内容？" },
                        "options":["继续读取","停止并分析已有内容"],
                        "why":reason,
                        "completionCondition":"用户选择继续或停止"
                    }));
                    task.ended_at = None;
                    task.error = None;
                    let receipt = format!("部分进展（未完整核实）：{progress}");
                    task.result = Some(match task.result.take() {
                        Some(old) if !old.contains(progress) => format!("{old}\n\n{receipt}"),
                        Some(old) => old,
                        None => receipt,
                    });
                    raw_error = None;
                } else if (status == "stopped" || partial) && verified_write.is_none() {
                    // SMA read collections have a durable partial receipt. Keep
                    // them eligible for gap-aware follow-up, while an ordinary
                    // interrupted phone task remains stopped.
                    task.status = if partial && task.mode == "sma" {
                        "failed"
                    } else {
                        "stopped"
                    }
                    .into();
                    if partial {
                        let progress = summary["result"]
                            .as_str()
                            .filter(|p| !p.trim().is_empty())
                            .unwrap_or("已取得部分进展，但没有完整核验结果");
                        task.result = Some(format!("部分进展（未完整核实）：{progress}"));
                    }
                    let reason = self
                        .ctl
                        .stop_reason
                        .get()
                        .copied()
                        .or_else(|| summary["result"].as_str().filter(|s| !s.is_empty()))
                        .unwrap_or("执行中断，未收到完成回执");
                    raw_error = Some(reason.into());
                    task.error = Some(plain_failure(reason));
                } else if status == "failed" {
                    raw_error = summary["result"].as_str().map(str::to_owned);
                    task.error = raw_error.as_deref().map(plain_failure);
                    // These are separately observed rows, never the rejected model claim.
                    if self.submitted_clicks == 0
                        && self.ctl.stop_reason.get().is_none()
                        && let Some(rows) = summary["progress"]
                            .as_str()
                            .filter(|v| v.starts_with("逐屏记录 "))
                    {
                        task.result = Some(format!("部分进展（未完整核实）：{rows}"));
                    }
                }
            }
            Err(error) => {
                task.status = "failed".into();
                raw_error = Some(format!("{error:#}"));
                task.error = raw_error.as_deref().map(plain_failure);
            }
        }
        let refusal = decision::refusal(&self.store.conn(), &task.id)?;
        if refusal.as_ref().is_some_and(|(choice, _)| choice == "end") {
            task.status = "stopped".into();
            task.answer = Some("end".into());
            let progress = pending
                .as_ref()
                .filter(|q| q["assistance"] == "clarify")
                .and_then(|q| q["why"].as_str())
                .filter(|v| !v.is_empty());
            task.result = Some(match progress {
                Some(note) => format!("已结束本次。此前进展（未完整核实）：{note}"),
                None => "按你的决定结束本次，未完成的部分不再重试。".into(),
            });
            task.error = None;
        } else if let Some((_, progress)) = refusal
            && task.status != "done"
        {
            task.status = "stopped".into();
            task.answer = Some("skip".into());
            let progress = task.result.take().unwrap_or(progress);
            task.result = Some(format!("已跳过这一步。此前进展（未完整核实）：{progress}"));
            task.error = None;
        }
        if task.status == "stopped" && task.answer.is_some() {
            raw_error = None;
        }
        if self.submitted_clicks > 0 && task.status != "done" {
            let detail = task.error.as_deref().unwrap_or("任务已停止");
            task.error = Some(format!(
                "已点击提交 {} 次，尚未核实完整结果。恢复时将先核对实际结果。{detail}",
                self.submitted_clicks
            ));
        }
        // Keep a read-only notification watch after a completed social write.
        // A later reply belongs to the user's conversation and must surface
        // there as a reminder instead of disappearing in the notification bar.
        if task.status == "done" && task.is_write_task() && self.package.contains('.') {
            if let Err(error) = crate::device_events::watch_business(
                self.store,
                &task.phone_id,
                &self.package,
                true,
            ) {
                log::warn!("开启后续消息提醒失败：{error:#}");
            }
        }
        let run_status = match task.status.as_str() {
            "stopped" => "cancelled",
            "asking" | "need_you" | "paused" => "waiting",
            other => other,
        };
        self.log.end(run_status, raw_error.as_deref())?;
        save(self.store, task)?;
        // Keep a linked work-plan step aligned with a checkpoint as well as with a terminal result.
        // Without this, the errand card showed progress while the plan still looked blank.
        crate::plan::sync_errand(self.store, &task.id)?;
        if self.timing.is_object() {
            self.timing["finishedMs"] = json!(task.ended_at);
            if let Err(error) =
                crate::chat::action_set(self.store, &task.message_id, "timing", self.timing)
            {
                log::warn!("保存任务分段计时失败：{error}");
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[tokio::test]
    async fn failed_comment_review_retains_only_observed_rows() -> Result<()> {
        let s = Store::memory()?;
        s.ensure_dev_phone("fake")?;
        let thread = crate::chat::new_thread(&s, "评论", &[])?;
        let rows = format!("逐屏记录 {}最后一条", "原文".repeat(2500));
        for outcome in ["fail", "partial"] {
            let id = create(&s, &thread, outcome, "fake", "抓取全部评论内容", None)?;
            let result = if outcome == "fail" {
                "核验未通过"
            } else {
                &rows
            };
            TaskSession::begin(&s, &id, "app", 0., 480)?.finish(Ok(json!({
                "outcome":outcome, "result":result, "progress":rows, "acceptedClaims":["错误结论"]
            })))?;
            let task = get(&s, &id)?;
            if outcome == "fail" {
                assert_eq!(task.status, "failed");
            } else {
                assert_eq!(task.status, "asking");
                assert_eq!(
                    task.question.as_ref().unwrap()["assistance"],
                    "execution_depth"
                );
            }
            let data = task.result.unwrap();
            assert!(data.ends_with("最后一条") && !data.contains("错误结论"));
        }
        Ok(())
    }

    #[tokio::test]
    async fn stopping_one_task_does_not_stop_its_replacement() -> Result<()> {
        let s = Store::memory()?;
        s.ensure_dev_phone("fake")?;
        let thread = crate::chat::new_thread(&s, "视频", &[])?;
        let old = create(&s, &thread, "m1", "fake", "旧任务", None)?;
        let session = TaskSession::begin(&s, &old, "app", 0., 480)?;
        let new = create(&s, &thread, "m2", "fake", "抓取全部评论内容", None)?;
        assert!(stop_with_reason(&s, &old, "对话请求停止")?);
        session.finish(Ok(json!({"outcome":"aborted"})))?;
        assert_eq!(get(&s, &old)?.error.as_deref(), Some("对话请求停止"));
        assert_eq!(get(&s, &new)?.status, "running");
        TaskSession::begin(&s,&new,"app",0.,480)?.finish(Ok(json!({"outcome":"aborted","result":"budget_exceeded","phoneStepLimit":30,"progress":"已读 2 条，待核实第 3 条"})))?;
        let task = get(&s, &new)?;
        assert_eq!(task.status, "asking");
        assert!(task.error.is_none());
        assert!(task.result.unwrap().contains("待核实第 3 条"));
        assert_eq!(task.question.unwrap()["assistance"], "execution_depth");
        Ok(())
    }

    #[tokio::test]
    async fn stop_and_persist_wins_over_a_late_alma_completion() -> Result<()> {
        let s = Store::memory()?;
        s.ensure_dev_phone("fake")?;
        let thread = crate::chat::new_thread(&s, "停止竞态", &[])?;
        let id = create(&s, &thread, "m1", "fake", "读取当前页面", None)?;
        assert!(!stop_and_persist(&s, &id, "用户已停止")?);
        let stopped = get(&s, &id)?;
        assert_eq!(stopped.status, "stopped");
        assert_eq!(stopped.error.as_deref(), Some("用户已停止"));
        assert!(stopped.ended_at.is_some());
        Ok(())
    }

    #[tokio::test]
    async fn publish_receipt_finishes_without_a_depth_question() -> Result<()> {
        let s = Store::memory()?;
        s.ensure_dev_phone("fake")?;
        let thread = crate::chat::new_thread(&s, "发布", &[])?;
        let id = create(
            &s,
            &thread,
            "m1",
            "fake",
            "发布一条视频，核对主页可见",
            None,
        )?;
        TaskSession::begin(&s, &id, "com.example.social", 0., 480)?.finish(Ok(json!({
            "outcome":"aborted",
            "result":"已发布视频，主页可见，但没有读到分享链接",
            "phoneStepLimit":30
        })))?;
        let task = get(&s, &id)?;
        assert_eq!(task.status, "done");
        assert!(task.question.is_none());
        assert!(task.ended_at.is_some());
        assert!(task.result.unwrap().contains("已发布视频"));
        Ok(())
    }

    #[tokio::test]
    async fn uncertain_publish_receipt_stops_without_a_depth_question() -> Result<()> {
        let s = Store::memory()?;
        s.ensure_dev_phone("fake")?;
        let thread = crate::chat::new_thread(&s, "发布", &[])?;
        let id = create(&s, &thread, "m1", "fake", "发布一条视频", None)?;
        TaskSession::begin(&s, &id, "com.example.social", 0., 480)?.finish(Ok(json!({
            "outcome":"aborted",
            "result":"发布结果未知",
            "phoneStepLimit":30
        })))?;
        let task = get(&s, &id)?;
        assert_eq!(task.status, "stopped");
        assert!(task.question.is_none());
        assert!(task.error.unwrap().contains("结果未知"));
        Ok(())
    }

    #[tokio::test]
    async fn takeover_keeps_the_same_task_and_stop_wins() -> Result<()> {
        let s = Store::memory()?;
        s.ensure_dev_phone("fake")?;
        let thread = crate::chat::new_thread(&s, "续办", &[])?;
        let id = create(&s, &thread, "m1", "fake", "读主页", None)?;
        let mut session = TaskSession::begin(&s, &id, "example.app", 0., 480)?;
        let held = crate::gateway::Takeover::default();
        held.release();
        assert!(get(&s, &id)?.steps.is_empty());
        session.event(&json!({"type":"ActionRequested","payload":{"primitive":"act.tap","target":{"text":"主页"}}}))?;
        session.event(&json!({"type":"ActionExecuted","payload":{"ok":true}}))?;
        session.event(&json!({"type":"ActionRequested","payload":{"primitive":"act.wait"}}))?;
        session.event(&json!({"type":"ActionExecuted","payload":{"ok":true}}))?;
        held.take();
        held.wait_for(true).await;
        assert!(session.pause_for_takeover()?);
        assert!(!session.pause_for_takeover()?);
        assert_eq!(get(&s, &id)?.status, "paused");
        held.release();
        held.wait_for(false).await;
        let (count, checkpoint) = session.resume_after_takeover()?;
        assert_eq!(count, 2);
        assert!(checkpoint["steps"][0].as_str().unwrap().contains("主页"));
        let task = get(&s, &id)?;
        assert_eq!(task.run_id.as_deref(), Some(session.run_id()));
        assert_eq!(task.status, "running");
        assert!(session.pause_for_takeover()?);
        assert!(stop(&s, &id)?);
        assert!(session.resume_after_takeover().is_err());
        session.finish(Ok(json!({"outcome":"aborted"})))?;
        assert_eq!(get(&s, &id)?.status, "stopped");
        assert!(crate::chat::messages(&s, &thread)?.is_empty());
        Ok(())
    }

    #[test]
    fn chat_session_persists_verified_result_and_cancellation() {
        let s = Store::memory().unwrap();
        s.ensure_dev_phone("fake").unwrap();
        let thread = crate::chat::new_thread(&s, "手机", &[]).unwrap();
        for (outcome, claims, expected) in [
            ("success", json!(["主页账号匹配"]), "completed"),
            ("success", json!([]), "failed"),
            ("aborted", json!([]), "cancelled"),
        ] {
            let id =
                create_from_chat(&s, &thread, None, "fake", "读取主页", None, "", false).unwrap();
            let session = TaskSession::begin(&s, &id, "app", 0., 480).unwrap();
            session
                .finish(Ok(json!({"outcome":outcome,"acceptedClaims":claims})))
                .unwrap();
            let task = get(&s, &id).unwrap();
            assert!(task.is_over());
            let status: String = s
                .conn()
                .query_row(
                    "SELECT status FROM task_intent WHERE id=?1",
                    [task.intent_id.unwrap()],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(status, expected);
        }
    }

    #[test]
    fn account_topic_phone_task_checks_the_target_before_registration() -> Result<()> {
        let store = Store::memory()?;
        let owner = store.add_platform_account("P1", "cn", "绵绵", "xhs")?;
        let other = store.add_platform_account("P2", "cn", "另一个", "douyin")?;
        let thread = crate::chat::select_topic(&store, "", "浏览", Some(&owner), None)?;
        let register = |account, phone, app| {
            create_from_chat(
                &store,
                &thread,
                account,
                phone,
                "浏览 10 分钟",
                Some(app),
                "",
                false,
            )
        };
        let xhs = "com.xingin.xhs";
        let douyin = "com.ss.android.ugc.aweme";
        assert!(
            register(None, "P1", douyin).is_err(),
            "小红书话题登记了抖音任务"
        );
        assert!(register(None, "P2", xhs).is_err());
        assert!(register(Some(other.as_str()), "P1", xhs).is_err());
        assert!(in_thread(&store, &thread)?.is_empty());
        let id = register(None, "P1", xhs)?;
        assert_eq!(
            get(&store, &id)?.account_id.as_deref(),
            Some(owner.as_str())
        );
        Ok(())
    }

    #[test]
    fn explicit_phone_and_multi_account_selection_do_not_accept_an_unrelated_task() -> Result<()> {
        let store = Store::memory()?;
        let a = store.add_platform_account("P1", "cn", "甲", "xhs")?;
        let b = store.add_platform_account("P2", "cn", "乙", "xhs")?;
        let tid = crate::chat::new_thread(&store, "概览", &[])?;
        let check = |account, phone| {
            chat_target(&store.conn(), &tid, account, phone, Some("com.xingin.xhs"))
        };
        crate::chat::add_message(
            &store,
            &tid,
            "user",
            "点名",
            &json!({
                "resourceRefs":[{"kind":"phone","id":"P2"}]
            }),
        )?;
        assert!(check(None, "P1").is_err());
        assert_eq!(check(None, "P2")?, None);
        crate::chat::add_message(
            &store,
            &tid,
            "user",
            "分别浏览",
            &json!({
                "resourceRefs":[{"kind":"account","id":a},{"kind":"account","id":b}]
            }),
        )?;
        assert!(check(None, "P1").is_err());
        assert!(check(Some(&b), "P1").is_err());
        assert_eq!(check(Some(&a), "P1")?.as_deref(), Some(a.as_str()));
        Ok(())
    }

    #[test]
    fn restart_only_dispatches_unstarted_work() -> Result<()> {
        let store = Store::memory()?;
        store.ensure_dev_phone("fake")?;
        let thread = crate::chat::new_thread(&store, "恢复", &[])?;
        let request = |goal| create_from_chat(&store, &thread, None, "fake", goal, None, "", false);
        let queued = request("读数据")?;
        let running = request("打开应用")?;
        crate::plan::set(&store, &thread, &["打开应用".to_owned()])?;
        crate::plan::attach_errand(&store, &thread, 1, &running)?;
        drop(TaskSession::begin(&store, &running, "app", 0., 480)?);
        let computer = crate::computer_task::create(
            &store,
            &thread,
            "整理文件",
            "/tmp",
            "workspace-write",
            false,
            None,
        )?;
        assert_eq!(recover_for_dispatch(&store)?, 1);
        assert_eq!(recover_for_dispatch(&store)?, 0);
        assert_eq!(get(&store, &running)?.status, "stopped");
        assert_eq!(crate::plan::get(&store, &thread)?[0].status, "todo");
        let pending = pending_intents(&store)?;
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].id, queued);
        assert_eq!(crate::computer_task::recover(&store)?, 1);
        assert_eq!(crate::computer_task::recover(&store)?, 0);
        assert_eq!(
            crate::computer_task::get(&store, &computer)?.status,
            "stopped"
        );
        assert_eq!(crate::task_intent::queued(&store)?.len(), 1);
        Ok(())
    }

    #[test]
    fn restart_requeues_running_sma_after_clearing_old_run() -> Result<()> {
        let store = Store::memory()?;
        store.ensure_dev_phone("fake")?;
        let thread = crate::chat::new_thread(&store, "SMA 恢复", &[])?;
        let id = create_from_chat(
            &store,
            &thread,
            None,
            "fake",
            "小红书养号",
            Some("com.xingin.xhs"),
            "",
            false,
        )?;
        store.conn().execute(
            "UPDATE errand SET mode='sma',status='running',run_id='old-run',ended_at=123,error='old' WHERE id=?",
            [&id],
        )?;
        assert_eq!(recover_for_dispatch(&store)?, 0);
        let recovered = prepare_sma_recovery(&store)?;
        assert_eq!(recovered, vec![id.clone()]);
        let task = get(&store, &id)?;
        assert_eq!(task.status, "running");
        assert!(task.run_id.is_none());
        assert!(task.ended_at.is_none() && task.error.is_none());
        assert!(prepare_sma_recovery(&store)?.is_empty());
        Ok(())
    }

    #[test]
    fn delegated_script_waits_for_attachment_without_asking_again() -> Result<()> {
        let s = Store::memory()?;
        s.ensure_dev_phone("fake")?;
        let thread = crate::chat::new_thread(&s, "t", &[])?;
        let id = propose_sma(&s, &thread, "fake", "app", "goal", &json!({}))?;
        assert!(asking_in(&s, &thread)?.is_none());
        assert!(claim_sma(&s, &id).is_err());
        attach_message(&s, &id, "card")?;
        claim_sma(&s, &id)?;
        assert!(claim_sma(&s, &id).is_err());
        Ok(())
    }

    #[test]
    fn sma_claim_is_single_use_and_not_replayed() {
        let s = Store::memory().unwrap();
        s.ensure_dev_phone("fake").unwrap();
        let thread = crate::chat::new_thread(&s, "t", &[]).unwrap();
        let id = propose_sma(
            &s,
            &thread,
            "fake",
            "app",
            "goal",
            &json!({"secret":"test"}),
        )
        .unwrap();
        assert!(claim_sma(&s, &id).is_err());
        assert!(TaskSession::begin(&s, &id, "app", 0., 480).is_err());
        attach_message(&s, &id, "card").unwrap();
        claim_sma(&s, &id).unwrap();
        assert!(claim_sma(&s, &id).is_err());
        let mut session = TaskSession::begin(&s, &id, "app", 0., 480).unwrap();
        session.sma_step("SMA 执行").unwrap();
        session
            .finish(Ok(
                json!({"outcome":"success","acceptedClaims":["完成 3 轮"]}),
            ))
            .unwrap();
        let task = get(&s, &id).unwrap();
        assert_eq!(task.result.as_deref(), Some("完成 3 轮"));
        assert!(serde_json::to_value(task).unwrap().get("brief").is_none());
        assert!(TaskSession::begin(&s, &id, "app", 0., 480).is_err());
        let pending = propose_sma(&s, &thread, "fake", "app", "goal", &json!({})).unwrap();
        attach_message(&s, &pending, "card2").unwrap();
        recover(&s).unwrap();
        assert!(claim_sma(&s, &pending).is_err());
    }

    #[test]
    fn authorized_click_needs_no_card_and_is_not_retried_after_failed_verification() -> Result<()> {
        let store = Store::memory()?;
        store.ensure_dev_phone("fake")?;
        let thread = crate::chat::new_thread(&store, "回复", &[])?;
        let id = create_from_chat(&store, &thread, None, "fake", "回复", None, "", false)?;
        let mut session = TaskSession::begin(&store, &id, "example.app", 0., 480)?;
        session.event(&json!({"type":"ActionRequested","payload":{"primitive":"act.tap","target":{"text":"发送"}}}))?;
        session.event(&json!({"type":"GuardDecided","payload":{"reason":"task_commit"}}))?;
        session.event(&json!({"type":"ActionExecuted","payload":{"ok":true}}))?;
        let task = get(&store, &id)?;
        assert_eq!(task.status, "running");
        assert!(task.question.is_none());
        assert!(session.pause_for_takeover()?);
        let (_, checkpoint) = session.resume_after_takeover()?;
        assert_eq!(checkpoint["verifyOnly"], true);
        session.finish(Ok(json!({"outcome":"fail","result":"核验失败"})))?;
        assert!(
            get(&store, &id)?
                .error
                .unwrap()
                .starts_with("已点击提交 1 次")
        );
        Ok(())
    }

    #[test]
    fn rejected_claim_is_not_delivered_as_a_result() {
        let s = Store::memory().unwrap();
        s.ensure_dev_phone("fake").unwrap();
        let thread = crate::chat::new_thread(&s, "t", &[]).unwrap();
        let id = create(&s, &thread, "m1", "fake", "测试", None).unwrap();
        let session = TaskSession::begin(&s, &id, "example.app", 7., 480).unwrap();
        session
            .finish(Ok(
                json!({"outcome":"fail", "result":"证据不足", "acceptedClaims":["已完成"]}),
            ))
            .unwrap();
        let task = get(&s, &id).unwrap();
        assert_eq!(task.status, "failed");
        assert_eq!(task.error.as_deref(), Some("证据不足"));
        assert_eq!(task.result, None);
    }

    #[tokio::test]
    async fn uncertain_action_is_visible_in_history() -> Result<()> {
        let store = Store::memory()?;
        store.ensure_dev_phone("fake")?;
        let thread = crate::chat::new_thread(&store, "t", &[])?;
        let id = create(&store, &thread, "m1", "fake", "核对", None)?;
        let mut session = TaskSession::begin(&store, &id, "example.app", 7., 480)?;
        session.event(&json!({"type":"ActionRequested","payload":{"primitive":"act.tap","target":{"text":"提交"}}}))?;
        session.event(&json!({"type":"ActionExecuted","payload":{"ok":false,"outcome_unknown":true,"error_code":"device_offline"}}))?;
        let task = get(&store, &id)?;
        assert!(task.steps[0].contains("结果待核对"));
        assert_eq!(task.history[0]["action"]["error_code"], "device_offline");
        let run_id = task.run_id.unwrap();
        let result: String = store.conn().query_row(
            "SELECT result FROM run_step WHERE run_id=?1 AND seq=1",
            [&run_id],
            |row| row.get(0),
        )?;
        assert_eq!(result, "retry", "结果未知是待复核步骤，不应伪装成确定失败");
        Ok(())
    }

    #[tokio::test]
    async fn events_drive_card_answer_stop_and_ledger() {
        let s = Store::memory().unwrap();
        s.ensure_dev_phone("fake").unwrap();
        let thread = crate::chat::new_thread(&s, "t", &[]).unwrap();
        let id = create(&s, &thread, "m1", "fake", "测试", None).unwrap();
        let mut session = TaskSession::begin(&s, &id, "example.app", 7., 480).unwrap();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let wait = tokio::spawn(session.control(tx));
        session.event(&json!({"type":"ModelCalled","payload":{"model":"local","cost":0.5,"tokens":{"input":100,"output":50}}})).unwrap();
        session.event(&json!({"type":"ActionRequested","payload":{"primitive":"act.input","args":{"text":"不要记录"}}})).unwrap();
        session
            .event(&json!({"type":"ActionExecuted","payload":{"ok":true}}))
            .unwrap();
        session.event(&json!({"type":"AssistanceRequested","payload":{"kind":"security","what":"请登录","runId":"r"}})).unwrap();
        let task = get(&s, &id).unwrap();
        assert_eq!(task.status, "need_you");
        assert_eq!(task.steps, ["输入 4 个字"]);
        assert_eq!(task.cost_cny, 3.5);
        assert!(answer(&id, "好了"));
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(2), rx.recv())
                .await
                .unwrap()
                .unwrap(),
            "好了"
        );
        session
            .event(&json!({"type":"AssistanceResolved","payload":{}}))
            .unwrap();
        assert_eq!(get(&s, &id).unwrap().status, "running");
        assert!(stop(&s, &id).unwrap());
        tokio::time::timeout(Duration::from_secs(2), wait)
            .await
            .unwrap()
            .unwrap();
        session.finish(Ok(json!({"outcome":"aborted"}))).unwrap();
        assert!(!is_active(&id));
        assert_eq!(get(&s, &id).unwrap().status, "stopped");
        assert_eq!(
            s.conn()
                .query_row("SELECT sum(cost_cny) FROM ledger", [], |r| r
                    .get::<_, f64>(0))
                .unwrap(),
            3.5
        );
    }

    #[tokio::test]
    async fn blocked_task_opens_a_left_side_ask() {
        // 手机上有个挡住的弹窗：任务进入 need_you，同时左侧「需要你」要有一条能接管的记录。
        let s = Store::memory().unwrap();
        s.ensure_dev_phone("fake").unwrap();
        let thread = crate::chat::new_thread(&s, "t", &[]).unwrap();
        let id = create(&s, &thread, "m1", "fake", "测试", None).unwrap();
        let mut session = TaskSession::begin(&s, &id, "example.app", 7., 480).unwrap();
        session
            .event(&json!({"type":"AssistanceRequested","payload":{
            "kind":"security", "what":"请关掉这个弹窗", "why":"它挡住了下一步",
            "completionCondition":"弹窗消失", "runId":"r"}}))
            .unwrap();

        let task = get(&s, &id).unwrap();
        assert_eq!(task.status, "need_you");
        assert_eq!(
            task.question.as_ref().unwrap()["completionCondition"],
            "弹窗消失"
        );
        let (kind, phone, title, body, status, payload): (String, Option<String>, String, String, String, String) = s
            .conn()
            .query_row(
                "SELECT kind, phone_id, title, body, status, payload FROM ask ORDER BY created_at DESC LIMIT 1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
            )
            .expect("挡住时左侧要有一条需要你");
        assert_eq!(status, "open");
        assert_eq!(phone.as_deref(), Some("fake"), "要说清是哪部手机");
        assert_ne!(kind, "suggest", "suggest 在 Today 里会渲染成确认按钮");
        assert_eq!(title, "请关掉这个弹窗");
        assert_eq!(body, "它挡住了下一步");
        let p: Value = serde_json::from_str(&payload).unwrap();
        assert_eq!(p["errandId"], id.as_str(), "要能找回是哪件事");
        assert_eq!(p["phoneBlocked"], true);
        // Today 渲染的就是 view::asks 的结果：这里能读到，左侧就有这张卡。
        let asks = crate::view::asks(&s).unwrap();
        assert!(
            asks.iter()
                .any(|a| a.phone_id.as_deref() == Some("fake") && a.title == "请关掉这个弹窗"),
            "Today 的「需要你」读的就是这张表"
        );
    }

    #[tokio::test]
    async fn continuing_closes_the_ask() {
        // 用户处理完点「好了，继续」：引擎回报 AssistanceResolved，那条提醒要消失。
        let s = Store::memory().unwrap();
        s.ensure_dev_phone("fake").unwrap();
        let thread = crate::chat::new_thread(&s, "t", &[]).unwrap();
        let id = create(&s, &thread, "m1", "fake", "测试", None).unwrap();
        let mut session = TaskSession::begin(&s, &id, "example.app", 7., 480).unwrap();
        session
            .event(&json!({"type":"AssistanceRequested","payload":{"kind":"security","what":"请关掉这个弹窗","why":"挡住了","runId":"r"}}))
            .unwrap();
        assert!(answer(&id, "好了"));
        session
            .event(&json!({"type":"AssistanceResolved","payload":{}}))
            .unwrap();

        let status: String = s
            .conn()
            .query_row(
                "SELECT status FROM ask ORDER BY created_at DESC LIMIT 1",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(status, "done", "继续之后左侧不该还挂着这张卡");
        assert_eq!(crate::view::asks(&s).unwrap().len(), 0);
    }

    #[test]
    fn a_failed_task_shows_the_plain_reason_and_logs_the_raw_one() {
        let s = Store::memory().unwrap();
        s.ensure_dev_phone("fake").unwrap();
        let thread = crate::chat::new_thread(&s, "t", &[]).unwrap();
        let id = create(&s, &thread, "m1", "fake", "测试", None).unwrap();
        let session = TaskSession::begin(&s, &id, "example.app", 7., 480).unwrap();
        session
            .finish(Ok(json!({"outcome":"fail", "result":"宿主拒绝影子请求"})))
            .unwrap();
        let task = get(&s, &id).unwrap();
        assert_eq!(task.error.as_deref(), Some("Loop 没能把这一步发到手机上"));
        let raw: String = s
            .conn()
            .query_row(
                "SELECT error FROM run WHERE id=?1",
                [&task.run_id.clone().unwrap()],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(raw, "宿主拒绝影子请求", "原始原因留给排障，别丢");
    }
}
