//! Key numbers read off the screen (table `snapshot`) and「比平时」(vs. the account's usual).
//!
//! Rules (MVP §3 / PLAN D2): a post's「比平时」= its engagement ÷ the median of the account's
//! last 20 posts. Missing reads keep the previous snapshot; we never invent numbers.

use anyhow::{Result, bail};
use loop_storage::Store;
use loop_storage::now_ms;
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exposure: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub followers_gained: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub published_at: Option<i64>,
    /// When these numbers were read (ms). A read that only reached the newest posts leaves the older ones as they were, and
    /// this says how old they are. `None`: read at the snapshot's own time (every snapshot before this field).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub read_at: Option<i64>,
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

/// Posts kept from before that this read did not reach are dropped once they are older than this.
const CARRY_MAX_AGE_MS: i64 = 90 * 24 * 3_600_000;
/// The most posts a snapshot holds.
const POSTS_MAX: usize = 200;

/// This read's posts first (in the order read, stamped `now`), then those of the previous snapshot it did not reach, with
/// the time they were read. The daily read looks at the newest ten; without this the posts further down would vanish from
/// the 运营空间 the moment a shorter read followed a full one. Prefer an observed permalink, with title fallback for legacy reads.
pub fn merge_posts(prev: &[PostStat], prev_at: i64, read: &[PostStat], now: i64) -> Vec<PostStat> {
    let mut out: Vec<PostStat> = read
        .iter()
        .cloned()
        .map(|p| PostStat {
            read_at: Some(now),
            ..p
        })
        .collect();
    for p in prev {
        let at = p.read_at.unwrap_or(prev_at);
        if now - at > CARRY_MAX_AGE_MS
            || out.iter().any(|q| match (&p.source_url, &q.source_url) {
                (Some(a), Some(b)) => a == b,
                _ => q.title.trim() == p.title.trim(),
            })
        {
            continue;
        }
        out.push(PostStat {
            read_at: Some(at),
            ..p.clone()
        });
    }
    out.truncate(POSTS_MAX);
    out
}

/// Save a snapshot. Refuses an empty read (no followers and no posts), so a failed read never
/// overwrites good data with nothing. The posts are merged with the last snapshot's ([`merge_posts`]).
pub fn save_snapshot(
    store: &Store,
    account_id: &str,
    followers: Option<i64>,
    posts: &[PostStat],
) -> Result<i64> {
    save_observation(store, account_id, followers, posts, None)
}

pub fn save_observation(
    store: &Store,
    account_id: &str,
    followers: Option<i64>,
    posts: &[PostStat],
    run_id: Option<&str>,
) -> Result<i64> {
    if followers.is_none() && posts.is_empty() {
        bail!("empty read, snapshot not saved");
    }
    let mut db = store.conn();
    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    if let Some(run) = run_id {
        let bound: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM run r JOIN account a ON a.id=r.account_id
            WHERE r.id=?1 AND a.id=?2 AND a.phone_id=r.phone_id AND a.removed_at IS NULL AND r.status IN ('running','done'))",
            params![run, account_id], |r| r.get(0))?;
        anyhow::ensure!(bound, "采集任务与账号或手机不匹配");
    }
    let mut at = now_ms();
    while tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM snapshot WHERE account_id=?1 AND at=?2)",
        params![account_id, at],
        |r| r.get::<_, bool>(0),
    )? {
        at += 1;
    }
    let merged = match latest_conn(&tx, account_id)? {
        Some(prev) => merge_posts(&prev.posts, prev.at, posts, at),
        None => merge_posts(&[], at, posts, at),
    };
    tx.execute(
        "INSERT INTO snapshot(account_id, at, followers, posts, run_id) VALUES (?1, ?2, ?3, ?4, ?5)",
        params![account_id, at, followers, serde_json::to_string(&merged)?, run_id],
    )?;
    if let Some(f) = followers {
        tx.execute(
            "UPDATE account SET kpis = json_set(kpis, '$.followers', ?2, '$.followers_at', ?3) WHERE id = ?1",
            params![account_id, f, at],
        )?;
    }
    tx.commit()?;
    Ok(at)
}

pub fn latest(store: &Store, account_id: &str) -> Result<Option<Snapshot>> {
    latest_conn(&store.conn(), account_id)
}

