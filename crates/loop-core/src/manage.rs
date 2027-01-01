//! Renaming and removing phones and accounts.
//!
//! Removing always stops everything first: the account's jobs are switched off, queued runs
//! cancelled, its 「需要你」 closed, unsent drafts dropped and scheduled posts taken back.
//! Then, with `purge`:
//! - false: the row is only marked `removed_at` and disappears from Loop. Run history (and its
//!   screenshots), numbers, memory, persona and content stay, so adding the same phone again,
//!   or the same account name on that phone, brings it all back (see `revive_*`).
//! - true: the row and everything that hangs off it are deleted, screenshot files included.
//!
//! A phone's data includes its accounts: removing a phone removes them the same way.

use crate::Store;
use crate::runlog::now_ms;
use anyhow::{Result, bail, ensure};
use rusqlite::{OptionalExtension, params};
use serde::Serialize;

const MAX_NAME: usize = 30;

fn clean_name(s: &str, what: &str) -> Result<String> {
    let s = s.trim();
    ensure!(!s.is_empty(), "{what}不能为空");
    ensure!(s.chars().count() <= MAX_NAME, "{what}最多 {MAX_NAME} 个字");
    Ok(s.to_string())
}

pub fn rename_phone(store: &Store, phone_id: &str, name: &str) -> Result<()> {
    let name = clean_name(name, "手机名称")?;
    let n = store.conn().execute(
        "UPDATE phone SET name=?2 WHERE id=?1 AND removed_at IS NULL",
        params![phone_id, name],
    )?;
    ensure!(n == 1, "找不到这部手机");
    Ok(())
}

pub fn rename_account(store: &Store, account_id: &str, handle: &str) -> Result<()> {
    let handle = clean_name(handle, "账号名")?;
    let c = store.conn();
    let phone: Option<String> = c
        .query_row(
            "SELECT phone_id FROM account WHERE id=?1 AND removed_at IS NULL",
            params![account_id],
            |r| r.get(0),
        )
        .optional()?;
    let Some(phone) = phone else {
        bail!("找不到这个账号")
    };
    let taken: bool = c.query_row(
        "SELECT EXISTS(SELECT 1 FROM account WHERE phone_id=?1 AND handle=?2 AND id != ?3 AND platform=(SELECT platform FROM account WHERE id=?3) AND removed_at IS NULL)",
        params![phone, handle, account_id],
        |r| r.get(0),
    )?;
    ensure!(!taken, "这部手机上已经有叫「{handle}」的账号了");
    c.execute(
        "UPDATE account SET handle=?2 WHERE id=?1",
        params![account_id, handle],
    )?;
    Ok(())
}

/// What removing would touch, for the confirmation dialog.
#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Footprint {
    /// Accounts on the phone (for a phone), or just this one.
    pub accounts: Vec<String>,
    pub runs: i64,
    pub snapshots: i64,
    pub memories: i64,
    pub contents: i64,
    /// A run is going on right now (removing with data waits for it).
    pub busy: bool,
}

pub fn phone_footprint(store: &Store, phone_id: &str) -> Result<Footprint> {
    let ids = phone_accounts(store, phone_id, true)?;
    let mut f = Footprint::default();
    for id in &ids {
        let a = account_footprint(store, id)?;
        f.accounts.extend(a.accounts);
        f.snapshots += a.snapshots;
        f.memories += a.memories;
        f.contents += a.contents;
    }
    let c = store.conn();
    f.runs = c.query_row(
        "SELECT count(*) FROM run WHERE phone_id=?1",
        params![phone_id],
        |r| r.get(0),
    )?;
    f.busy = c.query_row(
        "SELECT EXISTS(SELECT 1 FROM run WHERE phone_id=?1 AND status='running')",
        params![phone_id],
        |r| r.get(0),
    )?;
    Ok(f)
}

