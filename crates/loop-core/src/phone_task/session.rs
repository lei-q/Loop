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
    rate: f64,
    tz: i64,
    package: String,
}

impl<'a> TaskSession<'a> {
    pub fn begin(store: &'a Store, id: &str, package: &str, rate: f64, tz: i64) -> Result<Self> {
        let (_active, ctl) = Active::new(id)?;
        let mut task = get(store, id)?;
        anyhow::ensure!(task.status != "done", "这件事已经做完了");
        crate::billing::check(store, None, tz)?;
        let log = RunLog::start(
            store,
            NewRun {
                phone_id: &task.phone_id,
                account_id: None,
                job_id: None,
                skill_id: "errand",
                skill_version: 0,
                priority: 0,
            },
            None,
        )?;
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
                if let Some(answer) = ctl.answer.lock().unwrap().take() {
                    if tx.send(answer).is_err() {
                        return;
                    }
                }
                notified.await;
            }
        }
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
                if resumed {
                    task.question = None;
                    task.status = "running".into();
                }
                self.pending = Some(p.clone());
                if !resumed {
                    return Ok(false);
                }
            }
            Some("ActionExecuted") => {
                let Some(action) = self.pending.take() else {
                    return Ok(false);
                };
                let Some(label) = crate::engine_host::action_summary(&action) else {
                    return Ok(false);
                };
                let ok = p["ok"] == true;
                let step = if ok {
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
                    reason: String::new(),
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
                task.status = "asking".into();
                task.question = Some(json!({
                    "kind": "commit",
                    "text": format!("要点「{label}」吗？这一步做了就收不回来。"),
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
        task.question = None;
        task.ended_at = Some(now_ms());
        match result {
            Ok(summary) => {
                let status = crate::engine_host::engine_status(summary["outcome"].as_str());
                task.status = status.into();
                let claims = crate::engine_host::claims(&summary);
                // 子目标声明先于最终核验到达，核验未通过时不能把声明当成任务结果。
                task.result = (status == "done" && !claims.is_empty()).then_some(claims);
                if status == "failed" {
                    task.error = summary["result"].as_str().map(str::to_owned);
                }
            }
            Err(error) => {
                task.status = "failed".into();
                task.error = Some(format!("{error:#}"));
            }
        }
        let run_status = if task.status == "stopped" {
            "cancelled"
        } else {
            &task.status
        };
        self.log.end(run_status, task.error.as_deref())?;
        save(self.store, task)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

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
        session.event(&json!({"type":"AwaitingConfirmation","payload":{"pendingActionId":"pa-1","word":"发送"}})).unwrap();
        let t = get(&s, &id).unwrap();
        assert_eq!(t.status, "asking");
        assert!(
            t.question.as_ref().unwrap()["text"]
                .as_str()
                .unwrap()
                .contains("发送")
        );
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
        assert_eq!(q["options"], json!(["点", "不点"]));
        // 用户点「点」之后，引擎重放同一个动作：问句收起，回到进行中。
        session.event(&json!({"type":"ActionRequested","payload":{"primitive":"act.tap","args":{},"target":{"text":"发送","bounds":[1,2,3,4]}}})).unwrap();
        let t = get(&s, &id).unwrap();
        assert_eq!(t.status, "running");
        assert!(t.question.is_none());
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
}
