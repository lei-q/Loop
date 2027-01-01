//! 交代给它的事: what an account (or every account on a phone) has been asked to do, and the
//! controls on it.
//!
//! - 日常 (`job`): recurring work. Pause / resume, change the 节奏 (schedule), delete.
//! - 接下来 (`run` not finished): single runs waiting or going. 暂停 / 继续 (held), 延后 (new
//!   planned time), 取消. A run that won't start says why (account paused, held, its phone …).
//! - An account the orchestrator paused after repeated failures can be resumed here.

use crate::Store;
use crate::runlog::now_ms;
use crate::schedule::Schedule;
use anyhow::{Result, bail, ensure};
use rusqlite::{OptionalExtension, params};
use serde::Serialize;
use serde_json::Value;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JobTask {
    pub origin_thread: Option<String>,
    pub id: String,
    pub account_id: String,
    pub handle: String,
    pub phone_id: String,
    pub skill_id: String,
    pub schedule: String,
    pub trust: String,
    pub enabled: bool,
    pub next_at: Option<i64>,
    pub last_at: Option<i64>,
    pub runs_30d: i64,
    pub ok_30d: i64,
    pub params: Value,
    pub reply_rules: Vec<ReplyRule>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunTask {
    pub origin_thread: Option<String>,
    pub id: String,
    pub job_id: Option<String>,
    pub account_id: Option<String>,
    pub handle: Option<String>,
    pub phone_id: String,
    pub skill_id: String,
    /// queued | yielded | waiting | running
    pub status: String,
    pub held: bool,
    /// Started by hand (runs even in night rest).
    pub manual: bool,
    pub planned_at: Option<i64>,
    pub started_at: Option<i64>,
    /// Why it won't start by itself (None = it will, at planned_at).
    pub blocked: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PausedAccount {
    pub id: String,
    pub handle: String,
    pub note: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OneOff {
    pub id: String,
    pub account_id: Option<String>,
    pub phone_id: String,
    pub thread_id: String,
    pub title: String,
    pub question: Option<String>,
    pub publication: bool,
    pub status: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Assigned {
    pub one_offs: Vec<OneOff>,
    pub jobs: Vec<JobTask>,
    pub upcoming: Vec<RunTask>,
    /// Accounts in scope the orchestrator paused (their work waits until resumed).
    pub paused: Vec<PausedAccount>,
}

/// Only the owner-facing editor writes these. Job params and model output cannot add rules.
#[derive(Debug, Clone, Serialize, serde::Deserialize)]
pub struct ReplyRule {
    pub questions: Vec<String>,
    pub answer: String,
}

fn question_key(text: &str) -> String {
    text.trim()
        .trim_end_matches(['？', '?', '！', '!', '。'])
        .trim_end()
        .to_lowercase()
}

pub fn set_reply_rules(store: &Store, job: &str, mut rules: Vec<ReplyRule>) -> Result<()> {
    let mut keys = std::collections::HashSet::new();
    for rule in &mut rules {
        rule.answer = rule.answer.trim().to_owned();
        ensure!(
            !rule.questions.is_empty() && !rule.answer.is_empty(),
            "请填写问法和回复"
        );
        ensure!(rule.answer.chars().count() <= 120, "回复最多 120 字");
        for q in &mut rule.questions {
            *q = q.trim().to_owned();
            let key = question_key(q);
            ensure!(!key.is_empty() && keys.insert(key), "问法为空或重复「{q}」");
        }
    }
    let changed = store.conn().execute(
        "UPDATE job SET reply_rules=?2 WHERE id=?1 AND skill_id='xhs.reply_comments'",
        params![job, serde_json::to_string(&rules)?],
    )?;
    ensure!(changed == 1, "未找到回评论任务");
    Ok(())
}

pub(crate) fn reply_answer(
    store: &Store,
    run: &str,
    text: &str,
    trust: crate::policy::Trust,
) -> Result<Option<String>> {
    let raw: Option<String> = store.conn().query_row(
        "SELECT j.reply_rules FROM run r JOIN job j ON j.id=r.job_id AND j.account_id=r.account_id
         AND j.skill_id=r.skill_id WHERE r.id=?1 AND j.skill_id='xhs.reply_comments' AND j.enabled=1
         AND (?2='confirm' OR j.trust=?2)",
        params![run,serde_json::to_value(trust)?.as_str()], |r| r.get(0)
    ).optional()?;
    let key = question_key(text);
    let rules: Vec<ReplyRule> = serde_json::from_str(raw.as_deref().unwrap_or("[]"))?;
    Ok(rules
        .into_iter()
        .find(|r| r.questions.iter().any(|q| question_key(q) == key))
        .map(|r| r.answer))
}

/// Everything given to one account, or to every account on one phone (neither = all).
pub fn assigned(
    store: &Store,
    account_id: Option<&str>,
    phone_id: Option<&str>,
) -> Result<Assigned> {
    repair_terminal_errand_runs(store)?;
    let since = now_ms() - 30 * 86_400_000;
    let c = store.conn();
    let mut st = c.prepare(
        "SELECT j.id, j.account_id, a.handle, a.phone_id, j.skill_id, j.schedule, j.trust, j.enabled, j.next_at, j.params,
           (SELECT count(*) FROM run r WHERE r.job_id = j.id AND r.status IN ('done','failed') AND r.ended_at >= ?3),
           (SELECT count(*) FROM run r WHERE r.job_id = j.id AND r.status = 'done' AND r.ended_at >= ?3),
           (SELECT max(ended_at) FROM run r WHERE r.job_id = j.id), j.reply_rules,j.origin_thread
         FROM job j JOIN account a ON a.id = j.account_id
         WHERE a.removed_at IS NULL AND (?1 IS NULL OR j.account_id = ?1) AND (?2 IS NULL OR a.phone_id = ?2)
         ORDER BY a.created_at, j.priority",
    )?;
    let jobs = st
        .query_map(params![account_id, phone_id, since], |r| {
            Ok(JobTask {
                origin_thread: r.get(14)?,
                id: r.get(0)?,
                account_id: r.get(1)?,
                handle: r.get(2)?,
                phone_id: r.get(3)?,
                skill_id: r.get(4)?,
                schedule: r.get(5)?,
                trust: r.get(6)?,
                enabled: r.get::<_, i64>(7)? == 1,
                next_at: r.get(8)?,
                params: serde_json::from_str(&r.get::<_, String>(9)?).unwrap_or(Value::Null),
                runs_30d: r.get(10)?,
                ok_30d: r.get(11)?,
                last_at: r.get(12)?,
                reply_rules: serde_json::from_str(&r.get::<_, String>(13)?).unwrap_or_default(),
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;

    let mut st = c.prepare(
        "SELECT r.id, r.job_id, r.account_id, a.handle, r.phone_id, r.skill_id, r.status, r.held, r.manual, r.planned_at, r.started_at,
           a.status, a.status_note,coalesce((SELECT id FROM thread WHERE id=r.thread_id),r.origin_thread),
           CASE WHEN r.status='waiting' THEN
             (SELECT title FROM ask WHERE run_id=r.id AND status='open' ORDER BY created_at DESC LIMIT 1)
           END
         FROM run r LEFT JOIN account a ON a.id = r.account_id
         WHERE r.status IN ('queued','yielded','waiting','running') AND (a.removed_at IS NULL OR r.account_id IS NULL)
           -- A linked errand owns the display. Older data could leave its
           -- parent run in waiting, which made a finished task look blocked
           -- forever in 今日.
           AND NOT EXISTS (SELECT 1 FROM errand e WHERE e.run_id=r.id)
           AND (?1 IS NULL OR r.account_id = ?1) AND (?2 IS NULL OR r.phone_id = ?2)
         ORDER BY CASE r.status WHEN 'running' THEN 0 WHEN 'waiting' THEN 1 ELSE 2 END, coalesce(r.planned_at, 0)",
    )?;
    let upcoming = st
        .query_map(params![account_id, phone_id], |r| {
            let status: String = r.get(6)?;
            let held = r.get::<_, i64>(7)? == 1;
            let acc_status: Option<String> = r.get(11)?;
            let note: Option<String> = r.get(12)?;
            let blocked = if status == "running" {
                None
            } else if status == "waiting" {
                Some(
                    r.get::<_, Option<String>>(14)?
                        .unwrap_or_else(|| "等待你介入".into()),
                )
            } else if held {
                Some("你暂停了".to_string())
            } else if acc_status.as_deref() == Some("paused") {
                Some(format!(
                    "账号已暂停{}",
                    note.filter(|n| !n.is_empty())
                        .map(|n| format!("：{n}"))
                        .unwrap_or_default()
                ))
            } else {
                None
            };
            Ok(RunTask {
                origin_thread: r.get(13)?,
                id: r.get(0)?,
                job_id: r.get(1)?,
                account_id: r.get(2)?,
                handle: r.get(3)?,
                phone_id: r.get(4)?,
                skill_id: r.get(5)?,
                status,
                held,
                manual: r.get::<_, i64>(8)? == 1,
                planned_at: r.get(9)?,
                started_at: r.get(10)?,
                blocked,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;

    let mut st = c.prepare(
        "SELECT id, handle, status_note FROM account
         WHERE status = 'paused' AND removed_at IS NULL AND (?1 IS NULL OR id = ?1) AND (?2 IS NULL OR phone_id = ?2) ORDER BY created_at",
    )?;
    let paused = st
        .query_map(params![account_id, phone_id], |r| {
            Ok(PausedAccount {
                id: r.get(0)?,
                handle: r.get(1)?,
                note: r.get(2)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    // A thread may mention several accounts. Only attribute work with an explicit target.
    let mut st = c.prepare(
        "SELECT e.id, coalesce(e.account_id,json_extract(m.refs,'$.publishAccount')), e.phone_id, e.thread_id,
                CASE WHEN json_extract(m.refs,'$.publishAccount') IS NULL THEN substr(e.goal,1,90)
                     ELSE t.title END,
                CASE WHEN e.mode!='browser' AND e.run_id IS NULL AND (e.status='running'
                       OR (e.mode='sma' AND e.status='asking' AND e.question IS NULL))
                     THEN 'queued' ELSE e.status END, e.created_at,
                CASE WHEN e.status IN ('asking','need_you') AND json_valid(e.question)
                     THEN CASE WHEN json_extract(e.question,'$.kind') IN ('ask','need_you')
                                AND json_type(e.question,'$.text')='text'
                               THEN json_extract(e.question,'$.text') END END,
                json_extract(m.refs,'$.publishAccount') IS NOT NULL
         FROM errand e JOIN thread t ON t.id=e.thread_id LEFT JOIN message m ON m.id=e.message_id
         WHERE (?1 IS NULL OR coalesce(e.account_id,json_extract(m.refs,'$.publishAccount'))=?1)
           AND (?2 IS NULL OR (e.phone_id=?2 AND e.mode!='browser'))
           AND (e.status IN ('running','asking','need_you','paused') OR e.ended_at>=?3)
         ORDER BY e.ended_at IS NOT NULL, e.created_at DESC LIMIT 100",
    )?;
    let one_offs = st
        .query_map(params![account_id, phone_id, since], |r| {
            Ok(OneOff {
                id: r.get(0)?,
                account_id: r.get(1)?,
                phone_id: r.get(2)?,
                thread_id: r.get(3)?,
                title: r.get(4)?,
                question: r.get(7)?,
                publication: r.get(8)?,
                status: r.get(5)?,
                created_at: r.get(6)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(Assigned {
        one_offs,
        jobs,
        upcoming,
        paused,
    })
}

/// Reconcile old rows where the errand reached a terminal state but its
/// parent run stayed queued or waiting. Those rows otherwise reappear as a
/// blocked task even though there is nothing left to handle.
fn repair_terminal_errand_runs(store: &Store) -> Result<usize> {
    let now = now_ms();
    let mut conn = store.conn();
    let tx = conn.transaction()?;
    let changed = tx.execute(
        "UPDATE run SET
             status=CASE (SELECT e.status FROM errand e WHERE e.run_id=run.id LIMIT 1)
                 WHEN 'done' THEN 'done'
                 WHEN 'failed' THEN 'failed'
                 ELSE 'cancelled'
             END,
             ended_at=coalesce(ended_at,(SELECT e.ended_at FROM errand e WHERE e.run_id=run.id LIMIT 1),?1),
             error=coalesce(error,(SELECT e.error FROM errand e WHERE e.run_id=run.id LIMIT 1)),
             held=0
         WHERE status IN ('queued','yielded','waiting','running')
           AND EXISTS (SELECT 1 FROM errand e
                       WHERE e.run_id=run.id
                         AND e.status IN ('done','failed','stopped','cancelled'))",
        [now],
    )?;
    tx.execute(
        "UPDATE ask SET status='dismissed', resolved_at=?1
         WHERE status='open' AND run_id IN (
             SELECT r.id FROM run r JOIN errand e ON e.run_id=r.id
             WHERE e.status IN ('done','failed','stopped','cancelled')
         )",
        [now],
    )?;
    tx.commit()?;
    Ok(changed)
}

fn run_status(store: &Store, run_id: &str) -> Result<String> {
    store
        .conn()
        .query_row("SELECT status FROM run WHERE id=?1", params![run_id], |r| {
            r.get(0)
        })
        .optional()?
        .ok_or_else(|| anyhow::anyhow!("找不到这件事"))
}

/// 暂停 / 继续 one waiting run.
pub fn hold_run(store: &Store, run_id: &str, held: bool) -> Result<()> {
    match run_status(store, run_id)?.as_str() {
        "queued" | "yielded" => {}
        "running" => bail!("正在做，暂停不了：等它做完，或者接管这部手机"),
        "waiting" => bail!("它在等你处理「需要你」里的事"),
        _ => bail!("这件事已经结束了"),
    }
    store.conn().execute(
        "UPDATE run SET held=?2 WHERE id=?1",
        params![run_id, held as i64],
    )?;
    Ok(())
}

/// 取消 one run that hasn't started (or waits for you).
pub fn cancel_run(store: &Store, run_id: &str) -> Result<()> {
    match run_status(store, run_id)?.as_str() {
        "queued" | "yielded" | "waiting" => {}
        "running" => bail!("正在做，取消不了：等它做完，或者接管这部手机"),
        _ => bail!("这件事已经结束了"),
    }
    let now = now_ms();
    let mut conn = store.conn();
    let c = conn.transaction()?;
    let changed = c.execute(
        "UPDATE run SET status='cancelled', ended_at=?2, error='你取消了', held=0 WHERE id=?1 AND status IN ('queued','yielded','waiting')",
        params![run_id, now],
    )?;
    ensure!(changed == 1, "执行状态已变化，请刷新后再试");
    // A「需要你」waiting on it is moot now.
    c.execute(
        "UPDATE ask SET status='dismissed', resolved_at=?2 WHERE run_id=?1 AND status='open'",
        params![run_id, now],
    )?;
    crate::publish::restore_after_cancel(&c, run_id, now)?;
    c.commit()?;
    Ok(())
}

/// 延后 a run to `at` (also takes it off hold). Started-by-hand runs keep running at night.
pub fn delay_run(store: &Store, run_id: &str, at: i64) -> Result<()> {
    match run_status(store, run_id)?.as_str() {
        "queued" | "yielded" => {}
        "running" => bail!("正在做，延后不了"),
        "waiting" => bail!("它在等你处理「需要你」里的事"),
        _ => bail!("这件事已经结束了"),
    }
    ensure!(at > now_ms() - 60_000, "时间已经过了");
    ensure!(at < now_ms() + 30 * 86_400_000, "最多延后 30 天");
    let mut conn = store.conn();
    let tx = conn.transaction()?;
    let changed = tx.execute(
        "UPDATE run SET planned_at=?2, held=0 WHERE id=?1 AND status IN ('queued','yielded')",
        params![run_id, at],
    )?;
    ensure!(changed == 1, "执行状态已变化，请刷新后再试");
    tx.execute(
        "UPDATE content SET planned_at=?2 WHERE run_id=?1 AND status='scheduled'",
        params![run_id, at],
    )?;
    tx.commit()?;
    Ok(())
}

/// 暂停 / 恢复 a 日常. Pausing also takes its waiting runs out of the queue.
pub fn set_job_enabled(store: &Store, job_id: &str, on: bool) -> Result<()> {
    let c = store.conn();
    let n = c.execute("UPDATE job SET enabled=?2, next_at=CASE WHEN ?2 = 1 THEN NULL ELSE next_at END WHERE id=?1", params![job_id, on as i64])?;
    ensure!(n == 1, "找不到这件日常");
    if !on {
        c.execute(
            "UPDATE run SET status='cancelled', ended_at=?2, error='日常已暂停' WHERE job_id=?1 AND status IN ('queued','yielded') AND manual=0",
            params![job_id, now_ms()],
        )?;
    }
    Ok(())
}

/// Change a 日常's 节奏 (e.g. `every 2h jitter 15m`, `at 09:00,20:00`); the next run is planned
/// from the new schedule.
pub fn set_job_schedule(store: &Store, job_id: &str, schedule: &str) -> Result<()> {
    let schedule = schedule.trim();
    Schedule::parse(schedule).map_err(|e| anyhow::anyhow!("节奏写得不对：{e}"))?;
    let c = store.conn();
    let n = c.execute(
        "UPDATE job SET schedule=?2, next_at=NULL WHERE id=?1",
        params![job_id, schedule],
    )?;
    ensure!(n == 1, "找不到这件日常");
    // Runs queued from the old schedule (not started, not by hand) go; the new one plans afresh.
    c.execute(
        "UPDATE run SET status='cancelled', ended_at=?2, error='节奏改了' WHERE job_id=?1 AND status='queued' AND manual=0 AND checkpoint IS NULL AND held=0",
        params![job_id, now_ms()],
    )?;
    Ok(())
}

/// Delete a 日常 (its history stays; waiting runs are cancelled).
pub fn delete_job(store: &Store, job_id: &str) -> Result<()> {
    let c = store.conn();
    let running: bool = c.query_row(
        "SELECT EXISTS(SELECT 1 FROM run WHERE job_id=?1 AND status='running')",
        params![job_id],
        |r| r.get(0),
    )?;
    ensure!(!running, "它正在做，等这次做完再删");
    c.execute(
        "UPDATE run SET status='cancelled', ended_at=?2, error='日常已删除' WHERE job_id=?1 AND status IN ('queued','yielded','waiting')",
        params![job_id, now_ms()],
    )?;
    let n = c.execute("DELETE FROM job WHERE id=?1", params![job_id])?;
    ensure!(n == 1, "找不到这件日常");
    Ok(())
}

pub(crate) const FAILURE_PAUSE: &str = "这个号连续失败，已暂停";

/// Resuming also resets the failure streak when the reminder was skipped earlier.
pub fn resume_account(store: &Store, account_id: &str) -> Result<()> {
    let mut c = store.conn();
    let tx = c.transaction()?;
    let n = tx.execute(
        "UPDATE account SET status='ok', status_note='' WHERE id=?1 AND status='paused'",
        params![account_id],
    )?;
    ensure!(n == 1, "这个账号没有暂停");
    tx.execute(
        "UPDATE ask SET status='done', resolved_at=?2
         WHERE account_id=?1 AND kind='decide' AND title=?3 AND
           (status='open' OR (status='dismissed' AND id=(
              SELECT id FROM ask WHERE account_id=?1 AND kind='decide' AND title=?3
              ORDER BY created_at DESC, rowid DESC LIMIT 1)))",
        params![account_id, now_ms(), FAILURE_PAUSE],
    )?;
    tx.commit()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn store() -> (Store, String) {
        let s = Store::memory().unwrap();
        let a = s.add_phone_account("P1", "cn", "@树语").unwrap();
        crate::orchestrator::ensure_job(
            &s,
            &a,
            "xhs.read_stats",
            "at 07:30,19:30",
            30,
            crate::policy::Trust::Auto,
        )
        .unwrap();
        (s, a)
    }

    fn job(s: &Store) -> String {
        s.conn()
            .query_row("SELECT id FROM job LIMIT 1", [], |r| r.get(0))
            .unwrap()
    }

    fn run(s: &Store, a: &str, id: &str, status: &str, job: Option<&str>) {
        s.conn()
            .execute(
                "INSERT INTO run(id, job_id, account_id, phone_id, skill_id, skill_version, priority, status, planned_at) VALUES (?1, ?2, ?3, 'P1', 'xhs.read_stats', 1, 30, ?4, ?5)",
                params![id, job, a, status, now_ms()],
            )
            .unwrap();
    }

    #[test]
    fn waiting_run_names_its_own_open_interruption() {
        let (s, a) = store();
        run(&s, &a, "r1", "waiting", None);
        s.conn()
            .execute_batch(
                "INSERT INTO ask(id,kind,run_id,title,status,created_at) VALUES
                 ('a','login','r1','请重新登录','open',1),
                 ('b','verify','r1','已完成的验证','done',2),
                 ('c','verify',NULL,'其他任务','open',3)",
            )
            .unwrap();
        let tasks = assigned(&s, None, None).unwrap();
        assert_eq!(tasks.upcoming[0].blocked.as_deref(), Some("请重新登录"));
    }

    #[test]
    fn task_and_its_execution_appear_once_under_the_bound_account() -> Result<()> {
        let (s, account) = store();
        let thread = crate::chat::new_thread(&s, "任务", &[])?;
        let id = crate::phone_task::create_for_account(
            &s,
            &thread,
            "m",
            Some(&account),
            "P1",
            "搜索",
            None,
        )?;
        let snapshot = || assigned(&s, Some(&account), Some("P1")).unwrap();
        assert_eq!(snapshot().one_offs[0].status, "queued");
        let session = crate::phone_task::TaskSession::begin(&s, &id, "app", 0., 480)?;
        assert!(snapshot().upcoming.is_empty());
        assert_eq!(snapshot().one_offs[0].status, "running");
        session.finish(Ok(serde_json::json!({"outcome":"aborted"})))?;
        assert_eq!(snapshot().one_offs[0].status, "stopped");
        assert!(snapshot().upcoming.is_empty());
        Ok(())
    }

    #[test]
    fn terminal_errand_does_not_keep_a_waiting_parent_run_in_upcoming() -> Result<()> {
        let (s, account) = store();
        let thread = crate::chat::new_thread(&s, "任务", &[])?;
        let id = crate::phone_task::create_for_account(
            &s,
            &thread,
            "m",
            Some(&account),
            "P1",
            "搜索",
            None,
        )?;
        let session = crate::phone_task::TaskSession::begin(&s, &id, "app", 0., 480)?;
        let run_id = session.run_id().to_owned();
        s.conn().execute(
            "UPDATE errand SET status='stopped', ended_at=?2, error='任务已结束' WHERE id=?1",
            params![id, now_ms()],
        )?;
        s.conn().execute(
            "UPDATE run SET status='waiting', ended_at=NULL WHERE id=?1",
            [&run_id],
        )?;
        assert!(
            assigned(&s, Some(&account), Some("P1"))?
                .upcoming
                .is_empty()
        );
        let status: String =
            s.conn()
                .query_row("SELECT status FROM run WHERE id=?1", [&run_id], |row| {
                    row.get(0)
                })?;
        assert_eq!(status, "cancelled");
        Ok(())
    }

    #[test]
    fn only_live_help_questions_are_in_the_task_snapshot() {
        let (s, _) = store();
        let thread = crate::chat::new_thread(&s, "t", &[]).unwrap();
        let id = crate::phone_task::create(&s, &thread, "m", "P1", "搜索", None).unwrap();
        for (status, kind, expected) in [
            ("asking", "ask", Some("哪个城市？")),
            ("need_you", "need_you", Some("哪个城市？")),
            ("asking", "commit", None),
            ("running", "ask", None),
        ] {
            let question = serde_json::json!({"kind":kind,"text":"哪个城市？"});
            s.conn()
                .execute(
                    "UPDATE errand SET status=?2, question=?3 WHERE id=?1",
                    params![id, status, question.to_string()],
                )
                .unwrap();
            let tasks = assigned(&s, None, None).unwrap();
            assert_eq!(tasks.one_offs[0].question.as_deref(), expected);
        }
    }

    #[test]
    fn hold_delay_cancel() {
        let (s, a) = store();
        run(&s, &a, "r1", "queued", None);
        run(&s, &a, "r2", "running", None);
        hold_run(&s, "r1", true).unwrap();
        let t = assigned(&s, Some(&a), None).unwrap();
        assert_eq!(t.upcoming[0].id, "r2", "running first");
        assert_eq!(t.upcoming[1].blocked.as_deref(), Some("你暂停了"));
        assert!(hold_run(&s, "r2", true).is_err(), "running can't be held");
        let later = now_ms() + 3_600_000;
        delay_run(&s, "r1", later).unwrap();
        let r1 = assigned(&s, Some(&a), None)
            .unwrap()
            .upcoming
            .into_iter()
            .find(|r| r.id == "r1")
            .unwrap();
        assert_eq!(
            (r1.planned_at, r1.held),
            (Some(later), false),
            "delay also resumes"
        );
        assert!(delay_run(&s, "r1", now_ms() - 3_600_000).is_err());
        cancel_run(&s, "r1").unwrap();
        assert!(cancel_run(&s, "r1").is_err(), "already over");
        assert!(cancel_run(&s, "r2").is_err());
        assert_eq!(assigned(&s, None, Some("P1")).unwrap().upcoming.len(), 1);
    }

    #[test]
    fn paused_account_shows_why_and_resumes() {
        let (s, a) = store();
        run(&s, &a, "r1", "queued", None);
        s.conn().execute("UPDATE account SET status='paused', status_note='连续 3 次失败：找不到按钮' WHERE id=?1", params![a]).unwrap();
        s.conn().execute("INSERT INTO ask(id, kind, account_id, phone_id, title) VALUES ('k1', 'decide', ?1, 'P1', '这个号连续失败，已暂停')", params![a]).unwrap();
        let t = assigned(&s, None, None).unwrap();
        assert_eq!(t.paused.len(), 1);
        assert!(
            t.upcoming[0]
                .blocked
                .as_deref()
                .unwrap()
                .starts_with("账号已暂停：连续 3 次失败")
        );
        resume_account(&s, &a).unwrap();
        let t = assigned(&s, None, None).unwrap();
        assert!(t.paused.is_empty() && t.upcoming[0].blocked.is_none());
        assert!(
            crate::view::asks(&s).unwrap().is_empty(),
            "its ask is closed"
        );
        assert!(resume_account(&s, &a).is_err());
    }

    #[test]
    fn jobs_pause_reschedule_delete() {
        let (s, a) = store();
        let j = job(&s);
        run(&s, &a, "r1", "queued", Some(&j));
        set_job_enabled(&s, &j, false).unwrap();
        let t = assigned(&s, Some(&a), None).unwrap();
        assert!(!t.jobs[0].enabled);
        assert!(t.upcoming.is_empty(), "its queued run went with it");
        set_job_enabled(&s, &j, true).unwrap();
        assert!(set_job_schedule(&s, &j, "whenever").is_err());
        set_job_schedule(&s, &j, "every 3h jitter 10m").unwrap();
        assert_eq!(
            assigned(&s, Some(&a), None).unwrap().jobs[0].schedule,
            "every 3h jitter 10m"
        );
        run(&s, &a, "r2", "running", Some(&j));
        assert!(delete_job(&s, &j).is_err(), "not while it runs");
        s.conn()
            .execute("UPDATE run SET status='done' WHERE id='r2'", [])
            .unwrap();
        delete_job(&s, &j).unwrap();
        assert!(assigned(&s, Some(&a), None).unwrap().jobs.is_empty());
    }
}
