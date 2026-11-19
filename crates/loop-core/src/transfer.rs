//! 互传记录: files sent to or pulled from a phone, one row per file. The app (src-tauri) does
//! the copying and keeps live byte counts in memory; this is what lasts.

use crate::Store;
use crate::runlog::{new_id, now_ms};
use anyhow::Result;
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
}

impl Transfer {
    pub fn finished(&self) -> bool {
        matches!(self.status.as_str(), "done" | "failed" | "cancelled")
    }
}

const COLS: &str = "id, batch, phone_id, phone_name, direction, name, local_path, remote_path, size, status, error, created_at, started_at, ended_at";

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
        done: if status == "done" { size.max(0) as u64 } else { 0 },
        status,
        error: r.get(10)?,
        created_at: r.get(11)?,
        started_at: r.get(12)?,
        ended_at: r.get(13)?,
    })
}

/// One file to copy: (name, local path, remote path, size).
pub struct NewFile {
    pub name: String,
    pub local: String,
    pub remote: String,
    pub size: u64,
}

/// Queue a batch; returns its rows in order.
pub fn queue(store: &Store, phone_id: &str, phone_name: &str, direction: &str, files: &[NewFile]) -> Result<Vec<Transfer>> {
    anyhow::ensure!(direction == "up" || direction == "down", "bad direction");
    let batch = new_id("tb");
    let now = now_ms();
    let mut out = vec![];
    for (i, f) in files.iter().enumerate() {
        let id = new_id("tf");
        // Newest first lists a batch in the order it was picked: the first file gets the latest time.
        store.conn().execute(
            &format!("INSERT INTO transfer({COLS}) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 'queued', '', ?10, NULL, NULL)"),
            params![id, batch, phone_id, phone_name, direction, f.name, f.local, f.remote, f.size as i64, now - i as i64],
        )?;
        out.push(get(store, &id)?);
    }
    Ok(out)
}

pub fn get(store: &Store, id: &str) -> Result<Transfer> {
    Ok(store.conn().query_row(&format!("SELECT {COLS} FROM transfer WHERE id=?1"), params![id], row)?)
}

/// Newest first; running and queued ones always included.
pub fn list(store: &Store, limit: usize) -> Result<Vec<Transfer>> {
    let c = store.conn();
    let mut st = c.prepare(&format!(
        "SELECT {COLS} FROM transfer ORDER BY CASE WHEN status IN ('queued','running') THEN 0 ELSE 1 END, created_at DESC, rowid DESC LIMIT ?1"
    ))?;
    Ok(st.query_map(params![limit as i64], row)?.collect::<Result<_, _>>()?)
}

pub fn start(store: &Store, id: &str) -> Result<()> {
    store.conn().execute("UPDATE transfer SET status='running', started_at=?2 WHERE id=?1 AND status='queued'", params![id, now_ms()])?;
    Ok(())
}

/// Record where the file really went (a name taken on the phone / computer gets a suffix).
pub fn set_paths(store: &Store, id: &str, name: &str, local: &str, remote: &str, size: u64) -> Result<()> {
    store.conn().execute(
        "UPDATE transfer SET name=?2, local_path=?3, remote_path=?4, size=?5 WHERE id=?1",
        params![id, name, local, remote, size as i64],
    )?;
    Ok(())
}

pub fn finish(store: &Store, id: &str, status: &str, error: &str) -> Result<()> {
    anyhow::ensure!(matches!(status, "done" | "failed" | "cancelled"), "bad status {status}");
    store.conn().execute(
        "UPDATE transfer SET status=?2, error=?3, ended_at=?4 WHERE id=?1 AND status IN ('queued','running')",
        params![id, status, error, now_ms()],
    )?;
    Ok(())
}

/// Clear the 互传记录 (finished ones; what is still going stays).
pub fn clear(store: &Store) -> Result<usize> {
    Ok(store.conn().execute("DELETE FROM transfer WHERE status IN ('done','failed','cancelled')", [])?)
}

/// At start-up: whatever was still going when Loop quit did not finish.
pub fn interrupt_stale(store: &Store) -> Result<usize> {
    Ok(store.conn().execute(
        "UPDATE transfer SET status='failed', error='Loop 退出时还没传完', ended_at=?1 WHERE status IN ('queued','running')",
        params![now_ms()],
    )?)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn f(name: &str, size: u64) -> NewFile {
        NewFile { name: name.into(), local: format!("/tmp/{name}"), remote: format!("/sdcard/Download/Loop/{name}"), size }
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
        let l = list(&s, 10).unwrap();
        assert_eq!(l[0].id, b[1].id, "queued ones first");
        let a = l.iter().find(|t| t.id == b[0].id).unwrap();
        assert_eq!((a.status.as_str(), a.done, a.error.as_str()), ("done", 10, ""));
        assert_eq!(clear(&s).unwrap(), 1, "only finished ones are cleared");
        assert_eq!(interrupt_stale(&s).unwrap(), 1);
        assert_eq!(get(&s, &b[1].id).unwrap().status, "failed");
        assert!(finish(&s, &b[1].id, "weird", "").is_err());
        let fresh = queue(&s, "P1", "生活机", "down", &[f("c.jpg", 1), f("d.jpg", 1)]).unwrap();
        let order: Vec<_> = list(&s, 10).unwrap().into_iter().filter(|t| t.batch == fresh[0].batch).map(|t| t.name).collect();
        assert_eq!(order, ["c.jpg", "d.jpg"], "a batch reads in the order it was picked");
    }
}
