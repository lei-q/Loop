//! Read models for the desktop UI (UI_SPEC §6): every page reads these objects and sends
//! commands; pages keep no business state of their own.

use crate::Store;
use crate::runlog::now_ms;
use anyhow::Result;
use rusqlite::OptionalExtension;
use rusqlite::params;
use serde::Serialize;
use serde_json::Value;
use std::collections::HashSet;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PhoneView {
    pub id: String,
    pub name: String,
    pub region: String,
    pub serial: String,
    pub city: Option<String>,
    pub exit_ip: Option<String>,
    pub timezone: String,
    pub timezone_offset_min: i32,
    pub quiet_from: String,
    pub quiet_to: String,
    pub persona: Option<String>,
    pub accounts: Vec<String>,
    /// What is running right now (skill title), if anything.
    pub running: Option<String>,
    pub next: Option<String>,
    pub needs_you: i64,
    /// Cloud phone code (vmaos) — its screen comes over WebRTC, not scrcpy.
    pub cloud: Option<String>,
    /// 投屏清晰度: hd (default) / sd / smooth.
    pub quality: String,
    /// Model as adb reports it when the phone was added (e.g. PFTM20).
    pub model: Option<String>,
    /// Work is waiting for this phone to come back (it dropped): since when (ms), and how long
    /// it will wait at most (seconds) before giving up.
    pub waiting_back: Option<WaitingBack>,
    pub link_state: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WaitingBack {
    pub since: u64,
    pub limit_sec: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountView {
    pub country: Option<String>,
    pub publish_zone: Option<String>,
    pub goal: String,
    pub topic: String,
    pub compared_at: Option<i64>,
    pub id: String,
    pub handle: String,
    pub platform: String,
    pub phone_id: String,
    pub persona_id: String,
    pub persona_name: String,
    pub status: String,
    pub status_note: String,
    pub followers: Option<i64>,
    pub followers_at: Option<i64>,
    /// Net change vs. the snapshot ~24 h earlier.
    pub delta: Option<i64>,
    pub week_delta: Option<i64>,
    pub previous_week_delta: Option<i64>,
    /// Followers per day for the last 7 days (missing days repeat the previous value).
    pub trend: Vec<Option<i64>>,
    pub needs_you: i64,
    /// Trust of the reply job, shown as the mode in the list.
    pub reply_trust: Option<String>,
    pub profile_bio: String,
    pub avatar_data: Option<String>,
    pub profile_updated_at: Option<i64>,
    pub profile_status: String,
    pub profile_error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AskView {
    pub id: String,
    pub kind: String,
    pub account_id: Option<String>,
    pub handle: Option<String>,
    pub phone_id: Option<String>,
    pub title: String,
    pub body: String,
    pub payload: Value,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftView {
    pub id: String,
    pub kind: String,
    pub account_id: String,
    pub handle: String,
    pub phone_id: String,
    pub context: Value,
    pub text: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JobView {
    pub agree_streak: i64,
    pub promote_after: i64,
    pub id: String,
    pub skill_id: String,
    pub schedule: String,
    pub priority: i64,
    pub trust: String,
    pub enabled: bool,
    pub next_at: Option<i64>,
    pub runs_30d: i64,
    pub ok_30d: i64,
    pub last_at: Option<i64>,
    pub params: Value,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunView {
    pub origin_thread: Option<String>,
    pub methods: Option<String>,
    pub id: String,
    pub job_id: Option<String>,
    pub skill_id: String,
    pub account_id: Option<String>,
    pub handle: Option<String>,
    pub phone_id: String,
    pub status: String,
    /// The attempt failed, but a later attempt of the same errand succeeded.
    /// It remains visible for review and is excluded from unresolved failures.
    pub recovered: bool,
    pub priority: i64,
    pub planned_at: Option<i64>,
    pub started_at: Option<i64>,
    pub ended_at: Option<i64>,
    pub error: Option<String>,
    pub cost_cny: f64,
    pub steps: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryView {
    pub id: String,
    pub kind: String,
    pub source: String,
    pub text: String,
    pub created_at: i64,
}

/// What a skill is called for the user: the built-in ones by what they do, the ones saved from
/// 交代一件事 / 示范 by the name they were given (also after they were deleted: the runs they
/// left keep their name).
pub fn skill_title(skill_id: &str) -> String {
    if skill_id == crate::sma::BROWSE_JOB {
        return "SMA · 小红书限时浏览".into();
    }
    if skill_id.starts_with("mine.") {
        return crate::teach::title_of(skill_id).unwrap_or_else(|| "我存的流程".into());
    }
    match skill_id.rsplit('.').next().unwrap_or("") {
        "reply_comments" => "回评论",
        "publish" => "发布",
        "read_stats" => "读数据",
        "warmup" => "养号",
        "morning_check" => "晨检",
        "profile_sync" => "同步账号资料",
        _ => "其他",
    }
    .into()
}

pub fn phones(store: &Store) -> Result<Vec<PhoneView>> {
    let c = store.conn();
    let mut st = c.prepare(
        "SELECT p.id, p.name, p.region, p.endpoint, p.city, p.exit_ip, p.timezone, p.quiet_from, p.quiet_to, pe.name,
           (SELECT group_concat(handle, '、') FROM account a WHERE a.phone_id = p.id AND a.removed_at IS NULL),
           (SELECT skill_id FROM run WHERE phone_id = p.id AND status = 'running' LIMIT 1),
           (SELECT skill_id || '|' || coalesce(planned_at, 0) FROM run WHERE phone_id = p.id AND status IN ('queued','yielded') ORDER BY planned_at LIMIT 1),
           (SELECT count(*) FROM ask k LEFT JOIN account a ON a.id=k.account_id
             WHERE coalesce(k.phone_id,a.phone_id)=p.id AND k.status='open') +
           (SELECT count(*) FROM draft d JOIN account a ON a.id=d.account_id
             WHERE a.phone_id=p.id AND d.status='pending'),
           p.provider, p.env, p.model,(SELECT state FROM phone_link WHERE phone_id=p.id)
         FROM phone p LEFT JOIN persona pe ON pe.id = p.persona_id WHERE p.removed_at IS NULL ORDER BY p.created_at",
    )?;
    let rows = st.query_map([], |r| {
        let ep: String = r.get(3)?;
        let next: Option<String> = r.get(12)?;
        Ok(PhoneView {
            id: r.get(0)?,
            name: r.get(1)?,
            region: r.get(2)?,
            serial: ep.split_once(':').map(|(_, s)| s.to_string()).unwrap_or(ep),
            city: r.get(4)?,
            exit_ip: r.get(5)?,
            timezone: r.get(6)?,
            timezone_offset_min: crate::schedule::tz_offset_min(&r.get::<_, String>(6)?),
            quiet_from: r.get(7)?,
            quiet_to: r.get(8)?,
            persona: r.get(9)?,
            accounts: r
                .get::<_, Option<String>>(10)?
                .map(|s| s.split('、').map(String::from).collect())
                .unwrap_or_default(),
            running: r
                .get::<_, Option<String>>(11)?
                .map(|s| skill_title(&s).to_string()),
            next: next.map(|n| skill_title(n.split('|').next().unwrap_or("")).to_string()),
            needs_you: r.get(13)?,
            cloud: match r.get::<_, Option<String>>(14)?.as_deref() {
                Some("vmaos") => serde_json::from_str::<Value>(&r.get::<_, String>(15)?)
                    .ok()
                    .and_then(|e| e["phoneCode"].as_str().map(String::from)),
                _ => None,
            },
            quality: serde_json::from_str::<Value>(&r.get::<_, String>(15)?)
                .ok()
                .and_then(|e| e["quality"].as_str().map(String::from))
                .unwrap_or_else(|| "hd".into()),
            model: r.get(16)?,
            waiting_back: None,
            link_state: r.get(17)?,
        })
    })?;
    let mut v: Vec<PhoneView> = rows.collect::<Result<_, _>>()?;
    let limit_sec = loop_device::adb::wait_back_limit().as_secs();
    for p in &mut v {
        p.waiting_back = loop_device::adb::waiting_since(&p.serial)
            .map(|since| WaitingBack { since, limit_sec });
    }
    Ok(v)
}

pub fn accounts(store: &Store) -> Result<Vec<AccountView>> {
    let now = now_ms();
    let ids: Vec<(String, String)> = {
        let c = store.conn();
        let mut st = c.prepare(
            "SELECT id, coalesce(goal,'') FROM account WHERE removed_at IS NULL ORDER BY created_at",
        )?;
        st.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<Result<_, _>>()?
    };
    let mut out = vec![];
    for (id, goal) in ids {
        let c = store.conn();
        let (handle, platform, phone_id, persona_id, persona_name, status, note, topic, profile_bio, avatar_data, profile_updated_at, profile_status, profile_error, country, publish_zone): (String, String, String, String, String, String, String, String, String, Option<String>, Option<i64>, String, Option<String>, Option<String>, Option<String>) = c.query_row(
            "SELECT a.handle, a.platform, a.phone_id, a.persona_id, coalesce(p.name, ''), a.status, a.status_note, coalesce(a.topic, ''), coalesce(a.profile_bio, ''), a.avatar_data, a.profile_updated_at, coalesce(a.profile_status, 'pending'), a.profile_error, a.country, coalesce(a.publish_zone, ph.timezone)
             FROM account a LEFT JOIN phone ph ON ph.id = a.phone_id LEFT JOIN persona p ON p.id = a.persona_id WHERE a.id = ?1",
            params![id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?, r.get(7)?, r.get(8)?, r.get(9)?, r.get(10)?, r.get(11)?, r.get(12)?, r.get(13)?, r.get(14)?)),
        )?;
        let snaps: Vec<(i64, Option<i64>)> = {
            let mut st = c.prepare(
                "SELECT at, followers FROM snapshot WHERE account_id = ?1 AND at BETWEEN ?2 AND ?3 ORDER BY at",
            )?;
            st.query_map(params![id, now - 16 * 86_400_000, now], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })?
            .collect::<Result<_, _>>()?
        };
        let latest = match snaps.iter().rev().find(|(_, f)| f.is_some()).copied() {
            Some(sample) => Some(sample),
            None => c.query_row(
                "SELECT at,followers FROM snapshot WHERE account_id=?1 AND followers IS NOT NULL AND at<=?2 ORDER BY at DESC LIMIT 1",
                params![id,now], |r| Ok((r.get(0)?,r.get(1)?)),
            ).optional()?,
        };
        // Compare actual samples roughly a day apart. An old sample must not
        // count as both endpoints or stand in for today's measurement.
        let hour = 3_600_000;
        let day_ago = latest
            .filter(|(at, _)| (0..24 * hour).contains(&(now - at)))
            .and_then(|(end, _)| {
                snaps
                    .iter()
                    .filter(|(at, f)| f.is_some() && (18 * hour..=30 * hour).contains(&(end - at)))
                    .min_by_key(|(at, _)| (end - at - 24 * hour).abs())
                    .copied()
            });
        // Only compare observed, similarly timed readings. Never extrapolate a partial week.
        let weekly = |weeks: i64| {
            let (end, _) = latest.filter(|(at, _)| (0..24 * hour).contains(&(now - at)))?;
            let target = end - weeks * 7 * 24 * hour;
            snaps
                .iter()
                .filter(|(at, f)| f.is_some() && (at - target).abs() <= 12 * hour)
                .min_by_key(|(at, _)| (at - target).abs())
                .and_then(|(_, f)| *f)
        };
        let mut trend = vec![];
        for d in (0..7).rev() {
            let end = now - d * 86_400_000;
            // Never copy an old reading into a day without a measurement.
            trend.push(
                snaps
                    .iter()
                    .rev()
                    .find(|(at, f)| f.is_some() && *at <= end && *at > end - 86_400_000)
                    .and_then(|(_, f)| *f),
            );
        }
        let needs: i64 = c.query_row(
            "SELECT (SELECT count(*) FROM ask WHERE account_id=?1 AND status='open') + (SELECT count(*) FROM draft WHERE account_id=?1 AND status='pending')",
            params![id],
            |r| r.get(0),
        )?;
        let trust: Option<String> =
            c.query_row("SELECT trust FROM job WHERE account_id=?1 AND skill_id LIKE '%reply_comments' LIMIT 1", params![id], |r| r.get(0)).ok();
        out.push(AccountView {
            country,
            publish_zone,
            goal,
            topic,
            compared_at: day_ago.map(|(at, _)| at),
            id,
            handle,
            platform,
            phone_id,
            persona_id,
            persona_name,
            status,
            status_note: note,
            followers: latest.and_then(|(_, f)| f),
            followers_at: latest.map(|(at, _)| at),
            delta: match (latest, day_ago) {
                (Some((_, Some(a))), Some((_, Some(b)))) => Some(a - b),
                _ => None,
            },
            week_delta: latest
                .and_then(|(_, f)| f)
                .zip(weekly(1))
                .map(|(a, b)| a - b),
            previous_week_delta: weekly(1).zip(weekly(2)).map(|(a, b)| a - b),
            trend,
            needs_you: needs,
            reply_trust: trust,
            profile_bio,
            avatar_data,
            profile_updated_at,
            profile_status,
            profile_error,
        });
    }
    // 异常和等你的在上面，正常的在下面 (UI_SPEC §5.6).
    let rank = |a: &AccountView| match a.status.as_str() {
        "hot" => 0,
        "bad" | "paused" => 1,
        _ if a.needs_you > 0 => 2,
        "need" => 2,
        "new" => 4,
        _ => 3,
    };
    out.sort_by_key(|a| (rank(a), a.handle.clone()));
    Ok(out)
}

pub fn asks(store: &Store) -> Result<Vec<AskView>> {
    let c = store.conn();
    let mut st = c.prepare(
        "SELECT k.id, k.kind, k.account_id, a.handle, coalesce(k.phone_id, a.phone_id), k.title, k.body, k.payload, k.created_at
         FROM ask k LEFT JOIN account a ON a.id = k.account_id WHERE k.status = 'open'
         ORDER BY CASE k.kind WHEN 'pay' THEN 0 WHEN 'verify' THEN 0 WHEN 'face' THEN 0 WHEN 'login' THEN 1 ELSE 2 END, k.created_at",
    )?;
    let rows = st.query_map([], |r| {
        let mut ask = AskView {
            id: r.get(0)?,
            kind: r.get(1)?,
            account_id: r.get(2)?,
            handle: r.get(3)?,
            phone_id: r.get(4)?,
            title: r.get(5)?,
            body: r.get(6)?,
            payload: serde_json::from_str(&r.get::<_, String>(7)?).unwrap_or(Value::Null),
            created_at: r.get(8)?,
        };
        // Older pause reminders have an empty payload. Keep the UI independent of the title.
        if ask.kind == "decide"
            && ask.title == crate::tasks::FAILURE_PAUSE
            && ask.payload.is_object()
        {
            ask.payload["failurePause"] = Value::Bool(true);
        }
        Ok(ask)
    })?;
    let rows = rows.collect::<Result<Vec<_>, _>>()?;
    let mut seen_identity = HashSet::new();
    Ok(rows
        .into_iter()
        .filter(|ask| {
            let identity = ask.payload.get("issue").and_then(Value::as_str)
                == Some("identity_mismatch")
                || ask.body.contains("身份不符")
                || ask.body.contains("身份不一致")
                || ask.body.contains("不一致");
            if !identity {
                return true;
            }
            let key = format!("{:?}|{:?}|{}", ask.account_id, ask.phone_id, ask.kind);
            seen_identity.insert(key)
        })
        .collect())
}

/// Bookmarks, not approvals. Only IDs of still-open rows are returned.
pub fn desktop_bookmarks(store: &Store, change: Option<(&str, bool)>) -> Result<Vec<String>> {
    let c = store.conn();
    let sql = "SELECT value FROM setting WHERE key='today.desktop.v1'";
    let mut ids: Vec<String> = c
        .query_row(sql, [], |r| r.get::<_, String>(0))
        .optional()?
        .map(|s| serde_json::from_str(&s))
        .transpose()?
        .unwrap_or_default();
    if ids.is_empty() && change.is_none() {
        return Ok(ids);
    }
    let mut open = c.prepare(
        "SELECT EXISTS(SELECT 1 FROM ask WHERE id=?1 AND status='open'
         UNION ALL SELECT 1 FROM draft WHERE id=?1 AND status='pending')",
    )?;
    let mut active = Vec::new();
    for id in ids.drain(..) {
        if open.query_row([&id], |r| r.get::<_, bool>(0))? {
            active.push(id);
        }
    }
    if let Some((id, mark)) = change {
        active.retain(|key| key != id);
        if mark {
            anyhow::ensure!(
                open.query_row([id], |r| r.get::<_, bool>(0))?,
                "这项工作已处理或移除"
            );
            active.insert(0, id.to_owned());
        }
        c.execute(
            "INSERT OR REPLACE INTO setting(key,value) VALUES ('today.desktop.v1',?1)",
            [serde_json::to_string(&active)?],
        )?;
    }
    Ok(active)
}

pub fn drafts(store: &Store) -> Result<Vec<DraftView>> {
    let c = store.conn();
    let mut st = c.prepare(
        "SELECT d.id, d.kind, d.account_id, a.handle, a.phone_id,
           CASE WHEN r.skill_id='xhs.reply_comments' AND json_extract(d.context,'$.comment.note') IS NULL
             THEN json_set(d.context,'$.needsSource',json('true')) ELSE d.context END,d.text, d.created_at
         FROM draft d JOIN account a ON a.id = d.account_id
         LEFT JOIN commit_log c ON c.id=d.commit_id LEFT JOIN run r ON r.id=c.run_id
         WHERE d.status = 'pending'
           AND NOT EXISTS (SELECT 1 FROM cycle_work w JOIN broadcast_queue q
             ON q.origin=w.id||':'||w.revision AND q.account_id=w.account_id
             WHERE q.error IS NULL AND w.state='approved' AND json_extract(w.data,'$.draftId')=d.id)
         ORDER BY d.created_at",
    )?;
    let rows = st.query_map([], |r| {
        Ok(DraftView {
            id: r.get(0)?,
            kind: r.get(1)?,
            account_id: r.get(2)?,
            handle: r.get(3)?,
            phone_id: r.get(4)?,
            context: serde_json::from_str(&r.get::<_, String>(5)?).unwrap_or(Value::Null),
            text: r.get(6)?,
            created_at: r.get(7)?,
        })
    })?;
    Ok(rows.collect::<Result<_, _>>()?)
}

pub fn jobs(store: &Store, account_id: &str) -> Result<Vec<JobView>> {
    jobs_conn(&store.conn(), account_id)
}

pub(crate) fn jobs_conn(c: &rusqlite::Connection, account_id: &str) -> Result<Vec<JobView>> {
    let since = now_ms() - 30 * 86_400_000;
    let mut st = c.prepare(
        "SELECT j.id, j.skill_id, j.schedule, j.priority, j.trust, j.enabled, j.next_at, j.params,
           (SELECT count(*) FROM run r WHERE r.job_id = j.id AND r.status IN ('done','failed') AND r.ended_at >= ?2),
           (SELECT count(*) FROM run r WHERE r.job_id = j.id AND r.status = 'done' AND r.ended_at >= ?2),
           (SELECT max(ended_at) FROM run r WHERE r.job_id = j.id), j.agree_streak
         FROM job j WHERE j.account_id = ?1 ORDER BY j.priority",
    )?;
    let rows = st.query_map(params![account_id, since], |r| {
        Ok(JobView {
            id: r.get(0)?,
            skill_id: r.get(1)?,
            schedule: r.get(2)?,
            priority: r.get(3)?,
            trust: r.get(4)?,
            enabled: r.get::<_, i64>(5)? == 1,
            next_at: r.get(6)?,
            params: serde_json::from_str(&r.get::<_, String>(7)?).unwrap_or(Value::Null),
            runs_30d: r.get(8)?,
            ok_30d: r.get(9)?,
            last_at: r.get(10)?,
            agree_streak: r.get(11)?,
            promote_after: crate::memory::PROMOTE_AFTER,
        })
    })?;
    Ok(rows.collect::<Result<_, _>>()?)
}

/// Runs for the phone timeline (from `since`) or an account's log, newest last.
pub fn runs(
    store: &Store,
    phone_id: Option<&str>,
    account_id: Option<&str>,
    since: i64,
) -> Result<Vec<RunView>> {
    let c = store.conn();
    let mut st = c.prepare(
        "SELECT r.id, r.skill_id, r.account_id, a.handle, r.phone_id, r.status, r.priority, r.planned_at, r.started_at, r.ended_at, r.error, r.cost_cny,
           (SELECT count(*) FROM run_step s WHERE s.run_id = r.id), r.job_id,
           (SELECT group_concat(DISTINCT method) FROM run_step s WHERE s.run_id = r.id),
           EXISTS (
             SELECT 1 FROM run newer
             LEFT JOIN errand newer_task ON newer_task.run_id = newer.id
             LEFT JOIN errand failed_task ON failed_task.run_id = r.id
                OR (failed_task.phone_id = r.phone_id
                    AND failed_task.created_at <= r.ended_at
                    AND failed_task.ended_at >= r.ended_at)
             WHERE r.status='failed' AND newer.status='done'
               AND newer.ended_at > r.ended_at
               AND newer.ended_at <= r.ended_at + 1800000
               AND newer.phone_id = r.phone_id
               AND (
                 (json_valid(r.params)
                  AND json_valid(newer.params)
                  AND json_extract(r.params, '$.errandId') IS NOT NULL
                  AND json_extract(newer.params, '$.errandId') = json_extract(r.params, '$.errandId'))
                 OR (
                   coalesce(nullif(r.origin_thread,''),nullif(r.thread_id,''),failed_task.thread_id) IS NOT NULL
                   AND coalesce(nullif(newer.origin_thread,''),nullif(newer.thread_id,''),newer_task.thread_id) = coalesce(nullif(r.origin_thread,''),nullif(r.thread_id,''),failed_task.thread_id)
                   AND (r.error LIKE '%结果未知%' OR r.error LIKE '%结果未确认%' OR r.error LIKE '%未核实%'
                        OR r.error LIKE '%核验未通过%' OR r.error LIKE '%换一种方法%')
                 )
               )
           ),
           coalesce((SELECT id FROM thread WHERE id=r.thread_id),r.origin_thread)
         FROM run r LEFT JOIN account a ON a.id = r.account_id
         WHERE (?1 IS NULL OR r.phone_id = ?1) AND (?2 IS NULL OR r.account_id = ?2)
           AND coalesce(r.ended_at, r.started_at, r.planned_at, 0) >= ?3 AND r.status != 'cancelled'
         ORDER BY coalesce(r.started_at, r.planned_at)",
    )?;
    let rows = st.query_map(params![phone_id, account_id, since], |r| {
        Ok(RunView {
            origin_thread: r.get(16)?,
            id: r.get(0)?,
            skill_id: r.get(1)?,
            account_id: r.get(2)?,
            handle: r.get(3)?,
            phone_id: r.get(4)?,
            status: r.get(5)?,
            recovered: r.get::<_, i64>(15)? != 0,
            priority: r.get(6)?,
            planned_at: r.get(7)?,
            started_at: r.get(8)?,
            ended_at: r.get(9)?,
            error: r.get(10)?,
            cost_cny: r.get(11)?,
            steps: r.get(12)?,
            job_id: r.get(13)?,
            methods: r.get(14)?,
        })
    })?;
    Ok(rows.collect::<Result<_, _>>()?)
}

pub fn memories(store: &Store, account_id: &str) -> Result<Vec<MemoryView>> {
    let c = store.conn();
    let mut st = c.prepare(
        "SELECT id, kind, source, text, created_at FROM memory WHERE account_id = ?1 AND kind != 'example' AND status = 'active' ORDER BY created_at DESC",
    )?;
    let rows = st.query_map(params![account_id], |r| {
        Ok(MemoryView {
            id: r.get(0)?,
            kind: r.get(1)?,
            source: r.get(2)?,
            text: r.get(3)?,
            created_at: r.get(4)?,
        })
    })?;
    Ok(rows.collect::<Result<_, _>>()?)
}

/// Ask resolved by the user (e.g. after entering a code on the phone, or 不要了).
pub fn close_ask(store: &Store, ask_id: &str, done: bool) -> Result<()> {
    let bound: bool = store.conn().query_row(
        "SELECT EXISTS(SELECT 1 FROM ask WHERE id=?1 AND json_extract(payload,'$.phoneBlocked')=1)",
        [ask_id],
        |r| r.get(0),
    )?;
    anyhow::ensure!(!bound, "请使用这次手机任务的决策选项");
    if done {
        crate::orchestrator::resolve_ask(store, ask_id)
    } else {
        store.conn().execute(
            "UPDATE ask SET status='dismissed', resolved_at=?2 WHERE id=?1 AND status='open'",
            params![ask_id, now_ms()],
        )?;
        // Older builds could leave more than one identity warning open for the
        // same account. Dismissing the visible warning dismisses its duplicates too.
        store.conn().execute(
            "UPDATE ask SET status='dismissed', resolved_at=?3
             WHERE status='open' AND id<>?1 AND account_id=(SELECT account_id FROM ask WHERE id=?1)
             AND phone_id=(SELECT phone_id FROM ask WHERE id=?1)
             AND kind=(SELECT kind FROM ask WHERE id=?1)
             AND (json_extract(payload,'$.issue')='identity_mismatch' OR body LIKE '%身份不符%' OR body LIKE '%身份不一致%' OR body LIKE '%不一致%')
             AND (json_extract((SELECT payload FROM ask WHERE id=?1),'$.issue')='identity_mismatch'
                  OR (SELECT body FROM ask WHERE id=?1) LIKE '%身份不符%'
                  OR (SELECT body FROM ask WHERE id=?1) LIKE '%身份不一致%'
                  OR (SELECT body FROM ask WHERE id=?1) LIKE '%不一致%')",
            params![ask_id, now_ms(), now_ms()],
        )?;
        Ok(())
    }
}

/// When Loop next has work to do on this computer: the soonest `next_at` of an enabled daily job,
/// or a run already queued (due now when it has no time). `None` = nothing is planned. The relay
/// uses it to tell the user when the computer is offline and work is about to be missed.
pub fn next_task_at(store: &Store) -> Result<Option<i64>> {
    let now = now_ms();
    let c = store.conn();
    let t: Option<i64> = c.query_row(
        "SELECT min(t) FROM (
           SELECT j.next_at AS t FROM job j JOIN account a ON a.id = j.account_id
             WHERE j.enabled = 1 AND j.next_at IS NOT NULL AND a.removed_at IS NULL
           UNION ALL
           SELECT coalesce(r.planned_at, ?1) FROM run r WHERE r.status IN ('queued','yielded')
         )",
        params![now],
        |r| r.get(0),
    )?;
    Ok(t)
}

/// A cloud phone: its row id, provider phone code, and current adb serial (`127.0.0.1:<port>`
/// once a tunnel was up; none while it is still `cloud:vmaos:<code>`).
pub struct CloudPhone {
    pub id: String,
    pub code: String,
    pub serial: Option<String>,
    pub online: bool,
}

pub fn cloud_phones(store: &Store) -> Result<Vec<CloudPhone>> {
    let c = store.conn();
    let mut st = c.prepare("SELECT id, env, endpoint, status FROM phone WHERE provider = 'vmaos' AND removed_at IS NULL")?;
    let rows = st.query_map([], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, String>(2)?,
            r.get::<_, Option<String>>(3)?,
        ))
    })?;
    let mut out = vec![];
    for r in rows {
        let (id, env, endpoint, status) = r?;
        let online = status.as_deref() == Some("online");
        let env: Value = serde_json::from_str(&env).unwrap_or(Value::Null);
        if let Some(code) = env["phoneCode"].as_str() {
            out.push(CloudPhone {
                id,
                code: code.to_string(),
                serial: endpoint.strip_prefix("adb:").map(String::from),
                online,
            });
        }
    }
    Ok(out)
}

