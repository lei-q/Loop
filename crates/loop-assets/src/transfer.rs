//! 互传记录: files sent to or pulled from a phone, one row per file. The app (src-tauri) does
//! the copying and keeps live byte counts in memory; this is what lasts.

use anyhow::Result;
use loop_storage::Store;
use loop_storage::{new_id, now_ms};
use rusqlite::{Row, params};
use serde::Serialize;

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Transfer {
    pub id: String,
    pub batch: String,
    pub phone_id: String,
    pub phone_name: String,
    /// up = computer → phone, down = phone → computer
    pub direction: String,
    pub name: String,
    pub local_path: String,
    pub remote_path: String,
    pub size: u64,
    /// Bytes copied so far (live while running; size when done).
    pub done: u64,
    /// queued | running | done | failed | cancelled
    pub status: String,
    pub error: String,
    pub created_at: i64,
    pub started_at: Option<i64>,
    pub ended_at: Option<i64>,
    /// A whole folder (size and `files` are its contents).
    pub folder: bool,
    pub files: u32,
    pub integrity: String,
    pub attempt: i64,
}

impl Transfer {
    pub fn finished(&self) -> bool {
        matches!(self.status.as_str(), "done" | "failed" | "cancelled")
    }
}

const COLS: &str = "id, batch, phone_id, phone_name, direction, name, local_path, remote_path, size, status, error, created_at, started_at, ended_at, folder, files, integrity, attempt";

fn row(r: &Row) -> rusqlite::Result<Transfer> {
    let size: i64 = r.get(8)?;
    let status: String = r.get(9)?;
    Ok(Transfer {
        id: r.get(0)?,
        batch: r.get(1)?,
        phone_id: r.get(2)?,
        phone_name: r.get(3)?,
        direction: r.get(4)?,
        name: r.get(5)?,
        local_path: r.get(6)?,
        remote_path: r.get(7)?,
        size: size.max(0) as u64,
        done: if status == "done" {
            size.max(0) as u64
        } else {
            0
        },
        status,
        error: r.get(10)?,
        created_at: r.get(11)?,
        started_at: r.get(12)?,
        ended_at: r.get(13)?,
        folder: r.get::<_, i64>(14)? != 0,
        files: r.get::<_, i64>(15)?.max(0) as u32,
        integrity: r.get(16)?,
        attempt: r.get(17)?,
    })
}

/// One file (or folder) to copy.
pub struct NewFile {
    pub name: String,
    pub local: String,
    pub remote: String,
    pub size: u64,
    pub folder: bool,
}

/// Queue a batch; returns its rows in order.
pub fn queue(
    store: &Store,
    phone_id: &str,
    phone_name: &str,
    direction: &str,
    files: &[NewFile],
) -> Result<Vec<Transfer>> {
    anyhow::ensure!(direction == "up" || direction == "down", "bad direction");
    let batch = new_id("tb");
    let now = now_ms();
    let mut out = vec![];
    for (i, f) in files.iter().enumerate() {
        let id = new_id("tf");
        // Newest first lists a batch in the order it was picked: the first file gets the latest time.
        store.conn().execute(
            &format!("INSERT INTO transfer({COLS}) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 'queued', '', ?10, NULL, NULL, ?11, 0, '', 0)"),
            params![id, batch, phone_id, phone_name, direction, f.name, f.local, f.remote, f.size as i64, now - i as i64, f.folder as i64],
        )?;
        out.push(get(store, &id)?);
    }
    Ok(out)
}

pub fn get(store: &Store, id: &str) -> Result<Transfer> {
    Ok(store.conn().query_row(
        &format!("SELECT {COLS} FROM transfer WHERE id=?1"),
        params![id],
        row,
    )?)
}

/// Newest first, what is still going first; only one phone's when `phone_id` is given.
pub fn list(store: &Store, phone_id: Option<&str>, limit: usize) -> Result<Vec<Transfer>> {
    let c = store.conn();
    let mut st = c.prepare(&format!(
        "SELECT {COLS} FROM transfer WHERE (?2 IS NULL OR phone_id = ?2)
         ORDER BY CASE WHEN status IN ('queued','running') THEN 0 ELSE 1 END, created_at DESC, rowid DESC LIMIT ?1"
    ))?;
    Ok(st
        .query_map(params![limit as i64, phone_id], row)?
        .collect::<Result<_, _>>()?)
}

/// Queued and running ones (any phone).
pub fn unfinished(store: &Store) -> Result<Vec<Transfer>> {
    let c = store.conn();
    let mut st = c.prepare(&format!(
        "SELECT {COLS} FROM transfer WHERE status IN ('queued','running')"
    ))?;
    Ok(st.query_map([], row)?.collect::<Result<_, _>>()?)
}

pub fn start(store: &Store, id: &str) -> Result<()> {
    store.conn().execute(
        "UPDATE transfer SET status='running', started_at=?2 WHERE id=?1 AND status='queued'",
        params![id, now_ms()],
    )?;
    Ok(())
}

/// Record where the file really went (a name taken on the phone / computer gets a suffix).
pub fn set_paths(
    store: &Store,
    id: &str,
    name: &str,
    local: &str,
    remote: &str,
    size: u64,
    files: u32,
) -> Result<()> {
    store.conn().execute(
        "UPDATE transfer SET name=?2, local_path=?3, remote_path=?4, size=?5, files=?6 WHERE id=?1",
        params![id, name, local, remote, size as i64, files as i64],
    )?;
    Ok(())
}

