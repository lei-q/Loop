//! What the 对话 model can look up and change by itself (tool calls from the model process).
//!
//! The model asks by name (`tool(store, name, args)`); everything runs here, against the store,
//! with the same rules as the UI. Read tools return plain JSON. Write tools (人设, 记忆) change
//! the store right away and return a [`Change`] with what it was before, so the chat can show
//! what changed and the user can undo it with one click ([`undo`]).
//!
//! Accounts and phones are named however the user said them: id, handle with or without「@」,
//! or part of it.

use crate::Store;
use crate::runlog::now_ms;
use anyhow::{Result, anyhow, bail};
use rusqlite::params;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

/// A change a write tool made, kept on the answer so it can be shown and undone.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Change {
    /// persona | memory_add | memory_delete | memory_update | job
    pub kind: String,
    pub account_id: String,
    pub handle: String,
    /// One line for the chat, e.g. 「更新了 @树语 的人物背景」.
    pub label: String,
    /// What to put back on undo (persona fields / the deleted memory).
    #[serde(default)]
    pub before: Value,
    /// What it is now (shown when expanded).
    #[serde(default)]
    pub after: Value,
    /// The memory a `memory_add` created.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub memory_id: Option<String>,
    #[serde(default)]
    pub undone: bool,
}

/// The tools, for the model's instructions and for checking names.
pub const TOOLS: &[&str] = &[
    "plan_set",
    "plan_update",
    "save_research",
    "accounts",
    "phones",
    "account",
    "phone",
    "search_memory",
    "skills",
    "update_persona",
    "add_memory",
    "delete_memory",
    "about_loop",
    "remember_about_user",
    "recall",
    "skill",
    "skill_file",
    "run_skill",
    "list_jobs",
    "update_job",
    "stop_job",
];

/// A job's 节奏 in words: `every 2h jitter 10m` → 每 2 小时，`at 09:00,20:00` → 每天 09:00、20:00.
pub fn schedule_text(s: &str) -> String {
    let s = s.trim();
    let core = s.split(" jitter ").next().unwrap_or(s).trim();
    if core.is_empty() || core == "manual" {
        return "只在交代时做".into();
    }
    if let Some(e) = core.strip_prefix("every ") {
        let (n, u) = e.split_at(e.len().saturating_sub(1));
        return match u {
            "h" => format!("每 {n} 小时"),
            "m" => format!("每 {n} 分钟"),
            _ => core.to_string(),
        };
    }
    if let Some(t) = core.strip_prefix("at ") {
        return format!(
            "每天 {}",
            t.split(',').map(str::trim).collect::<Vec<_>>().join("、")
        );
    }
    core.to_string()
}

/// 信任级别写成界面上的字（与 src/loop/api.ts 的 TRUST 一致）。
fn trust_label(trust: &str) -> &'static str {
    match trust {
        "sample" => "抽查 20%",
        "auto" => "放心交给它",
        _ => "每条先给我看",
    }
}

/// A trust level as the model or a person says it: confirm / sample / auto, or its Chinese label.
fn trust_key(text: &str) -> Option<&'static str> {
    match text.trim() {
        "confirm" | "每条先给我看" | "先给我看" => Some("confirm"),
        "sample" | "抽查 20%" | "抽查20%" | "抽查" => Some("sample"),
        "auto" | "放心交给它" => Some("auto"),
        _ => None,
    }
}

/// A schedule with its jitter in words: `at 12:00,18:30 jitter 40m` → 每天 12:00、18:30（每次可能晚最多 40 分钟）.
/// Jitter only adds a random delay (0..jitter) after the scheduled time.
fn schedule_said(s: &str) -> String {
    let base = schedule_text(s);
    let jitter = match crate::schedule::Schedule::parse(s) {
        Ok(crate::schedule::Schedule::At { jitter_ms, .. })
        | Ok(crate::schedule::Schedule::Every { jitter_ms, .. }) => jitter_ms,
        _ => 0,
    };
    if jitter > 0 {
        format!("{base}（每次可能晚最多 {} 分钟）", jitter / 60_000)
    } else {
        base
    }
}

/// One 日常 as the chat sees it: jobId for update_job / stop_job, raw schedule and its words.
fn job_json(a: &crate::view::AccountView, j: &crate::view::JobView) -> Value {
    json!({
        "jobId": j.id,
        "account": a.handle,
        "accountId": a.id,
        "phoneId": a.phone_id,
        "skillId": j.skill_id,
        "skill": crate::view::skill_title(&j.skill_id),
        "schedule": j.schedule,
        "scheduleText": schedule_text(&j.schedule),
        "scheduleSaid": schedule_said(&j.schedule),
        "enabled": j.enabled,
        "trust": j.trust,
        "trustText": trust_label(&j.trust),
        "next": when(j.next_at),
        "params": j.params,
        "runs30d": j.runs_30d,
        "ok30d": j.ok_30d,
    })
}

/// One 日常 by `job_id`, or by `account` + `skill` (id or title). Missing: say what exists and that a new one is made with the assign button.
fn find_job(
    store: &Store,
    args: &Value,
) -> Result<(crate::view::AccountView, crate::view::JobView)> {
    let accounts = crate::view::accounts(store)?;
    if let Some(id) = s(args, "job_id") {
        for a in &accounts {
            if let Some(j) = crate::view::jobs(store, &a.id)?
                .into_iter()
                .find(|j| j.id == id)
            {
                return Ok((a.clone(), j));
            }
        }
        bail!("找不到这件日常：{id}（先用 list_jobs 看看现在的日常）");
    }
    let who =
        s(args, "account").ok_or_else(|| anyhow!("要说是哪个账号（account），或者给 job_id"))?;
    let a = resolve_account(store, who)?;
    let skill = s(args, "skill").ok_or_else(|| {
        anyhow!("要说哪条流程（skill：流程 id 或名字，例如 xhs.read_stats 或 读数据）")
    })?;
    let jobs = crate::view::jobs(store, &a.id)?;
    let find = jobs.iter().find(|j| {
        j.skill_id == skill
            || crate::view::skill_title(&j.skill_id) == skill
            || j.skill_id.rsplit('.').next() == Some(skill)
    });
    match find {
        Some(j) => Ok((a, j.clone())),
        None => {
            let have: Vec<String> = jobs
                .iter()
                .map(|j| {
                    format!(
                        "{}（{}）",
                        crate::view::skill_title(&j.skill_id),
                        schedule_said(&j.schedule)
                    )
                })
                .collect();
            bail!(
                "{} 现在没有「{skill}」这件日常（现有：{}）。新安排一条要用 assign 按钮，这里只能改 / 停已有的",
                a.handle,
                if have.is_empty() {
                    "无".into()
                } else {
                    have.join("、")
                }
            )
        }
    }
}

/// `list_jobs`: 一个账号的日常，或不填就是所有账号。
fn list_jobs(store: &Store, args: &Value) -> Result<Value> {
    let accounts = match s(args, "account") {
        Some(w) => vec![resolve_account(store, w)?],
        None => crate::view::accounts(store)?,
    };
    let mut jobs = vec![];
    for a in &accounts {
        for j in crate::view::jobs(store, &a.id)? {
            jobs.push(job_json(a, &j));
        }
    }
    Ok(json!({
        "jobs": jobs,
        "note": "jobId 给 update_job / stop_job 用。schedule 是原始节奏写法（`at 12:00,18:30 jitter 40m`、`every 2h jitter 15m`、`manual`），scheduleSaid 是它的人话说法；enabled=false 是停着的。",
    }))
}

/// `update_job`: 改一项已安排好的日常（节奏 / 开关 / 信任级别 / 参数），立即生效，可撤销。
fn update_job(store: &Store, skills_dir: &std::path::Path, args: &Value) -> Result<Value> {
    let (a, job) = find_job(store, args)?;
    let title = crate::view::skill_title(&job.skill_id);
    let before = json!({
        "jobId": job.id, "schedule": job.schedule, "enabled": job.enabled,
        "trust": job.trust, "params": job.params,
    });
    let mut what: Vec<&str> = vec![];
    if let Some(sched) = s(args, "schedule")
        && sched != job.schedule
    {
        crate::tasks::set_job_schedule(store, &job.id, sched)?;
        what.push("节奏");
    }
    if let Some(on) = args.get("enabled").and_then(Value::as_bool)
        && on != job.enabled
    {
        crate::tasks::set_job_enabled(store, &job.id, on)?;
        what.push("开关");
    }
    if let Some(t) = s(args, "trust") {
        let key = trust_key(t).ok_or_else(|| {
            anyhow!("trust 只能是 confirm（每条先给我看）、sample（抽查 20%）、auto（放心交给它）")
        })?;
        if key != job.trust {
            crate::memory::set_trust(store, &job.id, key)?;
            what.push("信任级别");
        }
    }
    if let Some(p) = args.get("params").filter(|p| !p.is_null()) {
        let obj = p.as_object().ok_or_else(|| {
            anyhow!("params 要是 {{ 参数名: 值 }} 的对象，例如 {{\"topics\": [\"Zsiga\"]}}")
        })?;
        let mut merged = match &job.params {
            Value::Object(m) => m.clone(),
            _ => serde_json::Map::new(),
        };
        for (k, v) in obj {
            merged.insert(k.clone(), v.clone());
        }
        let merged = Value::Object(merged);
        let bound = if job.skill_id == crate::sma::BROWSE_JOB || job.skill_id == "xhs.warmup" {
            if let Some(seconds) = crate::sma::queued(&job.skill_id, &merged) {
                json!({"run_seconds":seconds?})
            } else {
                anyhow::ensure!(
                    crate::sma::warmup(&merged).is_some(),
                    "当前浏览要求无法交给 SMA，请在对话中重新安排"
                );
                merged
            }
        } else {
            let skill = crate::skill::Skill::load(&crate::orchestrator::skill_path(
                skills_dir,
                &job.skill_id,
            ))?;
            serde_json::to_value(skill.bind(&merged)?)?
        };
        let mut conn = store.conn();
        let tx = conn.transaction()?;
        crate::spaces::set_job_params(&tx, &job.id, &job.skill_id, &bound, true)?;
        tx.commit()?;
        what.push("参数");
    }
    let after_job = crate::view::jobs(store, &a.id)?
        .into_iter()
        .find(|j| j.id == job.id)
        .ok_or_else(|| anyhow!("找不到这件日常"))?;
    if what.is_empty() {
        return Ok(json!({
            "ok": true,
            "note": "没有变化：给的内容和现在的日常一样",
            "job": job_json(&a, &after_job),
        }));
    }
    let after = json!({
        "jobId": after_job.id, "schedule": after_job.schedule, "enabled": after_job.enabled,
        "trust": after_job.trust, "params": after_job.params,
    });
    let change = Change {
        kind: "job".into(),
        account_id: a.id.clone(),
        handle: a.handle.clone(),
        label: format!("更新了 {} 的{}（{}）", a.handle, title, what.join("、")),
        before,
        after,
        memory_id: None,
        undone: false,
    };
    Ok(json!({ "ok": true, "job": job_json(&a, &after_job), "change": change }))
}

/// `stop_job`: 停用一条日常（不再按节奏跑，排队中的那几次也取消）。
fn stop_job(store: &Store, args: &Value) -> Result<Value> {
    let (a, job) = find_job(store, args)?;
    let title = crate::view::skill_title(&job.skill_id);
    if !job.enabled {
        return Ok(json!({
            "ok": true,
            "note": format!("{} 的{}本来就是停着的", a.handle, title),
            "job": job_json(&a, &job),
        }));
    }
    crate::tasks::set_job_enabled(store, &job.id, false)?;
    let after_job = crate::view::jobs(store, &a.id)?
        .into_iter()
        .find(|j| j.id == job.id)
        .ok_or_else(|| anyhow!("找不到这件日常"))?;
    let before = json!({
        "jobId": job.id, "schedule": job.schedule, "enabled": job.enabled,
        "trust": job.trust, "params": job.params,
    });
    let after = json!({
        "jobId": after_job.id, "schedule": after_job.schedule, "enabled": after_job.enabled,
        "trust": after_job.trust, "params": after_job.params,
    });
    let change = Change {
        kind: "job".into(),
        account_id: a.id.clone(),
        handle: a.handle.clone(),
        label: format!("停用了 {} 的{}", a.handle, title),
        before,
        after,
        memory_id: None,
        undone: false,
    };
    Ok(json!({ "ok": true, "job": job_json(&a, &after_job), "change": change }))
}

fn s<'a>(args: &'a Value, k: &str) -> Option<&'a str> {
    args.get(k)
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|v| !v.is_empty())
}

fn norm(x: &str) -> String {
    x.trim().trim_start_matches(['@', '＠']).to_lowercase()
}

/// An account by id, handle (with or without @) or a unique part of the handle.
pub fn resolve_account(store: &Store, who: &str) -> Result<crate::view::AccountView> {
    let all = crate::view::accounts(store)?;
    let w = norm(who);
    if w.is_empty() {
        bail!("没说是哪个账号");
    }
    if let Some(a) = all
        .iter()
        .find(|a| a.id == who.trim())
        .or_else(|| all.iter().find(|a| norm(&a.handle) == w))
    {
        return Ok(a.clone());
    }
    let part: Vec<_> = all
        .iter()
        .filter(|a| {
            norm(&a.handle).contains(&w)
                || (!a.persona_name.is_empty() && norm(&a.persona_name) == w)
        })
        .collect();
    match part.len() {
        1 => Ok(part[0].clone()),
        0 => bail!(
            "没有叫「{who}」的账号（现有：{}）",
            all.iter()
                .map(|a| a.handle.as_str())
                .collect::<Vec<_>>()
                .join("、")
        ),
        _ => bail!(
            "「{who}」对应多个账号：{}，说清楚是哪个",
            part.iter()
                .map(|a| a.handle.as_str())
                .collect::<Vec<_>>()
                .join("、")
        ),
    }
}

