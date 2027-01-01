//! When jobs run: schedules, quiet hours and phone time zones.
//!
//! Schedule strings (job.schedule):
//! - `manual` — only when triggered (e.g. the send run after the user confirms)
//! - `every 2h` / `every 30m jitter 5m` — fixed interval, plus up to `jitter` random delay
//! - `at 07:30,19:30` / `at 07:30 jitter 10m` — fixed local times on the phone's time zone
//!
//! Time zones are fixed UTC offsets (no daylight saving). That is exact for China, which is
//! the MVP; overseas phones need a real tz database later.

use anyhow::Context;
use anyhow::{Result, bail};
use loop_storage::{Store, new_id};
use rusqlite::params;
use std::time::Duration;

/// Accepts `1500` (ms), `"1500ms"`, `"2s"`, `"1.5s"`, `"3m"`, `"2h"` (up to 7 days).
pub fn parse_duration(s: &str) -> Result<Duration> {
    let s = s.trim();
    let (num, unit) = match s.find(|c: char| c.is_ascii_alphabetic()) {
        Some(i) => s.split_at(i),
        None => (s, "ms"),
    };
    let v: f64 = num
        .trim()
        .parse()
        .with_context(|| format!("bad duration {s:?}"))?;
    let ms = match unit {
        "ms" => v,
        "s" => v * 1000.0,
        "m" => v * 60_000.0,
        "h" => v * 3_600_000.0,
        _ => bail!("bad duration unit in {s:?} (use ms, s, m or h)"),
    };
    if !(0.0..=7.0 * 86_400_000.0).contains(&ms) {
        bail!("duration out of range: {s:?}");
    }
    Ok(Duration::from_millis(ms as u64))
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Event {
    pub kind: String,
    pub run_id: Option<String>,
    pub phone_id: String,
    pub detail: String,
}

pub const DAY_MS: i64 = 86_400_000;
const MIN_MS: i64 = 60_000;

#[derive(Debug, Clone, PartialEq)]
pub enum Schedule {
    Manual,
    Every { period_ms: i64, jitter_ms: i64 },
    At { minutes: Vec<u32>, jitter_ms: i64 },
}

impl Schedule {
    pub fn parse(s: &str) -> Result<Schedule> {
        let s = s.trim();
        if s.is_empty() || s == "manual" {
            return Ok(Schedule::Manual);
        }
        let (main, jitter_ms) = match s.split_once(" jitter ") {
            Some((m, j)) => (m.trim(), parse_duration(j)?.as_millis() as i64),
            None => (s, 0),
        };
        if let Some(rest) = main.strip_prefix("every ") {
            let period_ms = parse_duration(rest)?.as_millis() as i64;
            if period_ms <= 0 {
                bail!("schedule period must be positive: {s:?}");
            }
            return Ok(Schedule::Every {
                period_ms,
                jitter_ms,
            });
        }
        if let Some(rest) = main.strip_prefix("at ") {
            let mut minutes = rest
                .split(',')
                .map(|t| parse_hhmm(t.trim()))
                .collect::<Result<Vec<_>>>()?;
            if minutes.is_empty() {
                bail!("schedule needs at least one time: {s:?}");
            }
            minutes.sort_unstable();
            minutes.dedup();
            return Ok(Schedule::At { minutes, jitter_ms });
        }
        bail!(
            "bad schedule {s:?} (use `manual`, `every 2h`, `at 07:30,19:30`, optionally `jitter 5m`)"
        )
    }

    /// Next run time strictly after `now_ms`. `roll` in [0, 1) picks the jitter.
    pub fn next_after(&self, now_ms: i64, tz_offset_min: i32, roll: f64) -> Option<i64> {
        let jitter = |j: i64| (roll.clamp(0.0, 0.999_999) * j as f64) as i64;
        match self {
            Schedule::Manual => None,
            Schedule::Every {
                period_ms,
                jitter_ms,
            } => Some(now_ms + period_ms + jitter(*jitter_ms)),
            Schedule::At { minutes, jitter_ms } => {
                let off = tz_offset_min as i64 * MIN_MS;
                let local = now_ms + off;
                let day = local.div_euclid(DAY_MS) * DAY_MS;
                for d in 0..2 {
                    for m in minutes {
                        let cand = day + d * DAY_MS + *m as i64 * MIN_MS;
                        if cand > local {
                            return Some(cand - off + jitter(*jitter_ms));
                        }
                    }
                }
                None
            }
        }
    }
}

pub fn parse_hhmm(s: &str) -> Result<u32> {
    let (h, m) = s
        .split_once(':')
        .ok_or_else(|| anyhow::anyhow!("bad time {s:?} (want HH:MM)"))?;
    let (h, m): (u32, u32) = (h.trim().parse()?, m.trim().parse()?);
    if h > 23 || m > 59 {
        bail!("bad time {s:?}");
    }
    Ok(h * 60 + m)
}

/// If `now` falls in the phone's quiet window (local `from`..`to` minutes, may wrap past
/// midnight), the time it ends; otherwise `None`.
pub fn quiet_until(now_ms: i64, tz_offset_min: i32, from: u32, to: u32) -> Option<i64> {
    if from == to {
        return None;
    }
    let off = tz_offset_min as i64 * MIN_MS;
    let local = now_ms + off;
    let m = (local.rem_euclid(DAY_MS) / MIN_MS) as u32;
    let inside = if from < to {
        m >= from && m < to
    } else {
        m >= from || m < to
    };
    if !inside {
        return None;
    }
    let mut end = local.div_euclid(DAY_MS) * DAY_MS + to as i64 * MIN_MS;
    if end <= local {
        end += DAY_MS;
    }
    Some(end - off)
}

/// UTC offset in minutes for a time zone name or `+08:00` / `UTC+8` / `GMT-5`.
pub fn tz_offset_min(tz: &str) -> i32 {
    let t = tz.trim();
    let named = match t {
        "Asia/Shanghai" | "Asia/Chongqing" | "Asia/Hong_Kong" | "Asia/Macau" | "Asia/Taipei"
        | "Asia/Singapore" | "Asia/Kuala_Lumpur" | "Asia/Manila" | "PRC" => Some(480),
        "Asia/Tokyo" | "Asia/Seoul" => Some(540),
        "Asia/Bangkok" | "Asia/Jakarta" | "Asia/Ho_Chi_Minh" => Some(420),
        "Asia/Dubai" => Some(240),
        "Europe/London" | "UTC" | "Etc/UTC" | "GMT" => Some(0),
        "Europe/Paris" | "Europe/Berlin" | "Europe/Madrid" | "Europe/Rome" => Some(60),
        "America/New_York" => Some(-300),
        "America/Chicago" => Some(-360),
        "America/Denver" => Some(-420),
        "America/Los_Angeles" => Some(-480),
        _ => None,
    };
    if let Some(o) = named {
        return o;
    }
    let rest = t.trim_start_matches("UTC").trim_start_matches("GMT");
    let (sign, body) = match rest.chars().next() {
        Some('+') => (1, &rest[1..]),
        Some('-') => (-1, &rest[1..]),
        _ => {
            log::warn!("unknown time zone {tz:?}, assuming Asia/Shanghai");
            return 480;
        }
    };
    let (h, m) = body.split_once(':').unwrap_or((body, "0"));
    match (h.parse::<i32>(), m.parse::<i32>()) {
        (Ok(h), Ok(m)) if h <= 14 && m < 60 => sign * (h * 60 + m),
        _ => {
            log::warn!("unknown time zone {tz:?}, assuming Asia/Shanghai");
            480
        }
    }
}

/// The headless worker and standalone loopd share the same scheduling transaction.
pub fn schedule_due(
    store: &Store,
    now: i64,
    version_of: impl Fn(&str) -> u32,
) -> Result<Vec<Event>> {
    let mut events = Vec::new();
    type ScheduledJob = (
        String,
        String,
        String,
        String,
        i64,
        Option<i64>,
        String,
        String,
    );
    let jobs: Vec<ScheduledJob> = {
        let c = store.conn();
        let mut stmt = c.prepare(
                "SELECT j.id, j.account_id, j.skill_id, j.schedule, j.priority, j.next_at, a.phone_id, p.timezone
                 FROM job j JOIN account a ON a.id = j.account_id JOIN phone p ON p.id = a.phone_id
                 WHERE (j.next_at IS NULL OR j.next_at<=?1) AND j.enabled = 1
                   AND (j.skill_id NOT IN ('xhs.morning_check','xhs.reply_comments','xhs.warmup','xhs.publish')
                        OR (j.mcp_call IS NOT NULL AND j.mcp_call <> 'null'))
                   AND a.status != 'paused' AND a.removed_at IS NULL AND p.removed_at IS NULL",
            )?;
        stmt.query_map([now], |r| {
            Ok((
                r.get(0)?,
                r.get(1)?,
                r.get(2)?,
                r.get(3)?,
                r.get(4)?,
                r.get(5)?,
                r.get(6)?,
                r.get(7)?,
            ))
        })?
        .collect::<Result<_, _>>()?
    };
    for (id, account_id, skill_id, sched, priority, next_at, phone_id, zone) in jobs {
        let schedule = match Schedule::parse(&sched) {
            Ok(s) => s,
            Err(e) => {
                log::warn!("job {id}: {e:#}");
                continue;
            }
        };
        let tz = tz_offset_min(&zone);
        let next = match (&schedule, next_at) {
            (Schedule::Every { .. }, None) => Some(now),
            _ => schedule.next_after(now, tz, rand::random()),
        };
        if next_at.is_none() && next.is_none() {
            continue;
        }
        let version = if next_at.is_none() {
            0
        } else if skill_id.starts_with("sma.") {
            1
        } else {
            version_of(&skill_id)
        };
        let mut conn = store.conn();
        let tx = conn.transaction()?;
        // Recheck the exact schedule and asset binding after reading the skill file.
        let advanced = tx.execute("UPDATE job SET next_at=?2 WHERE id=?1 AND next_at IS ?3 AND enabled=1
                AND schedule=?4 AND skill_id=?5 AND priority=?6 AND account_id=?7 AND EXISTS(
                SELECT 1 FROM account a JOIN phone p ON a.phone_id=p.id WHERE a.id=?7 AND p.id=?8
                AND p.timezone=?9 AND a.status!='paused' AND a.removed_at IS NULL AND p.removed_at IS NULL)",
                params![id,next,next_at,sched,skill_id,priority,account_id,phone_id,zone])?;
        if advanced == 0 {
            continue;
        }
        if let Some(at) = next_at {
            let run = new_id("run");
            let inserted = tx.execute("INSERT INTO run(id,job_id,account_id,phone_id,skill_id,skill_version,priority,status,planned_at)
                    SELECT ?1,?2,?3,?4,?5,?6,?7,'queued',?8 WHERE NOT EXISTS(
                        SELECT 1 FROM run WHERE job_id=?2 AND status IN ('queued','running','yielded'))",
                    params![run,id,account_id,phone_id,skill_id,version,priority,at])?;
            if inserted == 1 {
                events.push(Event {
                    kind: "queued".into(),
                    run_id: Some(run),
                    phone_id,
                    detail: skill_id,
                });
            }
        }
        tx.commit()?;
    }
    Ok(events)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 2026-11-17 00:00 Asia/Shanghai, in UTC ms.
    const MIDNIGHT_CN: i64 = 1_794_844_800_000;
    fn cn(h: i64, m: i64) -> i64 {
        MIDNIGHT_CN + h * 3_600_000 + m * MIN_MS
    }

    #[test]
    fn parses_schedules() {
        assert_eq!(Schedule::parse("manual").unwrap(), Schedule::Manual);
        assert_eq!(
            Schedule::parse("every 2h").unwrap(),
            Schedule::Every {
                period_ms: 7_200_000,
                jitter_ms: 0
            }
        );
        assert_eq!(
            Schedule::parse("every 30m jitter 5m").unwrap(),
            Schedule::Every {
                period_ms: 1_800_000,
                jitter_ms: 300_000
            }
        );
        assert_eq!(
            Schedule::parse("at 19:30,07:30").unwrap(),
            Schedule::At {
                minutes: vec![450, 1170],
                jitter_ms: 0
            }
        );
        assert!(Schedule::parse("at 25:00").is_err());
        assert!(Schedule::parse("sometimes").is_err());
    }

    #[test]
    fn next_fixed_time_in_phone_zone() {
        let s = Schedule::parse("at 07:30,19:30").unwrap();
        assert_eq!(s.next_after(cn(6, 0), 480, 0.0), Some(cn(7, 30)));
        assert_eq!(s.next_after(cn(7, 30), 480, 0.0), Some(cn(19, 30)));
        assert_eq!(s.next_after(cn(20, 0), 480, 0.0), Some(cn(24 + 7, 30)));
        let j = Schedule::parse("at 07:30 jitter 10m").unwrap();
        assert_eq!(j.next_after(cn(6, 0), 480, 0.5), Some(cn(7, 35)));
        let e = Schedule::parse("every 2h").unwrap();
        assert_eq!(e.next_after(1000, 480, 0.0), Some(1000 + 7_200_000));
        assert_eq!(Schedule::Manual.next_after(1000, 480, 0.0), None);
    }

    #[test]
    fn quiet_hours_wrap_midnight() {
        let (from, to) = (parse_hhmm("00:30").unwrap(), parse_hhmm("07:00").unwrap());
        assert_eq!(quiet_until(cn(3, 0), 480, from, to), Some(cn(7, 0)));
        assert_eq!(quiet_until(cn(8, 0), 480, from, to), None);
        let (from, to) = (parse_hhmm("23:00").unwrap(), parse_hhmm("07:00").unwrap());
        assert_eq!(quiet_until(cn(23, 30), 480, from, to), Some(cn(24 + 7, 0)));
        assert_eq!(quiet_until(cn(6, 59), 480, from, to), Some(cn(7, 0)));
        assert_eq!(quiet_until(cn(12, 0), 480, 600, 600), None);
    }

    #[test]
    fn time_zones() {
        assert_eq!(tz_offset_min("Asia/Shanghai"), 480);
        assert_eq!(tz_offset_min("America/Los_Angeles"), -480);
        assert_eq!(tz_offset_min("+05:30"), 330);
        assert_eq!(tz_offset_min("UTC-3"), -180);
        assert_eq!(tz_offset_min("Mars/Base"), 480);
    }
}
