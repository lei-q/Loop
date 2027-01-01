//! 空间 (business scenes) and the skills they offer, plus the setup actions the UI needs:
//! add a phone, add an account on a phone, and「交代一件事」(turn a request into a job).
//!
//! An installed space exposes both a page and named services to the host.

use crate::Store;
use crate::orchestrator::default_priority;
use crate::policy::Trust;
use crate::skill::Skill;
use anyhow::{Result, bail};
use rusqlite::{OptionalExtension, params};
use serde::Serialize;
use serde_json::Value;
use std::path::Path;

#[derive(Debug, serde::Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpaceDef {
    pub id: String,
    pub name: String,
    pub short: String,
    pub color: String,
    pub desc: String,
    pub features: Vec<String>,
    #[serde(default)]
    pub capabilities: Vec<String>,
    #[serde(default)]
    pub apps: Vec<String>,
    #[serde(default)]
    pub skill_prefixes: Vec<String>,
    pub order: Option<i32>,
    #[serde(skip_deserializing)]
    pub available: bool,
}

pub fn catalog() -> &'static [SpaceDef] {
    static CATALOG: std::sync::LazyLock<Vec<SpaceDef>> = std::sync::LazyLock::new(|| {
        let mut list: Vec<SpaceDef> =
            serde_json::from_str(include_str!(concat!(env!("OUT_DIR"), "/spaces.json")))
                .expect("空间清单无效");
        for entry in &mut list {
            entry.available = true;
        }
        list.sort_by(|a, b| (a.order.unwrap_or(100), &a.id).cmp(&(b.order.unwrap_or(100), &b.id)));
        list
    });
    &CATALOG
}

fn hidden_spaces(c: &rusqlite::Connection) -> Result<Vec<String>> {
    let read = |key: &str| {
        c.query_row("SELECT value FROM setting WHERE key=?1", [key], |r| {
            r.get::<_, String>(0)
        })
        .optional()
    };
    if let Some(value) = read("spaces.hidden")? {
        return Ok(serde_json::from_str(&value)?);
    }
    // 旧清单只有运营可安装。旧用户明确移除它时，不能连带隐藏新加入的空间。
    if let Some(ids) = read("spaces")?.and_then(|s| serde_json::from_str::<Vec<String>>(&s).ok())
        && !ids.iter().any(|id| id == "ops")
    {
        return Ok(vec!["ops".into()]);
    }
    Ok(vec![])
}

fn visible(hidden: &[String]) -> Vec<String> {
    catalog()
        .iter()
        .filter(|sp| !hidden.contains(&sp.id))
        .map(|sp| sp.id.clone())
        .collect()
}

pub fn installed(store: &Store) -> Result<Vec<String>> {
    Ok(visible(&hidden_spaces(&store.conn())?))
}

pub(crate) fn has(c: &rusqlite::Connection, id: &str, capability: &str) -> Result<bool> {
    Ok(catalog().iter().any(|entry| {
        entry.id == id && entry.available && entry.capabilities.iter().any(|x| x == capability)
    }) && !hidden_spaces(c)?.iter().any(|x| x == id))
}

pub fn available(store: &Store, id: &str, capability: &str) -> Result<bool> {
    has(&store.conn(), id, capability)
}

pub fn set_installed(store: &Store, id: &str, on: bool) -> Result<Vec<String>> {
    if !catalog().iter().any(|s| s.id == id) {
        bail!("没有这个空间");
    }
    let mut conn = store.conn();
    let c = conn.transaction()?;
    let mut hidden = hidden_spaces(&c)?;
    hidden.retain(|x| x != id);
    if !on {
        if id == "ops" {
            crate::cycle::on_remove(&c)?;
        }
        hidden.push(id.into());
    }
    c.execute("INSERT INTO setting(key,value) VALUES ('spaces.hidden',?1) ON CONFLICT(key) DO UPDATE SET value=?1", [serde_json::to_string(&hidden)?])?;
    c.commit()?;
    Ok(visible(&hidden))
}

/// A skill the user can hand to Loop, from the bundled `skills/` folder.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillCard {
    pub id: String,
    pub title: String,
    pub app: String,
    pub version: u32,
    /// What it does, from the comment at the top of the skill file.
    pub about: String,
    /// Default schedule and how far it is trusted when added.
    pub schedule: String,
    pub trust: Trust,
    /// Irreversible actions it can take (each needs a go-ahead): 发送、发笔记、点赞…
    pub commits: Vec<String>,
    /// Accounts that already run it.
    pub accounts: Vec<String>,
    pub runs30d: i64,
    pub ok30d: i64,
    /// What it takes each time it runs (「搜什么」), for 对话's run_skill.
    pub params: Vec<crate::skill::Param>,
    /// 能力账本：能做什么（一项一句，来自流程文件的 can）。
    pub can: Vec<String>,
    /// 能力账本：不能做什么 / 已知限制（来自流程文件的 cannot）。
    pub cannot: Vec<String>,
}

/// 提交动作的键（like / follow / reply / publish…）写成用户能懂的字。
pub fn commit_label(kind: &str) -> String {
    match kind {
        "like" => "点赞".into(),
        "follow" => "关注".into(),
        "reply" | "comment" => "回复评论".into(),
        "publish" => "发布笔记".into(),
        "send" | "dm" => "发消息".into(),
        other => other.to_owned(),
    }
}

/// 信任级别写成界面上的字（与 src/loop/api.ts 的 TRUST 一致）。
pub fn trust_text(trust: Trust) -> &'static str {
    match trust {
        Trust::Confirm => "每条先给我看",
        Trust::Sample => "抽查 20%",
        Trust::Auto => "放心交给它",
    }
}

/// 给对话看的能力账本：能做什么 / 不能做什么、要什么参数、有哪些提交动作、默认节奏和信任级别、
/// 要不要账号。`list_skills` 和对话请求里的「可用流程」都用这一份，口径一致。
pub fn ledger(k: &SkillCard) -> Value {
    // A flow without a written ledger falls back to the description line at the top of its file.
    let can: Vec<String> = if k.can.is_empty() && !k.about.is_empty() {
        vec![k.about.clone()]
    } else {
        k.can.clone()
    };
    let mine = k.id.starts_with("mine.");
    serde_json::json!({
        "id": &k.id,
        "title": &k.title,
        "app": &k.app,
        "about": &k.about,
        "params": &k.params,
        "can": can,
        "cannot": &k.cannot,
        "commits": k.commits.iter().map(|c| commit_label(c)).collect::<Vec<_>>(),
        "trust": trust_text(k.trust),
        "schedule": &k.schedule,
        "mine": mine,
        "needsAccount": !mine,
    })
}

