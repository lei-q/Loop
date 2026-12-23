//! Cross-domain account onboarding and operator commands.
use crate::store::Store;
use anyhow::Result;
use rusqlite::params;
pub use loop_assets::DeviceMeta;

impl Store {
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

    #[test]
    fn persona_links_preserve_account_data_and_detach_independently() {
        let s = Store::memory().unwrap();
        let create = |name: &str| {
            let id = s.add_platform_account("phone", "cn", name, "xhs").unwrap();
            s.set_persona(&id, name, "温柔", &["不露脸".into()], Some("背景"))
                .unwrap();
            id
        };
        let (a, b, c) = (create("甲"), create("乙"), create("丙"));
        let persona = |id: &str| -> String {
            s.conn()
                .query_row("SELECT persona_id FROM account WHERE id=?1", [id], |r| {
                    r.get(0)
                })
                .unwrap()
        };
        let (pa, pb, pc) = (persona(&a), persona(&b), persona(&c));
        assert_ne!(pa, pb);
        crate::assistant::set_goal(&s, &b, "本号目标").unwrap();
        crate::memory::add(&s, &b, "rule", "you", "仅乙", serde_json::json!({})).unwrap();
        let join = [(b.clone(), pb.clone()), (c.clone(), pc.clone())];
        assert!(
            s.change_persona_links(&a, &pa, &[join[0].clone(), (c.clone(), "stale".into())])
                .is_err()
        );
        assert_eq!(persona(&b), pb);
        s.change_persona_links(&a, &pa, &join).unwrap();
        assert_eq!(persona(&b), pa);
        assert_eq!(persona(&c), pa);
        assert_eq!(
            crate::evolution::history(&s, &a).unwrap()["facts"],
            serde_json::json!([])
        );
        assert_eq!(
            crate::evolution::history(&s, &b).unwrap()["facts"][0]["text"],
            "仅乙"
        );
        s.change_persona_links(&a, &pa, &[(a.clone(), pa.clone()), (b.clone(), pa.clone())])
            .unwrap();
        assert_ne!(persona(&a), persona(&b));
        assert_ne!(persona(&b), pa);
        assert_eq!(persona(&c), pa);
        assert_eq!(s.persona_json(&persona(&b)).unwrap()["bio"], "背景");
        s.update_persona(&b, "独立", "简洁", &[], None).unwrap();
        s.set_persona(&a, "重新添加", "", &[], None).unwrap();
        assert_eq!(s.persona_json(&pa).unwrap()["name"], "甲");
        assert_eq!(crate::assistant::goal_of(&s, &b), "本号目标");
        assert_eq!(crate::view::memories(&s, &b).unwrap().len(), 1);
    }

    #[test]
    fn accounts_can_share_a_persona_across_platforms() {
        let s = Store::memory().unwrap();
        let first = s
            .add_platform_account("phone-cn", "cn", "@同一人设的小红书", "xhs")
            .unwrap();
        s.set_persona(&first, "同一人设", "温柔", &["不露脸".to_string()], None)
            .unwrap();
        let second = s
            .add_platform_account("phone-gl", "gl", "@同一人设的海外号", "youtube")
            .unwrap();
        s.assign_persona(&second, &format!("p_{first}")).unwrap();
        s.update_persona(&second, "同一人设", "克制", &[], None)
            .unwrap();
        s.set_account_topic(&first, "周末早午餐").unwrap();

        let rows: Vec<(String, String, String)> = s
            .conn()
            .prepare("SELECT persona_id, p.name, topic FROM account a JOIN persona p ON p.id=a.persona_id ORDER BY a.rowid")
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert_eq!(
            rows,
            vec![
                (format!("p_{first}"), "同一人设".into(), "周末早午餐".into()),
                (format!("p_{first}"), "同一人设".into(), "".into())
            ]
        );
    }
}
