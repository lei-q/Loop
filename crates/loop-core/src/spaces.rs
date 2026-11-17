//! 空间 (business scenes) and the skills they offer, plus the setup actions the UI needs:
//! add a phone, add an account on a phone, and「交代一件事」(turn a request into a job).
//!
//! A space is only a view (UI_SPEC): installing or removing one never touches accounts, jobs or
//! memories. The installed list lives in `setting('spaces')`.

use crate::Store;
use crate::orchestrator::{default_priority, ensure_job};
use crate::policy::Trust;
use crate::skill::Skill;
use anyhow::{Result, bail};
use rusqlite::{OptionalExtension, params};
use serde::Serialize;
use serde_json::Value;
use std::path::Path;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpaceDef {
    pub id: &'static str,
    pub name: &'static str,
    /// Short label for the rail (two characters).
    pub short: &'static str,
    pub color: &'static str,
    pub desc: &'static str,
    pub features: &'static [&'static str],
    pub apps: &'static [&'static str],
    /// Skill id prefixes this space offers.
    pub skill_prefixes: &'static [&'static str],
    /// Can be installed in this version.
    pub available: bool,
}

pub const CATALOG: &[SpaceDef] = &[
    SpaceDef {
        id: "ops",
        name: "社媒运营",
        short: "运营",
        color: "#FF5A1F",
        desc: "小红书（TikTok、抖音、Instagram 之后接入）",
        features: &["账号一览与数据", "可用技能：发布、回评论、养号、读数据、晨检", "评论确认流与「爆了」"],
        apps: &["小红书"],
        skill_prefixes: &["xhs."],
        available: true,
    },
    SpaceDef { id: "trade", name: "外贸客服", short: "外贸", color: "#8FB3FF", desc: "WhatsApp · LinkedIn · Telegram", features: &["询价看板与报价单", "客户跟进节奏"], apps: &["WhatsApp"], skill_prefixes: &["wa."], available: false },
    SpaceDef { id: "shop", name: "电商店铺", short: "电商", color: "#F2C14E", desc: "淘宝 · 京东 · 抖店", features: &["客服与售后", "评价回复"], apps: &["淘宝"], skill_prefixes: &["shop."], available: false },
    SpaceDef { id: "resell", name: "二手转卖", short: "二手", color: "#7FE0B5", desc: "闲鱼 · 转转", features: &["擦亮与议价", "发货提醒"], apps: &["闲鱼"], skill_prefixes: &["xy."], available: false },
];

pub fn installed(store: &Store) -> Result<Vec<String>> {
    let v: Option<String> = store.conn().query_row("SELECT value FROM setting WHERE key='spaces'", [], |r| r.get(0)).optional()?;
    // Default: 社媒运营 is installed (the MVP's only space).
    Ok(v.and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_else(|| vec!["ops".to_string()]))
}

pub fn set_installed(store: &Store, id: &str, on: bool) -> Result<Vec<String>> {
    let Some(def) = CATALOG.iter().find(|s| s.id == id) else { bail!("没有这个空间") };
    if on && !def.available {
        bail!("「{}」还在做，这一版先用「社媒运营」", def.name);
    }
    let mut list = installed(store)?;
    list.retain(|x| x != id);
    if on {
        list.push(id.to_string());
    }
    store.conn().execute(
        "INSERT INTO setting(key, value) VALUES ('spaces', ?1) ON CONFLICT(key) DO UPDATE SET value=?1",
        params![serde_json::to_string(&list)?],
    )?;
    Ok(list)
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
}

