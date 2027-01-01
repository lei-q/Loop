//! Approved platform copies are durable. Create no phone task until due and rechecked.
use super::{Post, Receipt, Target, prepare};
use crate::{
    Store,
    runlog::{new_id, now_ms},
};
use anyhow::{Result, ensure};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CopyRequest {
    pub planned_at: i64,
    pub publish_zone: String,
    pub post: Post,
    pub fingerprint: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Scheduled {
    pub distribution: Option<super::Distribution>,
    pub browser: bool,
    pub publish_zone: Option<String>,
    pub id: String,
    pub account_id: String,
    pub planned_at: i64,
    pub title: String,
    pub error: Option<String>,
}

pub struct Due {
    pub id: String,
    pub post: Post,
    pub fingerprint: String,
    pub planned_at: i64,
    origin: Option<String>,
}

pub(super) fn pending(c: &Connection, account: &str, post: &Post) -> Result<bool> {
    Ok(c.query_row("SELECT EXISTS(SELECT 1 FROM broadcast_queue WHERE account_id=?1 AND json_remove(post,'$.browserBinding','$.distribution')=json_remove(?2,'$.browserBinding','$.distribution') AND error IS NULL)",
        params![account, serde_json::to_string(post)?], |r| r.get(0))?)
}

pub fn schedule(store: &Store, copies: &[CopyRequest], origin: Option<&str>) -> Result<()> {
    ensure!(!copies.is_empty(), "请选择平台");
    let mut c = store.conn();
    let tx = c.transaction()?;
    ensure!(
        crate::spaces::has(&tx, "broadcast", "publish")?,
        "发帖空间不可用"
    );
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
        ensure!(copy.planned_at > now_ms(), "发布时间已过，请重新选择");
        let post = &copy.post;
        super::validate(post)?;
        ensure!(
            post.account_ids.len() == 1 && seen.insert(&post.account_ids[0]),
            "请逐账号核对，不能重复选择"
        );
        let id = &post.account_ids[0];
        let zone: String = tx.query_row(
            "SELECT coalesce(a.publish_zone,p.timezone) FROM account a JOIN phone p ON p.id=a.phone_id WHERE a.id=?1
             UNION ALL SELECT CASE WHEN platform IN ('weibo','xhs','douyin','channels','zhihu','bilibili','kuaishou') THEN 'Asia/Shanghai' ELSE 'UTC' END
             FROM browser_binding WHERE id=?1 AND id=?2 AND account_id IS NULL",
            params![id,post.browser_binding], |r| r.get(0),
        )?;
        ensure!(
            zone == copy.publish_zone && !zone.is_empty(),
            "账号时区已变化，请重新核对排期"
        );
        ensure!(!pending(&tx, id, post)?, "同一版本已有排期");
        crate::cycle::checked_source(&tx, origin, id, false)?;
        let targets = super::targets(&tx, post)?;
        ensure!(targets[0].blocked.is_empty(), "账号不可用");
        tx.execute("INSERT INTO broadcast_queue(id,account_id,post,fingerprint,origin,planned_at,publish_zone) VALUES(?1,?2,?3,?4,?5,?6,?7)",
            params![new_id("pub"),id,serde_json::to_string(post)?,copy.fingerprint,origin,copy.planned_at,zone])?;
    }
    tx.commit()?;
    Ok(())
}

