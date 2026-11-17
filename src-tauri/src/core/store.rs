//! Local SQLite store for device metadata (alias, group, tags). Later milestones add
//! accounts, proxies, tasks and run records here.
use anyhow::Result;
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::Path;
use std::sync::Mutex;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceMeta {
    pub serial: String,
    pub alias: String,
    pub group_name: String,
    pub tags: Vec<String>,
    pub note: String,
    /// Remote adb address (WiFi / cloud phone) to auto-reconnect on startup.
    pub remote_addr: Option<String>,
}

pub struct Store {
    conn: Mutex<Connection>,
}

impl Store {
    pub fn open(path: &Path) -> Result<Self> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let conn = Connection::open(path)?;
        conn.execute_batch(
            "PRAGMA journal_mode=WAL;
             CREATE TABLE IF NOT EXISTS devices (
               serial      TEXT PRIMARY KEY,
               alias       TEXT NOT NULL DEFAULT '',
               group_name  TEXT NOT NULL DEFAULT '',
               tags        TEXT NOT NULL DEFAULT '[]',
               note        TEXT NOT NULL DEFAULT '',
               remote_addr TEXT,
               updated_at  INTEGER NOT NULL DEFAULT (strftime('%s','now'))
             );",
        )?;
        Ok(Self { conn: Mutex::new(conn) })
    }

    #[cfg(test)]
    pub fn memory() -> Result<Self> {
        let s = Self { conn: Mutex::new(Connection::open_in_memory()?) };
        s.conn.lock().unwrap().execute_batch(
            "CREATE TABLE devices (serial TEXT PRIMARY KEY, alias TEXT NOT NULL DEFAULT '',
             group_name TEXT NOT NULL DEFAULT '', tags TEXT NOT NULL DEFAULT '[]',
             note TEXT NOT NULL DEFAULT '', remote_addr TEXT, updated_at INTEGER NOT NULL DEFAULT 0);",
        )?;
        Ok(s)
    }

    pub fn all(&self) -> Result<HashMap<String, DeviceMeta>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt =
            conn.prepare("SELECT serial, alias, group_name, tags, note, remote_addr FROM devices")?;
        let rows = stmt.query_map([], |r| {
            let tags: String = r.get(3)?;
            Ok(DeviceMeta {
                serial: r.get(0)?,
                alias: r.get(1)?,
                group_name: r.get(2)?,
                tags: serde_json::from_str(&tags).unwrap_or_default(),
                note: r.get(4)?,
                remote_addr: r.get(5)?,
            })
        })?;
        let mut map = HashMap::new();
        for m in rows {
            let m = m?;
            map.insert(m.serial.clone(), m);
        }
        Ok(map)
    }

    pub fn upsert(&self, m: &DeviceMeta) -> Result<()> {
        self.conn.lock().unwrap().execute(
            "INSERT INTO devices (serial, alias, group_name, tags, note, remote_addr, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, strftime('%s','now'))
             ON CONFLICT(serial) DO UPDATE SET alias=?2, group_name=?3, tags=?4, note=?5,
               remote_addr=?6, updated_at=strftime('%s','now')",
            params![m.serial, m.alias, m.group_name, serde_json::to_string(&m.tags)?, m.note, m.remote_addr],
        )?;
        Ok(())
    }

    pub fn delete(&self, serial: &str) -> Result<()> {
        self.conn.lock().unwrap().execute("DELETE FROM devices WHERE serial=?1", params![serial])?;
        Ok(())
    }

    pub fn remote_addrs(&self) -> Result<Vec<String>> {
        Ok(self.all()?.into_values().filter_map(|m| m.remote_addr).collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn upsert_roundtrip() {
        let s = Store::memory().unwrap();
        let mut m = DeviceMeta { serial: "abc".into(), alias: "一号机".into(), ..Default::default() };
        m.tags = vec!["抖音".into()];
        s.upsert(&m).unwrap();
        m.group_name = "A组".into();
        s.upsert(&m).unwrap();
        let all = s.all().unwrap();
        assert_eq!(all.len(), 1);
        assert_eq!(all["abc"].group_name, "A组");
        assert_eq!(all["abc"].tags, vec!["抖音".to_string()]);
        s.delete("abc").unwrap();
        assert!(s.all().unwrap().is_empty());
    }
}
