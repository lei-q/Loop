//! Submit the exact card the user reviewed, inside a single SQLite write transaction.
use crate::{
    Store, chat, orchestrator,
    policy::Trust,
    runlog::{new_id, now_ms},
    sma, spaces,
};
use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{collections::HashSet, path::Path};

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Confirmation {
    pub message_id: String,
    pub thread_id: String,
    pub cancel: bool,
    pub extra: bool,
    pub steps: Vec<Reviewed>,
    #[serde(default)]
    pub prior: Vec<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Reviewed {
    id: String,
    phone_id: String,
    handle: String,
    schedule: String,
    trust: Trust,
    version: u32,
    job_params: Option<Value>,
}

impl Confirmation {
    pub fn needs_keyword_script(&self) -> bool {
        self.steps
            .iter()
            .any(|step| step.id.ends_with("/xhs.warmup"))
    }
}

// This existing job key is only a storage format for the scheduled SMA call.
// Do not reintroduce it as an executable phone skill.
fn plan_flow(dir: &Path, id: &str) -> Result<crate::skill::Skill> {
    if id == "xhs.warmup" {
        let script = sma::Script::Keyword;
        return Ok(serde_json::from_value(json!({
            "id":id, "app":script.app(), "version":1, "title":script.title(),
            "description":"小红书按关键词定时浏览", "steps":[]
        }))?);
    }
    orchestrator::flow(dir, id)
}

/// Build the same reviewed snapshot as the chat card for a newly authorized turn.
pub fn automatic(store: &Store, dir: &Path, thread: &str, message: &str) -> Result<Confirmation> {
    let c = store.conn();
    let (owner, action) = chat::message_action_conn(&c, message)?;
    ensure!(owner == thread, "计划所属话题已变化");
    let mut steps = Vec::new();
    let proposed = action["steps"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or(std::slice::from_ref(&action));
    for step in proposed {
        let account = step["accountId"].as_str().context("缺少账号")?;
        let id = step["skillId"].as_str().context("缺少流程")?;
        ensure!(
            id == sma::BROWSE_JOB
                || id
                    .chars()
                    .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-')),
            "流程无效"
        );
        let skill = plan_flow(dir, id)?;
        let (phone_id, handle) = c.query_row(
            "SELECT phone_id,handle FROM account WHERE id=?1",
            [account],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        let jobs = crate::view::jobs_conn(&c, account)?;
        let job = jobs.iter().find(|j| j.skill_id == id);
        let (schedule, trust) = schedule_and_trust(step, id, job)?;
        steps.push(Reviewed {
            id: format!("{account}/{id}"),
            phone_id,
            handle,
            schedule: schedule.to_owned(),
            trust,
            version: skill.version,
            job_params: job.map(|j| j.params.clone()),
        });
    }
    Ok(Confirmation {
        message_id: message.into(),
        thread_id: thread.into(),
        cancel: false,
        extra: false,
        steps,
        prior: vec![],
    })
}

pub fn submit(
    store: &Store,
    dir: &Path,
    plan: Confirmation,
    browse_ready: impl Fn() -> bool,
) -> Result<Value> {
    let mut conn = store.conn();
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let (thread, action) = chat::message_action_conn(&tx, &plan.message_id)?;
    ensure!(
        thread == plan.thread_id && matches!(action["kind"].as_str(), Some("assign" | "plan")),
        "原执行计划已变化，请刷新话题"
    );
    if action["done"] == true {
        ensure!(!plan.cancel, "计划已提交，请到任务与记录管理");
        return Ok(action.get("submissions").cloned().unwrap_or(json!([])));
    }
    if plan.cancel {
        chat::action_set_conn(&tx, &plan.message_id, "cancelled", json!(true))?;
        tx.commit()?;
        return Ok(json!([]));
    }
    ensure!(action["cancelled"] != true, "计划已取消");
    let steps = if action["kind"] == "plan" {
        action["steps"].as_array().context("缺少步骤")?.as_slice()
    } else {
        std::slice::from_ref(&action)
    };
    ensure!(
        !steps.is_empty() && steps.len() == plan.steps.len(),
        "计划步骤已变化"
    );
    let mut seen = HashSet::new();
    let mut refs = vec![];
    for (step, reviewed) in steps.iter().zip(&plan.steps) {
        let account = step["accountId"].as_str().context("缺少账号")?;
        let skill_id = step["skillId"].as_str().context("缺少流程")?;
        ensure!(
            reviewed.id == format!("{account}/{skill_id}") && seen.insert(&reviewed.id),
            "步骤重复或发生变化"
        );
        if plan.prior.contains(&reviewed.id) {
            continue;
        }
        let at = now_ms();
        let id = schedule_step(
            &tx,
            dir,
            &thread,
            account,
            skill_id,
            step,
            reviewed,
            plan.extra,
            &browse_ready,
        )?;
        refs.push(json!({"stepId":reviewed.id,"id":id,"at":at,"once":reviewed.schedule=="manual"}));
    }
    let receipts = Value::Array(refs);
    chat::action_set_conn(&tx, &plan.message_id, "submissions", receipts.clone())?;
    chat::action_set_conn(&tx, &plan.message_id, "done", json!(true))?;
    tx.commit()?;
    Ok(receipts)
}

fn schedule_and_trust<'a>(
    step: &'a Value,
    skill_id: &str,
    job: Option<&'a crate::view::JobView>,
) -> Result<(&'a str, Trust)> {
    let (default_schedule, default_trust) = spaces::defaults(skill_id);
    let schedule = step["schedule"]
        .as_str()
        .filter(|v| !v.is_empty())
        .or_else(|| job.map(|j| j.schedule.as_str()))
        .unwrap_or(default_schedule);
    let trust = job
        .map(|j| serde_json::from_value(json!(j.trust)))
        .transpose()?
        .unwrap_or(default_trust);
    Ok((schedule, trust))
}

#[allow(clippy::too_many_arguments)]
fn schedule_step(
    c: &Connection,
    dir: &Path,
    thread: &str,
    account: &str,
    skill_id: &str,
    step: &Value,
    reviewed: &Reviewed,
    extra: bool,
    browse_ready: &impl Fn() -> bool,
) -> Result<String> {
    let platform: String = c.query_row("SELECT a.platform FROM account a JOIN phone p ON a.phone_id=p.id
        WHERE a.id=?1 AND a.phone_id=?2 AND a.handle=?3 AND a.removed_at IS NULL AND p.removed_at IS NULL AND a.status NOT IN ('paused','bad','need')",
        params![account,reviewed.phone_id,reviewed.handle],|r|r.get(0)).context("账号、登录状态或绑定手机已变化，请重新核对")?;
    let browse = skill_id == sma::BROWSE_JOB;
    let key = skill_id;
    ensure!(
        browse
            || !key.ends_with(".publish")
                && key.split('.').all(|part| !part.is_empty()
                    && part
                        .chars()
                        .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '_' | '-'))),
        "请在内容页核对发布或重新选择流程"
    );
    let skill = plan_flow(dir, key)?;
    ensure!(
        skill.id == key
            && skill.version == reviewed.version
            && skill.app == crate::social::platform(&platform)?.package,
        "流程版本或应用已变化"
    );
    let jobs = crate::view::jobs_conn(c, account)?;
    let job = jobs.iter().find(|j| j.skill_id == skill_id);
    let (schedule, trust) = schedule_and_trust(step, skill_id, job)?;
    ensure!(
        schedule == reviewed.schedule
            && trust == reviewed.trust
            && job.map(|j| &j.params) == reviewed.job_params.as_ref(),
        "流程安排已更新，请重新核对"
    );
    let once = schedule == "manual";
    let mut values = if once || browse {
        json!({})
    } else {
        reviewed.job_params.clone().unwrap_or(json!({}))
    };
    let keyword = key == "xhs.warmup";
    if keyword {
        ensure!(
            !once && browse_ready(),
            "请确认定时关键词浏览脚本与日程可用"
        );
        ensure!(job.is_none(), "已有养号安排，请先核对原日程再修改");
        let topics: Vec<_> = step["guidedDetail"]
            .as_str()
            .unwrap_or_default()
            .split(['、', ',', '，', '\n'])
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect();
        ensure!(
            (1..=3).contains(&topics.len()),
            "关键词日程需要 1 至 3 个关键词"
        );
        let seconds = step["runSeconds"].as_u64().context("缺少每次浏览时长")?;
        ensure!((10..=1800).contains(&seconds), "每次浏览须为 10 至 1800 秒");
        values = json!({"topics":topics, "run_seconds":seconds, "like":false, "follow":false});
    } else if browse {
        ensure!(
            step["guidedDetail"].is_null() || step["guidedDetail"] == "",
            "首页纯浏览无法保留关键词"
        );
        values["run_seconds"] = step["runSeconds"].clone();
    } else if let Some(detail) = step["guidedDetail"]
        .as_str()
        .map(str::trim)
        .filter(|v| !v.is_empty())
    {
        match key {
            "xhs.read_stats" | "xhs.reply_comments" => {
                ensure!(
                    detail.parse::<u32>().is_ok_and(|n| (1..=50).contains(&n)),
                    "请填写 1 至 50 条"
                );
                values[if key == "xhs.read_stats" {
                    "notes"
                } else {
                    "limit"
                }] = json!(detail);
            }
            _ => {}
        }
    }
    if (browse || values.get("run_seconds").is_some())
        && let Some(seconds) = sma::queued(skill_id, &values)
    {
        seconds?;
        ensure!(browse_ready(), "SMA 纯浏览环境尚未准备好");
    } else if !keyword {
        skill.bind(&values)?;
    }
    if once {
        return orchestrator::queue_once_conn(
            c,
            &skill,
            &reviewed.phone_id,
            Some(account),
            &values,
            Some(thread),
        );
    }
    let execution_trust = match step["review"].as_bool() {
        Some(true) => Trust::Confirm,
        Some(false) => Trust::Auto,
        None => trust, // 兼容旧计划和用户手工编辑的安排。
    };
    let job_id = spaces::assign_conn(
        c,
        account,
        skill_id,
        schedule,
        Some(execution_trust),
        values,
        browse_ready(),
    )?;
    c.execute(
        "UPDATE job SET origin_thread=?2 WHERE id=?1",
        params![job_id, thread],
    )?;
    let busy: bool = c.query_row("SELECT EXISTS(SELECT 1 FROM run WHERE job_id=?1 AND (status='running' OR (status IN ('queued','yielded') AND checkpoint IS NOT NULL)))",[&job_id],|r|r.get(0))?;
    ensure!(!busy, "已有任务正在执行，请结束后再调整");
    if extra && schedule.starts_with("at ") {
        let now = now_ms();
        c.execute("UPDATE run SET status='cancelled',ended_at=?2,error='replaced by a manual run' WHERE job_id=?1 AND status IN ('queued','yielded') AND checkpoint IS NULL",params![job_id,now])?;
        c.execute("INSERT INTO run(id,job_id,account_id,phone_id,skill_id,skill_version,priority,status,planned_at,manual,thread_id)
            SELECT ?1,j.id,j.account_id,?2,j.skill_id,?3,j.priority,'queued',?4,1,?5 FROM job j WHERE j.id=?6",
            params![new_id("run"),reviewed.phone_id,skill.version,now,thread,job_id])?;
    }
    Ok(job_id)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> Result<(Store, Value)> {
        let db = Store::memory()?;
        db.ensure_dev_phone("usb")?;
        db.ensure_dev_account("usb", "a")?;
        let thread = chat::new_thread(&db, "运营计划", &[])?;
        let action = json!({"kind":"plan","steps":[
            {"skillId":"xhs.profile_sync","accountId":"a","schedule":"manual"},
            {"skillId":"xhs.read_stats","accountId":"a","schedule":"at 09:00"}
        ]});
        let message = chat::add_message(
            &db,
            &thread,
            "loop",
            "确认计划",
            &json!({"action":action,"steps":["先核对账号"]}),
        )?;
        let confirmation = json!({"messageId":message,"threadId":thread,"cancel":false,"extra":true,"steps":[
            {"id":"a/xhs.profile_sync","phoneId":"usb","handle":"a","version":1,"schedule":"manual","trust":"confirm"},
            {"id":"a/xhs.read_stats","phoneId":"usb","handle":"a","version":4,"schedule":"at 09:00","trust":"auto"}
        ]});
        Ok((db, confirmation))
    }

    fn confirm(db: &Store, card: &Value) -> Result<Value> {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../skills");
        submit(db, &dir, serde_json::from_value(card.clone())?, || true)
    }

    #[test]
    fn recurring_keywords_keep_scope_and_never_replace_a_job() -> Result<()> {
        let (db, card) = fixture()?;
        let thread = card["threadId"].as_str().unwrap();
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../skills");
        let propose = |key: &str, detail: &str, schedule: &str, ready: bool| -> Result<Value> {
            let action = json!({"kind":"assign","accountId":"a","skillId":key,"schedule":schedule,
                "guidedDetail":detail,"runSeconds":90});
            let message =
                chat::add_message(&db, thread, "loop", "定时浏览", &json!({"action":action}))?;
            let plan = automatic(&db, &dir, thread, &message)?;
            assert_eq!(plan.needs_keyword_script(), key == "xhs.warmup");
            submit(&db, &dir, plan, || ready)
        };
        for (key, detail, schedule, ready) in [
            (sma::BROWSE_JOB, "AI", "at 09:00", true),
            ("xhs.warmup", "", "at 09:00", true),
            ("xhs.warmup", "1、2、3、4", "at 09:00", true),
            ("xhs.warmup", "AI", "manual", true),
            ("xhs.warmup", "AI", "at 09:00", false),
        ] {
            assert!(propose(key, detail, schedule, ready).is_err());
        }
        propose("xhs.warmup", "AI 工具、办公", "at 09:00", true)?;
        assert!(propose("xhs.warmup", "旅游", "at 11:00", true).is_err());
        let call: String = db.conn().query_row(
            "SELECT mcp_call FROM job WHERE skill_id='xhs.warmup' AND schedule='at 09:00'",
            [],
            |r| r.get(0),
        )?;
        let args = &serde_json::from_str::<Value>(&call)?["arguments"];
        assert_eq!(args["script"], sma::Script::Keyword.id());
        assert_eq!(args["allow"], json!([]));
        assert_eq!(
            args["params"],
            json!({"run_seconds":90,"search_keywords":"AI 工具\n办公"})
        );
        Ok(())
    }

    #[test]
    fn recurring_chat_tasks_follow_the_requested_review_mode() -> Result<()> {
        for (review, expected) in [(false, "auto"), (true, "confirm")] {
            let (db, card) = fixture()?;
            let thread = card["threadId"].as_str().unwrap();
            let action = json!({"kind":"assign", "accountId":"a", "skillId":sma::BROWSE_JOB,
                "schedule":"every 2h", "runSeconds":45, "review":review});
            let message = chat::add_message(
                &db,
                thread,
                "loop",
                "安排限时浏览",
                &json!({"action":action}),
            )?;
            let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../skills");
            let plan = automatic(&db, &dir, thread, &message)?;
            submit(&db, &dir, plan, || true)?;
            let jobs = crate::view::jobs_conn(&db.conn(), "a")?;
            let call: String = db.conn().query_row(
                "SELECT mcp_call FROM job WHERE skill_id=?1",
                [sma::BROWSE_JOB],
                |r| r.get(0),
            )?;
            assert_eq!(
                serde_json::from_str::<Value>(&call)?["arguments"]["params"]["run_seconds"],
                45
            );
            assert_eq!(
                jobs.iter()
                    .find(|job| job.skill_id == sma::BROWSE_JOB)
                    .unwrap()
                    .trust,
                expected
            );
        }
        Ok(())
    }

    #[test]
    fn automatic_plan_uses_current_binding_and_submits_once() -> Result<()> {
        let (db, card) = fixture()?;
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../skills");
        let plan = automatic(
            &db,
            &dir,
            card["threadId"].as_str().unwrap(),
            card["messageId"].as_str().unwrap(),
        )?;
        let snapshot = serde_json::to_value(plan)?;
        assert_eq!(snapshot["steps"][0]["phoneId"], "usb");
        assert_eq!(confirm(&db, &snapshot)?, confirm(&db, &snapshot)?);
        Ok(())
    }

    #[test]
    fn stale_last_step_rolls_back_first_and_retry_returns_the_same_runs() -> Result<()> {
        let (db, card) = fixture()?;
        let mut stale = card.clone();
        stale["steps"][1]["phoneId"] = json!("other");
        assert!(confirm(&db, &stale).is_err());
        assert_eq!(
            db.conn()
                .query_row("SELECT count(*) FROM run", [], |r| r.get::<_, i64>(0))?,
            0
        );
        let receipts = confirm(&db, &card)?;
        assert_eq!(receipts, confirm(&db, &card)?);
        assert_eq!(receipts.as_array().unwrap().len(), 2);
        let thread = card["threadId"].as_str().unwrap();
        assert_eq!(
            db.conn().query_row(
                "SELECT count(*) FROM run WHERE thread_id=?1 AND manual=1",
                [thread],
                |r| r.get::<_, i64>(0)
            )?,
            2
        );
        assert_eq!(crate::view::jobs(&db, "a")?.len(), 1);
        let assignments = crate::tasks::assigned(&db, None, None)?;
        assert_eq!(assignments.jobs[0].origin_thread.as_deref(), Some(thread));
        assert!(
            assignments
                .upcoming
                .iter()
                .all(|run| run.origin_thread.as_deref() == Some(thread))
        );
        assert!(
            crate::view::runs(&db, None, None, 0)?
                .iter()
                .all(|run| run.origin_thread.as_deref() == Some(thread))
        );
        assert_eq!(
            chat::threads(&db)?[0].plan_status.as_deref(),
            Some("计划已提交")
        );
        assert_eq!(chat::messages(&db, thread)?[0].steps, json!(["先核对账号"]));
        Ok(())
    }

    #[test]
    fn cancelled_card_cannot_be_replayed_from_another_window() -> Result<()> {
        let (db, mut card) = fixture()?;
        card["cancel"] = json!(true);
        confirm(&db, &card)?;
        card["cancel"] = json!(false);
        assert!(confirm(&db, &card).is_err());
        assert_eq!(
            chat::threads(&db)?[0].plan_status.as_deref(),
            Some("已取消计划")
        );
        Ok(())
    }
}
