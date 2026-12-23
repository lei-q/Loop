//! Chat skill loads, independent of message retention and phone flow runs.
use super::AiSkill;
use crate::{Store, runlog::now_ms};
use anyhow::Result;
use rusqlite::params;
use serde::Serialize;
use std::collections::HashMap;

const DAY: i64 = 86_400_000;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Usage {
    pub first_seen_at: i64,
    pub last_used_at: Option<i64>,
    pub total: i64,
    pub calls_7d: i64,
    pub calls_30d: i64,
    pub idle_days: i64,
}

/// Seeing a skill in the catalog starts its clock, without counting a call.
pub fn observe(store: &Store, skills: &[AiSkill]) -> Result<()> {
    let now = now_ms();
    let mut conn = store.conn();
    let tx = conn.transaction()?;
    {
        let mut insert = tx.prepare(
            "INSERT OR IGNORE INTO chat_skill_usage(skill_id, first_seen_at) VALUES (?, ?)",
        )?;
        for k in skills {
            insert.execute(params![k.id, now])?;
        }
    }
    tx.commit()?;
    Ok(())
}

/// Statistics are best effort: a write failure must not interrupt a conversation.
pub fn record(store: &Store, id: &str) {
    if let Err(err) = record_at(store, id, now_ms()) {
        log::warn!("record chat skill usage: {err:#}");
    }
}

fn record_at(store: &Store, id: &str, now: i64) -> Result<()> {
    let mut conn = store.conn();
    let tx = conn.transaction()?;
    tx.execute(
        "INSERT INTO chat_skill_usage(skill_id, first_seen_at, last_used_at, total)
         VALUES (?1, ?2, ?2, 1) ON CONFLICT(skill_id) DO UPDATE SET
         last_used_at = max(coalesce(last_used_at, ?2), ?2), total = total + 1",
        params![id, now],
    )?;
    tx.execute(
        "DELETE FROM chat_skill_call WHERE at <= ?",
        [now - 30 * DAY],
    )?;
    tx.execute(
        "INSERT INTO chat_skill_call VALUES (?, ?)",
        params![id, now],
    )?;
    tx.commit()?;
    Ok(())
}

pub fn forget(store: &Store, id: &str) -> Result<()> {
    store
        .conn()
        .execute("DELETE FROM chat_skill_usage WHERE skill_id = ?", [id])?;
    Ok(())
}

pub fn populate(store: &Store, skills: &mut [AiSkill]) -> Result<()> {
    observe(store, skills)?;
    let stats = snapshot(store, now_ms())?;
    for k in skills {
        k.usage = stats.get(&k.id).cloned();
    }
    Ok(())
}

fn snapshot(store: &Store, now: i64) -> Result<HashMap<String, Usage>> {
    let conn = store.conn();
    let mut stmt = conn.prepare(
        "SELECT u.skill_id, u.first_seen_at, u.last_used_at, u.total,
                coalesce(r.week, 0), coalesce(r.month, 0)
         FROM chat_skill_usage u LEFT JOIN (
            SELECT skill_id, sum(at > ?1) AS week, count(*) AS month
            FROM chat_skill_call WHERE at > ?2 GROUP BY skill_id
         ) r USING(skill_id)",
    )?;
    let rows = stmt.query_map(params![now - 7 * DAY, now - 30 * DAY], |row| {
        let first_seen_at = row.get(1)?;
        let last_used_at: Option<i64> = row.get(2)?;
        Ok((
            row.get(0)?,
            Usage {
                first_seen_at,
                last_used_at,
                total: row.get(3)?,
                calls_7d: row.get(4)?,
                calls_30d: row.get(5)?,
                idle_days: (now - last_used_at.unwrap_or(first_seen_at)).max(0) / DAY,
            },
        ))
    })?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rolling_windows_keep_totals_and_reset_on_removal() -> Result<()> {
        let s = Store::memory()?;
        let now = 100 * DAY;
        for at in [now - 30 * DAY, now - 7 * DAY, now, now] {
            record_at(&s, "user:a", at)?;
        }
        record_at(&s, "a", now)?;
        let stats = snapshot(&s, now)?;
        let a = &stats["user:a"];
        assert_eq!((a.total, a.calls_7d, a.calls_30d), (4, 2, 3));
        assert_eq!(serde_json::to_value(a)?["calls7d"], 2);
        let later = snapshot(&s, now + 30 * DAY)?;
        let old = &later["user:a"];
        assert_eq!(
            (old.calls_30d, old.idle_days, old.last_used_at),
            (0, 30, Some(now))
        );
        forget(&s, "user:a")?;
        record_at(&s, "user:a", now)?;
        assert_eq!(snapshot(&s, now)?["user:a"].calls_30d, 1);
        assert_eq!(snapshot(&s, now)?["a"].total, 1);
        Ok(())
    }

    #[test]
    fn observing_never_used_skills_preserves_first_seen() -> Result<()> {
        let s = Store::memory()?;
        let mut skills =
            [
                crate::chat::parse_ai_skill("x", "---\nname: X\ndescription: test\n---\nbody")
                    .unwrap(),
            ];
        populate(&s, &mut skills)?;
        let first = skills[0].usage.as_ref().unwrap().first_seen_at;
        observe(&s, &skills)?;
        let later = snapshot(&s, first + 30 * DAY)?;
        let x = &later["x"];
        assert_eq!((x.total, x.last_used_at, x.idle_days), (0, None, 30));
        Ok(())
    }
}
