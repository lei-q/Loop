//! When jobs run: schedules, quiet hours and phone time zones.
//!
//! Schedule strings (job.schedule):
//! - `manual` — only when triggered (e.g. the send run after the user confirms)
//! - `every 2h` / `every 30m jitter 5m` — fixed interval, plus up to `jitter` random delay
//! - `at 07:30,19:30` / `at 07:30 jitter 10m` — fixed local times on the phone's time zone
//!
//! Time zones are fixed UTC offsets (no daylight saving). That is exact for China, which is
//! the MVP; overseas phones need a real tz database later.

use crate::skill::parse_duration;
use anyhow::{Result, bail};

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