pub fn account_footprint(store: &Store, account_id: &str) -> Result<Footprint> {
    let c = store.conn();
    let handle: String = c.query_row(
        "SELECT handle FROM account WHERE id=?1",
        params![account_id],
        |r| r.get(0),
    )?;
    let count =
        |sql: &str| -> Result<i64> { Ok(c.query_row(sql, params![account_id], |r| r.get(0))?) };
    Ok(Footprint {
        accounts: vec![handle],
        runs: count("SELECT count(*) FROM run WHERE account_id=?1")?,
        snapshots: count("SELECT count(*) FROM snapshot WHERE account_id=?1")?,
        memories: count("SELECT count(*) FROM memory WHERE account_id=?1")?,
        contents: count("SELECT count(*) FROM content WHERE account_id=?1")?,
        busy: count("SELECT EXISTS(SELECT 1 FROM run WHERE account_id=?1 AND status='running')")?
            == 1,
    })
}

fn phone_accounts(store: &Store, phone_id: &str, include_removed: bool) -> Result<Vec<String>> {
    let c = store.conn();
    let sql = if include_removed {
        "SELECT id FROM account WHERE phone_id=?1"
    } else {
        "SELECT id FROM account WHERE phone_id=?1 AND removed_at IS NULL"
    };
    let mut st = c.prepare(sql)?;
    Ok(st
        .query_map(params![phone_id], |r| r.get(0))?
        .collect::<Result<_, _>>()?)
}

/// Stop everything an account has going: jobs off, queued runs cancelled, asks closed, drafts
/// dropped, scheduled posts back to draft.
fn stop_account(store: &Store, account_id: &str) -> Result<()> {
    let now = now_ms();
    let mut conn = store.conn();
    let c = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    c.execute(
        "DELETE FROM setting WHERE key=?1",
        [format!("routine.hold.{account_id}")],
    )?;
    if let Some(p) = crate::cycle::plan(&c, account_id)?
        && p.enabled
    {
        crate::cycle::set_routine_review(&c, account_id, p.hours, false, now)?;
    }
    c.execute(
        "UPDATE job SET enabled=0 WHERE account_id=?1",
        params![account_id],
    )?;
    c.execute(
        "UPDATE run SET status='cancelled', ended_at=?2, error='账号已移除' WHERE account_id=?1 AND status IN ('queued','yielded','waiting')",
        params![account_id, now],
    )?;
    c.execute(
        "UPDATE ask SET status='dismissed', resolved_at=?2 WHERE account_id=?1 AND status='open'",
        params![account_id, now],
    )?;
    c.execute(
        "UPDATE draft SET status='dropped' WHERE account_id=?1 AND status='pending'",
        params![account_id],
    )?;
    c.execute("UPDATE content SET status='draft', planned_at=NULL WHERE account_id=?1 AND status='scheduled'", params![account_id])?;
    c.commit()?;
    Ok(())
}

/// Screenshot files of these runs (deleted with the data).
fn screenshots(store: &Store, where_sql: &str, id: &str) -> Result<Vec<String>> {
    let c = store.conn();
    let mut st = c.prepare(&format!("SELECT s.screenshot FROM run_step s JOIN run r ON r.id = s.run_id WHERE {where_sql} AND s.screenshot IS NOT NULL"))?;
    Ok(st
        .query_map(params![id], |r| r.get(0))?
        .collect::<Result<_, _>>()?)
}

fn delete_files(paths: &[String]) {
    let mut dirs = std::collections::BTreeSet::new();
    for p in paths {
        let p = std::path::Path::new(p);
        let _ = std::fs::remove_file(p);
        if let Some(d) = p.parent() {
            dirs.insert(d.to_path_buf());
        }
    }
    for d in dirs {
        let _ = std::fs::remove_dir(d); // only if now empty
    }
}

/// Delete runs (and what points at them that would block the delete).
fn delete_runs(store: &Store, where_sql: &str, id: &str) -> Result<()> {
    let c = store.conn();
    c.execute(&format!("UPDATE skill_patch SET evidence_run=NULL WHERE evidence_run IN (SELECT r.id FROM run r WHERE {where_sql})"), params![id])?;
    c.execute(
        &format!("DELETE FROM run WHERE id IN (SELECT r.id FROM run r WHERE {where_sql})"),
        params![id],
    )?;
    Ok(())
}