/// Default schedule / trust for a skill when it is handed to an account.
pub fn defaults(skill_id: &str) -> (&'static str, Trust) {
    if skill_id == crate::sma::BROWSE_JOB {
        return ("at 12:00,18:00 jitter 40m", Trust::Confirm);
    }
    match skill_id.rsplit('.').next().unwrap_or("") {
        "morning_check" => ("at 07:20 jitter 10m", Trust::Auto),
        "read_stats" => ("at 07:30,19:30 jitter 10m", Trust::Auto),
        "reply_comments" => ("every 2h jitter 15m", Trust::Confirm),
        "warmup" => ("at 12:00,18:00 jitter 40m", Trust::Confirm),
        "publish" => ("manual", Trust::Confirm),
        _ => ("manual", Trust::Confirm),
    }
}

fn about(text: &str) -> String {
    text.lines()
        .take_while(|l| l.starts_with('#'))
        .map(|l| l.trim_start_matches('#').trim())
        .collect::<Vec<_>>()
        .join(" ")
}

pub fn skills(store: &Store, dir: &Path, space: &str) -> Result<Vec<SkillCard>> {
    let ops = available(store, "ops", "skills")?;
    // 空 ID 是宿主通用流程目录，与任何业务空间是否打包无关。
    let prefixes = catalog()
        .iter()
        .find(|s| s.id == space)
        .map(|s| s.skill_prefixes.as_slice())
        .unwrap_or(&[]);
    let disabled = crate::chat::disabled_skill_ids();
    let mut files: Vec<_> = walk(dir);
    files.extend(crate::skill::prompt_files(dir));
    files.sort();
    // The user's own saved skills show in every space: they are about whatever app was shown.
    let mine: Vec<_> = crate::teach::user_dir().map(walk).unwrap_or_default();
    let mine_set: std::collections::HashSet<_> = mine.iter().cloned().collect();
    files.extend(mine);
    let since = crate::runlog::now_ms() - 30 * 86_400_000;
    let mut out = vec![];
    let bundled = files.into_iter().map(|f| (Skill::load(&f), f));
    let browse = (ops && (space.is_empty() || space == "ops")).then(|| {
        (
            crate::orchestrator::flow(dir, crate::sma::BROWSE_JOB),
            std::path::PathBuf::new(),
        )
    });
    for (result, f) in bundled.chain(browse) {
        let Ok(sk) = result else {
            log::warn!("skip skill {}", f.display());
            continue;
        };
        if sk.prompt.is_some() && disabled.contains(&sk.id) {
            continue;
        }
        if !ops && sk.id.starts_with("xhs.") {
            continue;
        }
        if !space.is_empty()
            && sk.id != crate::sma::BROWSE_JOB
            && !mine_set.contains(&f)
            && !prefixes.iter().any(|p| sk.id.starts_with(p))
        {
            continue;
        }
        let (schedule, trust) = defaults(&sk.id);
        let c = store.conn();
        let accounts: Vec<String> = {
            let mut st = c.prepare("SELECT a.handle FROM job j JOIN account a ON a.id = j.account_id WHERE j.skill_id=?1 AND j.enabled=1 AND a.removed_at IS NULL ORDER BY a.handle")?;
            st.query_map(params![sk.id], |r| r.get(0))?
                .collect::<Result<_, _>>()?
        };
        let (runs, ok): (i64, i64) = c.query_row(
            "SELECT count(*), coalesce(sum(status='done'),0) FROM run WHERE skill_id=?1 AND status IN ('done','failed') AND ended_at >= ?2",
            params![sk.id, since],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        out.push(SkillCard {
            title: if sk.title.is_empty() {
                crate::view::skill_title(&sk.id).to_string()
            } else {
                sk.title.clone()
            },
            app: sk.app.clone(),
            version: sk.version,
            about: if sk.prompt.is_some() || sk.id == crate::sma::BROWSE_JOB {
                sk.description.clone()
            } else {
                about(&std::fs::read_to_string(&f).unwrap_or_default())
            },
            schedule: schedule.into(),
            trust,
            commits: sk.commits.keys().cloned().collect(),
            accounts,
            runs30d: runs,
            ok30d: ok,
            params: sk.params.clone(),
            can: sk.can.clone(),
            cannot: sk.cannot.clone(),
            id: sk.id,
        });
    }
    Ok(out)
}

fn walk(dir: &Path) -> Vec<std::path::PathBuf> {
    let mut v = vec![];
    if let Ok(rd) = std::fs::read_dir(dir) {
        for e in rd.flatten() {
            let p = e.path();
            if p.is_dir() {
                // `.removed` and friends: out of use.
                if p.file_name()
                    .is_some_and(|n| n.to_string_lossy().starts_with('.'))
                {
                    continue;
                }
                v.extend(walk(&p));
            } else if p.extension().is_some_and(|x| x == "yaml" || x == "yml") {
                v.push(p);
            }
        }
    }
    v
}

/// What deleting a skill took with it.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Deleted {
    /// 日常 (an account's job for it) that were removed.
    pub jobs: usize,
    /// Runs waiting for their turn that were cancelled.
    pub runs: usize,
}

/// Delete a skill the user saved or demonstrated (`mine.*`; the bundled ones can't be). Its 日常
/// and waiting runs go with it; runs already done keep their history, and the name. The file is
/// kept aside (see [`crate::teach::remove`]). The task card it was saved from keeps saying it was
/// saved, now with 已删除 (see [`crate::phone_task::PhoneTask::skill_removed`]).
pub fn delete_skill(store: &Store, id: &str) -> Result<Deleted> {
    anyhow::ensure!(
        id.starts_with("mine."),
        "只能删除自己保存的流程，自带的不行"
    );
    // A skill that is not there (deleted already, a wrong id): nothing changes.
    anyhow::ensure!(
        crate::teach::user_skill_path(id).is_some_and(|p| p.is_file()),
        "没有这个流程：{id}"
    );
    let c = store.conn();
    let running: bool = c.query_row(
        "SELECT EXISTS(SELECT 1 FROM run WHERE skill_id=?1 AND status='running')",
        params![id],
        |r| r.get(0),
    )?;
    anyhow::ensure!(!running, "它正在手机上跑，等这次跑完再删");
    let now = crate::runlog::now_ms();
    let runs = c.execute(
        "UPDATE run SET status='cancelled', ended_at=?2, error='流程已删除' WHERE skill_id=?1 AND status IN ('queued','yielded','waiting')",
        params![id, now],
    )?;
    let jobs = c.execute("DELETE FROM job WHERE skill_id=?1", params![id])?;
    drop(c);
    crate::teach::remove(id)?;
    Ok(Deleted { jobs, runs })
}

