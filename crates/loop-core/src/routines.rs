//! Account routines are a projection of the existing jobs and review plan.
//! A whole preview is applied with an optimistic check in one SQLite transaction.
use crate::{Store, cycle, policy::Trust, runlog::now_ms, schedule::Schedule, sma, spaces};
use anyhow::{Context, Result, bail, ensure};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::path::Path;

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Job {
    id: String,
    skill: String,
    schedule: String,
    enabled: bool,
    trust: String,
    params: Value,
}

#[derive(Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Review {
    revision: i64,
    enabled: bool,
    hours: i64,
    collect: bool,
    reason: String,
    sunday: bool,
}

#[derive(Default, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
struct Hold {
    jobs: Vec<Job>,
    review: Option<i64>,
    until: Option<i64>,
}

#[derive(Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Row {
    id: String,
    phone: String,
    platform: String,
    handle: String,
    topic: String,
    #[serde(default)]
    goal: String,
    status: String,
    jobs: Vec<Job>,
    review: Option<Review>,
    hold: Hold,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Edit {
    skill: String,
    enabled: bool,
    schedule: String,
    // Only portable, non-interactive arguments. Never accept a source persona or trust.
    seconds: Option<u32>,
    count: Option<u32>,
    topics: Option<Vec<String>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Change {
    before: Row,
    edits: Vec<Edit>,
    mode: String,
    until: Option<i64>,
}

fn supported(platform: &str, skill: &str) -> bool {
    match platform {
        "xhs" => matches!(
            skill,
            "xhs.morning_check"
                | "xhs.read_stats"
                | "xhs.reply_comments"
                | "xhs.warmup"
                | sma::BROWSE_JOB
        ),
        "douyin" | "weibo" | "bilibili" | "kuaishou" => skill == format!("{platform}.profile_sync"),
        _ => false,
    }
}

fn row(c: &Connection, id: &str) -> Result<Row> {
    let mut r = c.query_row(
        "SELECT a.phone_id,a.platform,a.handle,coalesce(a.topic,''),a.status,coalesce(a.goal,'') FROM account a JOIN phone p ON p.id=a.phone_id
        WHERE a.id=?1 AND a.removed_at IS NULL AND p.removed_at IS NULL", [id], |a| Ok(Row {
            id: id.into(), phone:a.get(0)?, platform:a.get(1)?, handle:a.get(2)?, topic:a.get(3)?, status:a.get(4)?, goal:a.get(5)?,
            jobs:vec![], review:None, hold:Hold::default(),
        })).optional()?.context("账号或手机已移除")?;
    let mut q = c.prepare_cached("SELECT id,skill_id,schedule,enabled,trust,params FROM job WHERE account_id=?1 ORDER BY skill_id,id")?;
    let mut rows = q.query([id])?;
    while let Some(j) = rows.next()? {
        let skill: String = j.get(1)?;
        if !supported(&r.platform, &skill) {
            continue;
        }
        r.jobs.push(Job {
            id: j.get(0)?,
            skill,
            schedule: j.get(2)?,
            enabled: j.get(3)?,
            trust: j.get(4)?,
            params: serde_json::from_str(&j.get::<_, String>(5)?)?,
        });
    }
    if r.platform == "xhs" {
        r.review = cycle::plan(c, id)?.map(|p| Review {
            revision: p.revision,
            enabled: p.enabled,
            hours: p.hours,
            collect: p.collect,
            reason: p.reason,
            sunday: p.sunday_review,
        });
    }
    if let Some(value) = c
        .query_row(
            "SELECT value FROM setting WHERE key=?1",
            [format!("routine.hold.{id}")],
            |j| j.get::<_, String>(0),
        )
        .optional()?
    {
        r.hold = serde_json::from_str(&value)?;
        r.hold.jobs.retain(|j| r.jobs.contains(j));
        if r.hold.review != r.review.as_ref().map(|p| p.revision) {
            r.hold.review = None;
        }
        if r.hold.jobs.is_empty() && r.hold.review.is_none() {
            r.hold.until = None;
        }
    }
    Ok(r)
}

