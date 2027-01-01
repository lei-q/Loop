//! Bounded, inspectable planning. Background work never grants write access to a phone.
use super::*;
use crate::cycle::monitor::signal;
#[derive(Default, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Plan {
    pub account_id: String,
    pub revision: i64,
    /// The platform-specific collector used by this plan, for example
    /// `xhs.read_stats` or `douyin.read_stats`.
    pub skill_id: String,
    pub phone_id: String,
    pub handle: String,
    pub goal: String,
    pub focus: String,
    pub enabled: bool,
    pub collect: bool,
    pub research: bool,
    pub research_web: bool,
    pub hours: i64,
    pub next_at: i64,
    pub last_run: String,
    pub reason: String,
    pub baseline: Option<i64>,
    pub strategy: String,
    pub failures: i64,
    pub started_at: i64,
    pub target: Option<i64>,
    pub checked_run: String,
    pub awaiting_data: bool,
    pub sunday_review: bool,
}
pub(crate) fn plan(c: &Connection, account: &str) -> Result<Option<Plan>> {
    let data: Option<String> = c
        .query_row(
            "SELECT data FROM cycle_plan WHERE account_id=?1",
            [account],
            |r| r.get(0),
        )
        .optional()?;
    data.map(|row| Ok(serde_json::from_str(&row)?)).transpose()
}
/// A single read-only projection for the conversation and scheduled reviews.
/// A plan describes previous decisions. Only the scheduler can start a cycle.
pub(crate) fn operating_state(c: &Connection, account: &str) -> Result<Option<Value>> {
    let Some(p) = plan(c, account)? else {
        return Ok(None);
    };
    let current: bool = c.query_row(
        "SELECT EXISTS(SELECT 1 FROM account WHERE id=?1 AND removed_at IS NULL
         AND phone_id=?2 AND handle=?3 AND goal=?4 AND status NOT IN ('paused','bad'))",
        params![account, p.phone_id, p.handle, p.goal],
        |r| r.get(0),
    )?;
    let enabled = p.enabled && current && crate::spaces::has(c, "ops", "monitor")?;
    let last: Option<String> = c
        .query_row(
            "SELECT status FROM run WHERE account_id=?1 AND id=?2",
            params![account, p.last_run],
            |r| r.get(0),
        )
        .optional()?;
    Ok(Some(json!({
        "revision": p.revision, "enabled": enabled,
        "goal": p.goal, "focus": p.focus, "target": p.target, "baseline": p.baseline,
        "hours": p.hours, "nextAt": (enabled && p.next_at > 0).then_some(p.next_at),
        "awaitingData": p.awaiting_data, "lastCollection": last,
        "collect": enabled && p.collect,
        "research": enabled && p.research && crate::spaces::has(c, "ops", "insights")?,
        "strategy": p.strategy.chars().take(240).collect::<String>()
    })))
}
pub(super) fn save(c: &Connection, p: &Plan) -> Result<()> {
    c.execute("INSERT INTO cycle_plan(account_id,data) VALUES(?1,?2) ON CONFLICT(account_id) DO UPDATE SET data=excluded.data",params![p.account_id,serde_json::to_string(p)?])?;
    Ok(())
}
fn metric(c: &Connection, id: &str, focus: &str) -> Result<(Option<i64>, Option<i64>)> {
    let Some(snap) = monitor::snapshot(c, id)? else {
        return Ok((None, None));
    };
    let v = if focus == "followers" {
        snap.followers
    } else {
        let vals = snap
            .posts
            .iter()
            .filter(|p| p.read_at.unwrap_or(snap.at) == snap.at)
            .filter_map(|p| match focus {
                "saves" => p.saves,
                "comments" => p.comments,
                _ => monitor::total(p),
            })
            .collect::<Vec<_>>();
        crate::stats::median(vals).map(|n| n.round() as i64)
    };
    Ok((v, Some(snap.at)))
}
fn cancel_queued(c: &Connection, p: &Plan, now: i64) -> Result<()> {
    c.execute("UPDATE run SET status='cancelled',ended_at=?2,error='长期计划已调整或暂停' WHERE id=?1 AND status IN ('queued','yielded')",params![p.last_run,now])?;
    Ok(())
}
pub(crate) fn on_remove(c: &Connection) -> Result<()> {
    let mut st = c.prepare("SELECT account_id FROM cycle_plan")?;
    let accounts = st
        .query_map([], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for id in accounts {
        if let Some(mut p) = plan(c, &id)?
            && p.enabled
        {
            cancel_queued(c, &p, now_ms())?;
            p.enabled = false;
            p.revision += 1;
            p.reason = "社媒运营空间已移除，重新启用需要确认".into();
            save(c, &p)?;
        }
    }
    Ok(())
}
pub fn configure(
    s: &Store,
    account: &str,
    revision: i64,
    goal: &str,
    focus: &str,
    hours: i64,
    collect: bool,
    enabled: bool,
    target: Option<i64>,
) -> Result<Plan> {
    configure_research(
        s, account, revision, goal, focus, hours, collect, enabled, target, None,
    )
}

pub(crate) fn configure_research(
    s: &Store,
    account: &str,
    revision: i64,
    goal: &str,
    focus: &str,
    hours: i64,
    collect: bool,
    enabled: bool,
    target: Option<i64>,
    research: Option<(bool, bool)>,
) -> Result<Plan> {
    let now = now_ms();
    let mut conn = s.conn();
    let tx = conn.transaction()?;
    let old = plan(&tx, account)?;
    ensure!(
        old.as_ref().map_or(0, |p| p.revision) == revision,
        "计划已更新，请重新核对"
    );
    if let Some(p) = &old {
        cancel_queued(&tx, p, now)?;
    }
    let mut p = if enabled {
        ensure!(
            crate::spaces::has(&tx, "ops", "monitor")?,
            "请先安装社媒运营空间"
        );
        ensure!(
            !goal.trim().is_empty() && goal.chars().count() <= 500,
            "请提供不超过 500 字的目标"
        );
        ensure!(
            [12, 24, 48, 72, 168].contains(&hours)
                && matches!(focus, "followers" | "engagement" | "comments" | "saves"),
            "不支持的指标或复盘频率"
        );
        let (phone_id, handle, platform): (String, String, String) = tx
            .query_row(
                "SELECT phone_id,handle,platform FROM account WHERE id=?1 AND removed_at IS NULL",
                [account],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?
            .context("账号不存在或已移除")?;
        let skill_id = format!("{platform}.read_stats");
        let (research, web) = research.unwrap_or_else(|| {
            old.as_ref()
                .filter(|p| p.goal == goal.trim())
                .map(|p| (p.research, p.research_web))
                .unwrap_or_default()
        });
        ensure!(
            target.is_none_or(|n| (1..=1_000_000_000_000).contains(&n)),
            "目标数值应为正整数"
        );
        let (baseline, _) = metric(&tx, account, focus)?;
        tx.execute(
            "UPDATE account SET goal=?2 WHERE id=?1",
            params![account, goal.trim()],
        )?;
        Plan {
            account_id: account.into(),
            phone_id,
            handle,
            skill_id,
            goal: goal.trim().into(),
            focus: focus.into(),
            enabled: true,
            collect,
            research,
            research_web: research && web,
            hours,
            next_at: now,
            baseline,
            target,
            started_at: now,
            strategy: "等待首轮观测".into(),
            ..Plan::default()
        }
    } else {
        let mut previous = old.context("尚未设置计划")?;
        previous.enabled = false;
        previous.reason = "已手动暂停".into();
        previous
    };
    p.revision = revision + 1;
    save(&tx, &p)?;
    tx.commit()?;
    Ok(p)
}
fn pause(c: &Connection, p: &mut Plan, why: &str, now: i64) -> Result<()> {
    cancel_queued(c, p, now)?;
    p.enabled = false;
    p.reason = why.into();
    p.revision += 1;
    signal(
        c,
        "ops",
        &p.account_id,
        &format!("pause:{}", p.revision),
        "alert",
        "长期计划已暂停",
        why,
        now,
    )?;
    save(c, p)
}

pub(super) fn advance(c: &Connection, id: &str, goal: &str, ok: bool, now: i64) -> Result<()> {
    let Some(mut p) = plan(c, id)? else {
        return Ok(());
    };
    if !p.enabled {
        return Ok(());
    }
    let bound:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM account WHERE id=?1 AND handle=?2 AND phone_id=?3 AND removed_at IS NULL)",params![id,p.handle,p.phone_id],|r|r.get(0))?;
    if !bound || p.goal != goal {
        return pause(c, &mut p, "目标或账号绑定已经变更，请重新确认范围", now);
    }
    if p.skill_id.is_empty() {
        let platform: String =
            c.query_row("SELECT platform FROM account WHERE id=?1", [id], |r| {
                r.get(0)
            })?;
        p.skill_id = format!("{platform}.read_stats");
    }
    if !ok {
        cancel_queued(c, &p, now)?;
        return Ok(());
    }
    let due = p.next_at <= now;
    let mut resolved = false;
    if !p.last_run.is_empty() && p.last_run != p.checked_run {
        let run: String = c
            .query_row("SELECT status FROM run WHERE id=?1", [&p.last_run], |r| {
                r.get(0)
            })
            .optional()?
            .unwrap_or_default();
        if matches!(run.as_str(), "done" | "failed" | "cancelled") {
            p.checked_run = p.last_run.clone();
            resolved = true;
        }
        if run == "failed" {
            p.failures += 1;
        } else if run == "done" {
            p.failures = 0;
        }
        if p.failures >= 2 {
            return pause(
                c,
                &mut p,
                "自动采集连续失败两次，请检查设备、登录状态或权限",
                now,
            );
        }
    }
    if !due && !p.awaiting_data && !resolved {
        return Ok(());
    }
    let (value, read_at) = metric(c, id, &p.focus)?;
    let label = match p.focus.as_str() {
        "followers" => "粉丝",
        "comments" => "单篇评论中位数",
        "saves" => "单篇收藏中位数",
        _ => "单篇赞评藏中位数",
    };
    let previous:Option<String>=c.query_row("SELECT data FROM cycle_review WHERE account_id=?1 AND created_at>=?2 ORDER BY created_at DESC LIMIT 1",params![id,p.started_at],|r|r.get(0)).optional()?;
    let last = previous
        .map(|s| serde_json::from_str::<Value>(&s))
        .transpose()?;
    let fresh = value.is_some()
        && read_at.is_some_and(|t| {
            t <= now
                && now - t <= p.hours * H
                && last
                    .as_ref()
                    .and_then(|l| l["readAt"].as_i64())
                    .is_none_or(|a| t > a)
        });
    if !due && (!p.awaiting_data || !fresh) {
        if resolved {
            save(c, &p)?
        }
        return Ok(());
    }
    if fresh && p.baseline.is_none() {
        p.baseline = value;
    }
    let reached = fresh && p.target.zip(value).is_some_and(|(target, v)| v >= target);
    let prior = last
        .as_ref()
        .and_then(|l| l["value"].as_i64())
        .or(p.baseline);
    let delta = value.zip(prior).filter(|_| fresh).map(|(x, y)| x - y);
    let mut action = if p.collect {
        "复用已有采集安排"
    } else {
        "等待下一次已授权的数据采集"
    };
    if reached {
        action = "已达到本轮数值目标，计划自动暂停";
        p.enabled = false;
        p.reason = action.into();
        p.revision += 1;
        cancel_queued(c, &p, now)?;
    } else if !due {
        action = "已用最新采集结果完成复盘";
    } else if p.collect {
        let busy:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM job WHERE account_id=?1 AND skill_id=?2 AND enabled=1 AND schedule<>'manual')
      OR EXISTS(SELECT 1 FROM run WHERE account_id=?1 AND skill_id=?2 AND status IN ('queued','yielded','waiting','running'))",params![id, p.skill_id],|r|r.get(0))?;
        if !busy {
            let run = new_id("run");
            c.execute("INSERT INTO run(id,account_id,phone_id,skill_id,skill_version,priority,planned_at,manual)
          VALUES(?1,?2,?3,?4,coalesce((SELECT current FROM skill WHERE id=?4),0),?5,?6,0)",
          params![run,id,p.phone_id,p.skill_id,crate::orchestrator::PRIO_READ,now])?;
            p.last_run = run;
            action = "已排队读取主页数据，遵守手机作息";
        }
    }
    p.strategy = match (fresh, value, delta) {
        (true, Some(v), Some(change)) => format!("{label} {v}，较上次 {change:+}。"),
        (true, Some(v), None) => format!("{label}基线 {v}。"),
        _ => format!("缺少新{label}数据。{action}。"),
    };
    if let Some((target, current)) = p.target.zip(value).filter(|_| fresh) {
        let goal_note = if reached {
            format!("已达到目标 {target}，本轮暂停。")
        } else {
            format!("距目标 {target} 还差 {}。", target - current)
        };
        p.strategy = format!("{goal_note} {}", p.strategy);
    }
    if reached {
        signal(
            c,
            "ops",
            id,
            &format!("reached:{}", p.started_at),
            "strategy",
            "目标已达到，是否继续下一轮？",
            &p.strategy,
            now,
        )?;
    }
    let review = new_id("rev");
    p.awaiting_data = due && p.enabled && (p.collect || !fresh);
    if due {
        p.next_at = next_review(c, &p, now)?;
    }
    let source_run: Option<String> = c
        .query_row(
            "SELECT r.id FROM snapshot s JOIN run r ON s.run_id=r.id AND r.account_id=s.account_id
         WHERE s.account_id=?1 AND s.at=?2 AND r.phone_id=?3",
            params![id, read_at, p.phone_id],
            |r| r.get(0),
        )
        .optional()?;
    let report = json!({"id":review,"accountId":id,"goal":goal,"at":now,"nextAt":p.next_at,"readAt":read_at,"label":label,
   "target":p.target,"fresh":fresh,"value":value,"delta":delta,"baseline":p.baseline,"strategy":p.strategy,"action":action,"runId":source_run.unwrap_or_default()});
    c.execute(
        "INSERT INTO cycle_review(id,account_id,created_at,data) VALUES(?1,?2,?3,?4)",
        params![review, id, now, report.to_string()],
    )?;
    if !reached && delta.is_some_and(|d| d < 0) {
        signal(
            c,
            "ops",
            id,
            &format!("strategy:{}", read_at.unwrap_or(now)),
            "strategy",
            &format!("{label}较上轮下降 {}", -delta.unwrap_or(0)),
            &p.strategy,
            now,
        )?;
    }
    save(c, &p)
}