/// 交代一件事: hand a skill to an account. Creates (or updates) the account's job for it.
/// `schedule` empty = the skill's default; `params` e.g. warm-up topics.
pub fn assign(
    store: &Store,
    account_id: &str,
    skill_id: &str,
    schedule: &str,
    trust: Option<Trust>,
    params_json: Value,
) -> Result<String> {
    assign_with_plugins(
        store,
        account_id,
        skill_id,
        schedule,
        trust,
        params_json,
        true,
    )
}

pub fn assign_with_plugins(
    store: &Store,
    account_id: &str,
    skill_id: &str,
    schedule: &str,
    trust: Option<Trust>,
    params: Value,
    plugins: bool,
) -> Result<String> {
    let mut db = store.conn();
    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let id = assign_conn(&tx, account_id, skill_id, schedule, trust, params, plugins)?;
    tx.commit()?;
    Ok(id)
}

pub(crate) fn assign_conn(
    c: &rusqlite::Connection,
    account_id: &str,
    skill_id: &str,
    schedule: &str,
    trust: Option<Trust>,
    params_json: Value,
    plugins: bool,
) -> Result<String> {
    anyhow::ensure!(
        !matches!(
            skill_id,
            "xhs.morning_check" | "xhs.reply_comments" | "xhs.publish"
        ),
        "此旧流程已移除，请从对话中核对 SMA 或其他可用方式"
    );
    if !params_json.is_null() {
        crate::sma::queued(skill_id, &params_json).transpose()?;
    }
    // 旧的纯浏览日常与新的 SMA 日常是同一个安排；不能在两个 ID 下各跑一遍。
    // 有关键词或互动的日常属于另一种能力，不覆盖它的参数。
    let mut skill_id = skill_id;
    if skill_id == crate::sma::BROWSE_JOB {
        let jobs = crate::view::jobs_conn(c, account_id)?;
        if !jobs.iter().any(|j| j.skill_id == skill_id)
            && jobs.iter().any(|j| {
                j.skill_id == "xhs.warmup"
                    && crate::sma::queued(&j.skill_id, &j.params).is_some_and(|s| s.is_ok())
            })
        {
            skill_id = "xhs.warmup";
        }
    }
    let (def_sched, def_trust) = defaults(skill_id);
    // An empty schedule means "use the default" only for a new assignment. Re-syncing
    // an existing assignment must keep the user's saved rhythm; otherwise an update or
    // another client that omits this optional field silently resets it.
    let schedule = if schedule.trim().is_empty() {
        c.query_row(
            "SELECT schedule FROM job WHERE account_id=?1 AND skill_id=?2",
            params![account_id, skill_id],
            |r| r.get::<_, String>(0),
        )
        .optional()?
        .unwrap_or_else(|| def_sched.to_owned())
    } else {
        schedule.trim().to_owned()
    };
    let id = crate::orchestrator::ensure_job_conn(
        c,
        account_id,
        skill_id,
        &schedule,
        default_priority(skill_id),
        trust.unwrap_or(def_trust),
    )?;
    set_job_params(c, &id, skill_id, &params_json, plugins)?;
    Ok(id)
}

/// Read the previous executor before changing params. The database invalidates
/// any saved plugin call on that write, so rebuild it within the same transaction.
pub(crate) fn set_job_params(
    c: &rusqlite::Connection,
    id: &str,
    skill_id: &str,
    values: &Value,
    plugins: bool,
) -> Result<()> {
    let (params, previous): (String, Option<String>) =
        c.query_row("SELECT params, mcp_call FROM job WHERE id=?1", [id], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })?;
    if values.is_null() && previous.is_some() {
        anyhow::ensure!(
            skill_id != "xhs.warmup" || previous.as_deref() != Some("null"),
            "旧养号流程已移除，请先核对 SMA 浏览条件"
        );
        return Ok(());
    }
    let effective = if values.is_null() {
        serde_json::from_str(&params)?
    } else {
        c.execute(
            "UPDATE job SET params=?2 WHERE id=?1",
            params![id, values.to_string()],
        )?;
        values.clone()
    };
    if matches!(
        skill_id,
        "xhs.warmup" | "xhs.read_stats" | crate::sma::BROWSE_JOB
    ) {
        let saved_plugin = previous.as_deref().is_some_and(|value| value != "null");
        let call = if (plugins && (saved_plugin || skill_id == "xhs.warmup"))
            || skill_id == crate::sma::BROWSE_JOB
            || effective.get("run_seconds").is_some()
        {
            crate::sma::schedule::planned(skill_id, &effective)?
        } else {
            None
        };
        anyhow::ensure!(
            skill_id != "xhs.warmup" || (plugins && call.is_some()),
            "当前条件无法用 SMA 定时浏览，请从对话中核对其他方式"
        );
        c.execute(
            "UPDATE job SET mcp_call=?2 WHERE id=?1",
            params![id, serde_json::to_string(&call)?],
        )?;
    }
    Ok(())
}

/// Register a vmaos cloud phone. Its id is `vmaos:<code>`; the adb endpoint is filled in by
/// the tunnel (`127.0.0.1:<port>`).
pub fn add_cloud_phone(store: &Store, code: &str, region: &str, name: &str) -> Result<String> {
    anyhow::ensure!(region == "cn" || region == "gl", "区域只能是国内或海外");
    let code = code.trim();
    anyhow::ensure!(!code.is_empty() && code.len() <= 64, "需要云机编号");
    let id = format!("vmaos:{code}");
    let tz = if region == "cn" {
        "Asia/Shanghai"
    } else {
        "America/Los_Angeles"
    };
    if crate::manage::revive_phone(store, &id, name, region)? {
        return Ok(id);
    }
    let n = store.conn().execute(
        "INSERT OR IGNORE INTO phone(id, name, region, endpoint, timezone, provider, env) VALUES (?1, ?2, ?3, ?4, ?5, 'vmaos', ?6)",
        params![id, if name.trim().is_empty() { code } else { name.trim() }, region, format!("cloud:vmaos:{code}"), tz, serde_json::json!({ "phoneCode": code }).to_string()],
    )?;
    anyhow::ensure!(n == 1, "这台云机已经添加过了");
    Ok(id)
}