pub fn board(store: &Store) -> Result<Value> {
    let mut conn = store.conn();
    let c = conn.transaction()?;
    let mut q=c.prepare("SELECT a.id FROM account a JOIN phone p ON p.id=a.phone_id WHERE a.removed_at IS NULL AND p.removed_at IS NULL ORDER BY a.created_at")?;
    let rows = q
        .query_map([], |r| r.get::<_, String>(0))?
        .map(|id| row(&c, &id?))
        .collect::<Result<Vec<_>>>()?;
    // Draft creation times measure observed reply workload, not the time readers posted.
    let mut q=c.prepare("SELECT account_id,created_at FROM draft WHERE kind='reply' AND created_at>=?1 ORDER BY created_at DESC LIMIT 5000")?;
    let activity = q
        .query_map([now_ms() - 7 * 86400000], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(json!({"rows":rows,"activity":activity}))
}

fn write_job(
    c: &Connection,
    r: &Row,
    edit: &Edit,
    dir: &Path,
    sma_ready: bool,
    now: i64,
) -> Result<()> {
    let skill = edit.skill.as_str();
    ensure!(supported(&r.platform, skill), "此账号不支持该日常");
    let old = r.jobs.iter().find(|j| j.skill == skill);
    if !edit.enabled {
        let job = old.context("找不到日常")?;
        c.execute(
            "UPDATE job SET enabled=0,next_at=NULL WHERE id=?1",
            [&job.id],
        )?;
        c.execute("UPDATE run SET status='cancelled', ended_at=?2, error='日常已暂停' WHERE job_id=?1 AND status IN ('queued','yielded') AND manual=0",params![job.id,now])?;
        return Ok(());
    }
    ensure!(
        !matches!(r.status.as_str(), "bad" | "paused"),
        "请先检查或恢复账号"
    );
    match Schedule::parse(&edit.schedule)? {
        Schedule::Manual => bail!("请选择周期时间"),
        Schedule::Every { period_ms, .. } => ensure!(period_ms >= 60_000, "间隔不能少于一分钟"),
        _ => {}
    }
    ensure!(spaces::has(c, "ops", "skills")?, "请先安装社媒运营空间");
    let mut args = old.map(|j| j.params.clone()).unwrap_or(json!({}));
    if args.is_null() {
        args = json!({});
    }
    ensure!(args.is_object(), "原日常参数异常，请先核对");
    if let Some(n) = edit.count {
        ensure!((1..=50).contains(&n), "每次处理 1 到 50 条");
        let key = match skill {
            "xhs.read_stats" => "notes",
            "xhs.reply_comments" => "limit",
            _ => bail!("该日常不支持条数"),
        };
        args[key] = json!(n);
    }
    if let Some(seconds) = edit.seconds {
        ensure!(
            matches!(skill, "xhs.warmup" | sma::BROWSE_JOB) && (10..=1800).contains(&seconds),
            "浏览时长应为 10 到 1800 秒"
        );
        args["run_seconds"] = json!(seconds);
    }
    if let Some(topics) = &edit.topics {
        ensure!(
            skill == "xhs.warmup"
                && topics.len() <= 3
                && topics
                    .iter()
                    .all(|t| !t.trim().is_empty() && t.chars().count() <= 100),
            "请填写最多三个浏览话题"
        );
        args["topics"] = json!(topics);
    }
    if skill == "xhs.warmup" && sma::warmup(&args).is_some() {
        ensure!(sma_ready, "关键词浏览需要先准备 SMA");
    } else if let Some(seconds) = sma::queued(skill, &args) {
        seconds?;
        if skill == sma::BROWSE_JOB || args.get("run_seconds").is_some() {
            ensure!(sma_ready, "纯浏览环境尚未就绪，请先准备 SMA 或取消纯浏览");
        }
    } else {
        ensure!(
            edit.seconds.is_none() || (skill == "xhs.warmup" && sma::warmup(&args).is_some()),
            "该浏览流程不支持指定秒数"
        );
        let flow = crate::skill::Skill::load(&crate::orchestrator::skill_path(dir, skill))
            .with_context(|| format!("未安装流程 {skill}"))?;
        ensure!(flow.id == skill, "流程标识已变化");
    }
    if let Some(job) = old {
        // Preserve the target's authorization, reply rules and history.
        c.execute(
            "UPDATE job SET schedule=?2,enabled=1,next_at=NULL WHERE id=?1",
            params![job.id, edit.schedule],
        )?;
        if args != job.params || skill == "xhs.warmup" {
            spaces::set_job_params(c, &job.id, skill, &args, sma_ready)?;
        }
        c.execute("UPDATE run SET status='cancelled', ended_at=?2, error='日常已调整' WHERE job_id=?1 AND status='queued' AND manual=0 AND checkpoint IS NULL AND held=0",params![job.id,now])?;
    } else {
        if skill == sma::BROWSE_JOB {
            ensure!(
                !r.jobs
                    .iter()
                    .any(|j| j.skill == "xhs.warmup" && sma::queued(&j.skill, &j.params).is_some()),
                "已有纯浏览安排，请刷新后修改"
            );
        }
        let trust = if matches!(skill, "xhs.reply_comments" | "xhs.warmup" | sma::BROWSE_JOB) {
            Trust::Confirm
        } else {
            Trust::Auto
        };
        spaces::assign_conn(
            c,
            &r.id,
            skill,
            &edit.schedule,
            Some(trust),
            args,
            sma_ready,
        )?;
    }
    Ok(())
}

fn save_hold(c: &Connection, id: &str, hold: Hold) -> Result<()> {
    let key = format!("routine.hold.{id}");
    if hold.jobs.is_empty() && hold.review.is_none() {
        c.execute("DELETE FROM setting WHERE key=?1", [key])?;
    } else {
        c.execute(
            "INSERT OR REPLACE INTO setting(key,value) VALUES(?1,?2)",
            params![key, serde_json::to_string(&hold)?],
        )?;
    }
    Ok(())
}

pub fn apply(store: &Store, dir: &Path, sma_ready: bool, changes: Vec<Change>) -> Result<()> {
    ensure!(!changes.is_empty(), "没有变更");
    let mut conn = store.conn();
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let now = now_ms();
    let mut accounts = std::collections::HashSet::new();
    for change in changes {
        let r = change.before;
        ensure!(
            accounts.insert(r.id.clone()) && row(&tx, &r.id)? == r,
            "{} 的安排已经变化，请重新核对",
            r.handle
        );
        let mut seen = std::collections::HashSet::new();
        let pause = matches!(change.mode.as_str(), "pause" | "week");
        ensure!(
            pause || matches!(change.mode.as_str(), "edit" | "resume"),
            "未知的托管操作"
        );
        if change.mode == "week" {
            ensure!(
                r.hold.jobs.is_empty() && r.hold.review.is_none(),
                "已有暂停安排，请先核对"
            );
            ensure!(
                change.edits.iter().all(|e| matches!(
                    e.skill.as_str(),
                    "xhs.reply_comments" | "xhs.warmup" | sma::BROWSE_JOB
                )),
                "只能临时暂停浏览与评论"
            );
            ensure!(
                change
                    .until
                    .is_some_and(|t| t > now && t <= now + 8 * 86400000),
                "请重新核对临时暂停时间"
            );
        }
        for e in &change.edits {
            ensure!(
                seen.insert(e.skill.clone()) && (!pause || !e.enabled),
                "托管变更有冲突"
            );
            if e.skill == "review" {
                if !e.enabled && !r.review.as_ref().is_some_and(|p| p.enabled) {
                    ensure!(r.hold.review.is_some() && !pause, "复盘已暂停");
                    continue;
                }
                ensure!(
                    r.platform == "xhs" && change.mode != "week",
                    "此方案不支持复盘"
                );
                ensure!(
                    !e.enabled || !matches!(r.status.as_str(), "bad" | "paused"),
                    "请先检查账号"
                );
                cycle::set_routine_review(&tx, &r.id, e.schedule.parse()?, e.enabled, now)?;
            } else {
                write_job(&tx, &r, e, dir, sma_ready, now).with_context(|| r.handle.clone())?;
            }
        }
        let after = row(&tx, &r.id)?;
        let mut hold = after.hold;
        if !pause {
            hold.jobs.retain(|j| !seen.contains(&j.skill));
            if seen.contains("review") {
                hold.review = None;
            }
        }
        if pause {
            for j in after.jobs {
                if seen.contains(&j.skill) && r.jobs.iter().any(|old| old.id == j.id && old.enabled)
                {
                    hold.jobs.push(j);
                }
            }
            if seen.contains("review") {
                hold.review = after.review.map(|p| p.revision);
            }
            hold.until = if change.mode == "week" {
                change.until
            } else {
                None
            };
        }
        save_hold(&tx, &r.id, hold)?;
    }
    tx.commit()?;
    Ok(())
}

/// Time-limited basic maintenance only suspends existing jobs. Resume only an
/// unchanged, still-disabled job. A later explicit edit always wins.
pub(crate) fn expire(store: &Store, now: i64) -> Result<()> {
    let mut conn = store.conn();
    let due = "SELECT key FROM setting WHERE key GLOB 'routine.hold.*' AND json_extract(value,'$.until')<=?1";
    if !conn.prepare_cached(due)?.exists([now])? {
        return Ok(());
    }
    let c = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let keys = c
        .prepare(due)?
        .query_map([now], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for key in keys {
        let id = &key["routine.hold.".len()..];
        if let Ok(r) = row(&c, id)
            && !matches!(r.status.as_str(), "bad" | "paused")
            && spaces::has(&c, "ops", "skills")?
        {
            for j in r.hold.jobs {
                if !j.enabled && supported(&r.platform, &j.skill) {
                    c.execute("UPDATE job SET enabled=1,next_at=NULL WHERE id=?1", [j.id])?;
                }
            }
        }
        c.execute("DELETE FROM setting WHERE key=?1", [key])?;
    }
    c.commit()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn dir() -> std::path::PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../skills")
    }
    fn before(s: &Store, id: &str) -> Row {
        row(&s.conn(), id).unwrap()
    }
    fn change(r: Row, edits: Value) -> Change {
        serde_json::from_value(json!({"before":r,"edits":edits,"mode":"edit"})).unwrap()
    }
    #[test]
    fn changing_the_goal_invalidates_a_prepared_plan() -> Result<()> {
        let s = Store::memory()?;
        let id = s.add_phone_account("P1", "cn", "厨房")?;
        let draft = change(
            before(&s, &id),
            json!([{"skill":"review","schedule":"168","enabled":true}]),
        );
        s.conn()
            .execute("UPDATE account SET goal='新的目标' WHERE id=?1", [&id])?;
        assert!(apply(&s, &dir(), true, vec![draft]).is_err());
        assert!(before(&s, &id).review.is_none());
        Ok(())
    }

    #[test]
    fn batch_and_review_are_atomic_and_guarded() -> Result<()> {
        let s = Store::memory()?;
        let a = s.add_phone_account("P1", "cn", "厨房")?;
        let b = s.add_platform_account("P2", "cn", "日记", "douyin")?;
        let good = || {
            change(
                before(&s, &a),
                json!([
                    {"skill":"xhs.read_stats","schedule":"every 2h","count":12,"enabled":true},
                    {"skill":"review","schedule":"168","enabled":true}
                ]),
            )
        };
        let bad = change(
            before(&s, &b),
            json!([{"skill":"xhs.read_stats","schedule":"at 22:00","enabled":true}]),
        );
        assert!(apply(&s, &dir(), true, vec![good(), bad]).is_err());
        assert!(before(&s, &a).jobs.is_empty());
        assert!(before(&s, &a).review.is_none());
        let stale = good();
        let sync = change(
            before(&s, &b),
            json!([{"skill":"douyin.profile_sync","schedule":"at 09:00","enabled":true}]),
        );
        apply(&s, &dir(), true, vec![good(), sync])?;
        assert!(apply(&s, &dir(), true, vec![stale]).is_err());
        let p = cycle::plan(&s.conn(), &a)?.unwrap();
        assert!(!p.collect && p.enabled && p.sunday_review);
        assert_eq!(
            (p.next_at + 8 * 3600000).rem_euclid(7 * 86400000),
            (3 * 24 + 23) * 3600000
        );
        cycle::tick(&s, now_ms())?;
        assert!(before(&s, &a).review.unwrap().enabled);
        let board = board(&s)?;
        assert_eq!(board["rows"].as_array().unwrap().len(), 2);
        let j = &before(&s, &a).jobs[0];
        assert_eq!(j.trust, "auto");
        assert_eq!(j.params["notes"], 12);
        Ok(())
    }
    #[test]
    fn pause_and_timed_resume_leave_other_work_and_rights_intact() -> Result<()> {
        let s = Store::memory()?;
        let a = s.add_phone_account("P1", "cn", "厨房")?;
        let job = spaces::assign(
            &s,
            &a,
            "xhs.warmup",
            "every 1h",
            Some(Trust::Sample),
            json!({"run_seconds":70}),
        )?;
        for n in [0, 1] {
            s.conn().execute("INSERT INTO run(id,job_id,account_id,phone_id,skill_id,skill_version,priority,status,manual) VALUES(?1,?2,?3,'P1','xhs.warmup',1,1,'queued',?4)",params![format!("r{n}"),job,a,n])?;
        }
        let mut c = change(
            before(&s, &a),
            json!([{"skill":"xhs.warmup","schedule":"every 1h","enabled":false}]),
        );
        c.mode = "week".into();
        let due = now_ms() + 10000;
        c.until = Some(due);
        apply(&s, &dir(), true, vec![c])?;
        assert_eq!(before(&s, &a).hold.jobs.len(), 1);
        assert_eq!(
            s.conn()
                .query_row("SELECT id FROM run WHERE status='queued'", [], |r| r
                    .get::<_, String>(0))?,
            "r1"
        );
        expire(&s, due - 1)?;
        assert!(!before(&s, &a).jobs[0].enabled);
        expire(&s, due)?;
        let r = before(&s, &a);
        assert!(r.jobs[0].enabled && r.hold.jobs.is_empty());
        let c = change(
            r,
            json!([{"skill":"xhs.warmup","schedule":"every 3h","enabled":true}]),
        );
        apply(&s, &dir(), true, vec![c])?;
        let j = &before(&s, &a).jobs[0];
        assert_eq!(j.trust, "sample");
        assert_eq!(j.params["run_seconds"], 70);
        Ok(())
    }
    #[test]
    fn scheduler_sees_fixed_flows_and_readding_never_silently_restarts_them() -> Result<()> {
        let s = Store::memory()?;
        let a = s.add_phone_account("P1", "cn", "厨房")?;
        let setup = change(
            before(&s, &a),
            json!([
                {"skill":"xhs.warmup","schedule":"at 12:00,18:00","enabled":true,"seconds":900,"topics":["早餐"]},
                {"skill":"xhs.read_stats","schedule":"every 2h","enabled":true,"count":10},
                {"skill":"review","schedule":"168","enabled":true}
            ]),
        );
        apply(&s, &dir(), true, vec![setup])?;
        let now = now_ms();
        crate::orchestrator::schedule_due(&s, &dir(), now)?;
        crate::orchestrator::schedule_due(&s, &dir(), now + 1)?;
        let assigned = crate::tasks::assigned(&s, Some(&a), None)?;
        assert_eq!(assigned.jobs.len(), 2);
        assert!(assigned.jobs.iter().all(|j| j.next_at.is_some()));
        let warm = assigned
            .jobs
            .iter()
            .find(|j| j.skill_id == "xhs.warmup")
            .unwrap();
        let (script, args) = sma::warmup(&warm.params).unwrap();
        assert_eq!(script.id(), sma::Script::Keyword.id());
        assert_eq!(args["run_seconds"], 900);
        assert_eq!(args["search_keywords"], "早餐");
        assert!(
            assigned
                .upcoming
                .iter()
                .any(|r| r.skill_id == "xhs.read_stats")
        );
        crate::manage::remove_account(&s, &a, false)?;
        assert_eq!(s.add_phone_account("P1", "cn", "厨房")?, a);
        let restored = before(&s, &a);
        assert!(restored.jobs.iter().all(|j| !j.enabled));
        assert!(!restored.review.unwrap().enabled);
        Ok(())
    }

    #[test]
    fn edited_routine_updates_the_scheduled_plugin_call() -> Result<()> {
        let s = Store::memory()?;
        let account = s.add_phone_account("P1", "cn", "厨房")?;
        for n in [10, 7] {
            let edit = change(
                before(&s, &account),
                json!([{"skill":"xhs.read_stats","schedule":"at 22:00","enabled":true,"count":n}]),
            );
            apply(&s, &dir(), true, vec![edit])?;
            if n == 10 {
                let call = sma::schedule::planned("xhs.read_stats", &json!({"notes":10}))?.unwrap();
                assert_eq!(s.conn().execute("UPDATE job SET mcp_call=?1 WHERE skill_id='xhs.read_stats' AND mcp_call='null'",[serde_json::to_string(&call)?])?,1);
            }
            let count: i64 = s.conn().query_row(
                "SELECT json_extract(mcp_call, '$.arguments.params.analyze_n_posts')
                 FROM job WHERE account_id=?1 AND skill_id='xhs.read_stats'",
                [&account],
                |r| r.get(0),
            )?;
            assert_eq!(count, n);
        }
        Ok(())
    }

    #[test]
    fn no_unready_sma_unbounded_inputs_or_publish() -> Result<()> {
        let s = Store::memory()?;
        let a = s.add_phone_account("P1", "cn", "厨房")?;
        for spec in [
            json!({"skill":"xhs.publish","schedule":"at 12:00","enabled":true}),
            json!({"skill":"xhs.reply_comments","schedule":"every 0m","enabled":true}),
            json!({"skill":"xhs.read_stats","schedule":"every 1h","enabled":true,"count":55}),
            json!({"skill":sma::BROWSE_JOB,"schedule":"at 18:00","enabled":true,"seconds":600}),
        ] {
            let c = change(before(&s, &a), json!([spec]));
            assert!(apply(&s, &dir(), false, vec![c]).is_err());
        }
        assert!(before(&s, &a).jobs.is_empty());
        Ok(())
    }
}
