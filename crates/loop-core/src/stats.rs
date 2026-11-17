//! Key numbers read off the screen (table `snapshot`) and「比平时」(vs. the account's usual).
//!
//! Rules (MVP §3 / PLAN D2): a post's「比平时」= its engagement ÷ the median of the account's
//! last 20 posts. Missing reads keep the previous snapshot; we never invent numbers.

use crate::Store;
use crate::runlog::now_ms;
use anyhow::{Result, bail};
use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct PostStat {
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub likes: Option<i64>,
    #[serde(default)]
    pub comments: Option<i64>,
    #[serde(default)]
    pub saves: Option<i64>,
    #[serde(default)]
    pub views: Option<i64>,
}

impl PostStat {
    /// Engagement used for comparisons: likes + comments + saves (what the profile shows).
    pub fn engagement(&self) -> Option<i64> {
        let parts = [self.likes, self.comments, self.saves];
        if parts.iter().all(Option::is_none) {
            return None;
        }
        Some(parts.iter().flatten().sum())
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Snapshot {
    pub account_id: String,
    pub at: i64,
    pub followers: Option<i64>,
    pub posts: Vec<PostStat>,
}

/// Save a snapshot. Refuses an empty read (no followers and no posts), so a failed read never
/// overwrites good data with nothing.
pub fn save_snapshot(store: &Store, account_id: &str, followers: Option<i64>, posts: &[PostStat]) -> Result<i64> {
    if followers.is_none() && posts.is_empty() {
        bail!("empty read, snapshot not saved");
    }
    let at = now_ms();
    store.conn().execute(
        "INSERT OR REPLACE INTO snapshot(account_id, at, followers, posts) VALUES (?1, ?2, ?3, ?4)",
        params![account_id, at, followers, serde_json::to_string(posts)?],
    )?;
    if let Some(f) = followers {
        store.conn().execute(
            "UPDATE account SET kpis = json_set(kpis, '$.followers', ?2, '$.followers_at', ?3) WHERE id = ?1",
            params![account_id, f, at],
        )?;
    }
    Ok(at)
}

pub fn latest(store: &Store, account_id: &str) -> Result<Option<Snapshot>> {
    Ok(store
        .conn()
        .query_row(
            "SELECT at, followers, posts FROM snapshot WHERE account_id=?1 ORDER BY at DESC LIMIT 1",
            params![account_id],
            |r| Ok((r.get::<_, i64>(0)?, r.get::<_, Option<i64>>(1)?, r.get::<_, String>(2)?)),
        )
        .optional()?
        .map(|(at, followers, posts)| Snapshot {
            account_id: account_id.into(),
            at,
            followers,
            posts: serde_json::from_str(&posts).unwrap_or_default(),
        }))
}

/// Median of the values, `None` if empty.
pub fn median(mut v: Vec<i64>) -> Option<f64> {
    if v.is_empty() {
        return None;
    }
    v.sort_unstable();
    let n = v.len();
    Some(if n % 2 == 1 { v[n / 2] as f64 } else { (v[n / 2 - 1] + v[n / 2]) as f64 / 2.0 })
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VsUsual {
    pub title: String,
    pub engagement: Option<i64>,
    /// engagement ÷ median of the other recent posts; `None` without a baseline.
    pub ratio: Option<f64>,
}

/// 「比平时」for each post in the latest snapshot, against the median of up to 20 recent posts
/// (the post itself excluded). A zero median gives no ratio rather than infinity.
pub fn vs_usual(posts: &[PostStat]) -> Vec<VsUsual> {
    let recent: Vec<(usize, i64)> = posts.iter().take(20).enumerate().filter_map(|(i, p)| p.engagement().map(|e| (i, e))).collect();
    posts
        .iter()
        .enumerate()
        .map(|(i, p)| {
            let others: Vec<i64> = recent.iter().filter(|(j, _)| *j != i).map(|(_, e)| *e).collect();
            let base = if others.len() >= 3 { median(others) } else { None };
            let ratio = match (p.engagement(), base) {
                (Some(e), Some(b)) if b > 0.0 => Some((e as f64 / b * 10.0).round() / 10.0),
                _ => None,
            };
            VsUsual { title: p.title.clone(), engagement: p.engagement(), ratio }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn post(t: &str, likes: i64) -> PostStat {
        PostStat { title: t.into(), likes: Some(likes), ..Default::default() }
    }

    #[test]
    fn medians_and_ratios() {
        assert_eq!(median(vec![]), None);
        assert_eq!(median(vec![3, 1, 2]), Some(2.0));
        assert_eq!(median(vec![4, 1, 2, 3]), Some(2.5));
        let posts = vec![post("爆", 300), post("a", 10), post("b", 20), post("c", 30), post("d", 0)];
        let v = vs_usual(&posts);
        // others of 爆: [10,20,30,0] -> median 15 -> 20x
        assert_eq!(v[0].ratio, Some(20.0));
        // others of a: [300,20,30,0] -> median 25 -> 0.4x
        assert_eq!(v[1].ratio, Some(0.4));
        // too few posts -> no baseline
        assert!(vs_usual(&[post("x", 1), post("y", 2)]).iter().all(|p| p.ratio.is_none()));
        // zero baseline -> no ratio
        assert!(vs_usual(&[post("x", 5), post("a", 0), post("b", 0), post("c", 0)])[0].ratio.is_none());
    }

    #[test]
    fn snapshots_round_trip_and_refuse_empty() {
        let s = Store::memory().unwrap();
        s.conn()
            .execute_batch(
                "INSERT INTO persona(id, name) VALUES ('p', 'x');
                 INSERT INTO phone(id, name, region, endpoint) VALUES ('B', 'B', 'cn', 'adb:x');
                 INSERT INTO account(id, phone_id, persona_id, platform, handle) VALUES ('a1', 'B', 'p', 'xhs', '@x');",
            )
            .unwrap();
        assert!(save_snapshot(&s, "a1", None, &[]).is_err());
        save_snapshot(&s, "a1", Some(8), &[post("夏天", 12)]).unwrap();
        let snap = latest(&s, "a1").unwrap().unwrap();
        assert_eq!(snap.followers, Some(8));
        assert_eq!(snap.posts[0].likes, Some(12));
        let f: i64 = s.conn().query_row("SELECT json_extract(kpis, '$.followers') FROM account WHERE id='a1'", [], |r| r.get(0)).unwrap();
        assert_eq!(f, 8);
    }
}