/// Register a phone (adb serial / address) without an account yet.
pub fn add_phone(
    store: &Store,
    serial: &str,
    region: &str,
    name: &str,
    model: Option<&str>,
) -> Result<()> {
    register_phone(store, serial, region, name, model, None, None).map(|_| ())
}

/// Match a known physical phone, including a retained row, across ADB transports.
pub fn known_phone(store: &Store, key: &str) -> Result<Option<(String, String)>> {
    let c = store.conn();
    let mut sql = c.prepare("SELECT id, endpoint FROM phone WHERE provider IS NULL AND json_extract(env, '$.adbDeviceKey')=?1")?;
    let mut matches = sql.query_map([key], |row| Ok((row.get(0)?, row.get::<_, String>(1)?)))?;
    let first = matches.next().transpose()?;
    anyhow::ensure!(
        matches.next().is_none(),
        "有多部手机使用相同的设备标识，请先核对连接"
    );
    Ok(first)
}

/// Backfill pre-pairing installations while the previously saved endpoint is still online.
pub fn remember_device(store: &Store, id: &str, serial: &str, key: &str) -> Result<()> {
    store.conn().execute(
        "UPDATE phone SET env=json_set(env, '$.adbDeviceKey', ?3)
         WHERE id=?1 AND endpoint=?2 AND provider IS NULL AND json_extract(env, '$.adbDeviceKey') IS NULL",
        params![id, format!("adb:{serial}"), key],
    )?;
    Ok(())
}