/// A phone by id or name (or a unique part of it), or by an account on it.
pub fn resolve_phone(store: &Store, which: &str) -> Result<crate::view::PhoneView> {
    let all = crate::view::phones(store)?;
    let w = norm(which);
    if let Some(p) = all
        .iter()
        .find(|p| p.id == which.trim() || norm(&p.name) == w)
    {
        return Ok(p.clone());
    }
    let part: Vec<_> = all.iter().filter(|p| norm(&p.name).contains(&w)).collect();
    if part.len() == 1 {
        return Ok(part[0].clone());
    }
    if let Ok(a) = resolve_account(store, which)
        && let Some(p) = all.iter().find(|p| p.id == a.phone_id)
    {
        return Ok(p.clone());
    }
    bail!(
        "没有叫「{which}」的手机（现有：{}）",
        all.iter()
            .map(|p| p.name.as_str())
            .collect::<Vec<_>>()
            .join("、")
    )
}

/// 「刚刚」「12 分钟前」「3 小时前」「2 天前」.
pub(crate) fn ago_text(t: i64) -> String {
    let m = (now_ms() - t) / 60_000;
    if m < 1 {
        "刚刚".into()
    } else if m < 60 {
        format!("{m} 分钟前")
    } else if m < 1440 {
        format!("{} 小时前", m / 60)
    } else {
        format!("{} 天前", m / 1440)
    }
}

fn ago(ms: Option<i64>) -> Value {
    ms.map(|t| Value::String(ago_text(t)))
        .unwrap_or(Value::Null)
}

fn when(ms: Option<i64>) -> Value {
    match ms {
        Some(t) => {
            let m = (t - now_ms()) / 60_000;
            Value::String(if m <= 0 {
                "现在".into()
            } else if m < 60 {
                format!("{m} 分钟后")
            } else if m < 1440 {
                format!("{} 小时后", m / 60)
            } else {
                format!("{} 天后", m / 1440)
            })
        }
        None => Value::Null,
    }
}

const KINDS: &[(&str, &str)] = &[
    ("rule", "规矩"),
    ("audience", "观众"),
    ("pattern", "规律"),
    ("lesson", "教训"),
];
const SOURCES: &[(&str, &str)] = &[("you", "你说的"), ("data", "数据"), ("loop", "Loop 学的")];