pub fn remove_account(store: &Store, account_id: &str, purge: bool) -> Result<()> {
    let exists: bool = store.conn().query_row(
        "SELECT EXISTS(SELECT 1 FROM account WHERE id=?1)",
        params![account_id],
        |r| r.get(0),
    )?;
    ensure!(exists, "找不到这个账号");
    if purge {
        let busy: bool = store.conn().query_row(
            "SELECT EXISTS(SELECT 1 FROM run WHERE account_id=?1 AND status='running')",
            params![account_id],
            |r| r.get(0),
        )?;
        ensure!(
            !busy,
            "这个账号正在做事，等它做完（或先接管手机）再删除数据"
        );
    }
    stop_account(store, account_id)?;
    if !purge {
        store.conn().execute(
            "UPDATE account SET removed_at=?2 WHERE id=?1",
            params![account_id, now_ms()],
        )?;
        return Ok(());
    }
    let shots = screenshots(store, "r.account_id = ?1", account_id)?;
    let persona: String = store.conn().query_row(
        "SELECT persona_id FROM account WHERE id=?1",
        params![account_id],
        |r| r.get(0),
    )?;
    {
        let mut c = store.conn();
        let tx = c.transaction()?;
        tx.execute("UPDATE skill_patch SET evidence_run=NULL WHERE evidence_run IN (SELECT id FROM run WHERE account_id=?1)", params![account_id])?;
        tx.execute("DELETE FROM run WHERE account_id=?1", params![account_id])?;
        tx.execute(
            "DELETE FROM ledger WHERE account_id=?1",
            params![account_id],
        )?;
        // Drafts point at commit_log without a cascade: drop them before the account cascade.
        tx.execute("DELETE FROM draft WHERE account_id=?1", params![account_id])?;
        tx.execute("DELETE FROM account WHERE id=?1", params![account_id])?;
        // Its own persona (p_<account>) goes too when nothing else uses it.
        tx.execute(
            "DELETE FROM persona WHERE id=?1 AND id != 'dev'
               AND NOT EXISTS(SELECT 1 FROM account WHERE persona_id=?1) AND NOT EXISTS(SELECT 1 FROM phone WHERE persona_id=?1)",
            params![persona],
        )?;
        tx.commit()?;
    }
    delete_files(&shots);
    Ok(())
}

pub fn remove_phone(store: &Store, phone_id: &str, purge: bool) -> Result<()> {
    let exists: bool = store.conn().query_row(
        "SELECT EXISTS(SELECT 1 FROM phone WHERE id=?1)",
        params![phone_id],
        |r| r.get(0),
    )?;
    ensure!(exists, "找不到这部手机");
    if purge {
        let busy: bool = store.conn().query_row(
            "SELECT EXISTS(SELECT 1 FROM run WHERE phone_id=?1 AND status='running')",
            params![phone_id],
            |r| r.get(0),
        )?;
        ensure!(!busy, "这部手机正在做事，等它做完（或先接管）再删除数据");
    }
    for a in phone_accounts(store, phone_id, purge)? {
        remove_account(store, &a, purge)?;
    }
    let now = now_ms();
    {
        let c = store.conn();
        c.execute(
            "UPDATE run SET status='cancelled', ended_at=?2, error='手机已移除' WHERE phone_id=?1 AND status IN ('queued','yielded','waiting')",
            params![phone_id, now],
        )?;
        c.execute(
            "UPDATE ask SET status='dismissed', resolved_at=?2 WHERE phone_id=?1 AND status='open'",
            params![phone_id, now],
        )?;
    }
    if !purge {
        store.conn().execute(
            "UPDATE phone SET removed_at=?2 WHERE id=?1",
            params![phone_id, now],
        )?;
        return Ok(());
    }
    let shots = screenshots(store, "r.phone_id = ?1", phone_id)?;
    delete_runs(store, "r.phone_id = ?1", phone_id)?;
    {
        let c = store.conn();
        c.execute("DELETE FROM ask WHERE phone_id=?1", params![phone_id])?;
        c.execute("DELETE FROM phone WHERE id=?1", params![phone_id])?;
    }
    delete_files(&shots);
    Ok(())
}