/// A cloud phone whose tunnel is down.
pub fn set_phone_offline(store: &Store, phone_id: &str) -> Result<()> {
    store.conn().execute(
        "UPDATE phone SET status='offline' WHERE id=?1",
        params![phone_id],
    )?;
    Ok(())
}

/// Point a cloud phone at its current adb serial (the local tunnel port changes per tunnel).
pub fn set_phone_serial(store: &Store, phone_id: &str, serial: &str) -> Result<()> {
    store.conn().execute(
        "UPDATE phone SET endpoint=?2, status='online' WHERE id=?1",
        params![phone_id, format!("adb:{serial}")],
    )?;
    Ok(())
}

/// Save a phone's 投屏清晰度 (hd / sd / smooth) in its env JSON.
pub fn set_phone_quality(store: &Store, phone_id: &str, quality: &str) -> Result<()> {
    anyhow::ensure!(
        ["hd", "sd", "smooth"].contains(&quality),
        "清晰度只能是 高清 / 标清 / 流畅"
    );
    let c = store.conn();
    let env: String = c.query_row(
        "SELECT env FROM phone WHERE id=?1",
        params![phone_id],
        |r| r.get(0),
    )?;
    let mut v: Value = serde_json::from_str(&env).unwrap_or_else(|_| serde_json::json!({}));
    if !v.is_object() {
        v = serde_json::json!({});
    }
    v["quality"] = Value::String(quality.into());
    c.execute(
        "UPDATE phone SET env=?2 WHERE id=?1",
        params![phone_id, v.to_string()],
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn desktop_bookmarks_never_resolve_or_revive_work() {
        let s = Store::memory().unwrap();
        s.conn()
            .execute(
                "INSERT INTO ask(id,kind,title) VALUES('a','confirm','核实')",
                [],
            )
            .unwrap();
        assert!(desktop_bookmarks(&s, Some(("missing", true))).is_err());
        desktop_bookmarks(&s, Some(("a", true))).unwrap();
        assert_eq!(desktop_bookmarks(&s, Some(("a", true))).unwrap(), ["a"]);
        assert!(
            desktop_bookmarks(&s, Some(("a", false)))
                .unwrap()
                .is_empty()
        );
        assert_eq!(asks(&s).unwrap().len(), 1);
        desktop_bookmarks(&s, Some(("a", true))).unwrap();
        close_ask(&s, "a", false).unwrap();
        assert!(desktop_bookmarks(&s, None).unwrap().is_empty());
    }

    #[test]
    fn identity_warnings_are_collapsed_and_dismissed_together() {
        let s = Store::memory().unwrap();
        s.conn().execute_batch(
            "INSERT INTO persona(id,name) VALUES ('p','人设');
             INSERT INTO phone(id,name,region,endpoint,persona_id) VALUES ('ph','手机','cn','adb:x','p');
             INSERT INTO account(id,phone_id,persona_id,platform,handle) VALUES ('a','ph','p','kuaishou','Leo');
             INSERT INTO ask(id,kind,account_id,phone_id,title,body,payload) VALUES
               ('one','verify','a','ph','请核对快手页面','当前账号为「鲸的自动化工具」，与参数账号「Leo」不符，属于身份不符。','{}'),
               ('two','verify','a','ph','请核对快手页面','当前账号为「鲸的自动化工具」，与参数账号「Leo」不一致。','{}');"
        ).unwrap();
        assert_eq!(asks(&s).unwrap().len(), 1);
        close_ask(&s, "one", false).unwrap();
        assert!(asks(&s).unwrap().is_empty());
    }

    #[test]
    fn views_read_from_the_store() {
        let s = Store::memory().unwrap();
        let now = now_ms();
        s.conn()
            .execute_batch(&format!(
                "INSERT INTO persona(id, name) VALUES ('p', '树语');
                 INSERT INTO phone(id, name, region, endpoint, persona_id) VALUES ('B', '树语', 'cn', 'adb:1.2.3.4:5555', 'p');
                 INSERT INTO account(id, phone_id, persona_id, platform, handle, status) VALUES ('a1', 'B', 'p', 'xhs', '@树语', 'ok');
                 INSERT INTO account(id, phone_id, persona_id, platform, handle, status, status_note) VALUES ('a2', 'B', 'p', 'xhs', '@小号', 'hot', '爆了');
                 INSERT INTO snapshot(account_id, at, followers) VALUES ('a1', {d1}, 8), ('a1', {d0}, 11);
                 INSERT INTO ask(id, kind, account_id, phone_id, title) VALUES ('k1', 'decide', 'a1', 'B', '看一下'), ('k2', 'verify', 'a1', 'B', '验证码');
                 INSERT INTO skill(id, app) VALUES ('xhs.reply_comments', 'x');
                 INSERT INTO job(id, account_id, skill_id, schedule, priority) VALUES ('j', 'a1', 'xhs.reply_comments', 'every 2h', 20);
                 INSERT INTO run(id, job_id, account_id, phone_id, skill_id, skill_version, priority, status, started_at) VALUES ('r', 'j', 'a1', 'B', 'xhs.reply_comments', 1, 20, 'running', {d0});",
                d1 = now - 30 * 3_600_000,
                d0 = now - 60_000
            ))
            .unwrap();
        let ph = phones(&s).unwrap();
        assert_eq!(ph[0].serial, "1.2.3.4:5555");
        assert_eq!(ph[0].running.as_deref(), Some("回评论"));
        assert_eq!(ph[0].needs_you, 2);
        let acc = accounts(&s).unwrap();
        assert_eq!(acc[0].handle, "@小号", "hot first");
        let a1 = acc.iter().find(|a| a.id == "a1").unwrap();
        assert_eq!(
            (a1.followers, a1.delta, a1.needs_you),
            (Some(11), Some(3), 2)
        );
        assert_eq!(a1.trend, [None, None, None, None, None, Some(8), Some(11)]);
        assert_eq!(a1.week_delta, None);
        s.conn().execute(
            "INSERT INTO snapshot(account_id, at, followers) VALUES ('a1', ?1, 6), ('a1', ?2, 4)",
            params![now - 7 * 86_400_000, now - 14 * 86_400_000],
        ).unwrap();
        let measured = accounts(&s)
            .unwrap()
            .into_iter()
            .find(|a| a.id == "a1")
            .unwrap();
        assert_eq!(
            (measured.week_delta, measured.previous_week_delta),
            (Some(5), Some(2))
        );
        assert_eq!(jobs(&s, "a1").unwrap()[0].agree_streak, 0);
        assert_eq!(*a1.trend.last().unwrap(), Some(11));
        assert_eq!(a1.reply_trust.as_deref(), Some("confirm"));
        let k = asks(&s).unwrap();
        assert_eq!(k[0].kind, "verify", "only-you asks first");
        assert_eq!(jobs(&s, "a1").unwrap()[0].skill_id, "xhs.reply_comments");
        assert_eq!(runs(&s, Some("B"), None, 0).unwrap().len(), 1);
        close_ask(&s, "k1", false).unwrap();
        assert_eq!(asks(&s).unwrap().len(), 1);
        s.conn()
            .execute_batch(
                "INSERT INTO draft(id,account_id,kind,text) VALUES ('d1','a1','reply','hi');
             INSERT INTO ask(id,kind,account_id,title) VALUES ('k3','decide','a1','看一下');
             UPDATE account SET goal='达到 100 粉' WHERE id='a1';
             DELETE FROM snapshot WHERE account_id='a1' AND followers=11;",
            )
            .unwrap();
        assert_eq!(phones(&s).unwrap()[0].needs_you, 3);
        let a = accounts(&s)
            .unwrap()
            .into_iter()
            .find(|a| a.id == "a1")
            .unwrap();
        assert_eq!(a.needs_you, 3);
        assert_eq!(a.goal, "达到 100 粉");
        assert_eq!(a.delta, None, "an old snapshot cannot compare to itself");
        s.conn()
            .execute(
                "UPDATE snapshot SET at=at-20*86400000 WHERE account_id='a1'",
                [],
            )
            .unwrap();
        let old = accounts(&s)
            .unwrap()
            .into_iter()
            .find(|a| a.id == "a1")
            .unwrap();
        assert_eq!(old.followers, Some(8));
        assert_eq!(old.delta, None);
        assert_eq!(old.trend, [None; 7]);
    }

    #[test]
    fn runs_mark_a_retried_errand_as_recovered() {
        let s = Store::memory().unwrap();
        let now = now_ms();
        s.conn()
            .execute_batch(&format!(
                "INSERT INTO phone(id, name, region, endpoint) VALUES ('p', '手机', 'cn', 'adb:test');
                 INSERT INTO run(id, phone_id, skill_id, skill_version, priority, status, started_at, ended_at, params)
                   VALUES ('failed-retry', 'p', 'errand', 0, 0, 'failed', {old}, {old}, '{{\"errandId\":\"e1\"}}');
                 INSERT INTO run(id, phone_id, skill_id, skill_version, priority, status, started_at, ended_at, params)
                   VALUES ('done-retry', 'p', 'errand', 0, 0, 'done', {new}, {new}, '{{\"errandId\":\"e1\"}}');",
                old = now - 2_000,
                new = now - 1_000,
            ))
            .unwrap();
        let rows = runs(&s, Some("p"), None, 0).unwrap();
        let failed = rows.iter().find(|row| row.id == "failed-retry").unwrap();
        assert!(failed.recovered);
        assert!(
            !rows
                .iter()
                .find(|row| row.id == "done-retry")
                .unwrap()
                .recovered
        );
    }

    #[test]
    fn the_next_task_is_the_soonest_enabled_job_or_a_queued_run() {
        let s = Store::memory().unwrap();
        assert_eq!(next_task_at(&s).unwrap(), None, "nothing planned");
        s.conn()
            .execute_batch(
                "INSERT INTO persona(id, name) VALUES ('p', '树语');
                 INSERT INTO phone(id, name, region, endpoint, persona_id) VALUES ('B', '树语', 'cn', 'adb:1.2.3.4:5555', 'p');
                 INSERT INTO account(id, phone_id, persona_id, platform, handle, status) VALUES ('a1', 'B', 'p', 'xhs', '@树语', 'ok');
                 INSERT INTO skill(id, app) VALUES ('s', 'x');
                 INSERT INTO job(id, account_id, skill_id, schedule, priority, enabled, next_at) VALUES ('j1', 'a1', 's', 'every 2h', 20, 1, 5000);
                 INSERT INTO job(id, account_id, skill_id, schedule, priority, enabled, next_at) VALUES ('j2', 'a1', 's', 'every 2h', 20, 1, 9000);
                 INSERT INTO job(id, account_id, skill_id, schedule, priority, enabled, next_at) VALUES ('off', 'a1', 's', 'every 2h', 20, 0, 1000);",
            )
            .unwrap();
        assert_eq!(
            next_task_at(&s).unwrap(),
            Some(5000),
            "a paused job does not count"
        );
        // A run already waiting is due now: sooner than any job in the future.
        s.conn()
            .execute_batch("INSERT INTO run(id, job_id, account_id, phone_id, skill_id, skill_version, priority, status, planned_at) VALUES ('r', 'j1', 'a1', 'B', 's', 1, 20, 'queued', 100);")
            .unwrap();
        assert_eq!(next_task_at(&s).unwrap(), Some(100));
    }
}
