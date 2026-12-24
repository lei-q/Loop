//! 手机任务的宿主会话。仅接收执行事件、管理交互和记账，不决定下一步动作。
use super::*;
use tokio::sync::mpsc;

pub struct TaskSession<'a> {
    _active: Active,
    ctl: Arc<Ctl>,
    store: &'a Store,
    task: PhoneTask,
    log: RunLog<'a>,
    pending: Option<Value>,
    confirmed_clicks: usize,
    submitting: bool,
    rate: f64,
    tz: i64,
    package: String,
}

impl<'a> TaskSession<'a> {
    pub fn begin(store: &'a Store, id: &str, package: &str, rate: f64, tz: i64) -> Result<Self> {
        let (_active, ctl) = Active::new(id)?;
        let mut task = get(store, id)?;
        anyhow::ensure!(task.mode != "browser", "浏览器任务不能交给手机执行");
        if task.mode == "sma" {
            anyhow::ensure!(
                task.status == "running" && task.run_id.is_none(),
                "SMA 未确认、已取消或已经执行"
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
        task.steps.clear();
        task.history.clear();
        task.status = "running".into();
        task.error = None;
        task.result = None;
        task.question = None;
        task.answer = None;
        task.ended_at = None;
        task.cost_cny = 0.0;
        close_asks(store, &task)?;
        save(store, &task)?;
        Ok(Self {
            _active,
            ctl,
            store,
            task,
            log,
            pending: None,
            confirmed_clicks: 0,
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
                crate::billing::check(self.store, None, self.tz)?;
                return Ok(false);
            }
            Some("ActionRequested") => {
                // 用户确认后引擎重放同一个动作：卡片上的问句收起，任务回到进行中。
                let resumed = task
                    .question
                    .as_ref()
                    .is_some_and(|q| q["kind"] == "commit");
                self.submitting = resumed;
                if resumed {
                    task.question = None;
                    task.status = "running".into();
                }
                self.pending = Some(p.clone());
                if !resumed {
                    return Ok(false);
                }
            }
            Some("GuardDecided") if p["reason"] == "confirmed_pending_action" => {
                // 任务已授权时没有 asking 卡片，仍需追踪提交后核验失败的情况。
                self.submitting = true;
                return Ok(false);
            }
            Some("ActionExecuted") => {
                let Some(action) = self.pending.take() else {
                    return Ok(false);
                };
                let Some(label) = crate::engine_host::action_summary(&action) else {
                    return Ok(false);
                };
                let ok = p["ok"] == true;
                let submitted = self.submitting && ok;
                if submitted {
                    self.confirmed_clicks += 1;
                }
                self.submitting = false;
                let step = if submitted {
                    format!("已点击提交 {} 次，正在核验", self.confirmed_clicks)
                } else if ok {
                    label
                } else {
                    format!("未完成：{label}")
                };
                let kind = action["primitive"]
                    .as_str()
                    .unwrap_or_default()
                    .trim_start_matches("act.");
                let item = json!({"kind":kind, "summary":step, "target":action["target"], "direction":action["args"]["direction"]});
                self.log.step(&StepRecord {
                    step_path: format!("engine.{}", task.steps.len()),
                    intent: step.clone(),
                    method: Method::Ai,
                    action: item.clone(),
                    result: if ok { StepResult::Ok } else { StepResult::Fail },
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
            Some("AwaitingConfirmation") if p["pendingActionId"].is_string() => {
                // 引擎自己认出的提交用最后那个动作描述；宿主底线认出的（坐标、无标签）带回按钮词。
                let label = p["word"]
                    .as_str()
                    .filter(|w| !w.is_empty())
                    .map(str::to_owned)
                    .or_else(|| {
                        self.pending
                            .as_ref()
                            .and_then(crate::engine_host::action_summary)
                    })
                    .unwrap_or_else(|| "这一步".into());
                let text = match p["content"].as_str().filter(|s| !s.trim().is_empty()) {
                    Some(content) => {
                        format!("准备提交以下内容：\n{content}\n确认点「{label}」吗？")
                    }
                    None => format!("确认点「{label}」吗？"),
                };
                *self.ctl.pending_commit.lock().unwrap() = p["pendingActionId"].as_str().map(str::to_owned);
                task.status = "asking".into();
                task.question = Some(json!({
                    "kind": "commit",
                    "text": text,
                    "options": ["点", "不点"],
                    "pendingActionId": p["pendingActionId"],
                }));
            }
            Some("AssistanceRequested") if p["runId"].is_string() => {
                self.ctl.answer.lock().unwrap().take();
                let clarify = p["kind"] == "clarify";
                task.status = if clarify { "asking" } else { "need_you" }.into();
                task.question = Some(json!({
                    "kind": if clarify { "ask" } else { "need_you" },
                    "text":p["what"].as_str().unwrap_or("请协助处理手机画面"), "options":[],
                    "why": p["why"], "completionCondition": p["completionCondition"]
                }));
                // 挡住时左侧要有一条能接管的记录，否则用户只在对话页里看到一条停在那儿的事。
                if !clarify {
                    open_ask(
                        self.store,
                        task,
                        p["what"].as_str().unwrap_or("手机上有什么挡住了"),
                        p["why"].as_str().unwrap_or(""),
                    )?;
                }
            }
            Some("AssistanceResolved") => {
                task.status = "running".into();
                task.question = None;
                close_ask(self.store, &task.id)?;
            }
            _ => return Ok(false),
        }
        save(self.store, task)?;
        Ok(true)
    }

    pub fn finish(mut self, result: Result<Value>) -> Result<()> {
        let task = &mut self.task;
        close_ask(self.store, &task.id)?;
        task.question = None;
        task.ended_at = Some(now_ms());
        // 运行日志留原始原因（排障用），卡片和对话只放用户能懂的那一句。
        let mut raw_error: Option<String> = None;
        match result {
            Ok(summary) => {
                let status = crate::engine_host::engine_status(summary["outcome"].as_str());
                task.status = status.into();
                let claims = crate::engine_host::claims(&summary);
                // 子目标声明先于最终核验到达，核验未通过时不能把声明当成任务结果。
                task.result = (status == "done" && !claims.is_empty()).then_some(claims.clone());
                if task.intent_id.is_some() && status == "done" && claims.trim().is_empty() {
                    task.status = "failed".into();
                    task.result = None;
                    let reason = if summary["result"] == "submitted" {
                        "已点击提交，尚未核实实际结果和剩余步骤。请先核对手机，避免重复发送。"
                    } else {
                        "引擎没有提供可核验的完成证据"
                    };
                    task.error = Some(reason.into());
                    raw_error = task.error.clone();
                }
                if status == "failed" {
                    raw_error = summary["result"].as_str().map(str::to_owned);
                    task.error = raw_error.as_deref().map(plain_failure);
                }
            }
            Err(error) => {
                task.status = "failed".into();
                raw_error = Some(format!("{error:#}"));
                task.error = raw_error.as_deref().map(plain_failure);

            }
        }
        if self.confirmed_clicks > 0 && task.status != "done" {
            let detail = task.error.as_deref().unwrap_or("任务已停止");
            task.error = Some(format!("已点击提交 {} 次，尚未核实完整结果。请先核对手机，避免重复发送。{detail}", self.confirmed_clicks));
        }
        let run_status = if task.status == "stopped" {
            "cancelled"
        } else {
            &task.status
        };
        self.log.end(run_status, raw_error.as_deref())?;
        save(self.store, task)
    }
}

/// 任务被挡住时，在左侧「需要你」留一条记录。`ask.kind` 有 CHECK 约束，只能复用现有值；
/// `verify` 在 Today 里本来就有接管按钮。
fn open_ask(store: &Store, task: &PhoneTask, what: &str, why: &str) -> Result<()> {
    // 同一个任务同时最多一条 open 的提醒：再次被挡住时沿用已有的那条。
    let open: i64 = store.conn().query_row(
        "SELECT count(*) FROM ask WHERE status='open' AND json_extract(payload,'$.errandId')=?1",
        rusqlite::params![task.id],
        |r| r.get(0),
    )?;
    if open > 0 {
        return Ok(());
    }
    store.conn().execute(
        "INSERT INTO ask(id, kind, phone_id, title, body, payload) VALUES (?1, 'verify', ?2, ?3, ?4, ?5)",
        rusqlite::params![
            crate::runlog::new_id("ask"),
            task.phone_id,
            what,
            why,
            json!({ "phoneBlocked": true, "errandId": task.id }).to_string()
        ],
    )?;
    Ok(())
}

/// 任务继续、停止或结束时，把它留下的那条关掉。
fn close_ask(store: &Store, task_id: &str) -> Result<()> {
    store.conn().execute(
        "UPDATE ask SET status='done', resolved_at=?1 WHERE status='open' AND json_extract(payload,'$.errandId')=?2",
        rusqlite::params![now_ms(), task_id],
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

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
            let id = create_from_chat(&s, &thread, None, "fake", "读取主页", None, &[], "", false).unwrap();
            let session = TaskSession::begin(&s, &id, "app", 0., 480).unwrap();
            session.finish(Ok(json!({"outcome":outcome,"acceptedClaims":claims}))).unwrap();
            let task = get(&s, &id).unwrap();
            assert!(task.is_over());
            let status: String = s.conn().query_row("SELECT status FROM task_intent WHERE id=?1", [task.intent_id.unwrap()], |r| r.get(0)).unwrap();
            assert_eq!(status, expected);
        }
    }

    #[test]
    fn restart_only_dispatches_unstarted_work() -> Result<()> {
        let store = Store::memory()?;
        store.ensure_dev_phone("fake")?;
        let thread = crate::chat::new_thread(&store, "恢复", &[])?;
        let request = |goal| create_from_chat(&store,&thread,None,"fake",goal,None,&[],"",false);
        let queued = request("读数据")?;
        let running = request("打开应用")?;
        crate::plan::set(&store,&thread,&["打开应用".to_owned()])?;
        crate::plan::attach_errand(&store,&thread,1,&running)?;
        drop(TaskSession::begin(&store,&running,"app",0.,480)?);
        let computer = crate::computer_task::create(&store,&thread,"整理文件","/tmp","workspace-write",false,None)?;
        assert_eq!(recover_for_dispatch(&store)?,1);
        assert_eq!(recover_for_dispatch(&store)?,0);
        assert_eq!(get(&store,&running)?.status,"stopped");
        assert_eq!(crate::plan::get(&store,&thread)?[0].status,"todo");
        let pending = pending_intents(&store)?;
        assert_eq!(pending.len(),1);
        assert_eq!(pending[0].id,queued);
        assert_eq!(crate::computer_task::recover(&store)?,1);
        assert_eq!(crate::computer_task::recover(&store)?,0);
        assert_eq!(crate::computer_task::get(&store,&computer)?.status,"stopped");
        assert_eq!(crate::task_intent::queued(&store)?.len(),1);
        Ok(())
    }

    #[test]
    fn delegated_script_waits_for_attachment_without_asking_again() -> Result<()> {
        let s = Store::memory()?;
        s.ensure_dev_phone("fake")?;
        let thread = crate::chat::new_thread(&s, "t", &[])?;
        let id = propose_sma(&s, &thread, "fake", "app", "goal", "details", &json!({"automatic":true}))?;
        assert!(asking_in(&s, &thread)?.is_none());
        assert!(confirm_sma(&s, &id).is_err());
        attach_message(&s, &id, "card")?;
        confirm_sma(&s, &id)?;
        assert!(confirm_sma(&s, &id).is_err());
        Ok(())
    }

    #[test]
    fn sma_confirmation_is_single_use_and_not_replayed() {
        let s = Store::memory().unwrap();
        s.ensure_dev_phone("fake").unwrap();
        let thread = crate::chat::new_thread(&s, "t", &[]).unwrap();
        let id = propose_sma(
            &s,
            &thread,
            "fake",
            "app",
            "goal",
            "details",
            &json!({"secret":"test"}),
        )
        .unwrap();
        assert!(confirm_sma(&s, &id).is_err());
        assert!(TaskSession::begin(&s, &id, "app", 0., 480).is_err());
        attach_message(&s, &id, "card").unwrap();
        confirm_sma(&s, &id).unwrap();
        assert!(confirm_sma(&s, &id).is_err());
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
        let pending =
            propose_sma(&s, &thread, "fake", "app", "goal", "details", &json!({})).unwrap();
        attach_message(&s, &pending, "card2").unwrap();
        recover(&s).unwrap();
        assert!(confirm_sma(&s, &pending).is_err());
    }

    #[test]
    fn a_host_recognized_commit_says_which_button_even_without_a_label() {
        let s = Store::memory().unwrap();
        s.ensure_dev_phone("fake").unwrap();
        let thread = crate::chat::new_thread(&s, "t", &[]).unwrap();
        let id = create(&s, &thread, "m1", "fake", "测试", None, &[]).unwrap();
        let mut session = TaskSession::begin(&s, &id, "example.app", 7., 480).unwrap();
        // 模型按坐标点了一个没标签的容器：动作摘要说不清点的是什么。
        session.event(&json!({"type":"ActionRequested","payload":{"primitive":"act.tap","args":{},"target":{"bounds":[1,2,3,4]}}})).unwrap();
        // 宿主底线认出了「发送」，卡片要说出这个词。
        session.event(&json!({"type":"AwaitingConfirmation","payload":{"pendingActionId":"pa-1","word":"发送","content":"待审评论原文"}})).unwrap();
        let t = get(&s, &id).unwrap();
        assert_eq!(t.status, "asking");
        assert!(
            t.question.as_ref().unwrap()["text"]
                .as_str()
                .unwrap()
                .contains("待审评论原文")
        );
        assert!(
            t.question.as_ref().unwrap()["text"]
                .as_str()
                .unwrap()
                .contains("发送")
        );
    }

    #[test]
    fn authorized_click_needs_no_card_and_is_not_retried_after_failed_verification() -> Result<()> {
        let store = Store::memory()?;
        store.ensure_dev_phone("fake")?;
        let thread = crate::chat::new_thread(&store, "回复", &[])?;
        let id = create_from_chat(&store, &thread, None, "fake", "回复", None, &["发送".into()], "", false)?;
        let mut session = TaskSession::begin(&store, &id, "example.app", 0., 480)?;
        session.event(&json!({"type":"ActionRequested","payload":{"primitive":"act.tap","target":{"text":"发送"}}}))?;
        session.event(&json!({"type":"GuardDecided","payload":{"reason":"confirmed_pending_action"}}))?;
        session.event(&json!({"type":"ActionExecuted","payload":{"ok":true}}))?;
        let task = get(&store, &id)?;
        assert_eq!(task.status, "running");
        assert!(task.question.is_none());
        assert_eq!(task.allow, ["发送"]);
        session.finish(Ok(json!({"outcome":"fail","result":"核验失败"})))?;
        assert!(get(&store, &id)?.error.unwrap().starts_with("已点击提交 1 次"));
        Ok(())
    }

    #[test]
    fn a_drafted_commit_asks_on_the_card_and_a_replay_starts_running_again() {
        let s = Store::memory().unwrap();
        s.ensure_dev_phone("fake").unwrap();
        let thread = crate::chat::new_thread(&s, "t", &[]).unwrap();
        let id = create(&s, &thread, "m1", "fake", "测试", None, &[]).unwrap();
        let mut session = TaskSession::begin(&s, &id, "example.app", 7., 480).unwrap();
        session.event(&json!({"type":"ActionRequested","payload":{"primitive":"act.tap","args":{},"target":{"text":"发送","bounds":[1,2,3,4]}}})).unwrap();
        session
            .event(&json!({"type":"AwaitingConfirmation","payload":{"pendingActionId":"pa-1"}}))
            .unwrap();
        let t = get(&s, &id).unwrap();
        assert_eq!(t.status, "asking");
        let q = t.question.as_ref().unwrap();
        assert_eq!(q["kind"], "commit");
        assert_eq!(q["pendingActionId"], "pa-1");
        assert!(answer_commit(&id, "old", "点").is_err());
        answer_commit(&id, "pa-1", "点").unwrap();
        assert!(answer_commit(&id, "pa-1", "点").is_err());
        assert_eq!(q["options"], json!(["点", "不点"]));
        // 用户点「点」之后，引擎重放同一个动作：问句收起，回到进行中。
        session.event(&json!({"type":"ActionRequested","payload":{"primitive":"act.tap","args":{},"target":{"text":"发送","bounds":[1,2,3,4]}}})).unwrap();
        let t = get(&s, &id).unwrap();
        assert_eq!(t.status, "running");
        assert!(t.question.is_none());
        session.event(&json!({"type":"ActionExecuted", "payload":{"ok":true}})).unwrap();
        session.finish(Ok(json!({"outcome":"fail", "result":"未核实第二条"}))).unwrap();
        let task = get(&s, &id).unwrap();
        assert!(task.error.unwrap().contains("已点击提交 1 次"));
        assert!(task.result.is_none());
    }

    #[test]
    fn rejected_claim_is_not_delivered_as_a_result() {
        let s = Store::memory().unwrap();
        s.ensure_dev_phone("fake").unwrap();
        let thread = crate::chat::new_thread(&s, "t", &[]).unwrap();
        let id = create(&s, &thread, "m1", "fake", "测试", None, &[]).unwrap();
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
    async fn events_drive_card_answer_stop_and_ledger() {
        let s = Store::memory().unwrap();
        s.ensure_dev_phone("fake").unwrap();
        let thread = crate::chat::new_thread(&s, "t", &[]).unwrap();
        let id = create(&s, &thread, "m1", "fake", "测试", None, &[]).unwrap();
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
        let id = create(&s, &thread, "m1", "fake", "测试", None, &[]).unwrap();
        let mut session = TaskSession::begin(&s, &id, "example.app", 7., 480).unwrap();
        session
            .event(&json!({"type":"AssistanceRequested","payload":{
            "kind":"security", "what":"请关掉这个弹窗", "why":"它挡住了下一步",
            "completionCondition":"弹窗消失", "runId":"r"}}))
            .unwrap();

        let task = get(&s, &id).unwrap();
        assert_eq!(task.status, "need_you");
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
        let id = create(&s, &thread, "m1", "fake", "测试", None, &[]).unwrap();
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
        let id = create(&s, &thread, "m1", "fake", "测试", None, &[]).unwrap();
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
