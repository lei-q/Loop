//! Desktop-only browser records. A binding generation pins approvals across re-login.
use crate::{
    Store,
    runlog::{new_id, now_ms},
    social::Post,
};
use anyhow::{Result, ensure};
use rusqlite::{Connection, OptionalExtension, params};
use serde::Serialize;
use std::collections::BTreeMap;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Binding {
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

#[derive(Serialize)]
pub struct Job {
    pub task: String,
    pub post: Post,
    pub attempted: bool,
    pub handle: String,
    pub platform: String,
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
 (b.account_id IS NULL OR (a.id IS NOT NULL AND a.removed_at IS NULL AND b.handle=a.handle AND b.platform=a.platform)),b.health,b.detail,b.interval_min,b.next_check,b.alert,b.last_sample,b.sample_note,b.account_id IS NULL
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
    ensure!(
        !identity.trim().is_empty() && identity.len() <= 180,
        "请核对平台账号标识"
    );
    let id = new_id("web");
    let n=s.conn().execute("INSERT OR IGNORE INTO browser_binding(id,owner,platform,account_id,handle,identity,checked_at)
 SELECT ?1,?2,platform,id,handle,?5,?6 FROM account WHERE id=?3 AND platform=?4 AND removed_at IS NULL AND status NOT IN ('paused','bad')",
 params![id,owner,account,platform,identity.trim(),now_ms()])?;
    ensure!(n == 1, "账号不可用或该平台已绑定，请刷新并核对");
    Ok(id)
}

pub fn add_browser_account(
    s: &Store,
    owner: &str,
    platform: &str,
    identity: &str,
    handle: &str,
) -> Result<String> {
    crate::social::platform(platform)?;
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
    let n=s.conn().execute("INSERT OR IGNORE INTO browser_binding(id,owner,platform,handle,identity,checked_at) VALUES (?1,?2,?3,?4,?5,?6)",
       params![id,owner,platform,handle,identity,now_ms()])?;
    ensure!(n == 1, "该平台已关联浏览器账号，请先核对原账号");
    Ok(id)
}

pub fn unbind(s: &Store, owner: &str, id: &str) -> Result<()> {
    let n=s.conn().execute("DELETE FROM browser_binding WHERE owner=?1 AND id=?2 AND NOT EXISTS
 (SELECT 1 FROM browser_post p JOIN errand e ON e.id=p.task WHERE p.binding=?2 AND e.status='need_you')",params![owner,id])?;
    ensure!(n == 1, "绑定已变化或有未核实的浏览器任务，请先处理发布记录");
    Ok(())
}

pub(crate) fn matches(c: &Connection, id: &str, account: &str) -> Result<bool> {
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

// An approval can be hours old when a user returns to upload. Pin the reviewed files.
fn media_snapshot(post: &Post) -> Result<serde_json::Value> {
    let mut snapshots = vec![];
    for path in &post.files {
        let meta = std::fs::metadata(path)?;
        ensure!(meta.is_file(), "找不到发布素材");
        snapshots.push((path.canonicalize()?, meta.len(), meta.modified()?));
    }
    Ok(serde_json::to_value(snapshots)?)
}

/// Use the same 50-receipt history as distribution, independent of route and login generation.
pub(crate) fn already_submitted(c: &Connection, account: &str, post: &Post) -> Result<bool> {
    let mut recent=c.prepare("SELECT p.post FROM browser_post p JOIN errand e ON e.id=p.task
      WHERE e.status='done' AND json_extract(p.post,'$.accountIds[0]')=?1 ORDER BY e.ended_at DESC LIMIT 50")?;
    for raw in recent.query_map([account], |r| r.get::<_, String>(0))? {
        let raw = raw?;
        let prior: Post = serde_json::from_str(&raw)?;
        if prior.title.trim() == post.title.trim()
            && prior.body.trim() == post.body.trim()
            && prior.files == post.files
            && media_snapshot(post).is_ok_and(|v| {
                serde_json::from_str::<serde_json::Value>(&raw)
                    .is_ok_and(|data| data["mediaSnapshot"] == v)
            })
        {
            return Ok(true);
        }
    }
    Ok(false)
}
pub(crate) fn enqueue(c: &Connection, id: &str, task: &str, post: &Post) -> Result<()> {
    let mut saved = serde_json::to_value(post)?;
    saved["mediaSnapshot"] = media_snapshot(post)?;
    let inserted=c.execute(
        "INSERT INTO browser_post(task,owner,binding,post,platform,handle) SELECT ?1,owner,id,?3,platform,handle FROM browser_binding WHERE id=?2",
        params![task,id,saved.to_string()])?;
    ensure!(inserted == 1, "浏览器绑定已失效");
    Ok(())
}
pub fn jobs(s: &Store, owner: &str) -> Result<Vec<Job>> {
    let c = s.conn();
    let mut stmt=c.prepare("SELECT p.task,p.post,p.attempted,b.handle,b.platform FROM browser_post p JOIN errand e ON p.task=e.id JOIN browser_binding b ON b.id=p.binding WHERE p.owner=?1 AND e.status='need_you' ORDER BY e.created_at DESC")?;
    let mut jobs = vec![];
    for row in stmt.query_map([owner], |r| {
        Ok((
            r.get(0)?,
            r.get::<_, String>(1)?,
            r.get(2)?,
            r.get(3)?,
            r.get(4)?,
        ))
    })? {
        let (task, post, attempted, handle, platform) = row?;
        jobs.push(Job {
            task,
            post: serde_json::from_str(&post)?,
            attempted,
            handle,
            platform,
        });
    }
    Ok(jobs)
}
pub fn claim(s: &Store, owner: &str, task: &str) -> Result<()> {
    let c = s.conn();
    let saved: String = c.query_row(
        "SELECT post FROM browser_post WHERE task=?1 AND owner=?2",
        params![task, owner],
        |r| r.get(0),
    )?;
    let post: Post = serde_json::from_str(&saved)?;
    let snapshot = serde_json::from_str::<serde_json::Value>(&saved)?;
    ensure!(
        media_snapshot(&post).is_ok_and(|v| v == snapshot["mediaSnapshot"]),
        "素材已变化或不可读，请重新确认发布内容"
    );
    ensure!(c.execute("UPDATE browser_post SET attempted=1 WHERE owner=?1 AND task=?2 AND attempted=0
 AND EXISTS(SELECT 1 FROM errand e JOIN browser_binding b ON b.id=browser_post.binding LEFT JOIN account a ON a.id=b.account_id
 WHERE e.id=?2 AND e.status='need_you' AND b.owner=?1 AND (b.account_id IS NULL OR (a.removed_at IS NULL AND a.status NOT IN ('paused','bad') AND a.handle=b.handle AND a.platform=b.platform)))",params![owner,task])?==1,"已尝试填写或绑定已变更，请人工核实，不重复上传");
    Ok(())
}

pub fn resolve(s: &Store, owner: &str, task: &str, published: bool) -> Result<()> {
    let n=s.conn().execute("UPDATE errand SET status=CASE WHEN ?3 THEN 'done' ELSE 'stopped' END,
 result=CASE WHEN ?3 THEN '用户确认已在浏览器提交，待核实公开状态' END,
 error=CASE WHEN NOT ?3 THEN '用户确认未发布并取消' END,ended_at=?4
 WHERE id=?2 AND mode='browser' AND status='need_you' AND EXISTS(SELECT 1 FROM browser_post WHERE task=?2 AND owner=?1)",params![owner,task,published,now_ms()])?;
    ensure!(n == 1, "浏览器任务已变更");
    Ok(())
}

mod monitor;
pub use monitor::*;
#[cfg(test)]
mod tests;