/// Adding a phone that was removed with its data kept: bring the row back. Returns whether it
/// did (false = no such removed phone).
pub fn revive_phone(store: &Store, phone_id: &str, name: &str, region: &str) -> Result<bool> {
    let tz = if region == "cn" {
        "Asia/Shanghai"
    } else {
        "America/Los_Angeles"
    };
    let n = store.conn().execute(
        "UPDATE phone SET removed_at=NULL, region=?3, timezone=?4, name=CASE WHEN ?2 = '' THEN name ELSE ?2 END
         WHERE id=?1 AND removed_at IS NOT NULL",
        params![phone_id, name.trim(), region, tz],
    )?;
    Ok(n == 1)
}

/// Adding an account name that was removed (data kept) on the same phone: bring it back with
/// its history and memory; its jobs stay off until handed out again.
pub fn revive_account(
    store: &Store,
    phone_id: &str,
    handle: &str,
    platform: &str,
) -> Result<Option<String>> {
    let c = store.conn();
    let taken: bool = c.query_row(
        "SELECT EXISTS(SELECT 1 FROM account WHERE phone_id=?1 AND handle=?2 AND platform=?3 AND removed_at IS NULL)",
        params![phone_id, handle, platform], |r| r.get(0))?;
    ensure!(!taken, "这部手机上已添加该平台的同名账号");
    let id: Option<String> = c
        .query_row(
            "SELECT id FROM account WHERE phone_id=?1 AND handle=?2 AND platform=?3 AND removed_at IS NOT NULL ORDER BY removed_at DESC LIMIT 1",
            params![phone_id, handle.trim(), platform],
            |r| r.get(0),
        )
        .optional()?;
    if let Some(id) = &id {
        c.execute(
            "UPDATE account SET removed_at=NULL WHERE id=?1",
            params![id],
        )?;
    }
    Ok(id)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn store() -> Store {
        let s = Store::memory().unwrap();
        s.add_phone_account("P1", "cn", "@树语").unwrap();
        s
    }

    fn acct(s: &Store) -> String {
        s.conn()
            .query_row("SELECT id FROM account LIMIT 1", [], |r| r.get(0))
            .unwrap()
    }

    fn seed(s: &Store, a: &str, shot: &std::path::Path) {
        let c = s.conn();
        c.execute("INSERT INTO run(id, account_id, phone_id, skill_id, skill_version, priority, status) VALUES ('r1', ?1, 'P1', 'xhs.read_stats', 1, 3, 'done')", params![a]).unwrap();
        c.execute(
            "INSERT INTO run_step(run_id, seq, at, step_path, method, result, screenshot) VALUES ('r1', 1, 0, 's', 'auto', 'ok', ?1)",
            params![shot.to_string_lossy()],
        )
        .unwrap();
        c.execute(
            "INSERT INTO snapshot(account_id, at, followers) VALUES (?1, 1, 10)",
            params![a],
        )
        .unwrap();
        c.execute("INSERT INTO memory(id, account_id, kind, source, text) VALUES ('m1', ?1, 'rule', 'you', '不露脸')", params![a]).unwrap();
        c.execute("INSERT INTO ask(id, kind, account_id, phone_id, title) VALUES ('k1', 'decide', ?1, 'P1', '看一下')", params![a]).unwrap();
    }

    #[test]
    fn rename_checks_and_applies() {
        let s = store();
        let a = acct(&s);
        rename_phone(&s, "P1", "生活机").unwrap();
        assert!(rename_phone(&s, "P1", "  ").is_err());
        rename_account(&s, &a, "@树语日常").unwrap();
        s.add_phone_account("P1", "cn", "@另一个").unwrap();
        assert!(
            rename_account(&s, &a, "@另一个").is_err(),
            "same phone, same name"
        );
        let (pn, h): (String, String) = s.conn().query_row("SELECT p.name, a.handle FROM phone p JOIN account a ON a.phone_id=p.id WHERE a.id=?1", params![a], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
        assert_eq!((pn.as_str(), h.as_str()), ("生活机", "@树语日常"));
    }

    #[test]
    fn platform_identity() {
        let s = Store::memory().unwrap();
        let x = s.add_phone_account("P1", "cn", "@同名").unwrap();
        let y = s
            .add_platform_account("P1", "cn", "@别名", "douyin")
            .unwrap();
        rename_account(&s, &y, "@同名").unwrap();
        assert!(
            s.add_platform_account("P1", "cn", "@同名", "douyin")
                .is_err()
        );
        assert!(
            s.add_platform_account("P1", "cn", "@同名", "unknown")
                .is_err()
        );
        remove_account(&s, &y, false).unwrap();
        assert!(s.add_phone_account("P1", "cn", "@同名").is_err());
        assert_eq!(
            s.add_platform_account("P1", "cn", "@同名", "douyin")
                .unwrap(),
            y
        );
        assert_ne!(x, y);
        assert!(
            crate::spaces::assign(&s, &y, "xhs.read_stats", "", None, serde_json::Value::Null)
                .is_err()
        );
    }

    #[test]
    fn remove_account_keeping_data_hides_it_and_revives() {
        let s = store();
        let a = acct(&s);
        let dir = std::env::temp_dir().join(format!("loop-manage-{}", rand::random::<u32>()));
        std::fs::create_dir_all(&dir).unwrap();
        let shot = dir.join("0001.png");
        std::fs::write(&shot, b"x").unwrap();
        seed(&s, &a, &shot);
        assert_eq!(account_footprint(&s, &a).unwrap().runs, 1);
        remove_account(&s, &a, false).unwrap();
        assert!(crate::view::accounts(&s).unwrap().is_empty());
        assert!(
            crate::view::asks(&s).unwrap().is_empty(),
            "its asks are closed"
        );
        assert!(shot.exists(), "history kept");
        let snaps: i64 = s
            .conn()
            .query_row("SELECT count(*) FROM snapshot", [], |r| r.get(0))
            .unwrap();
        assert_eq!(snaps, 1);
        assert_eq!(
            revive_account(&s, "P1", "@树语", "xhs").unwrap().as_deref(),
            Some(a.as_str())
        );
        assert_eq!(crate::view::accounts(&s).unwrap().len(), 1);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn remove_phone_with_data_deletes_everything() {
        let s = store();
        let a = acct(&s);
        let dir = std::env::temp_dir().join(format!("loop-manage-{}", rand::random::<u32>()));
        std::fs::create_dir_all(&dir).unwrap();
        let shot = dir.join("0001.png");
        std::fs::write(&shot, b"x").unwrap();
        seed(&s, &a, &shot);
        let f = phone_footprint(&s, "P1").unwrap();
        assert_eq!((f.accounts.len(), f.runs, f.memories), (1, 1, 1));
        remove_phone(&s, "P1", true).unwrap();
        let c = s.conn();
        for t in [
            "phone", "account", "run", "run_step", "snapshot", "memory", "ask",
        ] {
            let n: i64 = c
                .query_row(&format!("SELECT count(*) FROM {t}"), [], |r| r.get(0))
                .unwrap();
            assert_eq!(n, 0, "{t} should be empty");
        }
        assert!(!shot.exists(), "screenshot deleted");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn remove_phone_keeping_data_and_add_again() {
        let s = store();
        remove_phone(&s, "P1", false).unwrap();
        assert!(crate::view::phones(&s).unwrap().is_empty());
        assert!(crate::view::accounts(&s).unwrap().is_empty());
        crate::spaces::add_phone(&s, "P1", "cn", "回来了", None).unwrap();
        let p = crate::view::phones(&s).unwrap();
        assert_eq!((p.len(), p[0].name.as_str()), (1, "回来了"));
        assert!(
            p[0].accounts.is_empty(),
            "accounts come back one by one, when added again"
        );
    }

    #[test]
    fn purge_refuses_while_running() {
        let s = store();
        let a = acct(&s);
        let c = s.conn();
        c.execute("INSERT INTO run(id, account_id, phone_id, skill_id, skill_version, priority, status) VALUES ('r9', ?1, 'P1', 'xhs.read_stats', 1, 3, 'running')", params![a]).unwrap();
        drop(c);
        assert!(remove_phone(&s, "P1", true).is_err());
        assert!(remove_account(&s, &a, true).is_err());
        remove_account(&s, &a, false).unwrap();
    }
}