/// A changed wireless port updates the endpoint while retaining account and history references.
pub fn register_phone(
    store: &Store,
    serial: &str,
    region: &str,
    name: &str,
    model: Option<&str>,
    key: Option<&str>,
    previous: Option<&(String, String)>,
) -> Result<String> {
    anyhow::ensure!(region == "cn" || region == "gl", "区域只能是国内或海外");
    let serial = serial.trim();
    anyhow::ensure!(!serial.is_empty(), "需要选一部手机");
    let name = if name.trim().is_empty() {
        model.unwrap_or(serial)
    } else {
        name.trim()
    };
    let tz = if region == "cn" {
        "Asia/Shanghai"
    } else {
        "America/Los_Angeles"
    };
    let endpoint = format!("adb:{serial}");
    let mut conn = store.conn();
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let id = previous.map_or(serial, |(id, _)| id.as_str());
    let collision: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM phone WHERE id<>?1 AND
         (endpoint=?2 OR id=?3 OR json_extract(env,'$.adbDeviceKey')=?4))",
        params![id, endpoint, serial, key],
        |row| row.get(0),
    )?;
    anyhow::ensure!(!collision, "手机地址或设备已登记，请刷新设备列表");
    let n = if let Some((_, old_endpoint)) = previous {
        tx.execute(
            "UPDATE phone SET endpoint=?2, removed_at=NULL, status='online'
             WHERE id=?1 AND endpoint=?3 AND provider IS NULL AND json_extract(env,'$.adbDeviceKey')=?4
             AND NOT EXISTS(SELECT 1 FROM run WHERE phone_id=?1 AND status='running')
             AND NOT EXISTS(SELECT 1 FROM transfer WHERE phone_id=?1 AND status IN ('queued','running'))
             AND NOT EXISTS(SELECT 1 FROM phone_link WHERE phone_id=?1 AND mode='paused')",
            params![id, endpoint, old_endpoint, key],
        )?
    } else {
        let env = key
            .map(|k| serde_json::json!({"adbDeviceKey":k}))
            .unwrap_or_else(|| serde_json::json!({}));
        tx.execute(
            "INSERT INTO phone(id, name, region, endpoint, timezone, model, env) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT(id) DO UPDATE SET removed_at=NULL, name=excluded.name, region=excluded.region,
             timezone=excluded.timezone, endpoint=excluded.endpoint, env=json_patch(phone.env, excluded.env)
             WHERE phone.removed_at IS NOT NULL AND phone.provider IS NULL
             AND (json_extract(phone.env,'$.adbDeviceKey') IS NULL OR json_extract(phone.env,'$.adbDeviceKey')=?8)",
            params![id, name, region, endpoint, tz, model, env.to_string(), key],
        )?
    };
    anyhow::ensure!(n == 1, "这部手机已经添加过了");
    tx.commit()?;
    Ok(id.into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn wireless_reconnect_keeps_accounts_and_rejects_stale_or_ambiguous_changes() -> Result<()> {
        let s = Store::memory()?;
        add_phone(&s, "usb1", "cn", "主机", None)?;
        s.add_phone_account("usb1", "cn", "测试")?;
        remember_device(&s, "usb1", "usb1", "device-one")?;
        let previous = known_phone(&s, "device-one")?.unwrap();
        let wifi = "192.168.1.10:33862";
        let attach = |addr| {
            register_phone(
                &s,
                addr,
                "gl",
                "其他名字",
                None,
                Some("device-one"),
                Some(&previous),
            )
        };
        assert_eq!(attach(wifi)?, "usb1");
        assert!(attach("192.168.1.10:33220").is_err());
        assert!(register_phone(&s, wifi, "cn", "", None, Some("other"), None).is_err());
        assert!(register_phone(&s, "usb2", "cn", "", None, Some("device-one"), None).is_err());
        let phones = crate::view::phones(&s)?;
        assert_eq!(phones.len(), 1);
        assert_eq!(phones[0].name, "主机");
        assert_eq!(phones[0].region, "cn");
        assert_eq!(phones[0].serial, wifi);
        assert_eq!(phones[0].accounts, ["测试"]);
        Ok(())
    }

    fn mem() -> Store {
        let dir = std::env::temp_dir().join(format!(
            "loop-spaces-{}-{}",
            std::process::id(),
            rand::random::<u32>()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        Store::open(&dir.join("t.db")).unwrap()
    }

    #[test]
    fn bundled_flows_come_with_their_capability_ledger() {
        let s = mem();
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../skills");
        let cards = skills(&s, &dir, "").unwrap();
        // 自带流程要手写能力账本；用户自己存的 mine.* 没有也能用（用开头说明兜底，见下一个测试）。
        for c in cards.iter().filter(|c| c.id.starts_with("xhs.")) {
            assert!(!c.can.is_empty(), "{} 应写清能做什么：{:?}", c.id, c);
            assert!(!c.cannot.is_empty(), "{} 应写清不能做什么：{:?}", c.id, c);
        }
        let warm = cards
            .iter()
            .find(|c| c.id == crate::sma::BROWSE_JOB)
            .unwrap();
        assert!(
            warm.can.iter().any(|x| x.contains("首页")),
            "{:?}",
            warm.can
        );
        assert!(
            warm.cannot.iter().any(|x| x.contains("评论")),
            "{:?}",
            warm.cannot
        );
        let l = ledger(warm);
        assert_eq!(l["app"], "com.xingin.xhs");
        assert_eq!(l["can"], json!(warm.can));
        assert_eq!(l["cannot"], json!(warm.cannot));
        assert_eq!(l["trust"], json!("每条先给我看"));
        assert_eq!(l["needsAccount"], json!(true));
        assert_eq!(l["commits"], json!([]));
    }

    #[test]
    fn a_saved_flow_without_a_ledger_falls_back_to_its_about_line() {
        let s = mem();
        let dir = std::env::temp_dir().join(format!(
            "loop-spaces-ledger-{}-{}",
            std::process::id(),
            rand::random::<u32>()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("demo.yaml"),
            "# 我存的流程：打开设置看版本号。\nid: xhs.demo\ntitle: 演示\napp: com.x\nversion: 1\nsteps:\n  - finish: {}\n",
        )
        .unwrap();
        let cards = skills(&s, &dir, "").unwrap();
        let card = cards.iter().find(|c| c.id == "xhs.demo").unwrap();
        assert!(card.can.is_empty() && card.cannot.is_empty());
        let l = ledger(card);
        assert!(
            l["can"][0].as_str().unwrap().contains("打开设置"),
            "没有手写能力时用开头那句说明兜底：{l}"
        );
        assert!(l["cannot"].as_array().unwrap().is_empty());
    }

    #[test]
    fn embedded_catalog_matches_current_checkout() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../spaces");
        let mut expected = Vec::new();
        for entry in std::fs::read_dir(root).unwrap() {
            let dir = entry.unwrap();
            if dir.file_type().unwrap().is_dir()
                && !dir.file_name().to_string_lossy().starts_with('.')
            {
                let raw = std::fs::read(dir.path().join("space.json")).unwrap();
                let space: SpaceDef = serde_json::from_slice(&raw).unwrap();
                expected.push((space.id, space.capabilities));
            }
        }
        let mut actual: Vec<_> = catalog()
            .iter()
            .map(|space| (space.id.clone(), space.capabilities.clone()))
            .collect();
        expected.sort();
        actual.sort();
        assert_eq!(actual, expected, "桌面端空间清单与当前源码不一致");
    }

    #[test]
    fn spaces_default_and_toggle() {
        let s = mem();
        let ids: Vec<_> = catalog().iter().map(|space| space.id.clone()).collect();
        assert_eq!(installed(&s).unwrap(), ids);
        assert!(set_installed(&s, "missing-id!", true).is_err());
        for id in &ids {
            assert!(!set_installed(&s, id, false).unwrap().contains(id));
            assert!(set_installed(&s, id, true).unwrap().contains(id));
        }
    }

    #[test]
    fn legacy_removal_does_not_hide_new_spaces() {
        let s = mem();
        s.conn()
            .execute("INSERT INTO setting(key,value) VALUES ('spaces','[]')", [])
            .unwrap();
        let hidden = hidden_spaces(&s.conn()).unwrap();
        assert_eq!(hidden, vec!["ops"]);
        assert!(!installed(&s).unwrap().contains(&"ops".into()));
        assert_eq!(
            installed(&s).unwrap().len(),
            catalog().iter().filter(|sp| sp.id != "ops").count()
        );
    }

    #[test]
    fn bundled_skills_listed_and_assignable() {
        let s = mem();
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../skills");
        let cards = skills(&s, &dir, "").unwrap();
        let ids: Vec<_> = cards.iter().map(|c| c.id.as_str()).collect();
        for retired in [
            "xhs.morning_check",
            "xhs.reply_comments",
            "xhs.publish",
            "xhs.warmup",
        ] {
            assert!(!ids.contains(&retired));
        }
        for want in ["xhs.read_stats", "xhs.profile_sync", crate::sma::BROWSE_JOB] {
            assert!(ids.contains(&want), "{want} missing from {ids:?}");
        }
        assert!(cards.iter().all(|c| !c.about.is_empty()));

        add_phone(&s, "dev:1", "cn", "运营机", None).unwrap();
        assert!(
            add_phone(&s, "dev:1", "cn", "", None).is_err(),
            "added twice"
        );
        let acc = s.add_phone_account("dev:1", "cn", "@树语").unwrap();
        let job = assign(
            &s,
            &acc,
            "xhs.warmup",
            "",
            None,
            serde_json::json!({"topics": ["城市散步"]}),
        )
        .unwrap();
        let again = assign(
            &s,
            &acc,
            "xhs.warmup",
            "every 3h",
            Some(Trust::Auto),
            Value::Null,
        )
        .unwrap();
        assert_eq!(job, again, "same job updated, not duplicated");
        let jobs = crate::view::jobs(&s, &acc).unwrap();
        assert_eq!(jobs.len(), 1);
        assert_eq!(jobs[0].schedule, "every 3h");
        assert_eq!(jobs[0].trust, "auto");
        assert_eq!(jobs[0].params["topics"][0], "城市散步");

        // Re-syncing an already assigned skill may omit schedule; that must not restore
        // the bundled default and erase the user's custom rhythm.
        assign(&s, &acc, "xhs.warmup", "", None, Value::Null).unwrap();
        assert_eq!(crate::view::jobs(&s, &acc).unwrap()[0].schedule, "every 3h");
    }
}

// ---- 空间 · 运营：实时 / 内容表现 / 日历 (read models) ----

/// 实时: accounts that are hot right now, with the comments Loop is handling.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveView {
    pub account_id: String,
    pub handle: String,
    pub phone_id: String,
    pub note: String,
    /// Title of the post being watched and when it was published.
    pub title: Option<String>,
    pub published_at: Option<i64>,
    /// Engagement series of that post from the snapshots since publishing: (at, engagement).
    pub series: Vec<(i64, i64)>,
    /// Median engagement of the account's other recent posts (the dashed line).
    pub median: Option<f64>,
    pub comments: Vec<LiveComment>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveComment {
    pub draft_id: String,
    pub user: String,
    pub text: String,
    pub reply: String,
    /// pending (waiting for you) | sent | edited | dropped
    pub status: String,
    pub at: i64,
}

pub fn live(store: &Store) -> Result<Vec<LiveView>> {
    let c = store.conn();
    let hot: Vec<(String, String, String, String)> = {
        let mut st = c.prepare("SELECT id, handle, phone_id, status_note FROM account WHERE status='hot' AND removed_at IS NULL ORDER BY handle")?;
        st.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?
            .collect::<Result<_, _>>()?
    };
    drop(c);
    let mut out = vec![];
    for (id, handle, phone_id, note) in hot {
        let c = store.conn();
        let post: Option<(String, i64)> = c
            .query_row(
                "SELECT title, published_at FROM content WHERE account_id=?1 AND status='published' ORDER BY published_at DESC LIMIT 1",
                params![id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let since = post
            .as_ref()
            .map(|p| p.1)
            .unwrap_or(crate::runlog::now_ms() - 86_400_000);
        let snaps: Vec<(i64, String)> = {
            let mut st = c.prepare(
                "SELECT at, posts FROM snapshot WHERE account_id=?1 AND at >= ?2 ORDER BY at",
            )?;
            st.query_map(params![id, since], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect::<Result<_, _>>()?
        };
        let comments: Vec<LiveComment> = {
            let mut st = c.prepare(
                "SELECT id, context, text, coalesce(final_text, text), status, created_at FROM draft
                 WHERE account_id=?1 AND kind='reply' AND created_at >= ?2 ORDER BY created_at DESC LIMIT 40",
            )?;
            st.query_map(params![id, since], |r| {
                let ctx: Value =
                    serde_json::from_str(&r.get::<_, String>(1)?).unwrap_or(Value::Null);
                Ok(LiveComment {
                    draft_id: r.get(0)?,
                    user: ctx["comment"]["user"].as_str().unwrap_or("").to_string(),
                    text: ctx["comment"]["text"].as_str().unwrap_or("").to_string(),
                    reply: r.get(3)?,
                    status: r.get(4)?,
                    at: r.get(5)?,
                })
            })?
            .collect::<Result<_, _>>()?
        };
        drop(c);
        let title = post.as_ref().map(|p| p.0.clone());
        let mut series = vec![];
        let mut median = None;
        for (at, posts) in snaps {
            let posts: Vec<crate::stats::PostStat> =
                serde_json::from_str(&posts).unwrap_or_default();
            if let Some(t) = &title {
                if let Some(e) = posts
                    .iter()
                    .find(|p| p.title.trim() == t.trim())
                    .and_then(|p| p.engagement())
                {
                    series.push((at, e));
                }
                median = crate::stats::median(
                    posts
                        .iter()
                        .filter(|p| p.title.trim() != t.trim())
                        .filter_map(|p| p.engagement())
                        .collect(),
                );
            }
        }
        out.push(LiveView {
            account_id: id,
            handle,
            phone_id,
            note,
            title,
            published_at: post.map(|p| p.1),
            series,
            median,
            comments,
        });
    }
    Ok(out)
}

/// 内容表现: every post Loop has read, newest first, with 比平时 and the change between the
/// two latest reads.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PostRow {
    pub account_id: String,
    pub handle: String,
    pub title: String,
    pub likes: Option<i64>,
    pub comments: Option<i64>,
    pub saves: Option<i64>,
    /// saves ÷ likes (② 收藏比)
    pub save_ratio: Option<f64>,
    /// engagement ÷ median of the account's other posts
    pub vs_usual: Option<f64>,
    /// engagement change since the previous read
    pub delta: Option<i64>,
    pub read_at: i64,
    /// Published by Loop (with its brief), if it was.
    pub brief: Option<String>,
    pub published_at: Option<i64>,
}

pub fn posts(store: &Store) -> Result<Vec<PostRow>> {
    let accounts: Vec<(String, String)> = {
        let c = store.conn();
        let mut st =
            c.prepare("SELECT id, handle FROM account WHERE removed_at IS NULL ORDER BY handle")?;
        st.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<Result<_, _>>()?
    };
    let mut out = vec![];
    for (id, handle) in accounts {
        let two: Vec<(i64, String)> = {
            let c = store.conn();
            let mut st = c.prepare(
                "SELECT at, posts FROM snapshot WHERE account_id=?1 ORDER BY at DESC LIMIT 2",
            )?;
            st.query_map(params![id], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect::<Result<_, _>>()?
        };
        let Some((at, cur)) = two.first() else {
            continue;
        };
        let cur: Vec<crate::stats::PostStat> = serde_json::from_str(cur).unwrap_or_default();
        let prev: Vec<crate::stats::PostStat> = two
            .get(1)
            .and_then(|p| serde_json::from_str(&p.1).ok())
            .unwrap_or_default();
        let vs = crate::stats::vs_usual(&cur);
        let published = crate::publish::list(store, Some(&id))?;
        for (i, p) in cur.iter().enumerate() {
            let pub_ = published
                .iter()
                .find(|c| c.status == "published" && c.title.trim() == p.title.trim());
            let before = prev
                .iter()
                .find(|q| q.title.trim() == p.title.trim())
                .and_then(|q| q.engagement());
            out.push(PostRow {
                account_id: id.clone(),
                handle: handle.clone(),
                title: p.title.clone(),
                likes: p.likes,
                comments: p.comments,
                saves: p.saves,
                save_ratio: match (p.saves, p.likes) {
                    (Some(s), Some(l)) if l > 0 => {
                        Some((s as f64 / l as f64 * 100.0).round() / 100.0)
                    }
                    _ => None,
                },
                vs_usual: vs.get(i).and_then(|v| v.ratio),
                // A post this read did not reach has the numbers of the read that did: nothing changed that anyone saw.
                delta: match (p.engagement(), before) {
                    (Some(a), Some(b)) if p.read_at.is_none_or(|t| t >= *at) => Some(a - b),
                    _ => None,
                },
                read_at: p.read_at.unwrap_or(*at),
                brief: pub_.map(|c| c.brief.clone()).filter(|b| !b.is_empty()),
                published_at: pub_.and_then(|c| c.planned_at),
            });
        }
    }
    Ok(out)
}

/// 日历: each account's posts and runs for 7 days from `from` (local midnight, ms).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CalItem {
    pub target_id: String,
    pub target_kind: &'static str,
    pub account_id: String,
    pub at: i64,
    /// publish (planned / done) | draft | run kinds: reply_comments, read_stats, warmup, morning_check
    pub kind: String,
    pub title: String,
    pub status: String,
    pub phone_id: String,
}

pub fn calendar(store: &Store, from: i64) -> Result<Vec<CalItem>> {
    let to = from + 7 * 86_400_000;
    let c = store.conn();
    let mut out: Vec<CalItem> = {
        let mut st = c.prepare(
            "SELECT c.account_id, coalesce(c.published_at, c.planned_at), c.title, c.status, a.phone_id, c.id FROM content c JOIN account a ON a.id = c.account_id
             WHERE coalesce(c.published_at, c.planned_at) BETWEEN ?1 AND ?2 AND a.removed_at IS NULL",
        )?;
        st.query_map(params![from, to], |r| {
            Ok(CalItem {
                account_id: r.get(0)?,
                at: r.get(1)?,
                kind: "publish".into(),
                target_id: r.get(5)?,
                target_kind: "content",
                title: r.get(2)?,
                status: r.get(3)?,
                phone_id: r.get(4)?,
            })
        })?
        .collect::<Result<_, _>>()?
    };
    let calendar_kind = |skill: &str| {
        if skill == crate::sma::BROWSE_JOB {
            "warmup".to_owned()
        } else {
            skill.rsplit('.').next().unwrap_or("").to_owned()
        }
    };
    let runs: Vec<CalItem> = {
        let mut st = c.prepare(
            "SELECT r.account_id, coalesce(r.started_at, r.planned_at), r.skill_id, r.status, r.phone_id, r.id FROM run r
             WHERE r.account_id IS NOT NULL AND r.skill_id NOT LIKE '%publish' AND r.status != 'cancelled'
               AND coalesce(r.started_at, r.planned_at) BETWEEN ?1 AND ?2",
        )?;
        st.query_map(params![from, to], |r| {
            let skill: String = r.get(2)?;
            Ok(CalItem {
                account_id: r.get(0)?,
                at: r.get(1)?,
                kind: calendar_kind(&skill),
                target_id: r.get(5)?,
                target_kind: "run",
                title: crate::view::skill_title(&skill).to_string(),
                status: r.get(3)?,
                phone_id: r.get(4)?,
            })
        })?
        .collect::<Result<_, _>>()?
    };
    out.extend(runs);
    // Upcoming scheduled jobs: every occurrence of each job's schedule inside the window, not
    // only the next one (a week planned in a chat showed up as its first day alone).
    let jobs: Vec<CalItem> = {
        let mut st = c.prepare(
            "SELECT j.account_id, j.next_at, j.skill_id, a.phone_id, j.schedule, p.timezone, j.id FROM job j
             JOIN account a ON a.id = j.account_id JOIN phone p ON p.id = a.phone_id
             WHERE j.enabled=1 AND a.removed_at IS NULL AND j.skill_id NOT LIKE '%publish'",
        )?;
        let rows: Vec<(String, Option<i64>, String, String, String, String, String)> = st
            .query_map([], |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                    r.get(6)?,
                ))
            })?
            .collect::<Result<_, _>>()?;
        let start = from.max(crate::runlog::now_ms());
        let mut v = Vec::new();
        for (account_id, next_at, skill, phone_id, sched, tz, job_id) in rows {
            let Ok(schedule) = crate::schedule::Schedule::parse(&sched) else {
                continue;
            };
            let tz = crate::schedule::tz_offset_min(&tz);
            // First occurrence: the job's own next_at if it is inside the window, else the next one after `start`.
            let mut at = match next_at {
                Some(t) if t >= start => Some(t),
                _ => schedule.next_after(start, tz, 0.0),
            };
            let (kind, title) = (
                calendar_kind(&skill),
                crate::view::skill_title(&skill).to_string(),
            );
            let mut n = 0;
            while let Some(t) = at {
                if t > to || n >= 100 {
                    break;
                }
                v.push(CalItem {
                    target_id: job_id.clone(),
                    target_kind: "job",
                    account_id: account_id.clone(),
                    at: t,
                    kind: kind.clone(),
                    title: title.clone(),
                    status: "planned".into(),
                    phone_id: phone_id.clone(),
                });
                n += 1;
                at = schedule.next_after(t, tz, 0.0);
            }
        }
        v
    };
    out.extend(jobs);
    out.sort_by_key(|i| i.at);
    Ok(out)
}

#[cfg(test)]
mod delete_tests {
    use super::*;
    use serde_json::json;

    fn user_dir() {
        static ONCE: std::sync::Once = std::sync::Once::new();
        ONCE.call_once(|| {
            crate::teach::set_user_dir(std::env::temp_dir().join(format!(
                "loop-spaces-{}-{}",
                std::process::id(),
                rand::random::<u32>()
            )))
        });
    }

    fn save(id: &str, title: &str) {
        // The first comment line is what the skill is for (the lists show it).
        crate::teach::save(&format!("# {title}：测试用的\nid: {id}\ntitle: {title}\napp: com.x\nversion: 1\nsteps:\n  - finish: {{}}\n")).unwrap();
    }

    fn store() -> Store {
        let s = Store::memory().unwrap();
        s.conn()
            .execute_batch(
                "INSERT INTO persona(id, name) VALUES ('p', 'p');
                 INSERT INTO phone(id, name, region, endpoint) VALUES ('B', 'B', 'cn', 'fake');
                 INSERT INTO account(id, phone_id, persona_id, platform, handle) VALUES ('a1', 'B', 'p', 'xhs', '@a1');",
            )
            .unwrap();
        s
    }

    #[test]
    fn a_saved_skill_is_called_by_its_name_and_deleting_it_cleans_up_after_it() {
        user_dir();
        let s = store();
        save("mine.tdelone", "抖音搜视频");
        assert_eq!(
            crate::view::skill_title("mine.tdelone"),
            "抖音搜视频",
            "not the id"
        );
        assert_eq!(crate::view::skill_title("mine.tnever"), "我存的流程");
        assert_eq!(crate::view::skill_title("xhs.warmup"), "养号");

        // A 日常 for an account, a run waiting, a finished run, and the card it was saved from.
        assign(&s, "a1", "mine.tdelone", "", None, json!({})).unwrap();
        let thread = crate::chat::new_thread(&s, "t", &[]).unwrap();
        let msg = crate::chat::add_message(
            &s,
            &thread,
            "loop",
            "办完了",
            &json!({ "kind": "errand", "errandId": "e1", "stage": "done", "done": true }),
        )
        .unwrap();
        s.conn()
            .execute_batch(&format!(
                "INSERT INTO run(id, account_id, phone_id, skill_id, skill_version, priority, status, planned_at) VALUES ('r1', 'a1', 'B', 'mine.tdelone', 1, 5, 'queued', 1);
                 INSERT INTO run(id, account_id, phone_id, skill_id, skill_version, priority, status, ended_at) VALUES ('r2', 'a1', 'B', 'mine.tdelone', 1, 5, 'done', 1);
                 INSERT INTO errand(id, thread_id, message_id, phone_id, goal, status, skill_id, skill_title, created_at) VALUES ('e1', '{thread}', '{msg}', 'B', 'g', 'done', 'mine.tdelone', '抖音搜视频', 1);"
            ))
            .unwrap();

        // The bundled catalog is empty here. Walking the entire temp root would
        // include stale skill fixtures from unrelated runs and other checkouts.
        let dir = std::env::temp_dir().join(crate::runlog::new_id("empty-skills"));
        let listed = |s: &Store| {
            skills(s, &dir, "")
                .unwrap()
                .into_iter()
                .any(|k| k.id == "mine.tdelone")
        };
        assert!(listed(&s));
        let d = delete_skill(&s, "mine.tdelone").unwrap();
        assert_eq!(d, Deleted { jobs: 1, runs: 1 });
        assert!(!listed(&s), "gone from every list");
        let st = |id: &str| -> String {
            s.conn()
                .query_row("SELECT status FROM run WHERE id=?1", [id], |r| r.get(0))
                .unwrap()
        };
        assert_eq!(
            (st("r1"), st("r2")),
            ("cancelled".into(), "done".into()),
            "waiting cancelled, history kept"
        );
        let jobs: i64 = s
            .conn()
            .query_row(
                "SELECT count(*) FROM job WHERE skill_id='mine.tdelone'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(jobs, 0);
        // The runs it left still call it by name.
        assert_eq!(crate::view::skill_title("mine.tdelone"), "抖音搜视频");
        assert!(
            crate::teach::all_titles()
                .iter()
                .any(|(id, t, removed)| id == "mine.tdelone" && t == "抖音搜视频" && *removed)
        );
        // The card it came from still says it was saved, now as deleted (and may be saved again).
        let e = crate::phone_task::get(&s, "e1").unwrap();
        assert_eq!(
            (
                e.skill_id.as_deref(),
                e.skill_title.as_deref(),
                e.skill_removed
            ),
            (Some("mine.tdelone"), Some("抖音搜视频"), true)
        );
        let m = crate::chat::messages(&s, &thread)
            .unwrap()
            .into_iter()
            .next()
            .unwrap();
        assert_eq!(m.action["done"], json!(true), "the card is not reset");
        // Gone is gone.
        assert!(delete_skill(&s, "mine.tdelone").is_err());
    }

    #[test]
    fn the_bundled_skills_cannot_be_deleted_and_a_running_one_is_left_alone() {
        user_dir();
        let s = store();
        assert!(
            delete_skill(&s, "xhs.warmup")
                .unwrap_err()
                .to_string()
                .contains("自带的不行")
        );
        save("mine.tdeltwo", "读数据 B");
        s.conn().execute_batch("INSERT INTO run(id, account_id, phone_id, skill_id, skill_version, priority, status) VALUES ('r1', 'a1', 'B', 'mine.tdeltwo', 1, 5, 'running');").unwrap();
        assert!(
            delete_skill(&s, "mine.tdeltwo")
                .unwrap_err()
                .to_string()
                .contains("正在手机上跑")
        );
        assert!(
            crate::teach::user_skill_path("mine.tdeltwo")
                .unwrap()
                .is_file(),
            "nothing was touched"
        );
    }

    #[test]
    fn the_calendar_shows_every_planned_run_of_the_week_not_only_the_next() {
        let s = store();
        assign(&s, "a1", "xhs.warmup", "at 10:00,12:00", None, json!({})).unwrap();
        let from = crate::runlog::now_ms();
        let items = calendar(&s, from).unwrap();
        let planned: Vec<&CalItem> = items
            .iter()
            .filter(|i| i.status == "planned" && i.kind == "warmup")
            .collect();
        assert!(planned.iter().all(|item| item.target_kind == "job"
            && !item.target_id.is_empty()
            && item.target_id == planned[0].target_id));
        // Two a day for 7 days: 13 to 14, depending on where in the day it is now.
        assert!((13..=14).contains(&planned.len()), "got {}", planned.len());
        let days: std::collections::BTreeSet<i64> = planned
            .iter()
            .map(|i| (i.at + 8 * 3_600_000).div_euclid(86_400_000))
            .collect();
        assert!(
            days.len() >= 7,
            "spread over the week, got {} days",
            days.len()
        );
        assert!(planned.windows(2).all(|w| w[0].at <= w[1].at));
    }

    #[test]
    fn operations_posts_read_collected_snapshot_rows() {
        let s = store();
        s.conn()
            .execute_batch(
                "INSERT INTO snapshot(account_id, at, followers, posts) VALUES
                 ('a1', 100, 10, '[{\"title\":\"旧内容\",\"likes\":2,\"comments\":1,\"saves\":1}]'),
                 ('a1', 200, 12, '[{\"title\":\"新内容\",\"likes\":20,\"comments\":3,\"saves\":4}]');",
            )
            .unwrap();
        let rows = posts(&s).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].title, "新内容");
        assert_eq!(
            (rows[0].likes, rows[0].comments, rows[0].saves),
            (Some(20), Some(3), Some(4))
        );
        assert_eq!(rows[0].read_at, 200);
    }
}
