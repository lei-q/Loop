//! adb device metadata (alias, group, tags, remembered remote address).
//! Kept from the echo-hand prototype; the developer device page still uses it.
use crate::store::Store;
use anyhow::Result;
use rusqlite::params;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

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

impl Store {
    pub fn device_metas(&self) -> Result<HashMap<String, DeviceMeta>> {
        let conn = self.conn();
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

    pub fn upsert_device_meta(&self, m: &DeviceMeta) -> Result<()> {
        self.conn().execute(
            "INSERT INTO devices (serial, alias, group_name, tags, note, remote_addr, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, strftime('%s','now'))
             ON CONFLICT(serial) DO UPDATE SET alias=?2, group_name=?3, tags=?4, note=?5,
               remote_addr=?6, updated_at=strftime('%s','now')",
            params![m.serial, m.alias, m.group_name, serde_json::to_string(&m.tags)?, m.note, m.remote_addr],
        )?;
        Ok(())
    }

    pub fn delete_device_meta(&self, serial: &str) -> Result<()> {
        self.conn().execute("DELETE FROM devices WHERE serial=?1", params![serial])?;
        Ok(())
    }

    /// Register an adb serial as a phone for developer runs (`loopd run`), if not present.
    pub fn ensure_dev_phone(&self, serial: &str) -> Result<()> {
        self.conn().execute(
            "INSERT OR IGNORE INTO phone(id, name, region, endpoint) VALUES (?1, ?1, 'cn', ?2)",
            params![serial, format!("adb:{serial}")],
        )?;
        Ok(())
    }

    /// Register a developer account on a dev phone (`loopd run --account`), if not present.
    pub fn ensure_dev_account(&self, phone_id: &str, account_id: &str) -> Result<()> {
        let c = self.conn();
        c.execute("INSERT OR IGNORE INTO persona(id, name) VALUES ('dev', 'dev')", [])?;
        c.execute(
            "INSERT OR IGNORE INTO account(id, phone_id, persona_id, platform, handle) VALUES (?1, ?2, 'dev', 'xhs', ?1)",
            params![account_id, phone_id],
        )?;
        Ok(())
    }

    pub fn remote_addrs(&self) -> Result<Vec<String>> {
        Ok(self.device_metas()?.into_values().filter_map(|m| m.remote_addr).collect())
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
        s.upsert_device_meta(&m).unwrap();
        m.group_name = "A组".into();
        s.upsert_device_meta(&m).unwrap();
        let all = s.device_metas().unwrap();
        assert_eq!(all.len(), 1);
        assert_eq!(all["abc"].group_name, "A组");
        assert_eq!(all["abc"].tags, vec!["抖音".to_string()]);
        s.delete_device_meta("abc").unwrap();
        assert!(s.device_metas().unwrap().is_empty());
    }
}
