//! Approved platform copies are durable. Create no phone task until due and rechecked.
use super::{Post, Receipt, Target, prepare};
use crate::{
    Store,
    runlog::{new_id, now_ms},
};
use anyhow::{Result, ensure};
use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
pub struct CopyRequest {
    pub post: Post,
    pub fingerprint: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Scheduled {
    pub id: String,
    pub account_id: String,
    pub planned_at: i64,
    pub title: String,
    pub error: Option<String>,
}

pub struct Due {
    pub id: String,
    pub request: CopyRequest,
    pub planned_at: i64,
    origin: Option<String>,
}

pub(super) fn pending(c: &Connection, account: &str, post: &Post) -> Result<bool> {
    Ok(c.query_row("SELECT EXISTS(SELECT 1 FROM broadcast_queue WHERE account_id=?1 AND post=?2 AND error IS NULL)",
        params![account, serde_json::to_string(post)?], |r| r.get(0))?)
}

pub fn schedule(
    store: &Store,
    copies: &[CopyRequest],
    at: i64,
    origin: Option<&str>,
) -> Result<()> {
    ensure!(!copies.is_empty(), "请选择平台");
    let mut c = store.conn();
    let tx = c.transaction()?;
    ensure!(
        crate::spaces::has(&tx, "broadcast", "publish")?,
        "发帖空间不可用"
    );
    ensure!(at > now_ms(), "发布时间已过，请重新选择");
    if let Some(key) = origin {
        let scheduled: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM broadcast_queue WHERE origin=?1 AND error IS NULL)",
            [key],
            |r| r.get(0),
        )?;
        ensure!(!scheduled, "这篇内容已有排期，请先核对发布记录");
    }
    let mut seen = std::collections::HashSet::new();
    for copy in copies {
        let post = &copy.post;
        super::validate(post)?;
        ensure!(
            post.account_ids.len() == 1 && seen.insert(&post.account_ids[0]),
            "请逐账号核对，不能重复选择"
        );
        let id = &post.account_ids[0];
        ensure!(!pending(&tx, id, post)?, "同一版本已有排期");
        crate::cycle::checked_source(&tx, origin, id)?;
        let targets = super::targets(&tx, post)?;
        ensure!(targets[0].blocked.is_empty(), "账号不可用");
        tx.execute("INSERT INTO broadcast_queue(id,account_id,post,fingerprint,origin,planned_at) VALUES(?1,?2,?3,?4,?5,?6)",
            params![new_id("pub"),id,serde_json::to_string(post)?,copy.fingerprint,origin,at])?;
    }
    tx.commit()?;
    Ok(())
}

pub fn list(store: &Store) -> Result<Vec<Scheduled>> {
    let c = store.conn();
    let mut stmt=c.prepare("SELECT id,account_id,planned_at,coalesce(nullif(json_extract(post,'$.title'),''),substr(json_extract(post,'$.body'),1,40)),error FROM broadcast_queue ORDER BY planned_at,rowid")?;
    Ok(stmt
        .query_map([], |r| {
            Ok(Scheduled {
                id: r.get(0)?,
                account_id: r.get(1)?,
                planned_at: r.get(2)?,
                title: r.get(3)?,
                error: r.get(4)?,
            })
        })?
        .collect::<rusqlite::Result<_>>()?)
}

pub fn cancel(store: &Store, id: &str) -> Result<()> {
    ensure!(
        store
            .conn()
            .execute("DELETE FROM broadcast_queue WHERE id=?1", [id])?
            == 1,
        "排期已变更，请检查任务记录"
    );
    Ok(())
}

pub fn next(store: &Store) -> Result<Option<Due>> {
    let c = store.conn();
    let mut stmt=c.prepare("SELECT id,post,fingerprint,origin,planned_at FROM broadcast_queue WHERE planned_at<=?1 AND error IS NULL ORDER BY planned_at,rowid LIMIT 1")?;
    let mut rows = stmt.query([now_ms()])?;
    let Some(r) = rows.next()? else {
        return Ok(None);
    };
    Ok(Some(Due {
        id: r.get(0)?,
        request: CopyRequest {
            post: serde_json::from_str(&r.get::<_, String>(1)?)?,
            fingerprint: r.get(2)?,
        },
        origin: r.get(3)?,
        planned_at: r.get(4)?,
    }))
}