pub fn list(store: &Store) -> Result<Vec<Scheduled>> {
    let c = store.conn();
    let mut stmt=c.prepare("SELECT id,account_id,planned_at,coalesce(nullif(json_extract(post,'$.title'),''),substr(json_extract(post,'$.body'),1,40)),error,publish_zone,json_extract(post,'$.browserBinding') IS NOT NULL,json_extract(post,'$.distribution') FROM broadcast_queue ORDER BY planned_at,rowid")?;
    Ok(stmt
        .query_map([], |r| {
            Ok(Scheduled {
                id: r.get(0)?,
                account_id: r.get(1)?,
                planned_at: r.get(2)?,
                title: r.get(3)?,
                error: r.get(4)?,
                publish_zone: r.get(5)?,
                browser: r.get(6)?,
                distribution: r
                    .get::<_, Option<String>>(7)?
                    .and_then(|raw| serde_json::from_str(&raw).ok()),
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
    loop {
        let mut stmt=c.prepare("SELECT id,post,fingerprint,origin,planned_at,publish_zone FROM broadcast_queue WHERE planned_at<=?1 AND error IS NULL ORDER BY planned_at,rowid LIMIT 1")?;
        let mut rows = stmt.query([now_ms()])?;
        let Some(r) = rows.next()? else {
            return Ok(None);
        };
        let id: String = r.get(0)?;
        let post: Post = serde_json::from_str(&r.get::<_, String>(1)?)?;
        let account = post.account_ids.first().cloned().unwrap_or_default();
        let stored_zone: String = r.get(5)?;
        let current_zone: Option<String> = c.query_row(
            "SELECT coalesce(a.publish_zone,p.timezone) FROM account a JOIN phone p ON p.id=a.phone_id WHERE a.id=? AND a.removed_at IS NULL
             UNION ALL SELECT CASE WHEN platform IN ('weibo','xhs','douyin','channels','zhihu','bilibili','kuaishou') THEN 'Asia/Shanghai' ELSE 'UTC' END
             FROM browser_binding WHERE id=? AND account_id IS NULL",
            rusqlite::params![account, account], |row| row.get(0),
        ).optional()?;
        if current_zone.as_deref() != Some(stored_zone.as_str())
            || current_zone.as_deref().is_none_or(str::is_empty)
        {
            let reason = if current_zone.is_none() {
                "账号已移除，请重新核对排期"
            } else {
                "账号发布时区已变化，请重新核对排期"
            };
            c.execute(
                "UPDATE broadcast_queue SET error=?2 WHERE id=?1",
                params![id, reason],
            )?;
            continue;
        }
        return Ok(Some(Due {
            id,
            post,
            fingerprint: r.get(2)?,
            origin: r.get(3)?,
            planned_at: r.get(4)?,
        }));
    }
}

pub fn fail(store: &Store, id: &str, reason: &str) -> Result<()> {
    store.conn().execute(
        "UPDATE broadcast_queue SET error=?2 WHERE id=?1",
        params![id, reason],
    )?;
    Ok(())
}

pub fn dispatch(store: &Store, due: &Due, targets: &[Target]) -> Result<Vec<Receipt>> {
    dispatch_with_executor(store, due, targets, true)
}

pub fn dispatch_with_executor(
    store: &Store,
    due: &Due,
    targets: &[Target],
    use_sma: bool,
) -> Result<Vec<Receipt>> {
    prepare(
        store,
        &due.post,
        targets,
        due.origin.as_deref(),
        Some(&due.id),
        use_sma,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    fn copy(id: &str, at: i64) -> CopyRequest {
        CopyRequest {
            planned_at: at,
            publish_zone: "Asia/Shanghai".into(),
            post: Post {
                distribution: None,
                browser_binding: None,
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
        store
            .set_publish_zone(&account, "JP", "Asia/Tokyo")
            .unwrap();
        let mut post = copy(&account, at);
        post.publish_zone = "Asia/Tokyo".into();
        post.post.distribution = Some(crate::social::Distribution {
            id: "batch".into(),
            title: "原稿".into(),
        });
        schedule(&store, &[post], None).unwrap();
        drop(store);
        let reopened = Store::open(&path).unwrap();
        let scheduled = list(&reopened).unwrap();
        assert_eq!(scheduled.len(), 1);
        assert_eq!(scheduled[0].planned_at, at);
        assert_eq!(scheduled[0].distribution.as_ref().unwrap().id, "batch");
        assert_eq!(scheduled[0].account_id, account);
        assert_eq!(scheduled[0].publish_zone.as_deref(), Some("Asia/Tokyo"));
        let accounts = crate::view::accounts(&reopened).unwrap();
        assert_eq!(accounts[0].country.as_deref(), Some("JP"));
        assert_eq!(accounts[0].publish_zone.as_deref(), Some("Asia/Tokyo"));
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
        assert!(schedule(&s, &[copy(&a, at)], Some("unknown:1")).is_err());
        schedule(&s, &[copy(&a, at)], None).unwrap();
        s.conn()
            .execute("UPDATE broadcast_queue SET planned_at=0", [])
            .unwrap();
        let due = next(&s).unwrap().unwrap();
        fail(&s, &due.id, "检查失败").unwrap();
        assert!(next(&s).unwrap().is_none());
        assert_eq!(list(&s).unwrap()[0].error.as_deref(), Some("检查失败"));
        schedule(&s, &[copy(&a, at)], None).unwrap();
    }

    #[test]
    fn due_schedule_is_rejected_when_account_zone_changes() {
        let s = Store::memory().unwrap();
        let account = s.add_phone_account("P", "cn", "@测试").unwrap();
        let at = now_ms() + 60_000;
        let post = copy(&account, at);
        schedule(&s, &[post], None).unwrap();
        s.conn()
            .execute("UPDATE broadcast_queue SET planned_at=0", [])
            .unwrap();
        s.set_publish_zone(&account, "JP", "Asia/Tokyo").unwrap();
        assert!(next(&s).unwrap().is_none());
        assert_eq!(
            list(&s).unwrap()[0].error.as_deref(),
            Some("账号发布时区已变化，请重新核对排期")
        );
    }

    #[test]
    fn due_schedule_is_rejected_when_account_is_removed() {
        let s = Store::memory().unwrap();
        let account = s.add_phone_account("P", "cn", "@测试").unwrap();
        schedule(&s, &[copy(&account, now_ms() + 60_000)], None).unwrap();
        s.conn()
            .execute("UPDATE broadcast_queue SET planned_at=0", [])
            .unwrap();
        s.conn()
            .execute("UPDATE account SET removed_at=1 WHERE id=?", [&account])
            .unwrap();
        assert!(next(&s).unwrap().is_none());
        assert_eq!(
            list(&s).unwrap()[0].error.as_deref(),
            Some("账号已移除，请重新核对排期")
        );
    }

    #[test]
    fn batch_uses_each_account_zone_and_rejects_stale_or_past_times_atomically() {
        let s = Store::memory().unwrap();
        let a = s.add_phone_account("A", "cn", "@上海").unwrap();
        let b = s.add_phone_account("B", "cn", "@纽约").unwrap();
        s.set_publish_zone(&b, "US", "America/New_York").unwrap();
        let accounts = crate::view::accounts(&s).unwrap();
        let ny = accounts.iter().find(|x| x.id == b).unwrap();
        assert_eq!(ny.country.as_deref(), Some("US"));
        assert_eq!(ny.publish_zone.as_deref(), Some("America/New_York"));
        let at = now_ms() + 60_000;
        let later = at + 12 * 3_600_000;
        assert!(schedule(&s, &[copy(&a, at), copy(&b, later)], None).is_err());
        let ny_copy = |t| CopyRequest {
            publish_zone: "America/New_York".into(),
            ..copy(&b, t)
        };
        assert!(schedule(&s, &[copy(&a, at), ny_copy(0)], None).is_err());
        assert!(list(&s).unwrap().is_empty());
        schedule(&s, &[ny_copy(later), copy(&a, at)], None).unwrap();
        s.set_publish_zone(&b, "", "").unwrap();
        let rows = list(&s).unwrap();
        assert_eq!(rows[0].planned_at, at);
        assert_eq!(rows[1].planned_at, later);
        assert_eq!(rows[1].publish_zone.as_deref(), Some("America/New_York"));
    }

    #[test]
    fn schedule_is_atomic_and_dispatch_claims_once() {
        let s = Store::memory().unwrap();
        let a = s.add_phone_account("P", "cn", "@测试").unwrap();
        let at = now_ms() + 60000;
        assert!(schedule(&s, &[copy(&a, 0)], None).is_err());
        assert!(schedule(&s, &[copy(&a, at), copy(&a, at)], None).is_err());
        assert!(list(&s).unwrap().is_empty());
        schedule(&s, &[copy(&a, at)], None).unwrap();
        assert!(schedule(&s, &[copy(&a, at)], None).is_err());
        assert!(next(&s).unwrap().is_none());
        let targets = super::super::inspect(&s, &copy(&a, at).post).unwrap();
        assert!(super::super::prepare_checked(&s, &copy(&a, at).post, &targets).is_err());
        s.conn()
            .execute("UPDATE broadcast_queue SET planned_at=0", [])
            .unwrap();
        let item = next(&s).unwrap().unwrap();
        cancel(&s, &item.id).unwrap();
        assert!(dispatch(&s, &item, &targets).is_err());
        schedule(&s, &[copy(&a, at)], None).unwrap();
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