/// Default schedule / trust for a skill when it is handed to an account.
pub fn defaults(skill_id: &str) -> (&'static str, Trust) {
    match skill_id.rsplit('.').next().unwrap_or("") {
        "morning_check" => ("at 07:20 jitter 10m", Trust::Auto),
        "read_stats" => ("at 07:30,19:30 jitter 10m", Trust::Auto),
        "reply_comments" => ("every 2h jitter 15m", Trust::Confirm),
        "warmup" => ("at 14:00 jitter 40m", Trust::Confirm),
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
    let prefixes = CATALOG.iter().find(|s| s.id == space).map(|s| s.skill_prefixes).unwrap_or(&[]);
    let mut files: Vec<_> = walk(dir);
    files.sort();
    let since = crate::runlog::now_ms() - 30 * 86_400_000;
    let mut out = vec![];
    for f in files {
        let Ok(text) = std::fs::read_to_string(&f) else { continue };
        let Ok(sk) = Skill::parse(&text) else {
            log::warn!("skip skill {}", f.display());
            continue;
        };
        if !prefixes.iter().any(|p| sk.id.starts_with(p)) {
            continue;
        }
        let (schedule, trust) = defaults(&sk.id);
        let c = store.conn();
        let accounts: Vec<String> = {
            let mut st = c.prepare("SELECT a.handle FROM job j JOIN account a ON a.id = j.account_id WHERE j.skill_id=?1 AND j.enabled=1 ORDER BY a.handle")?;
            st.query_map(params![sk.id], |r| r.get(0))?.collect::<Result<_, _>>()?
        };
        let (runs, ok): (i64, i64) = c.query_row(
            "SELECT count(*), coalesce(sum(status='done'),0) FROM run WHERE skill_id=?1 AND status IN ('done','failed') AND ended_at >= ?2",
            params![sk.id, since],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        out.push(SkillCard {
            title: if sk.title.is_empty() { crate::view::skill_title(&sk.id).to_string() } else { sk.title.clone() },
            app: sk.app.clone(),
            version: sk.version,
            about: about(&text),
            schedule: schedule.into(),
            trust,
            commits: sk.commits.keys().cloned().collect(),
            accounts,
            runs30d: runs,
            ok30d: ok,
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
                v.extend(walk(&p));
            } else if p.extension().is_some_and(|x| x == "yaml" || x == "yml") {
                v.push(p);
            }
        }
    }
    v
}

/// 交代一件事: hand a skill to an account. Creates (or updates) the account's job for it.
/// `schedule` empty = the skill's default; `params` e.g. warm-up topics.
pub fn assign(store: &Store, account_id: &str, skill_id: &str, schedule: &str, trust: Option<Trust>, params_json: Value) -> Result<String> {
    let (def_sched, def_trust) = defaults(skill_id);
    let schedule = if schedule.trim().is_empty() { def_sched } else { schedule.trim() };
    let id = ensure_job(store, account_id, skill_id, schedule, default_priority(skill_id), trust.unwrap_or(def_trust))?;
    if !params_json.is_null() {
        store.conn().execute("UPDATE job SET params=?2 WHERE id=?1", params![id, params_json.to_string()])?;
    }
    Ok(id)
}

/// Register a phone (adb serial / address) without an account yet.
pub fn add_phone(store: &Store, serial: &str, region: &str, name: &str, model: Option<&str>) -> Result<()> {
    anyhow::ensure!(region == "cn" || region == "gl", "区域只能是国内或海外");
    let serial = serial.trim();
    anyhow::ensure!(!serial.is_empty(), "需要选一部手机");
    let name = if name.trim().is_empty() { model.unwrap_or(serial) } else { name.trim() };
    let tz = if region == "cn" { "Asia/Shanghai" } else { "America/Los_Angeles" };
    let n = store.conn().execute(
        "INSERT OR IGNORE INTO phone(id, name, region, endpoint, timezone, model) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![serial, name, region, format!("adb:{serial}"), tz, model],
    )?;
    anyhow::ensure!(n == 1, "这部手机已经添加过了");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mem() -> Store {
        let dir = std::env::temp_dir().join(format!("loop-spaces-{}-{}", std::process::id(), rand::random::<u32>()));
        std::fs::create_dir_all(&dir).unwrap();
        Store::open(&dir.join("t.db")).unwrap()
    }

    #[test]
    fn spaces_default_and_toggle() {
        let s = mem();
        assert_eq!(installed(&s).unwrap(), vec!["ops"]);
        assert!(set_installed(&s, "trade", true).is_err(), "not available yet");
        assert_eq!(set_installed(&s, "ops", false).unwrap(), Vec::<String>::new());
        assert_eq!(set_installed(&s, "ops", true).unwrap(), vec!["ops"]);
    }

    #[test]
    fn bundled_skills_listed_and_assignable() {
        let s = mem();
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../skills");
        let cards = skills(&s, &dir, "ops").unwrap();
        let ids: Vec<_> = cards.iter().map(|c| c.id.as_str()).collect();
        for want in ["xhs.morning_check", "xhs.read_stats", "xhs.reply_comments", "xhs.publish", "xhs.warmup"] {
            assert!(ids.contains(&want), "{want} missing from {ids:?}");
        }
        assert!(cards.iter().all(|c| !c.about.is_empty()));

        add_phone(&s, "dev:1", "cn", "运营机", None).unwrap();
        assert!(add_phone(&s, "dev:1", "cn", "", None).is_err(), "added twice");
        let acc = s.add_phone_account("dev:1", "cn", "@树语").unwrap();
        let job = assign(&s, &acc, "xhs.warmup", "", None, serde_json::json!({"topics": ["城市散步"]})).unwrap();
        let again = assign(&s, &acc, "xhs.warmup", "every 3h", Some(Trust::Auto), Value::Null).unwrap();
        assert_eq!(job, again, "same job updated, not duplicated");
        let jobs = crate::view::jobs(&s, &acc).unwrap();
        assert_eq!(jobs.len(), 1);
        assert_eq!(jobs[0].schedule, "every 3h");
        assert_eq!(jobs[0].trust, "auto");
        assert_eq!(jobs[0].params["topics"][0], "城市散步");
    }
}
