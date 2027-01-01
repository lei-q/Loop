//! Desktop-only browser records. A binding generation pins approvals across re-login.
use crate::{
    Store,
    runlog::{new_id, now_ms},
    social::Post,
};
use anyhow::{Result, ensure};
use rusqlite::{Connection, params};
use serde::Serialize;
use std::collections::BTreeMap;

pub use loop_assets::browser::{
    Binding, Sample, bind, bind_in_profile, bindings, matches, matches_account, proxy, sample,
    set_proxy, unbind,
};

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
    crate::social::platform(platform)?;
    loop_assets::browser::add_browser_account_in_profile(
        s, owner, platform, identity, handle, profile,
    )
}

/// A user-confirmed change to the public 小红书号 of the same standalone account.
/// Never carry a pending approval across the change, even if the name matches.
pub fn correct_xhs_identity(
    s: &Store,
    owner: &str,
    id: &str,
    previous: &str,
    identity: &str,
) -> Result<()> {
    ensure!(
        !identity.trim().is_empty() && identity.len() <= 180 && identity != previous,
        "请重新核对小红书号"
    );
    let n = s.conn().execute(
        "UPDATE OR IGNORE browser_binding SET identity=?4,
           handle=CASE WHEN handle=identity THEN ?4 ELSE handle END,
           health='online',detail='已核对登录身份',alert=NULL,checked_at=?5
         WHERE owner=?1 AND id=?2 AND platform='xhs' AND account_id IS NULL
           AND identity=?3 AND health='mismatch'
           AND NOT EXISTS(SELECT 1 FROM browser_post p JOIN errand e ON e.id=p.task WHERE p.binding=?2 AND e.status='need_you')
           AND NOT EXISTS(SELECT 1 FROM broadcast_queue WHERE json_extract(post,'$.browserBinding')=?2 AND error IS NULL)",
        params![owner,id,previous,identity,now_ms()],
    )?;
    ensure!(
        n == 1,
        "未更新小红书号。请检查账号是否已添加、绑定是否变化，或有未处理的发布任务和排期"
    );
    Ok(())
}

/// Associate an existing login without replacing its profile or sampling history.
pub fn associate(s: &Store, owner: &str, id: &str, account: &str, identity: &str) -> Result<()> {
    let n = s.conn().execute(
        "UPDATE OR IGNORE browser_binding SET account_id=?3,handle=(SELECT handle FROM account WHERE id=?3)
         WHERE owner=?1 AND id=?2 AND account_id IS NULL AND identity=?4
           AND EXISTS(SELECT 1 FROM account a WHERE a.id=?3 AND a.platform=browser_binding.platform
                      AND a.removed_at IS NULL AND a.status NOT IN ('paused','bad'))
           AND NOT EXISTS(SELECT 1 FROM browser_binding WHERE account_id=?3 AND owner=?1)
           AND NOT EXISTS(SELECT 1 FROM browser_post p JOIN errand e ON e.id=p.task WHERE p.binding=?2 AND e.status='need_you')
           AND NOT EXISTS(SELECT 1 FROM broadcast_queue WHERE json_extract(post,'$.browserBinding')=?2 AND error IS NULL)",
        params![owner,id,account,identity],
    )?;
    ensure!(
        n == 1,
        "请核对账号和关联状态，先处理浏览器中未核实的任务或排期"
    );
    Ok(())
}

/// Keep the browser identity, its samples and completed posts. Never move
/// work that was approved for a phone account to a different target.
pub fn separate(s: &Store, owner: &str, id: &str, handle: &str) -> Result<()> {
    let handle = handle.trim();
    ensure!(
        !handle.is_empty() && handle.chars().count() <= 60 && !handle.chars().any(char::is_control),
        "请核对浏览器账号名称"
    );
    let n = s.conn().execute(
        "UPDATE browser_binding SET account_id=NULL,handle=?3,alert=NULL,health='unknown',detail='已独立，请核对网页登录身份',checked_at=0
         WHERE owner=?1 AND id=?2 AND account_id IS NOT NULL
           AND NOT EXISTS(SELECT 1 FROM browser_post p JOIN errand e ON e.id=p.task WHERE p.binding=?2 AND e.status='need_you')
           AND NOT EXISTS(SELECT 1 FROM broadcast_queue WHERE json_extract(post,'$.browserBinding')=?2 AND error IS NULL)",
        params![owner,id,handle],
    )?;
    ensure!(
        n == 1,
        "关联已变化，或还有未核实的浏览器任务或排期，请先检查发布记录"
    );
    Ok(())
}

#[derive(Serialize)]
pub struct Job {
    pub task: String,
    pub post: Post,
    pub attempted: bool,
    pub handle: String,
    pub platform: String,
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
