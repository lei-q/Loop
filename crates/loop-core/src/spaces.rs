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
    /// What it takes each time it runs (「搜什么」), for 对话's run_skill.
    pub params: Vec<crate::skill::Param>,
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
    // The user's own (示范的) skills show in every space: they are about whatever app was shown.
    let mine: Vec<_> = crate::teach::user_dir().map(walk).unwrap_or_default();
    let mine_set: std::collections::HashSet<_> = mine.iter().cloned().collect();
    files.extend(mine);
    let since = crate::runlog::now_ms() - 30 * 86_400_000;
    let mut out = vec![];
    for f in files {
        let Ok(text) = std::fs::read_to_string(&f) else { continue };
        let Ok(sk) = Skill::parse(&text) else {
            log::warn!("skip skill {}", f.display());
            continue;
        };
        if !mine_set.contains(&f) && !prefixes.iter().any(|p| sk.id.starts_with(p)) {
            continue;
        }
        let (schedule, trust) = defaults(&sk.id);
        let c = store.conn();
        let accounts: Vec<String> = {
            let mut st = c.prepare("SELECT a.handle FROM job j JOIN account a ON a.id = j.account_id WHERE j.skill_id=?1 AND j.enabled=1 AND a.removed_at IS NULL ORDER BY a.handle")?;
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
            params: sk.params.clone(),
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

/// Register a vmaos cloud phone. Its id is `vmaos:<code>`; the adb endpoint is filled in by
/// the tunnel (`127.0.0.1:<port>`).
pub fn add_cloud_phone(store: &Store, code: &str, region: &str, name: &str) -> Result<String> {
    anyhow::ensure!(region == "cn" || region == "gl", "区域只能是国内或海外");
    let code = code.trim();
    anyhow::ensure!(!code.is_empty() && code.len() <= 64, "需要云机编号");
    let id = format!("vmaos:{code}");
    let tz = if region == "cn" { "Asia/Shanghai" } else { "America/Los_Angeles" };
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
pub fn add_phone(store: &Store, serial: &str, region: &str, name: &str, model: Option<&str>) -> Result<()> {
    anyhow::ensure!(region == "cn" || region == "gl", "区域只能是国内或海外");
    let serial = serial.trim();
    anyhow::ensure!(!serial.is_empty(), "需要选一部手机");
    let name = if name.trim().is_empty() { model.unwrap_or(serial) } else { name.trim() };
    let tz = if region == "cn" { "Asia/Shanghai" } else { "America/Los_Angeles" };
    if crate::manage::revive_phone(store, serial, name, region)? {
        return Ok(());
    }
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
        st.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?.collect::<Result<_, _>>()?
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
        let since = post.as_ref().map(|p| p.1).unwrap_or(crate::runlog::now_ms() - 86_400_000);
        let snaps: Vec<(i64, String)> = {
            let mut st = c.prepare("SELECT at, posts FROM snapshot WHERE account_id=?1 AND at >= ?2 ORDER BY at")?;
            st.query_map(params![id, since], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<Result<_, _>>()?
        };
        let comments: Vec<LiveComment> = {
            let mut st = c.prepare(
                "SELECT id, context, text, coalesce(final_text, text), status, created_at FROM draft
                 WHERE account_id=?1 AND kind='reply' AND created_at >= ?2 ORDER BY created_at DESC LIMIT 40",
            )?;
            st.query_map(params![id, since], |r| {
                let ctx: Value = serde_json::from_str(&r.get::<_, String>(1)?).unwrap_or(Value::Null);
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
            let posts: Vec<crate::stats::PostStat> = serde_json::from_str(&posts).unwrap_or_default();
            if let Some(t) = &title {
                if let Some(e) = posts.iter().find(|p| p.title.trim() == t.trim()).and_then(|p| p.engagement()) {
                    series.push((at, e));
                }
                median = crate::stats::median(posts.iter().filter(|p| p.title.trim() != t.trim()).filter_map(|p| p.engagement()).collect());
            }
        }
        out.push(LiveView { account_id: id, handle, phone_id, note, title, published_at: post.map(|p| p.1), series, median, comments });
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
        let mut st = c.prepare("SELECT id, handle FROM account WHERE removed_at IS NULL ORDER BY handle")?;
        st.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<Result<_, _>>()?
    };
    let mut out = vec![];
    for (id, handle) in accounts {
        let two: Vec<(i64, String)> = {
            let c = store.conn();
            let mut st = c.prepare("SELECT at, posts FROM snapshot WHERE account_id=?1 ORDER BY at DESC LIMIT 2")?;
            st.query_map(params![id], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<Result<_, _>>()?
        };
        let Some((at, cur)) = two.first() else { continue };
        let cur: Vec<crate::stats::PostStat> = serde_json::from_str(cur).unwrap_or_default();
        let prev: Vec<crate::stats::PostStat> = two.get(1).and_then(|p| serde_json::from_str(&p.1).ok()).unwrap_or_default();
        let vs = crate::stats::vs_usual(&cur);
        let published = crate::publish::list(store, Some(&id))?;
        for (i, p) in cur.iter().enumerate() {
            let pub_ = published.iter().find(|c| c.status == "published" && c.title.trim() == p.title.trim());
            let before = prev.iter().find(|q| q.title.trim() == p.title.trim()).and_then(|q| q.engagement());
            out.push(PostRow {
                account_id: id.clone(),
                handle: handle.clone(),
                title: p.title.clone(),
                likes: p.likes,
                comments: p.comments,
                saves: p.saves,
                save_ratio: match (p.saves, p.likes) {
                    (Some(s), Some(l)) if l > 0 => Some((s as f64 / l as f64 * 100.0).round() / 100.0),
                    _ => None,
                },
                vs_usual: vs.get(i).and_then(|v| v.ratio),
                delta: match (p.engagement(), before) {
                    (Some(a), Some(b)) => Some(a - b),
                    _ => None,
                },
                read_at: *at,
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
            "SELECT c.account_id, coalesce(c.published_at, c.planned_at), c.title, c.status, a.phone_id FROM content c JOIN account a ON a.id = c.account_id
             WHERE coalesce(c.published_at, c.planned_at) BETWEEN ?1 AND ?2 AND a.removed_at IS NULL",
        )?;
        st.query_map(params![from, to], |r| {
            Ok(CalItem { account_id: r.get(0)?, at: r.get(1)?, kind: "publish".into(), title: r.get(2)?, status: r.get(3)?, phone_id: r.get(4)? })
        })?
        .collect::<Result<_, _>>()?
    };
    let runs: Vec<CalItem> = {
        let mut st = c.prepare(
            "SELECT r.account_id, coalesce(r.started_at, r.planned_at), r.skill_id, r.status, r.phone_id FROM run r
             WHERE r.account_id IS NOT NULL AND r.skill_id NOT LIKE '%publish' AND r.status != 'cancelled'
               AND coalesce(r.started_at, r.planned_at) BETWEEN ?1 AND ?2",
        )?;
        st.query_map(params![from, to], |r| {
            let skill: String = r.get(2)?;
            Ok(CalItem {
                account_id: r.get(0)?,
                at: r.get(1)?,
                kind: skill.rsplit('.').next().unwrap_or("").to_string(),
                title: crate::view::skill_title(&skill).to_string(),
                status: r.get(3)?,
                phone_id: r.get(4)?,
            })
        })?
        .collect::<Result<_, _>>()?
    };
    out.extend(runs);
    // Upcoming scheduled jobs (next run of each job inside the window, not yet queued).
    let jobs: Vec<CalItem> = {
        let mut st = c.prepare(
            "SELECT j.account_id, j.next_at, j.skill_id, a.phone_id FROM job j JOIN account a ON a.id = j.account_id
             WHERE j.enabled=1 AND a.removed_at IS NULL AND j.next_at BETWEEN ?1 AND ?2 AND j.skill_id NOT LIKE '%publish'",
        )?;
        st.query_map(params![from.max(crate::runlog::now_ms()), to], |r| {
            let skill: String = r.get(2)?;
            Ok(CalItem {
                account_id: r.get(0)?,
                at: r.get(1)?,
                kind: skill.rsplit('.').next().unwrap_or("").to_string(),
                title: crate::view::skill_title(&skill).to_string(),
                status: "planned".into(),
                phone_id: r.get(3)?,
            })
        })?
        .collect::<Result<_, _>>()?
    };
    out.extend(jobs);
    out.sort_by_key(|i| i.at);
    Ok(out)
}
