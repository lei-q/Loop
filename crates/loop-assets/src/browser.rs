//! Browser identities, account associations and samples.
use anyhow::{Result, ensure};
use loop_storage::{Store, new_id, now_ms};
use rusqlite::{Connection, OptionalExtension, params};
use serde::Serialize;
use std::collections::BTreeMap;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Binding {
    pub profile: u32,
    pub standalone: bool,
    pub health: String,
    pub detail: String,
    pub interval_min: i64,
    pub next_check: i64,
    pub alert: Option<String>,
    pub last_sample: Option<i64>,
    pub sample_note: String,
    pub id: String,
    pub platform: String,
    pub account_id: String,
    pub handle: String,
    pub identity: String,
    pub checked_at: i64,
    pub valid: bool,
    pub samples: Vec<Sample>,
}
#[derive(Serialize)]
pub struct Sample {
    pub automatic: bool,
    pub at: i64,
    pub scope: String,
    pub metrics: BTreeMap<String, String>,
}

pub fn proxy(s: &Store, owner: &str) -> Result<String> {
    Ok(s.conn()
        .query_row(
            "SELECT proxy FROM browser_network WHERE owner=?1",
            [owner],
            |r| r.get(0),
        )
        .optional()?
        .unwrap_or_default())
}
pub fn set_proxy(s: &Store, owner: &str, value: &str) -> Result<()> {
    s.conn().execute(
        "INSERT OR REPLACE INTO browser_network VALUES(?1,?2)",
        params![owner, value],
    )?;
    Ok(())
}

pub fn bindings(s: &Store, owner: &str) -> Result<Vec<Binding>> {
    let c = s.conn();
    let mut stmt = c.prepare(
        "SELECT b.id,b.platform,coalesce(b.account_id,b.id),b.handle,b.identity,b.checked_at,
 (b.account_id IS NULL OR (a.id IS NOT NULL AND a.removed_at IS NULL AND b.handle=a.handle AND b.platform=a.platform)),b.health,b.detail,b.interval_min,b.next_check,b.alert,b.last_sample,b.sample_note,b.account_id IS NULL,b.profile
 FROM browser_binding b LEFT JOIN account a ON a.id=b.account_id WHERE b.owner=?1",
    )?;
    let mut list = stmt
        .query_map([owner], |r| {
            Ok(Binding {
                id: r.get(0)?,
                platform: r.get(1)?,
                account_id: r.get(2)?,
                handle: r.get(3)?,
                identity: r.get(4)?,
                checked_at: r.get(5)?,
                valid: r.get(6)?,
                health: r.get(7)?,
                detail: r.get(8)?,
                interval_min: r.get(9)?,
                next_check: r.get(10)?,
                alert: r.get(11)?,
                last_sample: r.get(12)?,
                sample_note: r.get(13)?,
                standalone: r.get(14)?,
                profile: r.get(15)?,
                samples: vec![],
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut q=c.prepare("SELECT captured_at,scope,metrics,automatic FROM browser_sample WHERE binding=?1 ORDER BY captured_at DESC LIMIT 20")?;
    for b in &mut list {
        for row in q.query_map([&b.id], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get::<_, String>(2)?, r.get(3)?))
        })? {
            let (at, scope, metrics, automatic) = row?;
            b.samples.push(Sample {
                automatic,
                at,
                scope,
                metrics: serde_json::from_str(&metrics)?,
            });
        }
    }
    Ok(list)
}

pub fn bind(
    s: &Store,
    owner: &str,
    platform: &str,
    account: &str,
    identity: &str,
) -> Result<String> {
    bind_in_profile(s, owner, platform, account, identity, 0)
}

pub fn bind_in_profile(
    s: &Store,
    owner: &str,
    platform: &str,
    account: &str,
    identity: &str,
    profile: u32,
) -> Result<String> {
    ensure!(
        !identity.trim().is_empty() && identity.len() <= 180,
        "请核对平台账号标识"
    );
    let id = new_id("web");
    let n=s.conn().execute("INSERT OR IGNORE INTO browser_binding(id,owner,platform,account_id,handle,identity,checked_at,profile)
 SELECT ?1,?2,platform,id,handle,?5,?6,?7 FROM account WHERE id=?3 AND platform=?4 AND removed_at IS NULL AND status NOT IN ('paused','bad')",
 params![id,owner,account,platform,identity.trim(),now_ms(),profile])?;
    ensure!(n == 1, "该账号不可用、已关联或登录环境已占用，请核对");
    Ok(id)
}

pub fn add_browser_account(
    s: &Store,
    owner: &str,
    platform: &str,
    identity: &str,
    handle: &str,
) -> Result<String> {
    add_browser_account_in_profile(s, owner, platform, identity, handle, 0)
}

pub fn add_browser_account_in_profile(
    s: &Store,
    owner: &str,
    platform: &str,
    identity: &str,
    handle: &str,
    profile: u32,
) -> Result<String> {
    let handle = handle.trim();
    ensure!(
        !identity.trim().is_empty()
            && identity.len() <= 180
            && !handle.is_empty()
            && handle.chars().count() <= 60
            && !handle.chars().any(char::is_control),
        "请核对账号名称和官网身份"
    );
    let id = new_id("web");
    let n=s.conn().execute("INSERT OR IGNORE INTO browser_binding(id,owner,platform,handle,identity,checked_at,profile) VALUES (?1,?2,?3,?4,?5,?6,?7)",
       params![id,owner,platform,handle,identity.trim(),now_ms(),profile])?;
    ensure!(n == 1, "该账号已添加或登录环境已占用，请核对");
    Ok(id)
}

pub fn unbind(s: &Store, owner: &str, id: &str) -> Result<()> {
    let n=s.conn().execute("DELETE FROM browser_binding WHERE owner=?1 AND id=?2 AND NOT EXISTS
 (SELECT 1 FROM browser_post p JOIN errand e ON e.id=p.task WHERE p.binding=?2 AND e.status='need_you')",params![owner,id])?;
    ensure!(n == 1, "绑定已变化或有未核实的浏览器任务，请先处理发布记录");
    Ok(())
}

pub fn matches(c: &Connection, id: &str, account: &str) -> Result<bool> {
    Ok(c.query_row("SELECT EXISTS(SELECT 1 FROM browser_binding b LEFT JOIN account a ON b.account_id=a.id
 WHERE b.id=?1 AND ((b.account_id IS NULL AND b.id=?2) OR (a.id=?2 AND b.platform=a.platform AND b.handle=a.handle AND a.removed_at IS NULL AND a.status NOT IN ('paused','bad'))))",params![id,account],|r|r.get(0))?)
}

pub fn matches_account(s: &Store, b: &Binding) -> Result<bool> {
    matches(&s.conn(), &b.id, &b.account_id)
}

pub fn sample(
    s: &Store,
    id: &str,
    account: &str,
    scope: &str,
    metrics: &BTreeMap<String, String>,
) -> Result<()> {
    ensure!(
        !metrics.is_empty() && !scope.trim().is_empty() && scope.len() <= 360,
        "请注明数据范围并核对指标"
    );
    let c = s.conn();
    ensure!(matches(&c, id, account)?, "账号已变化");
    c.execute(
        "INSERT INTO browser_sample(id,binding,captured_at,scope,metrics) VALUES(?1,?2,?3,?4,?5)",
        params![
            new_id("obs"),
            id,
            now_ms(),
            scope,
            serde_json::to_string(metrics)?
        ],
    )?;
    Ok(())
}
