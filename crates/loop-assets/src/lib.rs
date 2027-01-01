//! adb device metadata (alias, group, tags, remembered remote address).
//! Kept from the echo-hand prototype; the developer device page still uses it.
pub mod browser;
pub mod references;
pub mod stats;
pub mod transfer;

pub struct Assets(loop_storage::Store);

impl std::ops::Deref for Assets {
    type Target = loop_storage::Store;
    fn deref(&self) -> &Self::Target {
        &self.0
    }
}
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

impl Assets {
    pub fn new(store: loop_storage::Store) -> Self {
        Self(store)
    }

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
            params![
                m.serial,
                m.alias,
                m.group_name,
                serde_json::to_string(&m.tags)?,
                m.note,
                m.remote_addr
            ],
        )?;
        Ok(())
    }

    pub fn delete_device_meta(&self, serial: &str) -> Result<()> {
        self.conn()
            .execute("DELETE FROM devices WHERE serial=?1", params![serial])?;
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
        c.execute(
            "INSERT OR IGNORE INTO persona(id, name) VALUES ('dev', 'dev')",
            [],
        )?;
        c.execute(
            "INSERT OR IGNORE INTO account(id, phone_id, persona_id, platform, handle) VALUES (?1, ?2, 'dev', 'xhs', ?1)",
            params![account_id, phone_id],
        )?;
        Ok(())
    }

    /// adb serial of the phone an account is on (endpoint `adb:<serial>` / `usb:` / `tcp:`).
    pub fn phone_serial_of(&self, account_id: &str) -> Result<String> {
        let ep: String = self.conn().query_row(
            "SELECT p.endpoint FROM account a JOIN phone p ON p.id = a.phone_id WHERE a.id=?1",
            params![account_id],
            |r| r.get(0),
        )?;
        Ok(ep.split_once(':').map(|(_, s)| s.to_string()).unwrap_or(ep))
    }

    pub fn persona_json(&self, persona_id: &str) -> Result<serde_json::Value> {
        let (name, voice, rules, bio): (String, String, String, String) = self.conn().query_row(
            "SELECT name, voice, rules, bio FROM persona WHERE id=?1",
            params![persona_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )?;
        Ok(
            serde_json::json!({ "id": persona_id, "name": name, "voice": voice, "rules": serde_json::from_str::<serde_json::Value>(&rules).unwrap_or_default(), "bio": bio }),
        )
    }

    /// Give a new or restored account an independent persona.
    pub fn set_persona(
        &self,
        account_id: &str,
        name: &str,
        voice: &str,
        rules: &[String],
        bio: Option<&str>,
    ) -> Result<()> {
        let mut pid = format!("p_{account_id}");
        let mut c = self.conn();
        let c = c.transaction()?;
        // A previous persona may still be used by other accounts after relinking.
        if c.query_row(
            "SELECT EXISTS(SELECT 1 FROM account WHERE persona_id=?1 AND id!=?2)",
            params![pid, account_id],
            |r| r.get::<_, bool>(0),
        )? {
            pid = loop_storage::new_id("p");
        }
        let bio = match bio {
            Some(b) => b.trim().to_string(),
            None => c
                .query_row(
                    "SELECT p.bio FROM account a JOIN persona p ON p.id = a.persona_id WHERE a.id=?1",
                    params![account_id],
                    |r| r.get(0),
                )
                .unwrap_or_default(),
        };
        c.execute(
            "INSERT INTO persona(id, name, voice, rules, bio) VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(id) DO UPDATE SET name=?2, voice=?3, rules=?4, bio=?5",
            params![pid, name, voice, serde_json::to_string(rules)?, bio],
        )?;
        let n = c.execute(
            "UPDATE account SET persona_id=?2 WHERE id=?1",
            params![account_id, pid],
        )?;
        anyhow::ensure!(n == 1, "no account {account_id}");
        c.commit()?;
        Ok(())
    }

    /// Update the persona shared by this account and any accounts explicitly attached to it.
    /// The legacy `dev` persona is split out first because it was only a placeholder created
    /// before an account received its real persona.
    pub fn update_persona(
        &self,
        account_id: &str,
        name: &str,
        voice: &str,
        rules: &[String],
        bio: Option<&str>,
    ) -> Result<()> {
        let c = self.conn();
        let (current, old_bio): (String, String) = c.query_row(
            "SELECT a.persona_id, coalesce(p.bio, '')
             FROM account a LEFT JOIN persona p ON p.id = a.persona_id
             WHERE a.id=?1 AND a.removed_at IS NULL",
            params![account_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        let bio = bio.map(|b| b.trim().to_string()).unwrap_or(old_bio);
        if current == "dev" {
            drop(c);
            return self.set_persona(account_id, name, voice, rules, Some(&bio));
        } else {
            let n = c.execute(
                "UPDATE persona SET name=?2, voice=?3, rules=?4, bio=?5 WHERE id=?1",
                params![current, name, voice, serde_json::to_string(rules)?, bio],
            )?;
            anyhow::ensure!(n == 1, "账号的人设不存在");
        }
        Ok(())
    }

    /// Attach an account to an existing persona chosen by the user.
    pub fn assign_persona(&self, account_id: &str, persona_id: &str) -> Result<()> {
        let c = self.conn();
        let exists: bool = c.query_row(
            "SELECT EXISTS(SELECT 1 FROM persona WHERE id=?1 AND id != 'dev')",
            params![persona_id],
            |r| r.get(0),
        )?;
        anyhow::ensure!(exists, "找不到要复用的人设");
        let n = c.execute(
            "UPDATE account SET persona_id=?2 WHERE id=?1 AND removed_at IS NULL",
            params![account_id, persona_id],
        )?;
        anyhow::ensure!(n == 1, "找不到账号");
        Ok(())
    }

    /// Each change contains the account and its expected current persona.
    /// Joining shares the selected persona. Leaving copies only the persona fields.
    pub fn change_persona_links(
        &self,
        account_id: &str,
        persona_id: &str,
        changes: &[(String, String)],
    ) -> Result<()> {
        let mut c = self.conn();
        let tx = c.transaction()?;
        let current: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM account WHERE id=?1 AND persona_id=?2
             AND persona_id!='dev' AND removed_at IS NULL)",
            params![account_id, persona_id],
            |r| r.get(0),
        )?;
        anyhow::ensure!(current, "人设已变化，请刷新后重试");
        for (id, previous) in changes {
            let next = if previous == persona_id {
                let copy = loop_storage::new_id("p");
                tx.execute(
                    "INSERT INTO persona(id,name,voice,rules,bio)
                     SELECT ?1,name,voice,rules,bio FROM persona WHERE id=?2",
                    params![copy, persona_id],
                )?;
                copy
            } else {
                persona_id.to_owned()
            };
            let n = tx.execute(
                "UPDATE account SET persona_id=?1 WHERE id=?2 AND persona_id=?3 AND removed_at IS NULL",
                params![next, id, previous],
            )?;
            anyhow::ensure!(n == 1, "账号或人设已变化，请重新选择");
        }
        tx.commit()?;
        Ok(())
    }

    pub fn set_publish_zone(&self, id: &str, country: &str, zone: &str) -> Result<()> {
        anyhow::ensure!(
            (country.is_empty() && zone.is_empty())
                || (country.len() == 2
                    && country.bytes().all(|c| c.is_ascii_uppercase())
                    && zone.len() <= 80
                    && zone.contains('/')
                    && zone
                        .bytes()
                        .all(|c| c.is_ascii_alphanumeric() || b"/_+-".contains(&c))),
            "请选择国家或地区和发布时区"
        );
        let n = self.conn().execute(
            "UPDATE account SET country=nullif(?2,''), publish_zone=nullif(?3,'')
             WHERE id=?1 AND removed_at IS NULL",
            params![id, country, zone],
        )?;
        anyhow::ensure!(n == 1, "找不到账号");
        Ok(())
    }

    /// Save the stable content or market series label used by operations comparisons.
    pub fn set_account_topic(&self, account_id: &str, topic: &str) -> Result<()> {
        let topic = topic.trim();
        anyhow::ensure!(topic.chars().count() <= 120, "运营主题不能超过 120 个字");
        let n = self.conn().execute(
            "UPDATE account SET topic=?2 WHERE id=?1 AND removed_at IS NULL",
            params![account_id, topic],
        )?;
        anyhow::ensure!(n == 1, "找不到账号");
        Ok(())
    }

    pub fn remote_addrs(&self) -> Result<Vec<String>> {
        Ok(self
            .device_metas()?
            .into_values()
            .filter_map(|m| m.remote_addr)
            .collect())
    }
}
