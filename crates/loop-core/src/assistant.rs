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
    /// persona | memory_add | memory_delete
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
pub const TOOLS: &[&str] = &["accounts", "phones", "account", "phone", "search_memory", "skills", "update_persona", "add_memory", "delete_memory", "about_loop"];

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
        return format!("每天 {}", t.split(',').map(str::trim).collect::<Vec<_>>().join("、"));
    }
    core.to_string()
}

fn s<'a>(args: &'a Value, k: &str) -> Option<&'a str> {
    args.get(k).and_then(|v| v.as_str()).map(str::trim).filter(|v| !v.is_empty())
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
    if let Some(a) = all.iter().find(|a| a.id == who.trim() || norm(&a.handle) == w) {
        return Ok(a.clone());
    }
    let part: Vec<_> = all.iter().filter(|a| norm(&a.handle).contains(&w) || (!a.persona_name.is_empty() && norm(&a.persona_name) == w)).collect();
    match part.len() {
        1 => Ok(part[0].clone()),
        0 => bail!("没有叫「{who}」的账号（现有：{}）", all.iter().map(|a| a.handle.as_str()).collect::<Vec<_>>().join("、")),
        _ => bail!("「{who}」对应多个账号：{}，说清楚是哪个", part.iter().map(|a| a.handle.as_str()).collect::<Vec<_>>().join("、")),
    }
}

/// A phone by id or name (or a unique part of it), or by an account on it.
pub fn resolve_phone(store: &Store, which: &str) -> Result<crate::view::PhoneView> {
    let all = crate::view::phones(store)?;
    let w = norm(which);
    if let Some(p) = all.iter().find(|p| p.id == which.trim() || norm(&p.name) == w) {
        return Ok(p.clone());
    }
    let part: Vec<_> = all.iter().filter(|p| norm(&p.name).contains(&w)).collect();
    if part.len() == 1 {
        return Ok(part[0].clone());
    }
    if let Ok(a) = resolve_account(store, which) {
        if let Some(p) = all.iter().find(|p| p.id == a.phone_id) {
            return Ok(p.clone());
        }
    }
    bail!("没有叫「{which}」的手机（现有：{}）", all.iter().map(|p| p.name.as_str()).collect::<Vec<_>>().join("、"))
}

/// 「刚刚」「12 分钟前」「3 小时前」「2 天前」.
pub(crate) fn ago_text(t: i64) -> String {
    let m = (now_ms() - t) / 60_000;
    if m < 1 { "刚刚".into() } else if m < 60 { format!("{m} 分钟前") } else if m < 1440 { format!("{} 小时前", m / 60) } else { format!("{} 天前", m / 1440) }
}

fn ago(ms: Option<i64>) -> Value {
    ms.map(|t| Value::String(ago_text(t))).unwrap_or(Value::Null)
}

fn when(ms: Option<i64>) -> Value {
    match ms {
        Some(t) => {
            let m = (t - now_ms()) / 60_000;
            Value::String(if m <= 0 { "现在".into() } else if m < 60 { format!("{m} 分钟后") } else if m < 1440 { format!("{} 小时后", m / 60) } else { format!("{} 天后", m / 1440) })
        }
        None => Value::Null,
    }
}

const KINDS: &[(&str, &str)] = &[("rule", "规矩"), ("audience", "观众"), ("pattern", "规律"), ("lesson", "教训")];
const SOURCES: &[(&str, &str)] = &[("you", "你说的"), ("data", "数据"), ("loop", "Loop 学的")];