fn latest_conn(c: &rusqlite::Connection, account_id: &str) -> Result<Option<Snapshot>> {
    Ok(c.query_row(
        "SELECT at, followers, posts FROM snapshot WHERE account_id=?1 ORDER BY at DESC LIMIT 1",
        params![account_id],
        |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, Option<i64>>(1)?,
                r.get::<_, String>(2)?,
            ))
        },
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
    Some(if n % 2 == 1 {
        v[n / 2] as f64
    } else {
        (v[n / 2 - 1] + v[n / 2]) as f64 / 2.0
    })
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
    let recent: Vec<(usize, i64)> = posts
        .iter()
        .take(20)
        .enumerate()
        .filter_map(|(i, p)| p.engagement().map(|e| (i, e)))
        .collect();
    posts
        .iter()
        .enumerate()
        .map(|(i, p)| {
            let others: Vec<i64> = recent
                .iter()
                .filter(|(j, _)| *j != i)
                .map(|(_, e)| *e)
                .collect();
            let base = if others.len() >= 3 {
                median(others)
            } else {
                None
            };
            let ratio = match (p.engagement(), base) {
                (Some(e), Some(b)) if b > 0.0 => Some((e as f64 / b * 10.0).round() / 10.0),
                _ => None,
            };
            VsUsual {
                title: p.title.clone(),
                engagement: p.engagement(),
                ratio,
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn post(t: &str, likes: i64) -> PostStat {
        PostStat {
            title: t.into(),
            likes: Some(likes),
            ..Default::default()
        }
    }

    #[test]
    fn medians_and_ratios() {
        assert_eq!(median(vec![]), None);
        assert_eq!(median(vec![3, 1, 2]), Some(2.0));
        assert_eq!(median(vec![4, 1, 2, 3]), Some(2.5));
        let posts = vec![
            post("爆", 300),
            post("a", 10),
            post("b", 20),
            post("c", 30),
            post("d", 0),
        ];
        let v = vs_usual(&posts);
        // others of 爆: [10,20,30,0] -> median 15 -> 20x
        assert_eq!(v[0].ratio, Some(20.0));
        // others of a: [300,20,30,0] -> median 25 -> 0.4x
        assert_eq!(v[1].ratio, Some(0.4));
        // too few posts -> no baseline
        assert!(
            vs_usual(&[post("x", 1), post("y", 2)])
                .iter()
                .all(|p| p.ratio.is_none())
        );
        // zero baseline -> no ratio
        assert!(
            vs_usual(&[post("x", 5), post("a", 0), post("b", 0), post("c", 0)])[0]
                .ratio
                .is_none()
        );
    }

    #[test]
    fn a_shorter_read_keeps_the_older_posts_with_the_time_they_were_read() {
        let day = 24 * 3_600_000;
        let t0 = 100 * day;
        // A full read of three posts, then the daily read that only reaches the newest two (one of them with new numbers).
        let first = merge_posts(
            &[],
            t0,
            &[post("新", 5), post("中", 10), post("旧", 30)],
            t0,
        );
        assert!(first.iter().all(|p| p.read_at == Some(t0)));
        let t1 = t0 + 2 * day;
        let second = merge_posts(&first, t0, &[post("新", 9), post("中", 10)], t1);
        assert_eq!(
            second.iter().map(|p| p.title.as_str()).collect::<Vec<_>>(),
            vec!["新", "中", "旧"],
            "this read's first, then what it did not reach"
        );
        assert_eq!(second[0].likes, Some(9), "the new number wins");
        assert_eq!(
            (second[0].read_at, second[2].read_at),
            (Some(t1), Some(t0)),
            "the old one says when it was read"
        );
        // A post not read for 90 days is let go (deleted, or not worth carrying).
        let t2 = t1 + 91 * day;
        let third = merge_posts(&second, t1, &[post("新", 9)], t2);
        assert_eq!(
            third.iter().map(|p| p.title.as_str()).collect::<Vec<_>>(),
            vec!["新"]
        );
        // Snapshots from before the field had no time on the posts: the snapshot's own time stands for it.
        let legacy = merge_posts(&[post("旧", 30)], t0, &[post("新", 1)], t1);
        assert_eq!(legacy[1].read_at, Some(t0));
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
        let f: i64 = s
            .conn()
            .query_row(
                "SELECT json_extract(kpis, '$.followers') FROM account WHERE id='a1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(f, 8);
    }
}