/// The routine editor may change cadence, never the account's goal or collection rights.
pub(crate) fn set_routine_review(
    c: &Connection,
    account: &str,
    hours: i64,
    enabled: bool,
    now: i64,
) -> Result<()> {
    ensure!([12, 24, 48, 72, 168].contains(&hours), "不支持的复盘频率");
    let mut p = if let Some(p) = plan(c, account)? {
        p
    } else {
        ensure!(enabled, "尚未设置复盘");
        let (phone_id, handle, goal): (String, String, String) = c.query_row(
            "SELECT phone_id,handle,coalesce(goal,'') FROM account WHERE id=?1 AND removed_at IS NULL",
            [account], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?)))?;
        Plan {
            account_id: account.into(),
            phone_id,
            handle,
            skill_id: "xhs.read_stats".into(),
            started_at: now,
            goal,
            focus: "engagement".into(),
            baseline: metric(c, account, "engagement")?.0,
            ..Plan::default()
        }
    };
    if enabled {
        ensure!(
            crate::spaces::has(c, "ops", "monitor")?,
            "请先安装社媒运营空间"
        );
        ensure!(
            !p.collect || p.enabled || p.reason == "日常托管暂停",
            "请先在目标与复盘中核对采集授权"
        );
        p.reason.clear();
        p.sunday_review = hours == 168;
        p.hours = hours;
        p.next_at = next_review(c, &p, now)?;
    } else {
        cancel_queued(c, &p, now)?;
        p.reason = "日常托管暂停".into();
    }
    p.enabled = enabled;
    p.hours = hours;
    p.revision += 1;
    save(c, &p)
}

fn next_review(c: &Connection, p: &Plan, now: i64) -> Result<i64> {
    if !p.sunday_review || p.hours != 168 {
        return Ok(now + p.hours * H);
    }
    let zone: String = c.query_row(
        "SELECT timezone FROM phone WHERE id=?1",
        [&p.phone_id],
        |r| r.get(0),
    )?;
    let local = now + i64::from(crate::schedule::tz_offset_min(&zone)) * 60_000;
    // Unix epoch was Thursday. Always target the next Sunday at 23:00.
    let week = 168 * H;
    Ok(now + week - (local - (3 * 24 + 23) * H).rem_euclid(week))
}
