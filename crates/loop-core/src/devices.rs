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

    /// Developer overview of jobs and their latest runs (`loopd job list`).
    pub fn job_overview(&self) -> Result<Vec<String>> {
        let c = self.conn();
        let mut stmt = c.prepare(
            "SELECT j.id, j.account_id, a.phone_id, j.skill_id, j.schedule, j.priority, j.trust, a.status,
                    (SELECT datetime(j.next_at/1000, 'unixepoch', '+8 hours')),
                    (SELECT group_concat(s, ' ') FROM (SELECT status AS s FROM run WHERE job_id=j.id ORDER BY coalesce(started_at, planned_at) DESC LIMIT 5))
             FROM job j JOIN account a ON a.id = j.account_id WHERE a.removed_at IS NULL ORDER BY a.phone_id, j.priority",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(format!(
                "{}  {} @ {}  {}  \"{}\"  p{}  {}  account:{}  next:{}  recent:[{}]",
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, i64>(5)?,
                r.get::<_, String>(6)?,
                r.get::<_, String>(7)?,
                r.get::<_, Option<String>>(8)?.unwrap_or_else(|| "-".into()),
                r.get::<_, Option<String>>(9)?.unwrap_or_default(),
            ))
        })?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    /// Queue a run for a job right now (dev helper; the orchestrator does the same on schedule).
    pub fn queue_job_now(&self, job_id: &str) -> Result<()> {
        let n = self.conn().execute(
            "INSERT INTO run(id, job_id, account_id, phone_id, skill_id, skill_version, priority, status, planned_at, manual)
             SELECT ?2, j.id, j.account_id, a.phone_id, j.skill_id, 0, j.priority, 'queued', ?3, 1
             FROM job j JOIN account a ON a.id = j.account_id WHERE j.id = ?1",
            params![job_id, crate::runlog::new_id("run"), crate::runlog::now_ms()],
        )?;
        anyhow::ensure!(n == 1, "no job {job_id}");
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

    pub fn draft_kind(&self, draft_id: &str) -> Result<String> {
        Ok(self.conn().query_row(
            "SELECT kind FROM draft WHERE id=?1",
            params![draft_id],
            |r| r.get(0),
        )?)
    }

    /// After the user hands a phone back: its「只能由你」asks are considered handled.
    pub fn resolve_human_asks(&self, phone_id: &str) -> Result<()> {
        let ids: Vec<String> = {
            let c = self.conn();
            let mut st = c.prepare("SELECT id FROM ask WHERE phone_id=?1 AND status='open' AND kind IN ('verify','pay','face','login')")?;
            st.query_map(params![phone_id], |r| r.get(0))?
                .collect::<Result<_, _>>()?
        };
        for id in ids {
            crate::orchestrator::resolve_ask(self, &id)?;
        }
        Ok(())
    }

    /// 添加手机 + 号 (首次使用). Region is fixed at creation.
    pub fn add_phone_account(&self, serial: &str, region: &str, handle: &str) -> Result<String> {
        self.add_platform_account(serial, region, handle, "xhs")
    }

    pub fn add_platform_account(
        &self,
        serial: &str,
        region: &str,
        handle: &str,
        platform: &str,
    ) -> Result<String> {
        crate::social::platform(platform)?;
        anyhow::ensure!(!serial.trim().is_empty(), "请选择手机");
        anyhow::ensure!(region == "cn" || region == "gl", "区域只能是国内或海外");
        let handle = handle.trim();
        anyhow::ensure!(!handle.is_empty(), "需要填账号名");
        crate::manage::revive_phone(self, serial, "", region)?;
        if let Some(id) = crate::manage::revive_account(self, serial, handle, platform)? {
            return Ok(id);
        }
        let c = self.conn();
        c.execute(
            "INSERT OR IGNORE INTO phone(id, name, region, endpoint, timezone) VALUES (?1, ?1, ?2, ?3, ?4)",
            params![serial, region, format!("adb:{serial}"), if region == "cn" { "Asia/Shanghai" } else { "America/Los_Angeles" }],
        )?;
        let id = format!(
            "acc_{}",
            crate::runlog::new_id("x").trim_start_matches("x_")
        );
        c.execute(
            "INSERT OR IGNORE INTO persona(id, name) VALUES ('dev', 'dev')",
            [],
        )?;
        c.execute(
            "INSERT INTO account(id, phone_id, persona_id, platform, handle) VALUES (?1, ?2, 'dev', ?4, ?3)",
            params![id, serial, handle, platform],
        )?;
        Ok(id)
    }

    /// Open「需要你」(dev helper).
    pub fn open_asks(&self) -> Result<Vec<String>> {
        let c = self.conn();
        let mut stmt = c.prepare("SELECT id, kind, coalesce(account_id,'-'), title, body FROM ask WHERE status='open' ORDER BY created_at")?;
        let rows = stmt.query_map([], |r| {
            Ok(format!(
                "{}  [{}] @{}  {}  {}",
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?
            ))
        })?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    /// Give an account its own persona (name, voice, bottom lines; 人物背景 when `bio` is
    /// given, else the one it had).
    pub fn set_persona(
        &self,
        account_id: &str,
        name: &str,
        voice: &str,
        rules: &[String],
        bio: Option<&str>,
    ) -> Result<()> {
        let pid = format!("p_{account_id}");
        let c = self.conn();
        let bio = match bio {
            Some(b) => b.trim().to_string(),
            None => c
                .query_row("SELECT p.bio FROM account a JOIN persona p ON p.id = a.persona_id WHERE a.id=?1", params![account_id], |r| r.get(0))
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
        Ok(())
    }

    /// Set quiet hours on every phone (dev helper).
    pub fn set_quiet_all(&self, from: &str, to: &str) -> Result<()> {
        crate::schedule::parse_hhmm(from)?;
        crate::schedule::parse_hhmm(to)?;
        self.conn().execute(
            "UPDATE phone SET quiet_from=?1, quiet_to=?2",
            params![from, to],
        )?;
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn upsert_roundtrip() {
        let s = Store::memory().unwrap();
        let mut m = DeviceMeta {
            serial: "abc".into(),
            alias: "一号机".into(),
            ..Default::default()
        };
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