pub fn fail(store: &Store, id: &str, reason: &str) -> Result<()> {
    store.conn().execute(
        "UPDATE broadcast_queue SET error=?2 WHERE id=?1",
        params![id, reason],
    )?;
    Ok(())
}

pub fn dispatch(store: &Store, due: &Due, targets: &[Target]) -> Result<Vec<Receipt>> {
    prepare(
        store,
        &due.request.post,
        targets,
        due.origin.as_deref(),
        Some(&due.id),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    fn copy(id: &str) -> CopyRequest {
        CopyRequest {
            post: Post {
                account_ids: vec![id.into()],
                title: "标题".into(),
                body: "正文".into(),
                files: vec![],
            },
            fingerprint: "version".into(),
        }
    }
    #[test]
    fn scheduled_post_survives_restart_and_cancel_is_durable() {
        let path = std::env::temp_dir().join(new_id("broadcast-test"));
        let store = Store::open(&path).unwrap();
        let account = store.add_phone_account("P", "cn", "@测试").unwrap();
        let at = now_ms() + 60000;
        schedule(&store, &[copy(&account)], at, None).unwrap();
        drop(store);
        let reopened = Store::open(&path).unwrap();
        let scheduled = list(&reopened).unwrap();
        assert_eq!(scheduled.len(), 1);
        assert_eq!(scheduled[0].planned_at, at);
        assert_eq!(scheduled[0].account_id, account);
        cancel(&reopened, &scheduled[0].id).unwrap();
        drop(reopened);
        assert!(list(&Store::open(&path).unwrap()).unwrap().is_empty());
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn failed_schedule_does_not_retry_and_allows_resubmission() {
        let s = Store::memory().unwrap();
        let a = s.add_phone_account("P", "cn", "@测试").unwrap();
        let at = now_ms() + 60000;
        assert!(schedule(&s, &[copy(&a)], at, Some("unknown:1")).is_err());
        schedule(&s, &[copy(&a)], at, None).unwrap();
        s.conn()
            .execute("UPDATE broadcast_queue SET planned_at=0", [])
            .unwrap();
        let due = next(&s).unwrap().unwrap();
        fail(&s, &due.id, "检查失败").unwrap();
        assert!(next(&s).unwrap().is_none());
        assert_eq!(list(&s).unwrap()[0].error.as_deref(), Some("检查失败"));
        schedule(&s, &[copy(&a)], at, None).unwrap();
    }

    #[test]
    fn schedule_is_atomic_and_dispatch_claims_once() {
        let s = Store::memory().unwrap();
        let a = s.add_phone_account("P", "cn", "@测试").unwrap();
        let at = now_ms() + 60000;
        assert!(schedule(&s, &[copy(&a)], 0, None).is_err());
        assert!(schedule(&s, &[copy(&a), copy(&a)], at, None).is_err());
        assert!(list(&s).unwrap().is_empty());
        schedule(&s, &[copy(&a)], at, None).unwrap();
        assert!(schedule(&s, &[copy(&a)], at, None).is_err());
        assert!(next(&s).unwrap().is_none());
        let targets = super::super::inspect(&s, &copy(&a).post).unwrap();
        assert!(super::super::prepare_checked(&s, &copy(&a).post, &targets).is_err());
        s.conn()
            .execute("UPDATE broadcast_queue SET planned_at=0", [])
            .unwrap();
        let item = next(&s).unwrap().unwrap();
        cancel(&s, &item.id).unwrap();
        assert!(dispatch(&s, &item, &targets).is_err());
        schedule(&s, &[copy(&a)], at, None).unwrap();
        s.conn()
            .execute("UPDATE broadcast_queue SET planned_at=0", [])
            .unwrap();
        let item = next(&s).unwrap().unwrap();
        assert!(dispatch(&s, &item, &[]).is_err());
        assert_eq!(list(&s).unwrap().len(), 1);
        assert_eq!(dispatch(&s, &item, &targets).unwrap().len(), 1);
        assert!(dispatch(&s, &item, &targets).is_err());
        assert!(list(&s).unwrap().is_empty());
    }
}
