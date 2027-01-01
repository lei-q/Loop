//! One assistance request, one durable decision, shared by all surfaces.
use super::*;
use rusqlite::Connection;

/// Save the projection and the task in the same transaction. No stale save may reopen a consumed ask.
pub(super) fn sync(c: &Connection, task: &PhoneTask) -> Result<()> {
    let q = task.question.as_ref().unwrap_or(&Value::Null);
    let ask = q["askId"].as_str();
    c.execute(
        "UPDATE ask SET status='done', resolved_at=?2 WHERE status='open'
         AND json_extract(payload,'$.errandId')=?1 AND id IS NOT ?3",
        params![task.id, now_ms(), ask],
    )?;
    if let Some(id) = ask {
        let kind = if q["assistance"] == "clarify" {
            "decide"
        } else {
            "verify"
        };
        let payload = json!({"phoneBlocked":true, "errandId":task.id, "threadId":task.thread_id,
            "hostRunId":task.run_id, "options":q["options"], "assistance":q["assistance"], "requestId":q["requestId"]});
        c.execute(
            "INSERT INTO ask(id,kind,phone_id,account_id,title,body,payload)
            VALUES (?1,?2,?3,?4,?5,?6,?7) ON CONFLICT(id) DO NOTHING",
            params![
                id,
                kind,
                task.phone_id,
                task.account_id,
                q["text"].as_str().unwrap_or("请处理手机任务"),
                q["why"].as_str().unwrap_or(""),
                payload.to_string()
            ],
        )?;
    }
    Ok(())
}