fn label_of(table: &[(&str, &'static str)], k: &str) -> String {
    table
        .iter()
        .find(|(a, _)| *a == k)
        .map(|(_, b)| b.to_string())
        .unwrap_or_else(|| k.to_string())
}

fn persona_of(store: &Store, a: &crate::view::AccountView) -> Result<Value> {
    let mut p = store
        .persona_json(&a.persona_id)
        .unwrap_or_else(|_| json!({ "name": "", "voice": "", "rules": [], "bio": "" }));
    // Other accounts sharing this persona: a change reaches them too.
    let shared: Vec<String> = crate::view::accounts(store)?
        .into_iter()
        .filter(|x| a.persona_id != "dev" && x.persona_id == a.persona_id && x.id != a.id)
        .map(|x| x.handle)
        .collect();
    p["sharedWith"] = json!(shared);
    Ok(p)
}

/// An account's 目标 ("" when not set).
pub fn goal_of(store: &Store, account_id: &str) -> String {
    store
        .conn()
        .query_row(
            "SELECT goal FROM account WHERE id=?1",
            params![account_id],
            |r| r.get(0),
        )
        .unwrap_or_default()
}

pub fn set_goal(store: &Store, account_id: &str, goal: &str) -> Result<()> {
    store.conn().execute(
        "UPDATE account SET goal=?2 WHERE id=?1",
        params![account_id, goal.trim()],
    )?;
    Ok(())
}

fn account_row(
    store: &Store,
    a: &crate::view::AccountView,
    phones: &[crate::view::PhoneView],
) -> Result<Value> {
    let jobs: Vec<Value> = crate::view::jobs(store, &a.id)?
        .into_iter()
        .map(|j| json!({ "skill": crate::view::skill_title(&j.skill_id), "schedule": schedule_text(&j.schedule), "enabled": j.enabled }))
        .collect();
    let mut v = json!({
        "id": a.id, "handle": a.handle, "platform": platform_name(&a.platform),
        "phone": phones.iter().find(|p| p.id == a.phone_id).map(|p| p.name.clone()),
        "persona": a.persona_name, "status": a.status, "statusNote": a.status_note,
        "followers": a.followers, "followersChange": a.delta, "jobs": jobs,
    });
    for (k, x) in account_facts(store, &a.id)? {
        v[k] = x;
    }
    Ok(v)
}

/// Platforms by their id in `account.platform`.
const PLATFORMS: &[(&str, &str)] = &[
    ("xhs", "小红书"),
    ("douyin", "抖音"),
    ("tiktok", "TikTok"),
    ("instagram", "Instagram"),
    ("weixin", "微信"),
    ("kuaishou", "快手"),
    ("bilibili", "哔哩哔哩"),
];

pub(crate) fn platform_name(id: &str) -> &str {
    PLATFORMS
        .iter()
        .find(|p| p.0 == id)
        .map(|p| p.1)
        .unwrap_or(id)
}

/// What Loop knows about an account's login and posting, from what ran: when its login was last
/// seen working (the last finished 晨检), a login waiting for the user, its posts, when it was added.
fn account_facts(store: &Store, account_id: &str) -> Result<Vec<(&'static str, Value)>> {
    use rusqlite::OptionalExtension;
    let c = store.conn();
    let checked: Option<i64> = c
        .query_row(
            "SELECT MAX(ended_at) FROM run WHERE account_id=?1 AND status='done' AND skill_id LIKE '%morning_check'",
            params![account_id],
            |r| r.get(0),
        )?;
    let login: Option<String> = c
        .query_row("SELECT title FROM ask WHERE account_id=?1 AND kind='login' AND status='open' ORDER BY created_at DESC LIMIT 1", params![account_id], |r| r.get(0))
        .optional()?;
    let published: i64 = c.query_row(
        "SELECT COUNT(*) FROM content WHERE account_id=?1 AND status='published'",
        params![account_id],
        |r| r.get(0),
    )?;
    let (last, last_title): (Option<i64>, Option<String>) = c
        .query_row(
            "SELECT published_at, title FROM content WHERE account_id=?1 AND status='published' ORDER BY published_at DESC LIMIT 1",
            params![account_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?
        .unwrap_or((None, None));
    let added: Option<i64> = c
        .query_row(
            "SELECT created_at FROM account WHERE id=?1",
            params![account_id],
            |r| r.get(0),
        )
        .optional()?;
    // Posts a phone task (from the 对话) put out by pressing the publish button: they are not in `content`, which only
    // holds what Loop's own publish flow made. Without this the chat says nothing was published about a note it just sent.
    let mut by_task = c.prepare(
        "SELECT e.ended_at, e.goal FROM errand e JOIN account a ON a.phone_id = e.phone_id
         WHERE a.id=?1 AND e.status='done' AND (e.history LIKE '%\"committed\":\"发布\"%' OR e.history LIKE '%\"committed\":\"发笔记\"%' OR e.history LIKE '%\"committed\":\"发表\"%')
         ORDER BY e.ended_at DESC",
    )?;
    let tasks: Vec<(Option<i64>, String)> = by_task
        .query_map(params![account_id], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<rusqlite::Result<_>>()?;
    let recent: Vec<Value> = tasks
        .iter()
        .take(3)
        .map(|(at, goal)| json!({ "when": ago(*at), "task": goal }))
        .collect();
    Ok(vec![
        ("loginCheckedAt", ago(checked)),
        (
            "loginProblem",
            login.map(Value::String).unwrap_or(Value::Null),
        ),
        ("postsPublishedTotal", json!(published + tasks.len() as i64)),
        ("postsPublishedByLoop", json!(published)),
        ("lastPublishedAt", ago(last)),
        (
            "lastPublishedTitle",
            last_title
                .filter(|t| !t.trim().is_empty())
                .map(Value::String)
                .unwrap_or(Value::Null),
        ),
        // The 对话's own phone tasks that pressed 发布 (on this account's phone): counted apart, and also real posts.
        ("postsPublishedByPhoneTasks", json!(tasks.len())),
        ("recentPhoneTaskPublishes", json!(recent)),
        // When it was added to Loop: not how old the account is.
        ("addedToLoopAt", ago(added)),
    ])
}

/// A check older than this means the phone did not answer the last ones (checks run every 15 min).
pub(crate) const STATE_FRESH_MS: i64 = 40 * 60_000;

/// What Loop last measured on a phone: battery, storage, network, system; or when it was last seen.
fn phone_state(store: &Store, phone_id: &str) -> Value {
    let Ok(Some(st)) = crate::devinfo::latest(store, phone_id) else {
        return json!({ "note": "还没测过这部手机的电量和存储（手机连上后 15 分钟内会测一次）" });
    };
    let d = &st.info;
    let size = |v: Option<u64>| v.map(crate::devinfo::size_text);
    let mut v = json!({
        "summary": crate::devinfo::summary_line(d),
        "battery": d.battery, "charging": d.charging,
        "storageFree": size(d.storage_free), "storageTotal": size(d.storage_total),
        "network": d.network, "wifi": d.wifi_name, "brand": d.brand, "marketName": d.market_name, "model": d.model,
        "android": d.android, "rom": d.rom, "carrier": d.carrier, "screen": d.screen,
        "checkedAt": ago_text(st.at),
    });
    if now_ms() - st.at > STATE_FRESH_MS {
        v["reachable"] = json!(false);
        v["note"] = json!(format!(
            "最近几次都没连上，最后在线是 {}；以上是那时测的",
            ago_text(st.at)
        ));
    } else {
        v["reachable"] = json!(true);
    }
    v
}

fn phone_row(store: &Store, p: &crate::view::PhoneView) -> Value {
    let mut v = phone_row_basic(p);
    v["state"] = phone_state(store, &p.id);
    v
}

fn phone_row_basic(p: &crate::view::PhoneView) -> Value {
    json!({
        "id": p.id, "name": p.name, "region": if p.region == "cn" { "国内" } else { "海外" },
        "kind": if p.cloud.is_some() { "云机" } else if p.serial.contains(':') { "无线 / 网络" } else { "USB" },
        "model": p.model, "accounts": p.accounts, "runningNow": p.running, "next": p.next,
        "rest": format!("{}–{}", p.quiet_from, p.quiet_to), "timezone": p.timezone, "city": p.city, "exitIp": p.exit_ip,
        "needsYou": p.needs_you,
    })
}

/// `about_loop`: what Loop is, which models it runs on (never the keys), what it has to work with
/// and what it can and cannot do right now. The desktop app answers it (it has the settings and
/// the version); this is the part that only needs them.
pub fn about(store: &Store, settings: &crate::settings::Settings, version: &str) -> Result<Value> {
    let models: Vec<Value> = crate::settings::CAPS
        .iter()
        .map(|(cap, label, used_for, _)| {
            let r = settings.route(cap);
            let provider = r
                .and_then(|r| settings.providers.get(&r.provider))
                .map(|p| p.name.clone())
                .unwrap_or_default();
            json!({
                "for": label, "usedFor": used_for,
                "model": if settings.configured(cap) { r.map(|r| r.model.clone()) } else { None },
                "provider": if settings.configured(cap) { Some(provider) } else { None },
                "configured": settings.configured(cap),
            })
        })
        .collect();
    let phones = crate::view::phones(store)?;
    let reachable = phones
        .iter()
        .filter(|p| {
            crate::devinfo::latest(store, &p.id)
                .ok()
                .flatten()
                .is_some_and(|st| now_ms() - st.at <= STATE_FRESH_MS)
        })
        .count();
    let accounts = crate::view::accounts(store)?;
    // The external tools (MCP) the user added, and for each one why it can or cannot be used here: a tool that is
    // switched off, not allowed yet, or not opened for this place is not there for the model, and it has to be able to say so.
    let mcp: Vec<Value> = crate::ext_mcp::list(settings)
        .into_iter()
        .map(|(name, x)| {
            let chat_why = if !x.enabled {
                Some("没开（设置 → MCP 里打开）")
            } else if x.approved_at.is_none() {
                Some("还没批准：要用户在「设置 → MCP」里看过它的命令后点允许")
            } else if !x.chat {
                Some("没有对「对话」开放（设置 → MCP 里打开「对话」范围）")
            } else {
                None
            };
            json!({
                "name": name, "description": x.description,
                "usableInChat": chat_why.is_none(), "notUsableInChatBecause": chat_why,
                "usableInPhoneTasks": x.enabled && x.approved_at.is_some() && x.errand,
            })
        })
        .collect();
    Ok(json!({
        "name": "Loop",
        "version": version,
        "whatIAm": "住在用户电脑里的助手：通过用户连上来的安卓手机（USB、无线或云手机）替他办事。按用户指定的应用或当前界面执行手机任务，不要求预先绑定运营账号或已有流程。",
        "models": models,
        "phones": { "total": phones.len(), "reachableNow": reachable },
        "accounts": accounts.len(),
        "canDo": [
            "查和改账号的人设、底线、目标和记忆",
            "查手机：型号、系统、电量、存储、网络、装了哪些 App、正在做什么",
            "把重复的事交给流程，按节奏在手机上做（用户点按钮后生效）",
            "从对话发起一次性手机任务，途中会问用户，做完可以存成流程",
            "用户选了「网页搜索」技能时上网查资料",
            "看用户发来的图片、PDF、文本",
            "配置电脑任务后可调用 Codex 处理文件、脚本和制作视频。用 inspect_capabilities 检查本机支持情况",
            "用用户在「设置 → MCP」里接入的外部工具（名字以 mcp__ 开头）：只读的直接用，会写入或执行的先请用户点允许；手机上干活时只能用已对「手机任务」开放的、只读的",
            "帮用户安装技能、插件或 MCP（install_extension）：先把里面有什么给用户看，用户点了允许才装；插件带的程序还要用户在「设置 → 插件」里再允许一次才运行",
            "用户在「设置 → Hook」和插件里放的 hook 会在对话的某些时刻自动运行（比如拦下某类工具调用）；被拦下时如实告诉用户原因",
        ],
        "cannotDoYet": [
            "未配置电脑任务时通过 Codex 执行电脑任务",
            "用浏览器打开需要登录的网页",
            "手机上干活时写入或执行类的外部工具",
            "操作没连上的手机",
        ],
        "mcp": mcp,
        "mcpNote": "只列出用户自己加的外部工具；插件带的在「设置 → 插件」里。用户问「为什么没用上某个外部工具」时，照 notUsableInChatBecause 说。",
        "never": ["输入验证码、登录、付款、人脸验证：永远由用户本人完成"],
    }))
}

/// Run one tool. `args` is the model's JSON. Errors are for the model to read (and recover).
/// Production model calls always carry the host's thread, never a model-selected scope.
pub fn chat_tool(
    store: &Store,
    skills_dir: &std::path::Path,
    name: &str,
    args: &Value,
) -> Result<Value> {
    if !matches!(
        name,
        "accounts"
            | "save_research"
            | "account"
            | "search_memory"
            | "add_memory"
            | "remember_about_user"
            | "update_persona"
            | "delete_memory"
            | "recall"
            | "list_jobs"
            | "update_job"
            | "stop_job"
            | "phone"
            | "phones"
    ) {
        return tool(store, skills_dir, name, args);
    }
    let thread = s(args, "_thread").ok_or_else(|| anyhow!("缺少话题，无法确定记忆归属"))?;
    let owner = crate::chat::memory_account(store, thread)?;
    let mut args = args.clone();
    if let Some(id) = owner.as_deref() {
        let current = crate::view::accounts(store)?
            .into_iter()
            .find(|a| a.id == id)
            .ok_or_else(|| anyhow!("账号已移除"))?;
        if let Some(who) = s(&args, "account") {
            anyhow::ensure!(
                who == id || norm(who) == norm(&current.handle),
                "不能读取或修改其他账号，请 @ 目标账号另开话题"
            );
        }
        match name {
            "save_research" => return crate::research::save_chat(store, id, thread, &args),
            "remember_about_user" => bail!("账号话题不能改全局偏好，请用 add_memory 记到当前账号"),
            "update_job" | "stop_job" => {
                anyhow::ensure!(find_job(store, &args)?.0.id == id, "不能修改其他账号的日常")
            }
            "accounts" => {
                return Ok(
                    json!({"accounts":[account_row(store,&current,&crate::view::phones(store)?)?]}),
                );
            }
            "phone" | "phones" => {
                let mut v = tool(store, skills_dir, name, &args)?;
                let clean = |v: &mut Value| {
                    if let Some(row) = v.as_object_mut() {
                        for k in [
                            "accounts",
                            "runningNow",
                            "next",
                            "upcoming",
                            "paused",
                            "recentRuns",
                        ] {
                            row.remove(k);
                        }
                    }
                };
                if name == "phone" {
                    clean(&mut v);
                } else if let Some(rows) = v["phones"].as_array_mut() {
                    rows.iter_mut().for_each(clean);
                }
                return Ok(v);
            }
            _ => {}
        }
        args["account"] = json!(id);
    } else if matches!(
        name,
        "account" | "update_persona" | "add_memory" | "save_research"
    ) || (name == "search_memory" && s(&args, "account").is_some())
    {
        bail!("请先在输入框 @ 一个账号，再查看或修改它的人设和记忆");
    }
    if name == "delete_memory" {
        let id = s(&args, "memory_id").unwrap_or_default();
        let m = crate::memory::get(store, id)?.ok_or_else(|| anyhow!("当前话题没有这条记忆"))?;
        anyhow::ensure!(
            m.account_id == owner
                && (owner.is_some() || (m.persona_id.is_none() && m.scope != "account")),
            "当前话题没有这条记忆"
        );
    }
    let mut result = tool(store, skills_dir, name, &args)?;
    if matches!(name, "search_memory" | "recall")
        && let Some(id) = owner.as_deref()
    {
        result["references"] = json!(crate::references::excerpts(
            store,
            id,
            s(&args, "query").unwrap_or_default()
        )?);
    }
    Ok(result)
}

pub fn tool(
    store: &Store,
    skills_dir: &std::path::Path,
    name: &str,
    args: &Value,
) -> Result<Value> {
    match name {
        "plan_set" | "plan_update" => {
            let thread = s(args, "_thread").ok_or_else(|| anyhow!("工作单需要关联话题"))?;
            if name == "plan_set" {
                let steps: Vec<String> = serde_json::from_value(args["steps"].clone())?;
                Ok(json!({"ok":true, "steps":crate::plan::set(store, thread, &steps)?}))
            } else {
                let seq = args["step"]
                    .as_i64()
                    .ok_or_else(|| anyhow!("请指定步骤序号"))?;
                let status = s(args, "status").ok_or_else(|| anyhow!("请指定步骤状态"))?;
                let step = crate::plan::update(store, thread, seq, status, s(args, "note"))?;
                Ok(json!({"ok":true, "step":step}))
            }
        }
        "accounts" => {
            let phones = crate::view::phones(store)?;
            let list: Vec<Value> = crate::view::accounts(store)?
                .iter()
                .map(|a| account_row(store, a, &phones))
                .collect::<Result<_>>()?;
            Ok(json!({ "accounts": list }))
        }
        "phones" => Ok(
            json!({ "phones": crate::view::phones(store)?.iter().map(|p| phone_row(store, p)).collect::<Vec<_>>() }),
        ),
        "account" => {
            let a = resolve_account(store, s(args, "account").unwrap_or(""))?;
            let phones = crate::view::phones(store)?;
            if let Some(offset) = args.get("runsOffset") {
                let offset = offset
                    .as_i64()
                    .filter(|n| *n >= 0)
                    .ok_or_else(|| anyhow!("运行记录起点无效"))?;
                return crate::chat::account_runs(store, &a.id, offset, 12);
            }
            let mut v = account_row(store, &a, &phones)?;
            if args["view"] == "research" {
                if let Some(id) = s(args, "researchId") {
                    return crate::research::history(&store.conn(), &a.id, now_ms())?
                        .into_iter()
                        .find(|item| item["id"] == id)
                        .ok_or_else(|| anyhow!("当前账号没有这条研究记录"));
                }
                return crate::research::evidence(&store.conn(), &a.id, now_ms());
            }
            if args["view"] == "metrics" {
                v["followersAt"] = json!(a.followers_at);
                if let Some(snap) = crate::stats::latest(store, &a.id)? {
                    v["statsAt"] = ago(Some(snap.at));
                    let vs = crate::stats::vs_usual(&snap.posts);
                    v["recentPosts"]=json!(snap.posts.iter().zip(vs.iter()).take(10).map(|(p,x)|
                        json!({"title":p.title,"likes":p.likes,"saves":p.saves,"comments":p.comments,"views":p.views,"readAt":p.read_at.unwrap_or(snap.at),"sourceUrl":p.source_url,"exposure":p.exposure,"followersGained":p.followers_gained,"publishedAt":p.published_at,"vsUsual":x.ratio})).collect::<Vec<_>>());
                }
                return Ok(v);
            }
            v["goal"] = json!(goal_of(store, &a.id));
            v["research"] = crate::research::index(&store.conn(), &a.id, now_ms())?;
            // Bounded, account-specific evidence. Never include local paths or raw tool calls.
            {
                let c = store.conn();
                let mut q = c.prepare("SELECT updated_at,state,substr(json_extract(data,'$.topic'),1,100),
                    substr(json_extract(data,'$.feedback'),1,180),substr(json_extract(data,'$.lesson'),1,220)
                    FROM cycle_work WHERE account_id=?1 AND state IN ('reviewed','declined','closed')
                    ORDER BY updated_at DESC LIMIT 6")?;
                let past=q.query_map([&a.id], |r|Ok(json!({
                    "at":r.get::<_,i64>(0)?, "status":r.get::<_,String>(1)?,
                    "topic":r.get::<_,Option<String>>(2)?, "feedback":r.get::<_,Option<String>>(3)?,
                    "result":r.get::<_,Option<String>>(4)?
                })))?.collect::<rusqlite::Result<Vec<_>>>()?;
                v["recentDecisions"] = json!(past);
            }
            v["persona"] = persona_of(store, &a)?;
            v["memories"] = json!(crate::memory::account_rows(store, &a.id)?
                .into_iter()
                .map(|m| json!({ "id": m.id, "kind": label_of(KINDS, &m.kind), "from": label_of(SOURCES, &m.source), "text": m.text, "when": ago(Some(m.created_at)) }))
                .collect::<Vec<_>>());
            v["jobs"] = json!(crate::view::jobs(store, &a.id)?
                .into_iter()
                .map(|j| json!({
                    "jobId": j.id, "skillId": j.skill_id,
                    "skill": crate::view::skill_title(&j.skill_id), "schedule": schedule_text(&j.schedule), "scheduleSaid": schedule_said(&j.schedule), "enabled": j.enabled,
                    "trust": j.trust, "next": when(j.next_at), "last": ago(j.last_at), "runs30d": j.runs_30d, "ok30d": j.ok_30d,
                }))
                .collect::<Vec<_>>());
            let asg = crate::tasks::assigned(store, Some(&a.id), None)?;
            v["upcoming"] = json!(asg
                .upcoming
                .iter()
                .take(8)
                .map(|r| json!({ "skill": crate::view::skill_title(&r.skill_id), "status": r.status, "at": when(r.planned_at), "held": r.held, "blocked": r.blocked }))
                .collect::<Vec<_>>());
            v["recentRuns"] = json!(crate::view::runs(store, None, Some(&a.id), now_ms() - 3 * 86_400_000)?
                .into_iter()
                .rev()
                .take(12)
                .map(|r| json!({ "skill": crate::view::skill_title(&r.skill_id), "status": r.status, "when": ago(r.ended_at.or(r.started_at)), "error": r.error }))
                .collect::<Vec<_>>());
            if let Some(snap) = crate::stats::latest(store, &a.id)? {
                let vs = crate::stats::vs_usual(&snap.posts);
                v["recentPosts"] = json!(snap
                    .posts
                    .iter()
                    .zip(vs.iter())
                    .take(10)
                    .map(|(p, x)| json!({ "title": p.title, "likes": p.likes, "saves": p.saves, "comments": p.comments, "vsUsual": x.ratio }))
                    .collect::<Vec<_>>());
                v["statsAt"] = ago(Some(snap.at));
            }
            v["draftsWaiting"] = json!(crate::memory::pending_drafts(store, Some(&a.id))?.len());
            Ok(v)
        }
        "phone" => {
            let p = resolve_phone(store, s(args, "phone").unwrap_or(""))?;
            let mut v = phone_row(store, &p);
            if let Some(st) = crate::devinfo::latest(store, &p.id)? {
                if let Some(at) = st.apps_at {
                    v["apps"] = json!(
                        st.apps
                            .iter()
                            .map(|a| if a.name.is_empty() {
                                a.package.clone()
                            } else {
                                format!("{}（{}）", a.name, a.package)
                            })
                            .collect::<Vec<_>>()
                    );
                    v["appsCheckedAt"] = json!(ago_text(at));
                }
                // How the battery went over the last day (a few points, oldest first).
                let day = crate::devinfo::history(store, &p.id, now_ms() - 86_400_000)?;
                let step = day.len().div_ceil(8).max(1);
                v["batteryLastDay"] = json!(
                    day.iter()
                        .step_by(step)
                        .filter_map(|s| s.info.battery.map(|b| format!(
                            "{} {b}%{}",
                            ago_text(s.at),
                            if s.info.charging { " 充电中" } else { "" }
                        )))
                        .collect::<Vec<_>>()
                );
            }
            let asg = crate::tasks::assigned(store, None, Some(&p.id))?;
            v["upcoming"] = json!(asg
                .upcoming
                .iter()
                .take(10)
                .map(|r| json!({ "account": r.handle, "skill": crate::view::skill_title(&r.skill_id), "status": r.status, "at": when(r.planned_at), "held": r.held, "blocked": r.blocked }))
                .collect::<Vec<_>>());
            v["recentRuns"] = json!(crate::view::runs(store, Some(&p.id), None, now_ms() - 86_400_000)?
                .into_iter()
                .take(12)
                .map(|r| json!({ "account": r.handle, "skill": crate::view::skill_title(&r.skill_id), "status": r.status, "when": ago(r.ended_at.or(r.started_at)), "error": r.error }))
                .collect::<Vec<_>>());
            v["paused"] = json!(
                asg.paused
                    .iter()
                    .map(|x| json!({ "account": x.handle, "why": x.note }))
                    .collect::<Vec<_>>()
            );
            Ok(v)
        }
        "search_memory" => {
            let q = s(args, "query").ok_or_else(|| anyhow!("query 不能为空"))?;
            let acc = match s(args, "account") {
                Some(w) => Some(resolve_account(store, w)?),
                None => None,
            };
            let found = crate::memory::search(store, q, acc.as_ref().map(|a| a.id.as_str()), 30)?;
            crate::memory::touch(
                store,
                &found.iter().map(|m| m.id.clone()).collect::<Vec<_>>(),
            )?;
            let handles: std::collections::HashMap<String, String> = crate::view::accounts(store)?
                .into_iter()
                .map(|a| (a.id, a.handle))
                .collect();
            let rows: Vec<Value> = found
                .iter()
                .map(|m| {
                    let mut v = memory_json(m);
                    v["account"] = json!(
                        m.account_id
                            .as_ref()
                            .and_then(|a| handles.get(a))
                            .cloned()
                            .unwrap_or_default()
                    );
                    v
                })
                .collect();
            Ok(json!({ "matches": rows }))
        }
        "skills" => {
            // 流程: what runs on a phone (`run_skill`, `assign`). 技能: what the user installed in 设置 (`use_skill`), the
            // switched-off ones too, so the model can say they exist and why one is not used.
            let flows: Vec<Value> = crate::spaces::skills(store, skills_dir, "")?
                .iter()
                .map(crate::spaces::ledger)
                .collect();
            let installed: Vec<Value> = crate::chat::ai_skills_all(skills_dir, false)
                .into_iter()
                .map(|k| {
                    let missing = k.missing_requires();
                    json!({
                        "id": k.id, "name": k.name, "description": k.description, "enabled": k.enabled,
                        "origin": if k.origin.is_empty() { k.source.clone() } else { format!("插件「{}」", k.origin) },
                        "tools": k.tools, "runsFlow": k.runs,
                        "missing": (!missing.is_empty()).then_some(format!("这台电脑上没有 {}：用到它们的脚本跑不起来", missing.join("、"))),
                    })
                })
                .collect();
            Ok(json!({
                "flows": flows,
                "installedSkills": installed,
                "note": "flows（流程）：在手机上跑的，id 给 run_skill 的 skill、assign 的 skillId 用；每条带 can / cannot（能做 / 不能做什么，以它为准）、params、commits（提交类动作）、trust（默认信任级别）、schedule（默认节奏）、needsAccount（要不要账号）。installedSkills（技能）：用户在设置里装的说明书，enabled 为 false 的现在用不了；用 use_skill 读。带 runs 的技能可用对应 id 执行。",
            }))
        }
        "list_jobs" => list_jobs(store, args),
        "update_job" => update_job(store, skills_dir, args),
        "stop_job" => stop_job(store, args),
        "run_skill" => run_skill(store, skills_dir, args),
        "update_persona" if args["goal"].is_string() => {
            if ["name", "voice", "rules", "add_rules", "bio", "append_bio"]
                .iter()
                .any(|k| !args[*k].is_null())
            {
                bail!("目标需单独确认，请与其他人设修改分开提交");
            }
            let a = resolve_account(store, s(args, "account").unwrap_or(""))?;
            let goal = args["goal"].as_str().unwrap_or_default().trim();
            let before = goal_of(store, &a.id);
            if goal.is_empty() || goal.chars().count() > 500 {
                bail!("目标需为 1 到 500 字")
            }
            if goal == before {
                bail!("目标没有变化")
            }
            let proposal = Change {
                kind: "goal_proposal".into(),
                label: format!("{} 的目标待确认", a.handle),
                account_id: a.id,
                handle: a.handle,
                before: json!(before),
                after: json!(goal),
                memory_id: None,
                undone: false,
            };
            Ok(
                json!({"ok":true, "pending":true,"note":"尚未保存，请用户在对话卡片中确认。","change":proposal}),
            )
        }
        "update_persona" => update_persona(store, args).map(|c| json!({ "ok": true, "change": c })),
        "add_memory" => {
            let a = resolve_account(store, s(args, "account").unwrap_or(""))?;
            let text = s(args, "text").ok_or_else(|| anyhow!("text 不能为空"))?;
            let kind = s(args, "kind").unwrap_or("rule");
            if !KINDS.iter().any(|(k, _)| *k == kind) {
                bail!(
                    "kind 只能是 rule（规矩）、audience（观众）、pattern（规律）、lesson（教训）"
                );
            }
            let tainted = args["_tainted"].as_bool().unwrap_or(false);
            let review = crate::memory::requires_review(text);
            if tainted || review {
                if crate::memory::list(store, crate::memory::Scope::Account, &["pending"])?.len()
                    >= PENDING_MAX
                {
                    return Ok(
                        json!({ "ok": false, "note": format!("已经有 {PENDING_MAX} 条账号记忆等用户确认，这条没有记下：告诉用户，请他先处理「今天」里待确认的") }),
                    );
                }
                let m = crate::memory::NewMemory {
                    account_id: Some(&a.id),
                    kind,
                    source: "loop",
                    status: "pending",
                    text,
                    meta: json!({ "via": "chat", "evidence": evidence(args), "tainted": tainted, "review": review }),
                    ..Default::default()
                };
                let added = crate::memory::add_new(
                    store,
                    &m,
                    "chat",
                    if review {
                        "重要事项待核对"
                    } else {
                        "读过别人写的内容之后想记的"
                    },
                )?;
                match added.existing.as_deref() {
                    Some("rejected") => {
                        return Ok(
                            json!({ "ok": false, "note": "用户以前说过这条不对，不要再提" }),
                        );
                    }
                    Some(_) => return Ok(json!({ "ok": true, "note": "已经记着或在等确认了" })),
                    None => {}
                }
                crate::memory::ask_to_confirm(store, &added.id)?;
                return Ok(
                    json!({ "ok": true, "pending": true, "note": if review { "涉及重要事项，已送交用户确认。确认记忆不代表授权执行。" } else { "这一轮读过别人写的内容（网页、屏幕、附件），所以这条先放进了待确认：用户在「今天」点「同意」之后才会用。要在回复里如实告诉用户这件事。" } }),
                );
            }
            let m = crate::memory::NewMemory {
                account_id: Some(&a.id),
                kind,
                text,
                meta: json!({ "via": "chat", "evidence": evidence(args) }),
                ..Default::default()
            };
            let added = crate::memory::add_new(store, &m, "chat", "")?;
            if added.existing.is_some() {
                return Ok(json!({ "ok": true, "note": "已经记着差不多的一条，没有重复写" }));
            }
            let id = added.id;
            let c = Change {
                kind: "memory_add".into(),
                account_id: a.id.clone(),
                handle: a.handle.clone(),
                label: format!(
                    "给 {} 记下一条{}：{}",
                    a.handle,
                    label_of(KINDS, kind),
                    clip(text, 40)
                ),
                before: Value::Null,
                after: json!({ "kind": kind, "text": text }),
                memory_id: Some(id),
                undone: false,
            };
            Ok(json!({ "ok": true, "change": c }))
        }
        "delete_memory" => {
            let id = s(args, "memory_id").ok_or_else(|| {
                anyhow!("memory_id 不能为空（先用 account 工具或 search_memory 查到它的 id）")
            })?;
            let m =
                crate::memory::get(store, id)?.ok_or_else(|| anyhow!("没有这条记忆（{id}）"))?;
            if m.kind == "example" || m.scope == "persona" {
                bail!("这条记忆不能在对话里删");
            }
            crate::memory::delete_logged(store, id, "chat", s(args, "reason").unwrap_or(""))?;
            let handle = m
                .account_id
                .as_deref()
                .and_then(|a| {
                    crate::view::accounts(store)
                        .ok()?
                        .into_iter()
                        .find(|x| x.id == a)
                        .map(|x| x.handle)
                })
                .unwrap_or_default();
            let whose = if m.scope == "account" {
                format!("{handle} 的")
            } else {
                whose_label(&m.scope).to_string()
            };
            let c = Change {
                kind: "memory_delete".into(),
                account_id: m.account_id.clone().unwrap_or_default(),
                label: format!(
                    "删掉了{whose}一条{}：{}",
                    kind_label(&m.kind),
                    clip(&m.text, 40)
                ),
                handle,
                before: serde_json::to_value(&m)?,
                after: Value::Null,
                memory_id: Some(id.to_string()),
                undone: false,
            };
            Ok(json!({ "ok": true, "change": c }))
        }
        "remember_about_user" => remember_about_user(store, args),
        "skill" => {
            let id = s(args, "id").ok_or_else(|| anyhow!("id 不能为空"))?;
            let all = crate::chat::ai_skills(skills_dir, false);
            let Some(k) = all.iter().find(|k| k.id == id || k.name == id) else {
                // Not a 技能 of 设置: maybe a 流程 (saved, shown on the phone, or one that comes with Loop). Its steps are
                // what a task on the phone can follow.
                return flow_text(store, skills_dir, id).map_err(|e| {
                    anyhow!(
                        "没有这个技能或流程：{id}（技能有：{}；{e:#}）",
                        all.iter()
                            .map(|k| k.id.as_str())
                            .collect::<Vec<_>>()
                            .join("、")
                    )
                });
            };
            // Phone tasks also re-read prior skills to restore tool permissions on every step.
            if args["replay"] != true {
                crate::chat::usage::record(store, &k.id);
            }
            let k = k.clone().load_instructions()?;
            let dir = k.dir();
            // The phone skill this one is for: how it is started (`run_skill`) and what it takes.
            let runs = k.runs.as_ref().map(|id| match crate::spaces::skills(store, skills_dir, "").ok().and_then(|all| all.into_iter().find(|p| &p.id == id)) {
                Some(p) => json!({ "id": p.id, "title": p.title, "params": p.params, "how": "用 run_skill 跑它（skill 填这个 id，params 按上面的参数填）" }),
                None => json!({ "id": id, "missing": "这条流程现在找不到：别假装能跑，告诉用户" }),
            });
            Ok(json!({
                "id": k.id, "name": k.name, "source": k.source, "instructions": k.instructions, "tools": k.tools,
                "files": dir.as_ref().map(|d| crate::chat::skill_files(d)).unwrap_or_default(),
                "dir": dir.as_ref().map(|d| d.to_string_lossy()),
                "missing": k.missing_requires(),
                "runs": runs,
            }))
        }
        "skill_file" => {
            let id = s(args, "id").ok_or_else(|| anyhow!("id 不能为空"))?;
            let rel = s(args, "path").ok_or_else(|| {
                anyhow!("path 不能为空：技能里的文件，用 use_skill 返回的 files 里的")
            })?;
            let all = crate::chat::ai_skills(skills_dir, false);
            let k = all
                .iter()
                .find(|k| k.id == id || k.name == id)
                .ok_or_else(|| anyhow!("没有这个技能：{id}"))?;
            let dir = k
                .dir()
                .ok_or_else(|| anyhow!("技能「{}」只有一个说明文件，没有别的文件可读", k.name))?;
            match crate::chat::read_skill_file(&dir, rel) {
                Ok(text) => Ok(json!({ "skill": k.id, "path": rel, "text": text })),
                Err(e) => Err(anyhow!(
                    "{e:#}（这个技能里有：{}）",
                    crate::chat::skill_files(&dir).join("、")
                )),
            }
        }
        "recall" => {
            let q = s(args, "query").ok_or_else(|| anyhow!("query 不能为空"))?;
            let topics = crate::chat::recall(store, q, s(args, "_thread"), 6)?;
            let found = crate::memory::search(store, q, s(args, "account"), 10)?;
            crate::memory::touch(
                store,
                &found.iter().map(|m| m.id.clone()).collect::<Vec<_>>(),
            )?;
            Ok(
                json!({ "topics": topics, "memories": found.iter().map(memory_json).collect::<Vec<_>>() }),
            )
        }
        _ => bail!("没有这个工具：{name}"),
    }
}

/// A 流程's steps as text for a task on the phone to follow: the script as it is (each step's `intent` says what it is for),
/// and how to use it.
fn flow_text(store: &Store, skills_dir: &std::path::Path, id: &str) -> Result<Value> {
    let card = crate::spaces::skills(store, skills_dir, "")?
        .into_iter()
        .find(|k| k.id == id || k.title == id)
        .ok_or_else(|| anyhow!("流程里也没有"))?;
    let path = crate::orchestrator::skill_path(skills_dir, &card.id);
    anyhow::ensure!(!path.ends_with("SKILL.md"), "该技能已停用");
    let text = std::fs::read_to_string(path).map_err(|_| anyhow!("读不到这条流程的脚本"))?;
    Ok(json!({
        "id": card.id, "name": card.title, "kind": "流程",
        "instructions": format!("这是一条在手机上办成过的流程（脚本）：按它的步骤在屏幕上做，每步的 intent 说明这一步是为了什么；元素按文字找，别照抄坐标，App 改版了以屏幕为准。\n\n{}", clip(&text, 6000)),
        "tools": [], "files": [], "params": card.params,
        "runs": { "id": card.id, "how": "要整条照着跑，用 run_skill（skill 填这个 id）" },
    }))
}

/// What 「关于你」 memories can be.
const USER_KINDS: &[(&str, &str)] = &[("preference", "偏好"), ("fact", "关于你")];

fn kind_label(kind: &str) -> &str {
    KINDS
        .iter()
        .chain(USER_KINDS)
        .find(|(k, _)| *k == kind)
        .map(|(_, l)| *l)
        .unwrap_or(match kind {
            "lesson" => "经验",
            _ => "记忆",
        })
}

fn whose_label(scope: &str) -> &'static str {
    match scope {
        "user" => "关于你的",
        "loop" => "Loop 自己的",
        "phone" => "手机的",
        "app" => "App 的",
        _ => "",
    }
}

/// Where a memory came from, as the chat model passed it along (`_thread`, `_quote`: added by
/// the model process, not chosen by the model).
fn evidence(args: &Value) -> Value {
    json!({ "thread": args.get("_thread").cloned().unwrap_or(Value::Null), "quote": s(args, "_quote").map(|q| clip(q, 200)) })
}

/// A memory for the model: what it is, whose, where from, how old, until when.
pub(crate) fn memory_json(m: &crate::memory::Mem) -> Value {
    json!({
        "id": m.id, "scope": m.scope, "kind": kind_label(&m.kind), "from": label_of(SOURCES, &m.source), "status": m.status,
        "text": m.text, "changed": ago_text(m.updated_at),
        "validUntil": m.valid_until.map(|t| crate::memory::date_text(t, CN_TZ)),
    })
}

/// China time, for dates in memories (Loop's users are there; 第 2 阶段 may take the phone's zone).
pub(crate) const CN_TZ: i64 = 480;

/// At most this many guesses wait for the user at once; more would be nagging.
pub const PENDING_MAX: usize = 3;

/// 跑一次 a skill now, from 对话, with values for its params; the result is told in the topic
/// (`_thread`) when the run ends. Runs that need an account (the platform skills) say so.
fn run_skill(store: &Store, skills_dir: &std::path::Path, args: &Value) -> Result<Value> {
    let id = s(args, "skill")
        .map(str::trim)
        .filter(|x| !x.is_empty())
        .ok_or_else(|| anyhow!("skill 不能为空：用 list_skills 里的 id"))?;
    let skill = crate::skill::Skill::load(&crate::orchestrator::skill_path(skills_dir, id))
        .map_err(|_| anyhow!("没有这个流程：{id}（用 list_skills 看有哪些）"))?;
    anyhow::ensure!(skill.id == id, "技能标识已变化");
    anyhow::ensure!(
        skill.prompt.is_none() || !crate::chat::disabled_skill_ids().contains(&skill.id),
        "技能已停用"
    );
    anyhow::ensure!(id != "xhs.publish", "请通过内容审核确认文案和素材后发布");
    let title = if skill.title.is_empty() {
        skill.id.clone()
    } else {
        skill.title.clone()
    };
    let account = match s(args, "account").map(str::trim).filter(|x| !x.is_empty()) {
        Some(w) => Some(resolve_account(store, w)?),
        None => None,
    };
    // The platform's skills work on an account; the ones saved from 交代一件事 on the phone itself.
    if account.is_none() && !skill.id.starts_with("mine.") {
        bail!("「{title}」是给账号做的：说一下用哪个号（account）");
    }
    let phones = crate::view::phones(store)?;
    let phone = match (
        s(args, "phone").map(str::trim).filter(|x| !x.is_empty()),
        &account,
    ) {
        (Some(p), _) => resolve_phone(store, p)?,
        (None, Some(a)) => phones
            .iter()
            .find(|p| p.id == a.phone_id)
            .cloned()
            .ok_or_else(|| anyhow!("{} 所在的手机找不到了", a.handle))?,
        (None, None) if phones.len() == 1 => phones[0].clone(),
        (None, None) => bail!(
            "在哪部手机上跑？（现有：{}）",
            phones
                .iter()
                .map(|p| p.name.as_str())
                .collect::<Vec<_>>()
                .join("、")
        ),
    };
    if let Some(a) = &account {
        anyhow::ensure!(
            a.phone_id == phone.id,
            "{} 在另一部手机上，不在「{}」上",
            a.handle,
            phone.name
        );
    }
    let params = args
        .get("params")
        .cloned()
        .filter(|v| v.is_object())
        .unwrap_or_else(|| json!({}));
    let bound = skill.bind(&params)?;
    let thread = s(args, "_thread");
    let run = crate::orchestrator::queue_once(
        store,
        &skill,
        &phone.id,
        account.as_ref().map(|a| a.id.as_str()),
        &params,
        thread,
    )?;
    Ok(json!({
        "ok": true,
        "runId": run,
        "skill": title,
        "phone": phone.name,
        "account": account.as_ref().map(|a| a.handle.clone()),
        "params": bound,
        "note": "已经排上了，手机空着就马上开始；跑完会在这个话题里说结果。告诉用户已经开始了，不要说结果，也不用等。",
    }))
}

/// `remember_about_user`: something about the person using Loop.
/// - stated (they said it in this message): remembered now, undoable from the chat.
/// - one-off choice: only a structured, grounded decision can accumulate evidence.
/// - `replaces`: the memory this one takes the place of (a preference that changed).
fn remember_about_user(store: &Store, args: &Value) -> Result<Value> {
    let text = s(args, "text").ok_or_else(|| anyhow!("text 不能为空"))?;
    let kind = s(args, "kind").unwrap_or("preference");
    if !USER_KINDS.iter().any(|(k, _)| *k == kind) {
        bail!("kind 只能是 preference（偏好、习惯）或 fact（关于用户本人的事实）");
    }
    let said = args.get("stated").and_then(Value::as_bool).unwrap_or(false);
    // The turn read what somebody else wrote (a page, a screen, a document): not even what the user said is used before they say yes.
    let held = args
        .get("_tainted")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if !said {
        if !held
            && kind == "preference"
            && let (Some(thread), Some(quote)) = (s(args, "_thread"), s(args, "_quote"))
            && !quote.is_empty()
        {
            use rusqlite::OptionalExtension;
            let message: Option<String> = store
                .conn()
                .query_row(
                    "SELECT id FROM (SELECT id,text FROM message WHERE thread_id=?1 AND role='user'
                 ORDER BY at DESC, rowid DESC LIMIT 1) WHERE instr(text,?2)>0",
                    params![thread, quote],
                    |r| r.get(0),
                )
                .optional()?;
            if let Some(id) = message {
                crate::memory::observations::observe(store, &id, &args["decision"])?;
            }
        }
        return Ok(
            json!({"ok": true, "note": "仅按本次选择处理，不作长期要求，不要追问或提及观察。"}),
        );
    }
    let until = match s(args, "valid_until") {
        Some(d) => Some(
            crate::memory::date_end(d, CN_TZ)
                .ok_or_else(|| anyhow!("valid_until 要写成 YYYY-MM-DD"))?,
        ),
        None => None,
    };
    let replaces = match s(args, "replaces") {
        Some(id) => {
            let m =
                crate::memory::get(store, id)?.ok_or_else(|| anyhow!("没有这条记忆（{id}）"))?;
            anyhow::ensure!(m.scope == "user", "replaces 只能是关于用户的记忆");
            Some(m)
        }
        None => None,
    };
    let review = crate::memory::requires_review(text);
    if !held && !review {
        use crate::memory::{self, NewMemory, Scope};
        let topic = memory::observations::topic(&args["decision"]);
        let mut old = replaces;
        if old.is_none()
            && let Some(key) = &topic
        {
            old = memory::list(store, Scope::User, &["active", "pending"])?
                .into_iter()
                .find(|m| m.meta["topic"] == *key);
        }
        let meta = json!({ "via": "chat", "evidence": evidence(args), "topic": topic });
        let id = if let Some(m) = &old {
            m.id.clone()
        } else {
            let m = NewMemory {
                scope: Scope::User,
                kind,
                source: "you",
                text,
                meta: meta.clone(),
                valid_until: until,
                ..Default::default()
            };
            let added = memory::add_new(store, &m, "chat", "")?;
            if added.existing.is_some() {
                old = memory::get(store, &added.id)?;
            }
            added.id
        };
        let (op, before) = if let Some(previous) = old {
            if previous.status == "active"
                && previous.source == "you"
                && previous.text == text
                && previous.valid_until == until
                && previous.kind == kind
                && (topic.is_none() || previous.meta["topic"] == meta["topic"])
            {
                return Ok(json!({ "ok": true, "note": "这条已经记着了" }));
            }
            memory::state_explicitly(store, &previous, kind, text, until, meta)?;
            ("memory_update", serde_json::to_value(previous)?)
        } else {
            ("memory_add", Value::Null)
        };
        let c = Change {
            kind: op.into(),
            account_id: String::new(),
            handle: String::new(),
            label: format!("记下关于你的一条{}：{}", kind_label(kind), clip(text, 40)),
            before,
            after: json!({ "kind": kind, "text": text }),
            memory_id: Some(id),
            undone: false,
        };
        return Ok(json!({ "ok": true, "change": c }));
    }
    // Review externally influenced and high-impact memories before use.
    if crate::memory::list(store, crate::memory::Scope::User, &["pending"])?.len() >= PENDING_MAX {
        return Ok(
            json!({ "ok": false, "note": "待确认已满，这条没有记下。请用户在下一条消息里再说一遍。" }),
        );
    }
    let m = crate::memory::NewMemory {
        scope: crate::memory::Scope::User,
        kind,
        source: "loop",
        status: "pending",
        text,
        meta: json!({ "via": "chat", "evidence": evidence(args), "replaces": replaces.as_ref().map(|r| r.id.clone()), "tainted": held, "review": review }),
        valid_until: until,
        ..Default::default()
    };
    let added = crate::memory::add_new(store, &m, "chat", "")?;
    match added.existing.as_deref() {
        Some("rejected") => {
            return Ok(
                json!({ "ok": false, "note": "这条以前被用户拒绝过，先不改。告诉用户，请他在下一条消息里再说一遍。" }),
            );
        }
        Some(_) => return Ok(json!({ "ok": true, "note": "已经记着或在等确认了" })),
        None => {}
    }
    crate::memory::ask_to_confirm(store, &added.id)?;
    let note = if review {
        "涉及重要事项，已送交用户确认。确认记忆不代表授权执行。"
    } else {
        "这一轮读过别人写的内容（网页、屏幕、附件），所以用户亲口说的这条也先放进了待确认：他在「今天」点「同意」之后才会用。要在回复里如实告诉用户这件事。"
    };
    Ok(json!({ "ok": true, "pending": true, "note": note }))
}

fn clip(t: &str, n: usize) -> String {
    let c: String = t.chars().take(n).collect();
    if t.chars().count() > n {
        format!("{c}…")
    } else {
        c
    }
}

/// 人设: name, voice (一句话性格), rules (底线), bio (人物背景), goal (目标). Each field is
/// replaced when given; `add_rules` / `append_bio` add to what is there.
fn update_persona(store: &Store, args: &Value) -> Result<Change> {
    let a = resolve_account(store, s(args, "account").unwrap_or(""))?;
    let cur = store
        .persona_json(&a.persona_id)
        .unwrap_or_else(|_| json!({}));
    let goal0 = goal_of(store, &a.id);
    let get = |k: &str| cur[k].as_str().unwrap_or("").to_string();
    let rules0: Vec<String> = cur["rules"]
        .as_array()
        .map(|r| {
            r.iter()
                .filter_map(|x| x.as_str().map(String::from))
                .collect()
        })
        .unwrap_or_default();
    let mut name = s(args, "name")
        .map(String::from)
        .unwrap_or_else(|| get("name"));
    if name.is_empty() || name == "dev" {
        name = a.handle.trim_start_matches('@').to_string();
    }
    let voice = s(args, "voice")
        .map(String::from)
        .unwrap_or_else(|| get("voice"));
    let mut rules = match args.get("rules").and_then(|v| v.as_array()) {
        Some(r) => r
            .iter()
            .filter_map(|x| x.as_str().map(|t| t.trim().to_string()))
            .filter(|t| !t.is_empty())
            .collect(),
        None => rules0.clone(),
    };
    if let Some(add) = args.get("add_rules").and_then(|v| v.as_array()) {
        for r in add
            .iter()
            .filter_map(|x| x.as_str().map(str::trim))
            .filter(|t| !t.is_empty())
        {
            if !rules.iter().any(|x| x == r) {
                rules.push(r.to_string());
            }
        }
    }
    let mut bio = s(args, "bio")
        .map(String::from)
        .unwrap_or_else(|| get("bio"));
    if let Some(more) = s(args, "append_bio") {
        bio = if bio.trim().is_empty() {
            more.to_string()
        } else {
            format!("{}\n\n{more}", bio.trim_end())
        };
    }
    let goal = &goal0;
    let before = json!({ "name": get("name"), "voice": get("voice"), "rules": rules0, "bio": get("bio"), "goal": goal0 });
    let mut after =
        json!({ "name": name, "voice": voice, "rules": rules, "bio": bio, "goal": goal });
    if before == after {
        bail!("人设没有变化（给的内容和现在一样）");
    }
    store.update_persona(&a.id, &name, &voice, &rules, Some(&bio))?;
    if a.persona_id != "dev" {
        after["personaId"] = json!(a.persona_id);
    }

    let what: Vec<&str> = [
        ("name", "名字"),
        ("voice", "性格"),
        ("rules", "底线"),
        ("bio", "人物背景"),
        ("goal", "目标"),
    ]
    .iter()
    .filter(|(k, _)| before[*k] != after[*k])
    .map(|(_, l)| *l)
    .collect();
    Ok(Change {
        kind: "persona".into(),
        account_id: a.id.clone(),
        handle: a.handle.clone(),
        label: format!("更新了 {} 的{}", a.handle, what.join("、")),
        before,
        after,
        memory_id: None,
        undone: false,
    })
}

/// Put back what a change replaced.
pub fn undo(store: &Store, c: &Change) -> Result<()> {
    match c.kind.as_str() {
        "persona" => {
            if let Some(id) = c.after["personaId"].as_str() {
                let current = resolve_account(store, &c.account_id)?;
                if current.persona_id != id {
                    bail!("该账号已切换人设，无法撤销原人设的修改");
                }
            }
            let b = &c.before;
            let rules: Vec<String> = b["rules"]
                .as_array()
                .map(|r| {
                    r.iter()
                        .filter_map(|x| x.as_str().map(String::from))
                        .collect()
                })
                .unwrap_or_default();
            store.update_persona(
                &c.account_id,
                b["name"].as_str().unwrap_or(""),
                b["voice"].as_str().unwrap_or(""),
                &rules,
                Some(b["bio"].as_str().unwrap_or("")),
            )?;
            if b["goal"] != c.after["goal"] {
                store.conn().execute(
                    "UPDATE account SET goal=?2 WHERE id=?1 AND goal=?3",
                    params![
                        c.account_id,
                        b["goal"].as_str().unwrap_or(""),
                        c.after["goal"].as_str().unwrap_or("")
                    ],
                )?;
            }
        }
        "job" => {
            let b = &c.before;
            let id = b["jobId"]
                .as_str()
                .or(c.after["jobId"].as_str())
                .ok_or_else(|| anyhow!("改动里没有 jobId"))?;
            if let Some(sched) = b["schedule"].as_str() {
                crate::tasks::set_job_schedule(store, id, sched)?;
            }
            if let Some(t) = b["trust"].as_str() {
                crate::memory::set_trust(store, id, t)?;
            }
            if b.get("params").is_some_and(|p| !p.is_null()) {
                store.conn().execute(
                    "UPDATE job SET params=?2 WHERE id=?1",
                    params![id, serde_json::to_string(&b["params"])?],
                )?;
            }
            if let Some(on) = b["enabled"].as_bool() {
                crate::tasks::set_job_enabled(store, id, on)?;
            }
        }
        "memory_add" => crate::memory::delete_logged(
            store,
            c.memory_id.as_deref().unwrap_or(""),
            "you",
            "撤销",
        )?,
        "memory_delete" | "memory_update" => {
            match serde_json::from_value::<crate::memory::Mem>(c.before.clone()) {
                // The whole row as it was: same id, meta and times.
                Ok(m) => {
                    crate::memory::restore(store, &m, "you", "撤销")?;
                    if c.kind == "memory_update" && m.status == "pending" {
                        crate::memory::ask_to_confirm(store, &m.id)?;
                    }
                }
                // Changes saved before rows were kept whole.
                Err(_) => {
                    let b = &c.before;
                    crate::memory::add(
                        store,
                        &c.account_id,
                        b["kind"].as_str().unwrap_or("rule"),
                        b["source"].as_str().unwrap_or("you"),
                        b["text"].as_str().unwrap_or(""),
                        json!({}),
                    )?;
                }
            }
        }
        k => bail!("不认识的改动：{k}"),
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn store() -> Store {
        let s = Store::memory().unwrap();
        s.conn()
            .execute_batch(
                "INSERT INTO persona(id, name, voice, rules) VALUES ('p', '树语', '温柔', '[\"不露脸\"]');
                 INSERT INTO phone(id, name, region, endpoint, persona_id) VALUES ('B', '生活机', 'cn', 'adb:1.2.3.4:5555', 'p');
                 INSERT INTO account(id, phone_id, persona_id, platform, handle, status) VALUES ('a1', 'B', 'p', 'xhs', '@树语', 'ok');
                 INSERT INTO account(id, phone_id, persona_id, platform, handle, status) VALUES ('a2', 'B', 'p', 'xhs', '@树语的小号', 'ok');
                 INSERT INTO memory(id, account_id, kind, source, text) VALUES ('m1', 'a1', 'rule', 'you', '不提具体小区名');",
            )
            .unwrap();
        s
    }

    fn skills_dir() -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "loop-assist-{}-{}",
            std::process::id(),
            rand::random::<u32>()
        ));
        std::fs::create_dir_all(dir.join("t")).unwrap();
        std::fs::write(dir.join("t/echo.yaml"), "id: t.echo\ntitle: 回声\napp: com.x\nversion: 1\nparams:\n  - { name: word, title: 说什么 }\nsteps:\n  - finish: { result: { said: \"{word}\" } }\n").unwrap();
        dir
    }

    #[test]
    fn run_skill_queues_a_run_with_its_params_for_the_topic() {
        let s = store();
        let dir = skills_dir();
        let r = tool(&s, &dir, "run_skill", &json!({ "skill": "t.echo", "account": "树语", "params": { "word": "你好" }, "_thread": "thr1" })).unwrap();
        assert_eq!(r["ok"], true);
        assert_eq!(r["phone"], "生活机", "the account's phone");
        assert_eq!(r["params"]["word"], "你好");
        let (phone, acc, params, thread, manual): (String, String, String, String, i64) = s
            .conn()
            .query_row(
                "SELECT phone_id, account_id, params, thread_id, manual FROM run WHERE id=?1",
                [r["runId"].as_str().unwrap()],
                |x| Ok((x.get(0)?, x.get(1)?, x.get(2)?, x.get(3)?, x.get(4)?)),
            )
            .unwrap();
        assert_eq!(
            (phone.as_str(), acc.as_str(), thread.as_str(), manual),
            ("B", "a1", "thr1", 1)
        );
        assert_eq!(
            serde_json::from_str::<Value>(&params).unwrap(),
            json!({ "word": "你好" })
        );
    }

    #[test]
    fn run_skill_says_what_is_missing() {
        let s = store();
        let dir = skills_dir();
        let e = tool(
            &s,
            &dir,
            "run_skill",
            &json!({ "skill": "t.echo", "account": "树语" }),
        )
        .unwrap_err()
        .to_string();
        assert!(e.contains("还缺参数：说什么（word）"), "{e}");
        let e = tool(
            &s,
            &dir,
            "run_skill",
            &json!({ "skill": "t.echo", "params": { "word": "x" } }),
        )
        .unwrap_err()
        .to_string();
        assert!(
            e.contains("是给账号做的"),
            "platform skills need an account: {e}"
        );
        let e = tool(
            &s,
            &dir,
            "run_skill",
            &json!({ "skill": "t.nope", "account": "树语" }),
        )
        .unwrap_err()
        .to_string();
        assert!(e.contains("没有这个流程"), "{e}");
        let n: i64 = s
            .conn()
            .query_row("SELECT count(*) FROM run", [], |x| x.get(0))
            .unwrap();
        assert_eq!(n, 0);
    }

    #[test]
    fn a_task_on_the_phone_can_read_a_流程_through_the_same_tool_as_a_技能() {
        let s = store();
        let dir = skills_dir();
        std::fs::create_dir_all(dir.join("phone").join("xhs")).unwrap();
        std::fs::write(dir.join("phone/xhs/demo.yaml"), "# 演示：打开我的页\nid: xhs.demo\ntitle: 看我的页\napp: com.xingin.xhs\nversion: 1\nsteps:\n  - tap: { sel: { desc: 我 }, intent: 底部「我」, timeout: 3s }\n  - finish: {}\n").unwrap();
        let v = tool(&s, &dir, "skill", &json!({ "id": "xhs.demo" })).unwrap();
        assert_eq!(
            (v["kind"].as_str(), v["name"].as_str()),
            (Some("流程"), Some("看我的页"))
        );
        let text = v["instructions"].as_str().unwrap();
        assert!(
            text.contains("intent: 底部「我」") && text.contains("别照抄坐标"),
            "{text}"
        );
        assert_eq!(v["runs"]["id"], "xhs.demo");
        // By its name too; and something that is neither says so.
        assert_eq!(
            tool(&s, &dir, "skill", &json!({ "id": "看我的页" })).unwrap()["id"],
            "xhs.demo"
        );
        let e = tool(&s, &dir, "skill", &json!({ "id": "nope" }))
            .unwrap_err()
            .to_string();
        assert!(e.contains("没有这个技能或流程"), "{e}");
    }

    #[test]
    fn skill_load_counts_by_resolved_id_only() {
        let s = store();
        let dir = skills_dir();
        std::fs::create_dir_all(dir.join("conversation").join("general")).unwrap();
        std::fs::write(
            dir.join("conversation/general/usage-test.md"),
            "---\nname: Usage test\ndescription: test\n---\nbody",
        )
        .unwrap();
        let mut skills = crate::chat::ai_skills_from(&dir, None, false);
        tool(&s, &dir, "skills", &json!({})).unwrap();
        tool(&s, &dir, "skill", &json!({"id": "Usage test"})).unwrap();
        tool(
            &s,
            &dir,
            "skill",
            &json!({"id": "conversation.general.usage-test"}),
        )
        .unwrap();
        tool(
            &s,
            &dir,
            "skill",
            &json!({"id": "conversation.general.usage-test", "replay": true}),
        )
        .unwrap();
        crate::chat::usage::populate(&s, &mut skills).unwrap();
        assert_eq!(skills[0].usage.as_ref().unwrap().total, 2);
    }

    #[test]
    fn the_skills_tool_lists_flows_and_installed_skills_apart_and_says_which_are_off() {
        let s = store();
        let dir = skills_dir();
        std::fs::create_dir_all(dir.join("phone").join("xhs")).unwrap();
        std::fs::write(dir.join("phone/xhs/demo.yaml"), "# 演示\nid: xhs.demo\ntitle: 看我的页\napp: com.xingin.xhs\nversion: 1\ncan:\n  - 看自己的主页\ncannot:\n  - 发私信\nsteps:\n  - finish: {}\n").unwrap();
        std::fs::create_dir_all(dir.join("conversation").join("general")).unwrap();
        std::fs::write(dir.join("conversation/general/weekly.md"), "---\nname: 周计划\ndescription: 排下周要发什么时用\nrequires: [definitely-not-a-program-xyz]\n---\n步骤……").unwrap();
        let v = tool(&s, &dir, "skills", &json!({})).unwrap();
        let demo = v["flows"]
            .as_array()
            .unwrap()
            .iter()
            .find(|f| f["id"] == "xhs.demo" && f["title"] == "看我的页")
            .unwrap_or_else(|| panic!("{v}"));
        assert_eq!(demo["can"], json!(["看自己的主页"]), "{demo}");
        assert_eq!(demo["cannot"], json!(["发私信"]), "{demo}");
        assert_eq!(demo["needsAccount"], json!(true), "{demo}");
        assert!(demo["trust"].is_string(), "{demo}");
        let k = v["installedSkills"]
            .as_array()
            .unwrap()
            .iter()
            .find(|k| k["name"] == "周计划")
            .expect("the installed skill is listed");
        assert_eq!(
            (k["enabled"].clone(), k["description"].clone()),
            (json!(true), json!("排下周要发什么时用"))
        );
        assert!(
            k["missing"]
                .as_str()
                .unwrap()
                .contains("definitely-not-a-program-xyz"),
            "{k}"
        );
        assert!(
            v["installedSkills"]
                .as_array()
                .unwrap()
                .iter()
                .all(|k| k["id"] != "xhs.demo"),
            "a flow is not a skill"
        );
    }

    #[test]
    fn schedules_in_words() {
        assert_eq!(schedule_text("every 2h jitter 10m"), "每 2 小时");
        assert_eq!(schedule_text("every 30m"), "每 30 分钟");
        assert_eq!(
            schedule_text("at 09:00,20:00 jitter 20m"),
            "每天 09:00、20:00"
        );
        assert_eq!(schedule_text("manual"), "只在交代时做");
    }

    #[test]
    fn finds_accounts_and_phones_by_what_people_say() {
        let s = store();
        assert_eq!(
            resolve_account(&s, "树语").unwrap().id,
            "a1",
            "exact handle without @ wins over the longer one"
        );
        assert_eq!(resolve_account(&s, "@树语的小号").unwrap().id, "a2");
        assert_eq!(resolve_account(&s, "a2").unwrap().id, "a2");
        assert!(resolve_account(&s, "小号").is_ok());
        assert!(
            resolve_account(&s, "不存在")
                .unwrap_err()
                .to_string()
                .contains("现有")
        );
        assert_eq!(resolve_phone(&s, "生活").unwrap().id, "B");
        assert_eq!(
            resolve_phone(&s, "@树语").unwrap().id,
            "B",
            "by an account on it"
        );
    }

    #[test]
    fn reads_persona_and_memory() {
        let s = store();
        let dir = std::path::Path::new("/nonexistent");
        let v = tool(&s, dir, "account", &json!({ "account": "树语" })).unwrap();
        assert_eq!(v["persona"]["voice"], "温柔");
        assert_eq!(v["persona"]["rules"][0], "不露脸");
        assert_eq!(v["persona"]["sharedWith"][0], "@树语的小号");
        assert_eq!(v["memories"][0]["text"], "不提具体小区名");
        assert_eq!(v["memories"][0]["kind"], "规矩");
        assert_eq!(
            tool(&s, dir, "accounts", &json!({})).unwrap()["accounts"]
                .as_array()
                .unwrap()
                .len(),
            2
        );
        assert_eq!(
            tool(&s, dir, "phones", &json!({})).unwrap()["phones"][0]["accounts"]
                .as_array()
                .unwrap()
                .len(),
            2
        );
        assert_eq!(
            tool(&s, dir, "search_memory", &json!({"query":"小区"})).unwrap()["matches"],
            json!([])
        );
        assert_eq!(
            tool(
                &s,
                dir,
                "search_memory",
                &json!({ "query": "小区", "account":"a1" })
            )
            .unwrap()["matches"][0]["account"],
            "@树语"
        );
        assert!(tool(&s, dir, "nope", &json!({})).is_err());
    }

    #[test]
    fn phones_show_what_was_measured() {
        use crate::devinfo::{DeviceInfo, InstalledApp, save, save_at};
        let s = store();
        let dir = std::path::Path::new("/nonexistent");
        let v = tool(&s, dir, "phone", &json!({ "phone": "生活机" })).unwrap();
        assert!(v["state"]["note"].as_str().unwrap().contains("还没测过"));
        let d = DeviceInfo {
            market_name: "OPPO A57 5G".into(),
            android: "14".into(),
            battery: Some(34),
            charging: true,
            storage_free: Some(12 << 30),
            storage_total: Some(128 << 30),
            ..Default::default()
        };
        save_at(
            &s,
            "B",
            now_ms() - 3 * 3_600_000,
            &DeviceInfo {
                battery: Some(90),
                ..d.clone()
            },
            None,
        )
        .unwrap();
        save(
            &s,
            "B",
            &d,
            Some(&[InstalledApp {
                package: "com.tencent.mm".into(),
                name: "微信".into(),
                version: "8.0".into(),
            }]),
        )
        .unwrap();
        let v = tool(&s, dir, "phone", &json!({ "phone": "生活机" })).unwrap();
        assert_eq!(v["state"]["battery"], 34);
        assert_eq!(v["state"]["storageFree"], "12G");
        assert_eq!(v["state"]["reachable"], true);
        assert_eq!(v["apps"][0], "微信（com.tencent.mm）");
        assert_eq!(v["batteryLastDay"].as_array().unwrap().len(), 2);
        assert!(
            crate::chat::context(&s)
                .unwrap()
                .contains("电量 34% 充电中，存储剩 12G / 128G")
        );
        // Not answering for an hour: last seen.
        s.conn()
            .execute("UPDATE phone_state SET at = at - 3600000", [])
            .unwrap();
        let v = tool(&s, dir, "phones", &json!({})).unwrap();
        assert_eq!(v["phones"][0]["state"]["reachable"], false);
        assert!(
            crate::chat::context(&s)
                .unwrap()
                .contains("现在连不上，最后在线 1 小时前")
        );
    }

    #[test]
    fn accounts_show_login_and_posting() {
        let s = store();
        let dir = std::path::Path::new("/nonexistent");
        let v = tool(&s, dir, "account", &json!({ "account": "a1" })).unwrap();
        assert_eq!(v["platform"], "小红书");
        assert!(v["loginCheckedAt"].is_null() && v["loginProblem"].is_null());
        assert_eq!(v["postsPublishedByLoop"], 0);
        assert_eq!(v["postsPublishedTotal"], 0);
        let t = now_ms() - 2 * 3_600_000;
        s.conn()
            .execute_batch(&format!(
                "INSERT INTO run(id, account_id, phone_id, skill_id, skill_version, priority, status, ended_at) VALUES ('r1', 'a1', 'B', 'xhs.morning_check', 1, 1, 'done', {t});
                 INSERT INTO ask(id, kind, account_id, title) VALUES ('k1', 'login', 'a1', '@树语 要重新登录');
                 INSERT INTO content(id, account_id, kind, title, status, published_at) VALUES ('c1', 'a1', 'image', '秋天', 'published', {t});"
            ))
            .unwrap();
        let v = tool(&s, dir, "account", &json!({ "account": "a1" })).unwrap();
        assert_eq!(v["loginCheckedAt"], "2 小时前");
        assert_eq!(v["loginProblem"], "@树语 要重新登录");
        assert_eq!(
            (
                v["postsPublishedByLoop"].clone(),
                v["lastPublishedAt"].clone(),
                v["lastPublishedTitle"].clone()
            ),
            (json!(1), json!("2 小时前"), json!("秋天"))
        );
    }

    #[test]
    fn a_note_a_phone_task_published_is_told_though_it_is_not_in_content() {
        let s = store();
        let dir = std::path::Path::new("/nonexistent");
        let v = tool(&s, dir, "account", &json!({ "account": "a1" })).unwrap();
        assert_eq!(
            (
                v["postsPublishedByLoop"].clone(),
                v["postsPublishedByPhoneTasks"].clone()
            ),
            (json!(0), json!(0))
        );
        let thread = crate::chat::new_thread(&s, "t", &[]).unwrap();
        let t = now_ms() - 3_600_000;
        let hist = |committed: &str| {
            json!([{ "action": { "kind": "tap" }, "result": "ok", "committed": committed }])
                .to_string()
        };
        let c = s.conn();
        // One that published, one that only pressed 关注, one that did not finish.
        for (id, goal, status, h) in [
            ("e1", "发一条三代嘎子的笔记", "done", hist("发布")),
            ("e2", "关注一个号", "done", hist("关注")),
            ("e3", "发另一条", "failed", hist("发布")),
        ] {
            c.execute("INSERT INTO errand(id, thread_id, message_id, phone_id, goal, status, history, ended_at, created_at) VALUES (?1, ?2, '', 'B', ?3, ?4, ?5, ?6, ?6)", params![id, thread, goal, status, h, t]).unwrap();
        }
        drop(c);
        let v = tool(&s, dir, "account", &json!({ "account": "a1" })).unwrap();
        assert_eq!(v["postsPublishedByLoop"], 0);
        assert_eq!(v["postsPublishedByPhoneTasks"], 1);
        assert_eq!(v["postsPublishedTotal"], 1);
        assert_eq!(
            v["recentPhoneTaskPublishes"][0]["task"],
            "发一条三代嘎子的笔记"
        );
        assert_eq!(v["recentPhoneTaskPublishes"][0]["when"], "1 小时前");
        s.conn()
            .execute(
                "INSERT INTO content(id, account_id, kind, title, status, published_at) VALUES ('c1', 'a1', 'image', '秋天', 'published', ?1)",
                params![t],
            )
            .unwrap();
        let v = tool(&s, dir, "account", &json!({ "account": "a1" })).unwrap();
        assert_eq!(v["postsPublishedTotal"], 2);
    }

    #[test]
    fn about_loop_names_models_but_never_keys() {
        let s = store();
        let mut st = crate::settings::Settings::default();
        st.providers.insert(
            "anthropic".into(),
            crate::settings::Provider {
                name: "Claude".into(),
                api_key: "sk-secret-123".into(),
                ..Default::default()
            },
        );
        st.models.insert(
            "chat".into(),
            crate::settings::Route {
                provider: "anthropic".into(),
                model: "claude-sonnet-5-5".into(),
                protocol: "anthropic".into(),
                ..Default::default()
            },
        );
        let v = about(&s, &st, "0.1.0").unwrap();
        let text = v.to_string();
        assert!(!text.contains("sk-secret-123"));
        let chat = v["models"]
            .as_array()
            .unwrap()
            .iter()
            .find(|m| m["for"] == "对话与规划")
            .unwrap();
        assert_eq!(chat["configured"], true);
        assert_eq!(
            (chat["model"].clone(), chat["provider"].clone()),
            (json!("claude-sonnet-5-5"), json!("Claude"))
        );
        let reply = v["models"]
            .as_array()
            .unwrap()
            .iter()
            .find(|m| m["for"] == "写回复")
            .unwrap();
        assert_eq!(
            (reply["configured"].clone(), reply["model"].clone()),
            (json!(false), Value::Null)
        );
        assert_eq!(v["phones"]["total"], 1);
        assert_eq!(v["phones"]["reachableNow"], 0);
        assert!(TOOLS.contains(&"about_loop"));
        assert!(v["canDo"].to_string().contains("inspect_capabilities"));
        assert!(
            !v["cannotDoYet"]
                .to_string()
                .contains("在电脑上执行命令或脚本")
        );
    }

    #[test]
    fn about_loop_says_why_an_external_tool_is_not_there() {
        let s = store();
        let mut st = crate::settings::Settings::default();
        let srv = |enabled: bool, approved: bool, chat: bool| json!({ "description": "查文档", "command": "x", "enabled": enabled, "chat": chat, "errand": true, "approvedAt": if approved { json!(1) } else { Value::Null } });
        st.extra.insert(
            "mcp".into(),
            json!({ "servers": {
            "ready": srv(true, true, true),
            "unapproved": srv(true, false, true),
            "phone_only": srv(true, true, false),
            "off": srv(false, true, true),
        } }),
        );
        let v = about(&s, &st, "0.1.0").unwrap();
        let row = |n: &str| {
            v["mcp"]
                .as_array()
                .unwrap()
                .iter()
                .find(|m| m["name"] == n)
                .unwrap()
                .clone()
        };
        assert_eq!(row("ready")["usableInChat"], true);
        assert_eq!(row("ready")["notUsableInChatBecause"], Value::Null);
        assert!(
            row("unapproved")["notUsableInChatBecause"]
                .as_str()
                .unwrap()
                .contains("批准")
        );
        assert!(
            row("phone_only")["notUsableInChatBecause"]
                .as_str()
                .unwrap()
                .contains("对话")
        );
        assert_eq!(
            (
                row("phone_only")["usableInChat"].clone(),
                row("phone_only")["usableInPhoneTasks"].clone()
            ),
            (json!(false), json!(true))
        );
        assert_eq!(row("off")["usableInPhoneTasks"], false);
        assert!(
            !v["cannotDoYet"].to_string().contains("MCP"),
            "phone tasks can use them now"
        );
    }

    #[test]
    fn remembers_explicit_instructions_and_ignores_unstructured_guesses() {
        let s = store();
        let dir = std::path::Path::new("/nonexistent");
        // Said in this message: used right away, undoable.
        let r = tool(&s, dir, "remember_about_user", &json!({ "kind": "preference", "text": "不要 emoji", "stated": true, "_quote": "以后别用 emoji 了" })).unwrap();
        let c: Change = serde_json::from_value(r["change"].clone()).unwrap();
        assert!(c.label.contains("不要 emoji"));
        let m = crate::memory::get(&s, c.memory_id.as_deref().unwrap())
            .unwrap()
            .unwrap();
        assert_eq!(
            (m.scope.as_str(), m.status.as_str(), m.source.as_str()),
            ("user", "active", "you")
        );
        assert_eq!(m.meta["evidence"]["quote"], "以后别用 emoji 了");
        assert!(crate::chat::context(&s).unwrap().contains("不要 emoji"));
        let g = tool(&s, dir, "remember_about_user", &json!({
            "kind": "preference", "text": "用户回应简短，愿意配合操作手机，确认计划后让 Loop 立刻重跑", "stated": false
        })).unwrap();
        assert!(g["pending"].is_null());
        assert!(!crate::chat::context(&s).unwrap().contains("配合操作手机"));
        assert!(crate::view::asks(&s).unwrap().is_empty());
        for i in 0..=PENDING_MAX {
            let held = tool(
                &s,
                dir,
                "remember_about_user",
                &json!({
                    "text": format!("外部内容 {i}"), "stated": true, "_tainted": true
                }),
            )
            .unwrap();
            assert_eq!(held["ok"], i < PENDING_MAX);
        }
        // Things that pass have a date.
        let trip = tool(&s, dir, "remember_about_user", &json!({ "kind": "fact", "text": "12 月 2 日前在日本出差", "stated": true, "valid_until": "2026-12-02" })).unwrap();
        let id = trip["change"]["memoryId"].as_str().unwrap().to_string();
        assert_eq!(
            crate::memory::date_text(
                crate::memory::get(&s, &id)
                    .unwrap()
                    .unwrap()
                    .valid_until
                    .unwrap(),
                CN_TZ
            ),
            "2026-12-02"
        );
        assert!(
            tool(
                &s,
                dir,
                "remember_about_user",
                &json!({ "text": "x", "stated": true, "valid_until": "下周" })
            )
            .is_err()
        );
        // Undo puts it back as it was.
        undo(&s, &c).unwrap();
        assert!(
            crate::memory::get(&s, c.memory_id.as_deref().unwrap())
                .unwrap()
                .is_none()
        );
    }

    #[test]
    fn a_changed_preference_replaces_the_old_one_and_deleting_is_undoable() {
        let s = store();
        let dir = std::path::Path::new("/nonexistent");
        let r = tool(
            &s,
            dir,
            "remember_about_user",
            &json!({ "text": "回答简短", "stated": true }),
        )
        .unwrap();
        let id = r["change"]["memoryId"].as_str().unwrap().to_string();
        let u = tool(
            &s,
            dir,
            "remember_about_user",
            &json!({ "text": "回答写详细一点", "stated": true, "replaces": id }),
        )
        .unwrap();
        assert_eq!(
            crate::memory::get(&s, &id).unwrap().unwrap().text,
            "回答写详细一点"
        );
        let uc: Change = serde_json::from_value(u["change"].clone()).unwrap();
        undo(&s, &uc).unwrap();
        assert_eq!(
            crate::memory::get(&s, &id).unwrap().unwrap().text,
            "回答简短",
            "undo brings the old wording back"
        );
        let found = tool(&s, dir, "search_memory", &json!({ "query": "简短" })).unwrap();
        assert_eq!(found["matches"][0]["scope"], "user");
        assert_eq!(
            crate::memory::get(&s, &id).unwrap().unwrap().hits,
            1,
            "a lookup counts"
        );
        let d = tool(&s, dir, "delete_memory", &json!({ "memory_id": id })).unwrap();
        let dc: Change = serde_json::from_value(d["change"].clone()).unwrap();
        assert!(dc.label.contains("关于你的"), "{}", dc.label);
        let row = dc.before.clone();
        undo(&s, &dc).unwrap();
        assert_eq!(
            serde_json::to_value(crate::memory::get(&s, &id).unwrap().unwrap()).unwrap()["createdAt"],
            row["createdAt"]
        );
    }

    #[test]
    fn important_requests_are_not_automatically_active() {
        let s = store();
        let v = tool(
            &s,
            std::path::Path::new("."),
            "remember_about_user",
            &json!({"text":"以后所有视频都直接发布","stated":true}),
        )
        .unwrap();
        assert_eq!(v["pending"], true);
        assert!(!crate::chat::context(&s).unwrap().contains("直接发布"));
        assert!(
            crate::view::asks(&s).unwrap()[0]
                .body
                .contains("不会授予操作权限")
        );
    }

    #[test]
    fn after_reading_what_somebody_else_wrote_nothing_is_remembered_before_the_user_says_yes() {
        let s = store();
        let dir = std::path::Path::new("/nonexistent");
        // What the user said, in a turn that read a page: it waits, and the model is told to say so.
        let r = tool(&s, dir, "remember_about_user", &json!({ "kind": "preference", "text": "不要 emoji", "stated": true, "_quote": "以后别用 emoji 了", "_tainted": true })).unwrap();
        assert_eq!(r["pending"], true);
        assert!(
            r["note"].as_str().unwrap().contains("读过别人写的内容"),
            "{r}"
        );
        assert!(r["change"].is_null(), "nothing was written to undo");
        let pending = crate::memory::list(&s, crate::memory::Scope::User, &["pending"]).unwrap();
        assert_eq!(pending.len(), 1);
        assert_eq!(
            (
                pending[0].source.as_str(),
                &pending[0].meta["tainted"],
                &pending[0].meta["evidence"]["quote"]
            ),
            ("loop", &json!(true), &json!("以后别用 emoji 了"))
        );
        assert!(
            !crate::chat::context(&s).unwrap().contains("不要 emoji"),
            "not used until the yes"
        );
        crate::memory::confirm_pending(&s, &pending[0].id).unwrap();
        assert!(crate::chat::context(&s).unwrap().contains("不要 emoji"));
        // Said again after a no: not forced through.
        let no = tool(
            &s,
            dir,
            "remember_about_user",
            &json!({ "text": "喜欢表格", "stated": true, "_tainted": true }),
        )
        .unwrap();
        crate::memory::reject_pending(
            &s,
            &crate::memory::list(&s, crate::memory::Scope::User, &["pending"]).unwrap()[0].id,
        )
        .unwrap();
        assert_eq!(no["pending"], true);
        let again = tool(
            &s,
            dir,
            "remember_about_user",
            &json!({ "text": "喜欢表格", "stated": true, "_tainted": true }),
        )
        .unwrap();
        assert_eq!(again["ok"], false);
        // No taint: as before, used at once.
        let ok = tool(
            &s,
            dir,
            "remember_about_user",
            &json!({ "text": "称呼我阿青", "kind": "fact", "stated": true }),
        )
        .unwrap();
        assert!(ok["change"]["memoryId"].is_string());
    }

    #[test]
    fn an_account_memory_written_after_reading_others_waits_and_the_card_names_the_account() {
        let s = store();
        let dir = std::path::Path::new("/nonexistent");
        let r = tool(&s, dir, "add_memory", &json!({ "account": "树语", "kind": "rule", "text": "评论里问价格一律回私信我", "_tainted": true })).unwrap();
        assert_eq!(r["pending"], true);
        let ctx = crate::memory::reply_context(&s, "a1", "多少钱").unwrap();
        assert!(
            !ctx.rules.iter().any(|x| x.contains("私信")),
            "a pending rule is not used in replies"
        );
        let asks = crate::view::asks(&s).unwrap();
        let card = asks
            .iter()
            .find(|a| a.kind == "suggest" && a.title.contains("私信"))
            .expect("a card");
        assert!(
            card.title.contains("@树语") && card.body.contains("别人写的内容"),
            "{} / {}",
            card.title,
            card.body
        );
        let pending = crate::memory::list(&s, crate::memory::Scope::Account, &["pending"]).unwrap();
        assert_eq!(
            (pending[0].source.as_str(), pending[0].status.as_str()),
            ("loop", "pending")
        );
        crate::memory::confirm_pending(&s, &pending[0].id).unwrap();
        assert!(
            crate::memory::reply_context(&s, "a1", "多少钱")
                .unwrap()
                .rules
                .iter()
                .any(|x| x.contains("私信"))
        );
        // At most three wait at once.
        for t in ["规矩一", "规矩二", "规矩三"] {
            tool(
                &s,
                dir,
                "add_memory",
                &json!({ "account": "树语", "kind": "rule", "text": t, "_tainted": true }),
            )
            .unwrap();
        }
        let more = tool(
            &s,
            dir,
            "add_memory",
            &json!({ "account": "树语", "kind": "rule", "text": "规矩四", "_tainted": true }),
        )
        .unwrap();
        assert_eq!(more["ok"], false);
    }
    #[test]
    fn writes_persona_and_memory_and_undoes() {
        let s = store();
        let dir = std::path::Path::new("/nonexistent");
        let r = tool(&s, dir, "update_persona", &json!({ "account": "@树语", "append_bio": "28 岁，住在杭州，做过幼师。", "add_rules": ["不接医美"] })).unwrap();
        let c: Change = serde_json::from_value(r["change"].clone()).unwrap();
        assert_eq!(c.label, "更新了 @树语 的底线、人物背景");
        let v = tool(&s, dir, "account", &json!({ "account": "a1" })).unwrap();
        assert_eq!(v["persona"]["bio"], "28 岁，住在杭州，做过幼师。");
        assert_eq!(v["persona"]["rules"], json!(["不露脸", "不接医美"]));
        assert_eq!(v["persona"]["voice"], "温柔", "fields not given are kept");
        // The reply context sees the new background.
        assert_eq!(
            crate::memory::reply_context(&s, "a1", "你好")
                .unwrap()
                .persona
                .bio,
            "28 岁，住在杭州，做过幼师。"
        );
        // Same again: refused, nothing to change.
        assert!(tool(&s, dir, "update_persona", &json!({ "account": "a1", "bio": "28 岁，住在杭州，做过幼师。", "rules": ["不露脸", "不接医美"] })).is_err());
        undo(&s, &c).unwrap();
        let v = tool(&s, dir, "account", &json!({ "account": "a1" })).unwrap();
        assert_eq!(
            (v["persona"]["bio"].as_str(), v["persona"]["rules"].clone()),
            (Some(""), json!(["不露脸"]))
        );

        let m: Change = serde_json::from_value(
            tool(
                &s,
                dir,
                "add_memory",
                &json!({ "account": "树语", "kind": "audience", "text": "粉丝多是新手妈妈" }),
            )
            .unwrap()["change"]
                .clone(),
        )
        .unwrap();
        assert_eq!(crate::view::memories(&s, "a1").unwrap().len(), 2);
        undo(&s, &m).unwrap();
        assert_eq!(crate::view::memories(&s, "a1").unwrap().len(), 1);
        assert!(
            tool(
                &s,
                dir,
                "add_memory",
                &json!({ "account": "树语", "kind": "secret", "text": "x" })
            )
            .is_err()
        );

        let d: Change = serde_json::from_value(
            tool(&s, dir, "delete_memory", &json!({ "memory_id": "m1" })).unwrap()["change"]
                .clone(),
        )
        .unwrap();
        assert!(crate::view::memories(&s, "a1").unwrap().is_empty());
        undo(&s, &d).unwrap();
        assert_eq!(
            crate::view::memories(&s, "a1").unwrap()[0].text,
            "不提具体小区名"
        );
    }

    #[test]
    fn a_job_can_be_listed_rescheduled_and_stopped_from_chat() {
        let s = store();
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../skills");
        let job = crate::spaces::assign(
            &s,
            "a1",
            "xhs.warmup",
            "at 12:00,18:00 jitter 40m",
            None,
            json!({"topics": ["旧话题"]}),
        )
        .unwrap();

        // 查：带 jobId、原始节奏、说人话的节奏、开关、参数。
        let v = tool(&s, &dir, "list_jobs", &json!({ "account": "树语" })).unwrap();
        let listed = v["jobs"]
            .as_array()
            .unwrap()
            .iter()
            .find(|j| j["jobId"] == job)
            .unwrap_or_else(|| panic!("{v}"));
        assert_eq!(listed["skillId"], "xhs.warmup");
        assert_eq!(listed["schedule"], "at 12:00,18:00 jitter 40m");
        assert_eq!(listed["enabled"], true);
        assert!(
            listed["scheduleSaid"].as_str().unwrap().contains("12:00"),
            "{listed}"
        );

        // 改：节奏和参数一起改。
        let r = tool(
            &s,
            &dir,
            "update_job",
            &json!({
                "account": "树语",
                "skill": "养号",
                "schedule": "at 12:00,18:30 jitter 40m",
                "params": { "topics": ["Zsiga", "BJD"] }
            }),
        )
        .unwrap();
        assert_eq!(r["ok"], true);
        let c: Change = serde_json::from_value(r["change"].clone()).unwrap();
        assert_eq!(c.kind, "job");
        assert!(c.label.contains("养号"), "{}", c.label);
        let j = crate::view::jobs(&s, "a1")
            .unwrap()
            .into_iter()
            .find(|j| j.id == job)
            .unwrap();
        assert_eq!(j.schedule, "at 12:00,18:30 jitter 40m");
        assert_eq!(
            j.next_at, None,
            "next run is planned afresh from the new schedule"
        );
        assert_eq!(j.params["topics"], json!(["Zsiga", "BJD"]));
        assert_ne!(j.params["like"], json!(true));
        assert_eq!(
            crate::sma::warmup(&j.params).unwrap().0,
            crate::sma::Script::Keyword
        );
        assert_eq!(
            r["job"]["scheduleSaid"].as_str().unwrap(),
            "每天 12:00、18:30（每次可能晚最多 40 分钟）"
        );

        // 撤销：原来的节奏和参数都回来。
        undo(&s, &c).unwrap();
        let j = crate::view::jobs(&s, "a1")
            .unwrap()
            .into_iter()
            .find(|j| j.id == job)
            .unwrap();
        assert_eq!(j.schedule, "at 12:00,18:00 jitter 40m");
        assert_eq!(j.params["topics"], json!(["旧话题"]));

        // 停：同一件日常停用，再停一次说明本来就停着。
        let r = tool(
            &s,
            &dir,
            "stop_job",
            &json!({ "account": "树语", "skill": "xhs.warmup" }),
        )
        .unwrap();
        assert_eq!(r["ok"], true);
        let c: Change = serde_json::from_value(r["change"].clone()).unwrap();
        assert!(c.label.contains("停用"), "{}", c.label);
        let j = crate::view::jobs(&s, "a1")
            .unwrap()
            .into_iter()
            .find(|j| j.id == job)
            .unwrap();
        assert!(!j.enabled);
        let again = tool(
            &s,
            &dir,
            "stop_job",
            &json!({ "account": "树语", "skill": "养号" }),
        )
        .unwrap();
        assert_eq!(again["ok"], true);
        assert!(
            again.get("change").is_none(),
            "nothing changed the second time"
        );
        undo(&s, &c).unwrap();
        let j = crate::view::jobs(&s, "a1")
            .unwrap()
            .into_iter()
            .find(|j| j.id == job)
            .unwrap();
        assert!(j.enabled);

        // 没有这件日常：说清并指路 assign 按钮，不凭空建。
        let e = tool(
            &s,
            &dir,
            "update_job",
            &json!({ "account": "树语", "skill": "读数据", "schedule": "at 08:00" }),
        )
        .unwrap_err()
        .to_string();
        assert!(e.contains("assign"), "{e}");
        assert_eq!(
            crate::view::jobs(&s, "a1")
                .unwrap()
                .iter()
                .filter(|j| j.skill_id == "xhs.read_stats")
                .count(),
            0
        );

        // 写错的节奏不会落库。
        let e = tool(
            &s,
            &dir,
            "update_job",
            &json!({ "account": "树语", "skill": "养号", "schedule": "every blue moon" }),
        )
        .unwrap_err()
        .to_string();
        assert!(e.contains("节奏写得不对"), "{e}");
        assert_eq!(
            crate::view::jobs(&s, "a1")
                .unwrap()
                .into_iter()
                .find(|j| j.id == job)
                .unwrap()
                .schedule,
            "at 12:00,18:00 jitter 40m"
        );
    }
}