pub fn finish(store: &Store, id: &str, status: &str, error: &str) -> Result<()> {
    anyhow::ensure!(
        matches!(status, "done" | "failed" | "cancelled"),
        "bad status {status}"
    );
    store.conn().execute(
        "UPDATE transfer SET status=?2, error=?3, ended_at=?4 WHERE id=?1 AND status IN ('queued','running')",
        params![id, status, error, now_ms()],
    )?;
    Ok(())
}

/// Clear the 互传记录 (finished ones; what is still going stays): one phone's, or all.
pub fn clear(store: &Store, phone_id: Option<&str>) -> Result<usize> {
    Ok(store.conn().execute("DELETE FROM transfer WHERE status IN ('done','failed','cancelled') AND (?1 IS NULL OR phone_id = ?1)", params![phone_id])?)
}

/// Keep the same batch, staging file and pinned content on retry.
pub fn retry(store: &Store, id: &str) -> Result<Transfer> {
    anyhow::ensure!(store.conn().execute(
        "UPDATE transfer SET status='queued',error='',attempt=attempt+1,started_at=NULL,ended_at=NULL,integrity=''
         WHERE id=?1 AND status IN ('failed','cancelled')", [id])?==1,"该文件已在传输或已完成");
    get(store, id)
}

pub fn pin(store: &Store, id: &str, digest: &str) -> Result<()> {
    anyhow::ensure!(store.conn().execute(
        "UPDATE transfer SET source_digest=?2 WHERE id=?1 AND (source_digest='' OR source_digest=?2)",
        params![id,digest])?==1,"源文件已变化，请重新选择文件发送");
    Ok(())
}

pub fn verified(store: &Store, id: &str, reused: bool) -> Result<()> {
    store.conn().execute(
        "UPDATE transfer SET integrity=?2 WHERE id=?1",
        params![id, if reused { "reused" } else { "verified" }],
    )?;
    Ok(())
}

/// At start-up: whatever was still going when Loop quit did not finish.
pub fn interrupt_stale(store: &Store) -> Result<usize> {
    Ok(store.conn().execute(
        "UPDATE transfer SET status='failed', error='Loop 已退出，重试可恢复未完成的文件', ended_at=?1 WHERE status IN ('queued','running')",
        params![now_ms()],
    )?)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn f(name: &str, size: u64) -> NewFile {
        NewFile {
            name: name.into(),
            local: format!("/tmp/{name}"),
            remote: format!("/sdcard/Download/Loop/{name}"),
            size,
            folder: false,
        }
    }

    #[test]
    fn interrupted_batch_retries_only_one_pinned_file() -> Result<()> {
        let db = Store::memory()?;
        let rows = queue(&db, "p", "P", "up", &[f("a", 2), f("b", 1)])?;
        let id = &rows[0].id;
        pin(&db, id, "first")?;
        start(&db, id)?;
        finish(&db, &rows[1].id, "cancelled", "")?;
        assert_eq!(interrupt_stale(&db)?, 1);
        assert_eq!(retry(&db, id)?.attempt, 1);
        assert!(retry(&db, id).is_err());
        assert!(pin(&db, id, "changed").is_err());
        pin(&db, id, "first")?;
        verified(&db, id, true)?;
        finish(&db, id, "done", "")?;
        assert_eq!(get(&db, id)?.integrity, "reused");
        assert!(retry(&db, id).is_err());
        assert_eq!(get(&db, &rows[1].id)?.status, "cancelled");
        Ok(())
    }

    #[test]
    fn queue_run_finish_list_clear() {
        let s = Store::memory().unwrap();
        let b = queue(&s, "P1", "生活机", "up", &[f("a.png", 10), f("b.mp4", 20)]).unwrap();
        assert_eq!(b.len(), 2);
        assert_eq!(b[0].batch, b[1].batch);
        start(&s, &b[0].id).unwrap();
        finish(&s, &b[0].id, "done", "").unwrap();
        finish(&s, &b[0].id, "failed", "late").unwrap(); // already finished: ignored
        let l = list(&s, None, 10).unwrap();
        assert_eq!(l[0].id, b[1].id, "queued ones first");
        let a = l.iter().find(|t| t.id == b[0].id).unwrap();
        assert_eq!(
            (a.status.as_str(), a.done, a.error.as_str()),
            ("done", 10, "")
        );
        // Another phone's record: not touched by clearing P1's.
        let other = queue(&s, "P2", "工作机", "up", &[f("z.png", 1)]).unwrap();
        finish(&s, &other[0].id, "done", "").unwrap();
        assert_eq!(list(&s, Some("P2"), 10).unwrap().len(), 1);
        assert_eq!(list(&s, Some("P1"), 10).unwrap().len(), 2);
        assert_eq!(
            clear(&s, Some("P1")).unwrap(),
            1,
            "only P1's finished ones are cleared"
        );
        assert_eq!(list(&s, Some("P2"), 10).unwrap().len(), 1);
        assert_eq!(unfinished(&s).unwrap().len(), 1);
        assert_eq!(interrupt_stale(&s).unwrap(), 1);
        assert_eq!(get(&s, &b[1].id).unwrap().status, "failed");
        assert!(finish(&s, &b[1].id, "weird", "").is_err());
        let fresh = queue(&s, "P1", "生活机", "down", &[f("c.jpg", 1), f("d.jpg", 1)]).unwrap();
        let order: Vec<_> = list(&s, None, 10)
            .unwrap()
            .into_iter()
            .filter(|t| t.batch == fresh[0].batch)
            .map(|t| t.name)
            .collect();
        assert_eq!(
            order,
            ["c.jpg", "d.jpg"],
            "a batch reads in the order it was picked"
        );
    }
}