/// One durable source for normal completion, lost RPC responses and interrupted runs.
pub(super) fn refusal(c: &Connection, id: &str) -> Result<Option<(String, String)>> {
    Ok(c.query_row(
        "SELECT json_extract(a.payload,'$.decision'), coalesce(a.body,'')
         FROM ask a JOIN errand e ON e.id=?1
         WHERE json_extract(a.payload,'$.errandId')=e.id
           AND json_extract(a.payload,'$.hostRunId')=e.run_id
           AND json_extract(a.payload,'$.decision') IN ('end','skip')
         ORDER BY json_extract(a.payload,'$.decision')='end' DESC, a.resolved_at DESC LIMIT 1",
        [id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )
    .optional()?)
}

pub(super) fn recover(c: &Connection) -> Result<()> {
    c.execute(
        "UPDATE ask SET status='dismissed', resolved_at=?1 WHERE status='open'
        AND json_extract(payload,'$.phoneBlocked')=1 AND NOT EXISTS (
          SELECT 1 FROM errand e WHERE e.id=json_extract(ask.payload,'$.errandId')
          AND e.status IN ('asking','need_you') AND json_extract(e.question,'$.askId')=ask.id)",
        [now_ms()],
    )?;
    // Older versions used the same marker for a user skip and an incomplete engine result.
    // Repair the receipt without dispatching anything on startup.
    let legacy = {
        let mut query = c.prepare("SELECT id FROM errand WHERE status='stopped' AND answer='partial' AND result IS NOT NULL")?;
        query
            .query_map([], |r| r.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?
    };
    for id in legacy {
        if let Some((choice, _)) = refusal(c, &id)? {
            c.execute(
                "UPDATE errand SET answer=?2 WHERE id=?1",
                params![id, choice],
            )?;
            continue;
        }
        c.execute("UPDATE errand SET status='failed',answer=NULL,error=coalesce(error,'手机只取得了部分结果，任务未完成。') WHERE id=?1", [&id])?;
        let task = c.query_row(
            &format!("SELECT {COLS} FROM errand WHERE id=?1"),
            [&id],
            from_row,
        )?;
        if let Some(intent) = &task.intent_id {
            crate::task_intent::set_result_conn(
                c,
                intent,
                "failed",
                task.result.as_deref(),
                task.error.as_deref(),
            )?;
        }
        let linked: bool = c.query_row(
            "SELECT EXISTS(SELECT 1 FROM plan_step WHERE errand_id=?1 AND
            (status='doing' OR (status='skipped' AND note LIKE '部分进展（未完整核实）：%')))",
            [&id],
            |r| r.get(0),
        )?;
        if linked {
            crate::plan::sync_errand_conn(c, &task)?;
        }
    }
    // Also repair a crash between saving a terminal task and updating the plan.
    c.execute("UPDATE plan_step SET status='skipped', note=coalesce((SELECT result FROM errand WHERE id=plan_step.errand_id),'本次已结束，不再重试'),updated_at=?1
        WHERE status IN ('doing','todo') AND errand_id IN (SELECT id FROM errand WHERE status='stopped' AND answer IN ('end','skip'))", [now_ms()])?;
    Ok(())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Choice {
    Continue,
    Skip,
    End,
}

impl Choice {
    pub fn receipt(self) -> &'static str {
        match self {
            Self::Continue => "已提交继续请求，仍按原授权范围执行。",
            Self::Skip => "已提交跳过这一步的决定，接下来只汇报已有结果。",
            Self::End => "已接受结束本次的决定，不再重试。日常安排不变。",
        }
    }
}

/// Exact shortcuts work offline. Questions, quotations and mixed instructions are never consent.
pub fn shortcut(text: &str, clarify: bool) -> Option<Choice> {
    match text.trim().trim_end_matches(['。', '！', '!']).trim_end() {
        "不需要" | "不需要了" | "不用" | "不用了" | "不必了" | "不需要，跳过" | "跳过" | "不要" => {
            Some(if clarify { Choice::Skip } else { Choice::End })
        }
        "就到这里"
        | "就到这里吧"
        | "不用继续了"
        | "不需要，结束本次"
        | "结束本次"
        | "停止"
        | "取消"
        | "停止任务"
        | "取消任务"
        | "结束任务" => Some(Choice::End),
        "继续这一步" | "继续" if clarify => Some(Choice::Continue),
        "已处理，继续" | "好了，继续" | "好了" if !clarify => Some(Choice::Continue),
        _ => None,
    }
}

/// Derive the thread, device and question from the durable binding, never from quoted chat content.
pub fn pending(s: &Store, ask_id: &str) -> Result<PhoneTask> {
    s.conn().query_row(&format!("SELECT {COLS} FROM errand e WHERE status IN ('asking','need_you')
        AND mode NOT IN ('browser','sma') AND json_extract(question,'$.askId')=?1 AND EXISTS
        (SELECT 1 FROM ask a WHERE a.id=?1 AND a.status='open' AND json_extract(a.payload,'$.errandId')=e.id
         AND json_extract(a.payload,'$.hostRunId')=e.run_id AND json_extract(a.payload,'$.threadId')=e.thread_id)"),
        [ask_id],from_row).optional()?.ok_or_else(|| anyhow!("这条请求已处理或过期，请刷新"))
}

/// Constrain natural-language interpretation to the visible question. Model output cannot authorize a continuation.
pub async fn reply(
    s: &Store,
    agent: &dyn Agent,
    ask_id: &str,
    thread_id: &str,
    text: &str,
) -> Result<Value> {
    let task = pending(s, ask_id)?;
    let text = text.trim();
    if task.thread_id != thread_id || text.is_empty() || text.contains("【关联资料") {
        bail!("答复与当前问题不匹配");
    }
    let q = task
        .question
        .as_ref()
        .ok_or_else(|| anyhow!("问题已结束"))?;
    let clarify = q["assistance"] == "clarify";
    let mut choice = shortcut(text, clarify);
    let mut explanation = String::new();
    if choice.is_none()
        && !matches!(
            text,
            "稍后" | "等一下" | "等等" | "暂停" | "先别动" | "先不要动" | "先等等"
        )
        && text.chars().count() <= 1000
        && crate::billing::check(s, task.account_id.as_deref(), crate::billing::BUDGET_TZ_MIN)
            .is_ok()
    {
        let req = json!({"accountId":task.account_id,"question":q["text"],"progress":q["why"],"reply":text});
        let start = std::time::Instant::now();
        if let Ok(r) = agent.call("phone_decision", req).await {
            if let Some(model) = r["model"].as_str() {
                let usage: Option<crate::agent::Usage> =
                    serde_json::from_value(r["usage"].clone()).ok();
                let _ = crate::runlog::record_call(
                    s,
                    task.account_id.as_deref(),
                    None,
                    None,
                    "chat",
                    model,
                    usage.as_ref(),
                    r["costCny"].as_f64().unwrap_or(0.),
                    start.elapsed().as_millis() as u64,
                );
            }
            match r["action"].as_str() {
                Some("decline") => choice = Some(if clarify { Choice::Skip } else { Choice::End }),
                Some("end") => choice = Some(Choice::End),
                _ => explanation = r["explanation"].as_str().unwrap_or("").to_owned(),
            }
        }
    }
    let reply = if let Some(action) = choice {
        action.receipt().to_string()
    } else {
        if explanation.trim().is_empty() {
            explanation = q["why"].as_str().unwrap_or("").to_owned();
        }
        format!(
            "{}\n仍在等你的选择。{}",
            explanation,
            if clarify {
                "可以继续这一步、跳过或结束本次。"
            } else {
                "处理完可点「已处理，继续」，也可以结束本次。"
            }
        )
    };
    let mid = if let Some(action) = choice {
        resolve(s, ask_id, action, text)?
    } else {
        let mut conn = s.conn();
        let tx = conn.transaction()?;
        let open: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM ask WHERE id=?1 AND status='open')",
            [ask_id],
            |r| r.get(0),
        )?;
        anyhow::ensure!(open, "问题已处理或过期");
        let mid = save_exchange(&tx, thread_id, text, &reply)?;
        tx.commit()?;
        mid
    };
    Ok(
        json!({"threadId":thread_id,"messageId":mid,"text":reply,"pendingDecision":choice.is_none(),"toErrand":task.id}),
    )
}

fn save_exchange(c: &Connection, thread: &str, text: &str, reply: &str) -> Result<String> {
    let user = new_id("msg");
    c.execute(
        "INSERT INTO message(id,thread_id,role,text,refs,at) VALUES
        (?1,?2,'user',?3,'null',?4),(?5,?2,'loop',?6,'null',?4+1)",
        params![user, thread, text, now_ms(), new_id("msg"), reply],
    )?;
    Ok(user)
}

fn resolve(s: &Store, ask_id: &str, choice: Choice, text: &str) -> Result<String> {
    let task = pending(s, ask_id)?;
    let q = task
        .question
        .as_ref()
        .ok_or_else(|| anyhow!("请求已结束"))?;
    let ctl = active()
        .lock()
        .unwrap()
        .get(&task.id)
        .cloned()
        .ok_or_else(|| anyhow!("任务已中断，请刷新"))?;
    let mut inbox = ctl.answer.lock().unwrap();
    anyhow::ensure!(
        !ctl.stop.load(Ordering::SeqCst) && inbox.is_none(),
        "正在处理上一条决定"
    );
    let answer = match choice {
        Choice::Continue => "done",
        Choice::Skip if q["assistance"] == "clarify" && q["requestId"].is_string() => "skip",
        Choice::Skip => bail!("此项需要人工处理，可以结束本次"),
        Choice::End => "end",
    };
    let mut conn = s.conn();
    let tx = conn.transaction()?;
    let changed = tx.execute("UPDATE ask SET status=?2, resolved_at=?3, payload=json_set(payload,'$.decision',?4)
        WHERE id=?1 AND status='open' AND EXISTS (SELECT 1 FROM errand e WHERE e.id=?5
        AND e.run_id=?6 AND json_extract(e.question,'$.askId')=?1 AND e.status IN ('asking','need_you'))",
        params![ask_id, if choice==Choice::Continue {"done"} else {"dismissed"},now_ms(),answer,task.id,task.run_id])?;
    anyhow::ensure!(changed == 1, "这条请求已处理或过期，请刷新");
    if let Some(intent) = &task.intent_id {
        crate::task_intent::event_conn(
            &tx,
            intent,
            "replanned",
            json!({"askId":ask_id,"choice":answer}),
        )?;
    }
    let mid = save_exchange(&tx, &task.thread_id, text, choice.receipt())?;
    tx.commit()?;
    if choice == Choice::End {
        ctl.stop.store(true, Ordering::SeqCst);
    } else {
        *inbox = Some(if q["requestId"].is_string() {
            json!({"requestId":q["requestId"],"answer":answer}).to_string()
        } else {
            answer.to_owned()
        });
    }
    drop(inbox);
    ctl.notify.notify_one();
    Ok(mid)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(kind: &str, id: &str) -> Value {
        json!({"type":"AssistanceRequested","payload":{"runId":"r","kind":kind,"requestId":id,
            "what":"是否继续核对？","why":"还有两条未核实"}})
    }

    #[test]
    fn replies_are_scoped_and_questions_are_never_approval() {
        assert_eq!(shortcut("不需要。", true), Some(Choice::Skip));
        assert_eq!(shortcut("不需要", false), Some(Choice::End));
        assert_eq!(shortcut("就到这里", true), Some(Choice::End));
        for t in [
            "不需要吗？",
            "为什么",
            "先等等",
            "继续？",
            "“不需要”",
            "好了，我再想想",
            "取消日程",
        ] {
            assert_eq!(shortcut(t, true), None);
            assert_eq!(shortcut(t, false), None);
        }
    }

    #[tokio::test]
    async fn skip_only_this_question_then_end_without_requeueing() -> Result<()> {
        let s = Store::memory()?;
        s.ensure_dev_phone("fake")?;
        let thread = crate::chat::new_thread(&s, "t", &[])?;
        let id = create_from_chat(&s, &thread, None, "fake", "核对评论", None, "", false)?;
        crate::plan::set(&s, &thread, &["核对评论".to_owned()])?;
        crate::plan::attach_errand(&s, &thread, 1, &id)?;
        let mut session = TaskSession::begin(&s, &id, "app", 0., 480)?;
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let wait = tokio::spawn(session.control(tx));
        session.event(&request("clarify", "r:1"))?;
        let first = crate::view::asks(&s)?.remove(0);
        assert_eq!(first.kind, "decide");
        assert_eq!(first.payload["threadId"], thread);
        assert!(crate::view::close_ask(&s, &first.id, true).is_err());
        let agent = crate::agent::NoAgent;
        assert!(
            reply(&s, &agent, &first.id, "other", "不需要")
                .await
                .is_err()
        );
        let hold = reply(&s, &agent, &first.id, &thread, "为什么要这一步？").await?;
        assert_eq!(hold["pendingDecision"], true);
        assert_eq!(crate::view::asks(&s)?.len(), 1);
        assert!(rx.try_recv().is_err());
        let response = reply(&s, &agent, &first.id, &thread, "不需要").await?;
        assert_eq!(response["pendingDecision"], false);
        assert_eq!(
            crate::chat::messages(&s, &thread)?.last().unwrap().text,
            Choice::Skip.receipt()
        );
        assert!(resolve(&s, &first.id, Choice::Continue, "继续").is_err());
        let raw = tokio::time::timeout(std::time::Duration::from_secs(2), rx.recv())
            .await?
            .unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&raw)?,
            json!({"requestId":"r:1","answer":"skip"})
        );
        assert!(crate::view::asks(&s)?.is_empty());
        session.event(&json!({"type":"AssistanceResolved","payload":{"outcome":"skipped"}}))?;
        session.event(&request("security", "r:2"))?;
        let second = crate::view::asks(&s)?.remove(0);
        assert!(resolve(&s, &first.id, Choice::End, "停止").is_err());
        assert!(resolve(&s, &second.id, Choice::Skip, "跳过").is_err());
        reply(&s, &agent, &second.id, &thread, "不需要").await?;
        tokio::time::timeout(std::time::Duration::from_secs(2), wait).await??;
        session.finish(Ok(json!({"outcome":"aborted"})))?;
        crate::plan::sync_errand(&s, &id)?;
        assert_eq!(crate::plan::get(&s, &thread)?[0].status, "skipped");
        assert_eq!(get(&s, &id)?.status, "stopped");
        assert!(crate::view::asks(&s)?.is_empty());
        Ok(())
    }

    #[test]
    fn refusal_survives_lost_ack_and_restart() -> Result<()> {
        for (choice, restart) in [
            (Choice::Skip, false),
            (Choice::Skip, true),
            (Choice::End, true),
        ] {
            let s = Store::memory()?;
            s.ensure_dev_phone("fake")?;
            let thread = crate::chat::new_thread(&s, "t", &[])?;
            let id = create_from_chat(&s, &thread, None, "fake", "核对评论", None, "", false)?;
            crate::plan::set(&s, &thread, &["核对评论".to_owned()])?;
            crate::plan::attach_errand(&s, &thread, 1, &id)?;
            let mut session = TaskSession::begin(&s, &id, "app", 0., 480)?;
            session.event(&request("clarify", "r:1"))?;
            let ask = crate::view::asks(&s)?.remove(0);
            resolve(
                &s,
                &ask.id,
                choice,
                if choice == Choice::Skip {
                    "跳过"
                } else {
                    "结束本次"
                },
            )?;
            if restart {
                drop(session);
                assert_eq!(recover_for_dispatch(&s)?, 1);
            } else {
                session.finish(Err(anyhow!("phone offline")))?;
                crate::plan::sync_errand(&s, &id)?;
            }
            let task = get(&s, &id)?;
            assert_eq!(task.status, "stopped");
            assert!(task.error.is_none());
            if choice == Choice::Skip {
                assert!(task.result.unwrap().contains("还有两条未核实"));
            }
            assert!(crate::view::asks(&s)?.is_empty());
            assert_eq!(crate::plan::get(&s, &thread)?[0].status, "skipped");
        }
        Ok(())
    }

    #[test]
    fn partial_progress_is_retained_without_claiming_success() -> Result<()> {
        let s = Store::memory()?;
        s.ensure_dev_phone("fake")?;
        let thread = crate::chat::new_thread(&s, "t", &[])?;
        let id = create_from_chat(&s, &thread, None, "fake", "核对评论", None, "", false)?;
        crate::plan::set(&s, &thread, &["核对评论".into(), "整理结论".into()])?;
        crate::plan::attach_errand(&s, &thread, 1, &id)?;
        let session = TaskSession::begin(&s, &id, "app", 0., 480)?;
        session.finish(Ok(
            json!({"outcome":"partial","result":"只看到 3 条，另 2 条未核实"}),
        ))?;
        let task = get(&s, &id)?;
        let plan = crate::plan::get(&s, &thread)?;
        assert_eq!(plan[0].status, "doing");
        assert_eq!(plan[1].status, "todo");
        assert_eq!(task.status, "asking");
        assert!(plan[0].note.contains("另 2 条未核实"));
        assert!(task.result.unwrap().contains("另 2 条未核实"));
        assert!(crate::view::asks(&s)?.is_empty());
        Ok(())
    }

    #[test]
    fn interrupted_decisions_do_not_survive_recovery() -> Result<()> {
        let s = Store::memory()?;
        s.ensure_dev_phone("fake")?;
        let thread = crate::chat::new_thread(&s, "t", &[])?;
        for kind in ["security", "clarify"] {
            let id = create(&s, &thread, "m", "fake", "核对评论", None)?;
            let mut session = TaskSession::begin(&s, &id, "app", 0., 480)?;
            session.event(&request(kind, "r:1"))?;
            drop(session);
            assert_eq!(recover_for_dispatch(&s)?, 1);
            assert!(crate::view::asks(&s)?.is_empty());
            assert_eq!(get(&s, &id)?.status, "stopped");
        }
        Ok(())
    }
}