fn label_of(table: &[(&str, &'static str)], k: &str) -> String {
    table.iter().find(|(a, _)| *a == k).map(|(_, b)| b.to_string()).unwrap_or_else(|| k.to_string())
}

fn persona_of(store: &Store, a: &crate::view::AccountView) -> Result<Value> {
    let mut p = store.persona_json(&a.persona_id).unwrap_or_else(|_| json!({ "name": "", "voice": "", "rules": [], "bio": "" }));
    // Other accounts sharing this persona: a change reaches them too.
    let shared: Vec<String> = crate::view::accounts(store)?.into_iter().filter(|x| x.persona_id == a.persona_id && x.id != a.id).map(|x| x.handle).collect();
    p["sharedWith"] = json!(shared);
    Ok(p)
}

/// An account's 目标 ("" when not set).
pub fn goal_of(store: &Store, account_id: &str) -> String {
    store.conn().query_row("SELECT goal FROM account WHERE id=?1", params![account_id], |r| r.get(0)).unwrap_or_default()
}

pub fn set_goal(store: &Store, account_id: &str, goal: &str) -> Result<()> {
    store.conn().execute("UPDATE account SET goal=?2 WHERE id=?1", params![account_id, goal.trim()])?;
    Ok(())
}

fn account_row(store: &Store, a: &crate::view::AccountView, phones: &[crate::view::PhoneView]) -> Result<Value> {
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
const PLATFORMS: &[(&str, &str)] = &[("xhs", "小红书"), ("douyin", "抖音"), ("tiktok", "TikTok"), ("instagram", "Instagram"), ("weixin", "微信"), ("kuaishou", "快手"), ("bilibili", "哔哩哔哩")];

pub(crate) fn platform_name(id: &str) -> &str {
    PLATFORMS.iter().find(|p| p.0 == id).map(|p| p.1).unwrap_or(id)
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
    let published: i64 = c.query_row("SELECT COUNT(*) FROM content WHERE account_id=?1 AND status='published'", params![account_id], |r| r.get(0))?;
    let (last, last_title): (Option<i64>, Option<String>) = c
        .query_row(
            "SELECT published_at, title FROM content WHERE account_id=?1 AND status='published' ORDER BY published_at DESC LIMIT 1",
            params![account_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?
        .unwrap_or((None, None));
    let added: Option<i64> = c.query_row("SELECT created_at FROM account WHERE id=?1", params![account_id], |r| r.get(0)).optional()?;
    Ok(vec![
        ("loginCheckedAt", ago(checked)),
        ("loginProblem", login.map(Value::String).unwrap_or(Value::Null)),
        ("postsPublishedByLoop", json!(published)),
        ("lastPublishedAt", ago(last)),
        ("lastPublishedTitle", last_title.filter(|t| !t.trim().is_empty()).map(Value::String).unwrap_or(Value::Null)),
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
        v["note"] = json!(format!("最近几次都没连上，最后在线是 {}；以上是那时测的", ago_text(st.at)));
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
            let r = settings.models.get(*cap);
            let provider = r.and_then(|r| settings.providers.get(&r.provider)).map(|p| p.name.clone()).unwrap_or_default();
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
        .filter(|p| crate::devinfo::latest(store, &p.id).ok().flatten().is_some_and(|st| now_ms() - st.at <= STATE_FRESH_MS))
        .count();
    let accounts = crate::view::accounts(store)?;
    Ok(json!({
        "name": "Loop",
        "version": version,
        "whatIAm": "住在用户电脑里的助手：通过用户连上来的安卓手机（USB、无线或云手机）替他办事。小红书运营（回评论、发布、养号、读数据、晨检）是现在最熟练的一件事。",
        "models": models,
        "phones": { "total": phones.len(), "reachableNow": reachable },
        "accounts": accounts.len(),
        "canDo": [
            "查和改账号的人设、底线、目标和记忆",
            "查手机：型号、系统、电量、存储、网络、装了哪些 App、正在做什么",
            "把重复的事交给技能，按节奏在手机上做（用户点按钮后生效）",
            "在手机上办一件一次性的事（交代一件事），途中会问用户，做完可以存成技能",
            "用户选了「网页搜索」技能时上网查资料",
            "看用户发来的图片、PDF、文本",
        ],
        "cannotDoYet": [
            "在电脑上执行命令或脚本",
            "用浏览器打开需要登录的网页",
            "接入用户自己的工具（MCP）或自己添加的对话技能",
            "操作没连上的手机",
            "记住关于用户本人的事（现在的记忆只跟着账号走）",
        ],
        "never": ["输入验证码、登录、付款、人脸验证：永远由用户本人完成"],
    }))
}

/// Run one tool. `args` is the model's JSON. Errors are for the model to read (and recover).
pub fn tool(store: &Store, skills_dir: &std::path::Path, name: &str, args: &Value) -> Result<Value> {
    match name {
        "accounts" => {
            let phones = crate::view::phones(store)?;
            let list: Vec<Value> = crate::view::accounts(store)?.iter().map(|a| account_row(store, a, &phones)).collect::<Result<_>>()?;
            Ok(json!({ "accounts": list }))
        }
        "phones" => Ok(json!({ "phones": crate::view::phones(store)?.iter().map(|p| phone_row(store, p)).collect::<Vec<_>>() })),
        "account" => {
            let a = resolve_account(store, s(args, "account").unwrap_or(""))?;
            let phones = crate::view::phones(store)?;
            let mut v = account_row(store, &a, &phones)?;
            v["goal"] = json!(goal_of(store, &a.id));
            v["persona"] = persona_of(store, &a)?;
            v["memories"] = json!(crate::view::memories(store, &a.id)?
                .into_iter()
                .map(|m| json!({ "id": m.id, "kind": label_of(KINDS, &m.kind), "from": label_of(SOURCES, &m.source), "text": m.text, "when": ago(Some(m.created_at)) }))
                .collect::<Vec<_>>());
            v["jobs"] = json!(crate::view::jobs(store, &a.id)?
                .into_iter()
                .map(|j| json!({
                    "skill": crate::view::skill_title(&j.skill_id), "schedule": schedule_text(&j.schedule), "enabled": j.enabled,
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
                    v["apps"] = json!(st.apps.iter().map(|a| if a.name.is_empty() { a.package.clone() } else { format!("{}（{}）", a.name, a.package) }).collect::<Vec<_>>());
                    v["appsCheckedAt"] = json!(ago_text(at));
                }
                // How the battery went over the last day (a few points, oldest first).
                let day = crate::devinfo::history(store, &p.id, now_ms() - 86_400_000)?;
                let step = day.len().div_ceil(8).max(1);
                v["batteryLastDay"] = json!(day
                    .iter()
                    .step_by(step)
                    .filter_map(|s| s.info.battery.map(|b| format!("{} {b}%{}", ago_text(s.at), if s.info.charging { " 充电中" } else { "" })))
                    .collect::<Vec<_>>());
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
            v["paused"] = json!(asg.paused.iter().map(|x| json!({ "account": x.handle, "why": x.note })).collect::<Vec<_>>());
            Ok(v)
        }
        "search_memory" => {
            let q = s(args, "query").ok_or_else(|| anyhow!("query 不能为空"))?;
            let acc = match s(args, "account") {
                Some(w) => Some(resolve_account(store, w)?),
                None => None,
            };
            let c = store.conn();
            let mut st = c.prepare(
                "SELECT m.id, m.kind, m.source, m.text, coalesce(a.handle, '') FROM memory m LEFT JOIN account a ON a.id = m.account_id
                 WHERE m.kind != 'example' AND m.text LIKE ?1 AND (?2 IS NULL OR m.account_id = ?2) ORDER BY m.created_at DESC LIMIT 30",
            )?;
            let like = format!("%{}%", q.replace(['%', '_'], ""));
            let rows = st.query_map(params![like, acc.as_ref().map(|a| a.id.clone())], |r| {
                Ok(json!({ "id": r.get::<_, String>(0)?, "kind": label_of(KINDS, &r.get::<_, String>(1)?), "from": label_of(SOURCES, &r.get::<_, String>(2)?), "text": r.get::<_, String>(3)?, "account": r.get::<_, String>(4)? }))
            })?;
            Ok(json!({ "matches": rows.collect::<Result<Vec<_>, _>>()? }))
        }
        "skills" => {
            let list: Vec<Value> = crate::spaces::skills(store, skills_dir, "ops")?
                .into_iter()
                .map(|k| json!({ "id": k.id, "title": k.title }))
                .collect();
            Ok(json!({ "skills": list }))
        }
        "update_persona" => update_persona(store, args).map(|c| json!({ "ok": true, "change": c })),
        "add_memory" => {
            let a = resolve_account(store, s(args, "account").unwrap_or(""))?;
            let text = s(args, "text").ok_or_else(|| anyhow!("text 不能为空"))?;
            let kind = s(args, "kind").unwrap_or("rule");
            if !KINDS.iter().any(|(k, _)| *k == kind) {
                bail!("kind 只能是 rule（规矩）、audience（观众）、pattern（规律）、lesson（教训）");
            }
            let id = crate::memory::add(store, &a.id, kind, "you", text, json!({ "via": "chat" }))?;
            let c = Change {
                kind: "memory_add".into(),
                account_id: a.id.clone(),
                handle: a.handle.clone(),
                label: format!("给 {} 记下一条{}：{}", a.handle, label_of(KINDS, kind), clip(text, 40)),
                before: Value::Null,
                after: json!({ "kind": kind, "text": text }),
                memory_id: Some(id),
                undone: false,
            };
            Ok(json!({ "ok": true, "change": c }))
        }
        "delete_memory" => {
            let id = s(args, "memory_id").ok_or_else(|| anyhow!("memory_id 不能为空（先用 account 工具查到它的 id）"))?;
            let row: Option<(String, String, String, String, Option<String>)> = store
                .conn()
                .query_row(
                    "SELECT m.kind, m.source, m.text, coalesce(m.account_id, ''), a.handle FROM memory m LEFT JOIN account a ON a.id = m.account_id WHERE m.id=?1",
                    params![id],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
                )
                .ok();
            let Some((kind, source, text, account_id, handle)) = row else { bail!("没有这条记忆（{id}）") };
            if account_id.is_empty() || kind == "example" {
                bail!("这条记忆不能在对话里删");
            }
            crate::memory::delete(store, id)?;
            let handle = handle.unwrap_or_default();
            let c = Change {
                kind: "memory_delete".into(),
                account_id,
                label: format!("删掉了 {handle} 的一条{}：{}", label_of(KINDS, &kind), clip(&text, 40)),
                handle,
                before: json!({ "kind": kind, "source": source, "text": text }),
                after: Value::Null,
                memory_id: Some(id.to_string()),
                undone: false,
            };
            Ok(json!({ "ok": true, "change": c }))
        }
        _ => bail!("没有这个工具：{name}"),
    }
}

fn clip(t: &str, n: usize) -> String {
    let c: String = t.chars().take(n).collect();
    if t.chars().count() > n { format!("{c}…") } else { c }
}

/// 人设: name, voice (一句话性格), rules (底线), bio (人物背景), goal (目标). Each field is
/// replaced when given; `add_rules` / `append_bio` add to what is there.
fn update_persona(store: &Store, args: &Value) -> Result<Change> {
    let a = resolve_account(store, s(args, "account").unwrap_or(""))?;
    let cur = store.persona_json(&a.persona_id).unwrap_or_else(|_| json!({}));
    let goal0 = goal_of(store, &a.id);
    let get = |k: &str| cur[k].as_str().unwrap_or("").to_string();
    let rules0: Vec<String> = cur["rules"].as_array().map(|r| r.iter().filter_map(|x| x.as_str().map(String::from)).collect()).unwrap_or_default();
    let mut name = s(args, "name").map(String::from).unwrap_or_else(|| get("name"));
    if name.is_empty() || name == "dev" {
        name = a.handle.trim_start_matches('@').to_string();
    }
    let voice = s(args, "voice").map(String::from).unwrap_or_else(|| get("voice"));
    let mut rules = match args.get("rules").and_then(|v| v.as_array()) {
        Some(r) => r.iter().filter_map(|x| x.as_str().map(|t| t.trim().to_string())).filter(|t| !t.is_empty()).collect(),
        None => rules0.clone(),
    };
    if let Some(add) = args.get("add_rules").and_then(|v| v.as_array()) {
        for r in add.iter().filter_map(|x| x.as_str().map(str::trim)).filter(|t| !t.is_empty()) {
            if !rules.iter().any(|x| x == r) {
                rules.push(r.to_string());
            }
        }
    }
    let mut bio = s(args, "bio").map(String::from).unwrap_or_else(|| get("bio"));
    if let Some(more) = s(args, "append_bio") {
        bio = if bio.trim().is_empty() { more.to_string() } else { format!("{}\n\n{more}", bio.trim_end()) };
    }
    let goal = s(args, "goal").map(String::from).unwrap_or_else(|| goal0.clone());
    let before = json!({ "name": get("name"), "voice": get("voice"), "rules": rules0, "bio": get("bio"), "goal": goal0 });
    let after = json!({ "name": name, "voice": voice, "rules": rules, "bio": bio, "goal": goal });
    if before == after {
        bail!("人设没有变化（给的内容和现在一样）");
    }
    store.set_persona(&a.id, &name, &voice, &rules, Some(&bio))?;
    store.conn().execute("UPDATE account SET goal=?2 WHERE id=?1", params![a.id, goal])?;
    let what: Vec<&str> = [("name", "名字"), ("voice", "性格"), ("rules", "底线"), ("bio", "人物背景"), ("goal", "目标")]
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
            let b = &c.before;
            let rules: Vec<String> = b["rules"].as_array().map(|r| r.iter().filter_map(|x| x.as_str().map(String::from)).collect()).unwrap_or_default();
            store.set_persona(&c.account_id, b["name"].as_str().unwrap_or(""), b["voice"].as_str().unwrap_or(""), &rules, Some(b["bio"].as_str().unwrap_or("")))?;
            store.conn().execute("UPDATE account SET goal=?2 WHERE id=?1", params![c.account_id, b["goal"].as_str().unwrap_or("")])?;
        }
        "memory_add" => crate::memory::delete(store, c.memory_id.as_deref().unwrap_or(""))?,
        "memory_delete" => {
            let b = &c.before;
            crate::memory::add(store, &c.account_id, b["kind"].as_str().unwrap_or("rule"), b["source"].as_str().unwrap_or("you"), b["text"].as_str().unwrap_or(""), json!({}))?;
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

    #[test]
    fn schedules_in_words() {
        assert_eq!(schedule_text("every 2h jitter 10m"), "每 2 小时");
        assert_eq!(schedule_text("every 30m"), "每 30 分钟");
        assert_eq!(schedule_text("at 09:00,20:00 jitter 20m"), "每天 09:00、20:00");
        assert_eq!(schedule_text("manual"), "只在交代时做");
    }

    #[test]
    fn finds_accounts_and_phones_by_what_people_say() {
        let s = store();
        assert_eq!(resolve_account(&s, "树语").unwrap().id, "a1", "exact handle without @ wins over the longer one");
        assert_eq!(resolve_account(&s, "@树语的小号").unwrap().id, "a2");
        assert_eq!(resolve_account(&s, "a2").unwrap().id, "a2");
        assert!(resolve_account(&s, "小号").is_ok());
        assert!(resolve_account(&s, "不存在").unwrap_err().to_string().contains("现有"));
        assert_eq!(resolve_phone(&s, "生活").unwrap().id, "B");
        assert_eq!(resolve_phone(&s, "@树语").unwrap().id, "B", "by an account on it");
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
        assert_eq!(tool(&s, dir, "accounts", &json!({})).unwrap()["accounts"].as_array().unwrap().len(), 2);
        assert_eq!(tool(&s, dir, "phones", &json!({})).unwrap()["phones"][0]["accounts"].as_array().unwrap().len(), 2);
        assert_eq!(tool(&s, dir, "search_memory", &json!({ "query": "小区" })).unwrap()["matches"][0]["account"], "@树语");
        assert!(tool(&s, dir, "nope", &json!({})).is_err());
    }

    #[test]
    fn phones_show_what_was_measured() {
        use crate::devinfo::{DeviceInfo, InstalledApp, save, save_at};
        let s = store();
        let dir = std::path::Path::new("/nonexistent");
        let v = tool(&s, dir, "phone", &json!({ "phone": "生活机" })).unwrap();
        assert!(v["state"]["note"].as_str().unwrap().contains("还没测过"));
        let d = DeviceInfo { market_name: "OPPO A57 5G".into(), android: "14".into(), battery: Some(34), charging: true, storage_free: Some(12 << 30), storage_total: Some(128 << 30), ..Default::default() };
        save_at(&s, "B", now_ms() - 3 * 3_600_000, &DeviceInfo { battery: Some(90), ..d.clone() }, None).unwrap();
        save(&s, "B", &d, Some(&[InstalledApp { package: "com.tencent.mm".into(), name: "微信".into(), version: "8.0".into() }])).unwrap();
        let v = tool(&s, dir, "phone", &json!({ "phone": "生活机" })).unwrap();
        assert_eq!(v["state"]["battery"], 34);
        assert_eq!(v["state"]["storageFree"], "12G");
        assert_eq!(v["state"]["reachable"], true);
        assert_eq!(v["apps"][0], "微信（com.tencent.mm）");
        assert_eq!(v["batteryLastDay"].as_array().unwrap().len(), 2);
        assert!(crate::chat::context(&s).unwrap().contains("电量 34% 充电中，存储剩 12G / 128G"));
        // Not answering for an hour: last seen.
        s.conn().execute("UPDATE phone_state SET at = at - 3600000", []).unwrap();
        let v = tool(&s, dir, "phones", &json!({})).unwrap();
        assert_eq!(v["phones"][0]["state"]["reachable"], false);
        assert!(crate::chat::context(&s).unwrap().contains("现在连不上，最后在线 1 小时前"));
    }

    #[test]
    fn accounts_show_login_and_posting() {
        let s = store();
        let dir = std::path::Path::new("/nonexistent");
        let v = tool(&s, dir, "account", &json!({ "account": "a1" })).unwrap();
        assert_eq!(v["platform"], "小红书");
        assert!(v["loginCheckedAt"].is_null() && v["loginProblem"].is_null());
        assert_eq!(v["postsPublishedByLoop"], 0);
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
        assert_eq!((v["postsPublishedByLoop"].clone(), v["lastPublishedAt"].clone(), v["lastPublishedTitle"].clone()), (json!(1), json!("2 小时前"), json!("秋天")));
    }

    #[test]
    fn about_loop_names_models_but_never_keys() {
        let s = store();
        let mut st = crate::settings::Settings::default();
        st.providers.insert("anthropic".into(), crate::settings::Provider { name: "Claude".into(), api_key: "sk-secret-123".into(), ..Default::default() });
        st.models.insert("chat".into(), crate::settings::Route { provider: "anthropic".into(), model: "claude-sonnet-5-5".into(), protocol: "anthropic".into(), ..Default::default() });
        let v = about(&s, &st, "0.1.0").unwrap();
        let text = v.to_string();
        assert!(!text.contains("sk-secret-123"));
        let chat = v["models"].as_array().unwrap().iter().find(|m| m["for"] == "对话").unwrap();
        assert_eq!(chat["configured"], true);
        assert_eq!((chat["model"].clone(), chat["provider"].clone()), (json!("claude-sonnet-5-5"), json!("Claude")));
        let reply = v["models"].as_array().unwrap().iter().find(|m| m["for"] == "写回复").unwrap();
        assert_eq!((reply["configured"].clone(), reply["model"].clone()), (json!(false), Value::Null));
        assert_eq!(v["phones"]["total"], 1);
        assert_eq!(v["phones"]["reachableNow"], 0);
        assert!(TOOLS.contains(&"about_loop"));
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
        assert_eq!(crate::memory::reply_context(&s, "a1", "你好").unwrap().persona.bio, "28 岁，住在杭州，做过幼师。");
        // Same again: refused, nothing to change.
        assert!(tool(&s, dir, "update_persona", &json!({ "account": "a1", "bio": "28 岁，住在杭州，做过幼师。", "rules": ["不露脸", "不接医美"] })).is_err());
        undo(&s, &c).unwrap();
        let v = tool(&s, dir, "account", &json!({ "account": "a1" })).unwrap();
        assert_eq!((v["persona"]["bio"].as_str(), v["persona"]["rules"].clone()), (Some(""), json!(["不露脸"])));

        let m: Change = serde_json::from_value(tool(&s, dir, "add_memory", &json!({ "account": "树语", "kind": "audience", "text": "粉丝多是新手妈妈" })).unwrap()["change"].clone()).unwrap();
        assert_eq!(crate::view::memories(&s, "a1").unwrap().len(), 2);
        undo(&s, &m).unwrap();
        assert_eq!(crate::view::memories(&s, "a1").unwrap().len(), 1);
        assert!(tool(&s, dir, "add_memory", &json!({ "account": "树语", "kind": "secret", "text": "x" })).is_err());

        let d: Change = serde_json::from_value(tool(&s, dir, "delete_memory", &json!({ "memory_id": "m1" })).unwrap()["change"].clone()).unwrap();
        assert!(crate::view::memories(&s, "a1").unwrap().is_empty());
        undo(&s, &d).unwrap();
        assert_eq!(crate::view::memories(&s, "a1").unwrap()[0].text, "不提具体小区名");
    }
}
