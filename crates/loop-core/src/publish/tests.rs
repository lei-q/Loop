use super::*;
use crate::stats::{PostStat, save_snapshot};

fn store() -> (Store, String) {
    let s = Store::memory().unwrap();
    s.conn()
        .execute_batch(
            "INSERT INTO persona(id, name) VALUES ('p', '树语');
             INSERT INTO phone(id, name, region, endpoint) VALUES ('B', 'B', 'cn', 'adb:x');
             INSERT INTO account(id, phone_id, persona_id, platform, handle) VALUES ('a1', 'B', 'p', 'xhs', '@a1');
             INSERT INTO account(id, phone_id, persona_id, platform, handle) VALUES ('a2', 'B', 'p', 'xhs', '@a2');",
        )
        .unwrap();
    let dir = std::env::temp_dir().join(format!(
        "loop-pub-{}-{}",
        std::process::id(),
        rand::random::<u32>()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let f = dir.join("a.jpg");
    std::fs::write(&f, b"x").unwrap();
    (s, f.to_string_lossy().into_owned())
}

fn draft(s: &Store, acc: &str, file: &str) -> (String, String) {
    let c = create(s, acc, &[file.to_string()], "周末公园").unwrap();
    let d = propose_caption(s, &c, "周末去公园野餐啦", "阳光很好～\n#周末").unwrap();
    (c, d)
}

#[test]
fn create_validates_media() {
    let (s, f) = store();
    assert!(create(&s, "a1", &[], "x").is_err());
    assert!(create(&s, "a1", &["/nope.jpg".into()], "x").is_err());
    assert!(create(&s, "a1", &[f.clone(), "/x/v.mp4".into()], "x").is_err());
    let id = create(&s, "a1", &[f], "x").unwrap();
    assert_eq!(get(&s, &id).unwrap().kind, "image");
}

#[test]
fn confirm_schedules_with_gap_on_the_same_phone_and_flags_long_slips() {
    let (s, f) = store();
    let t0 = now_ms() + 3_600_000;
    let (c1, d1) = draft(&s, "a1", &f);
    let first = confirm(&s, &d1, None, Some("改过的正文"), Some(t0)).unwrap();
    assert_eq!(first.planned_at, t0);
    assert!(first.notice.is_none());
    let content = get(&s, &c1).unwrap();
    assert_eq!(
        (content.status.as_str(), content.body.as_str()),
        ("scheduled", "改过的正文")
    );
    // the queued publish run carries the post
    let cp: String = s
        .conn()
        .query_row(
            "SELECT checkpoint FROM run WHERE id=?1",
            [&first.run_id],
            |r| r.get(0),
        )
        .unwrap();
    let cp: Value = serde_json::from_str(&cp).unwrap();
    assert_eq!(cp["send"]["target"], c1.as_str());
    assert_eq!(cp["send"]["content"]["body"], "改过的正文");
    // same phone, other account, 5 min later -> moved to +20 min (slip 15 min, no notice)
    let (_, d2) = draft(&s, "a2", &f);
    let second = confirm(&s, &d2, None, None, Some(t0 + 5 * 60_000)).unwrap();
    assert_eq!(second.planned_at, t0 + MIN_GAP_MS);
    assert!(second.notice.is_none());
    // a third at the same wish slips 35 min -> notice
    let (_, d3) = draft(&s, "a1", &f);
    let third = confirm(&s, &d3, None, None, Some(t0 + 5 * 60_000)).unwrap();
    assert_eq!(third.planned_at, t0 + 2 * MIN_GAP_MS);
    assert!(third.notice.is_some());
    // edited caption became an example
    let n: i64 = s
        .conn()
        .query_row(
            "SELECT count(*) FROM memory WHERE kind='example' AND account_id='a1'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(n, 1);
    assert!(
        confirm(&s, &d1, None, None, None).is_err(),
        "already handled"
    );
}

#[test]
fn caption_limits() {
    let (s, f) = store();
    let (_, d) = draft(&s, "a1", &f);
    assert!(
        confirm(
            &s,
            &d,
            Some("这是一个明显超过二十个字的标题这是一个明显超过二十个字"),
            None,
            None
        )
        .is_err()
    );
}

#[test]
fn hot_when_new_post_outpaces_usual_and_watch_ends() {
    let (s, f) = store();
    s.conn().execute_batch("UPDATE account SET status='ok' WHERE id='a1'; INSERT INTO skill(id, app) VALUES ('xhs.reply_comments', 'x'); INSERT INTO job(id, account_id, skill_id, schedule, priority) VALUES ('jr', 'a1', 'xhs.reply_comments', 'every 2h', 20);").unwrap();
    let (c, d) = draft(&s, "a1", &f);
    confirm(&s, &d, None, None, None).unwrap();
    published(&s, &c).unwrap();
    let watch: i64 = s
        .conn()
        .query_row(
            "SELECT COUNT(*) FROM job WHERE account_id='a1' AND skill_id='xhs.read_stats'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(
        watch, 0,
        "publishing must not start an unauthorized stats job"
    );
    // Usual posts ~48 engagement/day = 2/hour; the new one has 40 in its first 15 min.
    let post = |t: &str, likes| PostStat {
        title: t.into(),
        likes: Some(likes),
        ..Default::default()
    };
    save_snapshot(
        &s,
        "a1",
        Some(100),
        &[
            post("周末去公园野餐啦", 40),
            post("a", 48),
            post("b", 40),
            post("c", 60),
        ],
    )
    .unwrap();
    let r = check_hot(&s, "a1").unwrap().unwrap();
    assert!(r > HOT_RATIO, "{r}");
    let (st, note): (String, String) = s
        .conn()
        .query_row(
            "SELECT status, status_note FROM account WHERE id='a1'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!(st, "hot");
    assert!(note.contains("建议关注评论"));
    let (sched, prio): (String, i64) = s
        .conn()
        .query_row(
            "SELECT schedule, priority FROM job WHERE id='jr'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!((sched.as_str(), prio), ("every 2h", 20));
    // After the window, the watch ends and the account cools down.
    s.conn()
        .execute("UPDATE content SET watch_until=1 WHERE id=?1", [&c])
        .unwrap();
    assert!(check_hot(&s, "a1").unwrap().is_none());
    let st: String = s
        .conn()
        .query_row("SELECT status FROM account WHERE id='a1'", [], |r| r.get(0))
        .unwrap();
    assert_eq!(st, "ok");
    let sched: String = s
        .conn()
        .query_row("SELECT schedule FROM job WHERE id='jr'", [], |r| r.get(0))
        .unwrap();
    assert_eq!(sched, "every 2h");
}

#[test]
fn cancel_restores_review_with_edits_and_keeps_started_runs_intact() {
    let (s, f) = store();
    let (id, d) = draft(&s, "a1", &f);
    let first = confirm(&s, &d, Some("改好的标题"), Some("改好的正文"), None).unwrap();
    let later = now_ms() + 3_600_000;
    crate::tasks::delay_run(&s, &first.run_id, later).unwrap();
    assert_eq!(get(&s, &id).unwrap().planned_at, Some(later));
    crate::tasks::cancel_run(&s, &first.run_id).unwrap();
    assert!(cancel(&s, &id).is_err());
    let pending = crate::view::drafts(&s).unwrap();
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].context["title"], "改好的标题");
    assert_eq!(pending[0].text, "改好的正文");
    assert!(confirm(&s, &d, None, None, None).is_err());
    let second = confirm(&s, &pending[0].id, None, None, None).unwrap();
    s.conn()
        .execute(
            "UPDATE run SET status='running' WHERE id=?1",
            [&second.run_id],
        )
        .unwrap();
    assert!(cancel(&s, &id).is_err());
    assert_eq!(get(&s, &id).unwrap().status, "scheduled");
    assert!(crate::view::drafts(&s).unwrap().is_empty());
}

#[test]
fn normal_pace_is_not_hot_and_cancel_works() {
    let (s, f) = store();
    let (c, d) = draft(&s, "a1", &f);
    confirm(&s, &d, None, None, None).unwrap();
    cancel(&s, &c).unwrap();
    assert_eq!(get(&s, &c).unwrap().status, "draft");
    let (c2, d2) = draft(&s, "a1", &f);
    confirm(&s, &d2, None, None, None).unwrap();
    published(&s, &c2).unwrap();
    s.conn()
        .execute(
            "UPDATE content SET published_at=?2 WHERE id=?1",
            rusqlite::params![c2, now_ms() - 3_600_000],
        )
        .unwrap();
    let post = |t: &str, likes| PostStat {
        title: t.into(),
        likes: Some(likes),
        ..Default::default()
    };
    save_snapshot(
        &s,
        "a1",
        Some(100),
        &[
            post("周末去公园野餐啦", 2),
            post("a", 48),
            post("b", 40),
            post("c", 60),
        ],
    )
    .unwrap();
    let r = check_hot(&s, "a1").unwrap().unwrap();
    assert!(r < HOT_RATIO);
    let st: String = s
        .conn()
        .query_row("SELECT status FROM account WHERE id='a1'", [], |r| r.get(0))
        .unwrap();
    assert_ne!(st, "hot");
    assert!(
        cancel(&s, &c2).is_err(),
        "published posts cannot be cancelled"
    );
}

#[test]
fn set_device_media_updates_the_queued_run_without_deadlock() {
    let (s, f) = store();
    let (c, d) = draft(&s, "a1", &f);
    let sch = confirm(&s, &d, None, None, None).unwrap();
    set_device_media(&s, &c, &["/sdcard/Pictures/Loop/001.jpg".into()]).unwrap();
    let cp: String = s
        .conn()
        .query_row(
            "SELECT checkpoint FROM run WHERE id=?1",
            [&sch.run_id],
            |r| r.get(0),
        )
        .unwrap();
    assert!(cp.contains("001.jpg"));
}

#[test]
fn a_post_from_chat_is_a_draft_that_waits_and_its_limits_are_checked_before_anything_is_stored() {
    let (s, f) = store();
    let count = |sql: &str| -> i64 { s.conn().query_row(sql, [], |r| r.get(0)).unwrap() };
    let post = post_from_chat(
        &s,
        "a1",
        std::slice::from_ref(&f),
        "周末",
        "周末去公园",
        "阳光很好",
    )
    .unwrap();
    assert_eq!(get(&s, &post.content_id).unwrap().status, "draft");
    assert_eq!(
        count("SELECT count(*) FROM draft WHERE status='pending' AND kind='caption'"),
        1
    );
    assert_eq!(
        count("SELECT count(*) FROM run WHERE skill_id='xhs.publish'"),
        0,
        "nothing is queued until it is confirmed"
    );
    // Confirmed (what the 对话 does when the user's words said publish): queued with the post.
    let sch = confirm(&s, &post.draft_id, None, None, None).unwrap();
    assert_eq!(get(&s, &post.content_id).unwrap().status, "scheduled");
    let status: String = s
        .conn()
        .query_row("SELECT status FROM run WHERE id=?1", [&sch.run_id], |r| {
            r.get(0)
        })
        .unwrap();
    assert_eq!(status, "queued");
    // Limits are checked first.
    let before = count("SELECT count(*) FROM content");
    let long_title = "标".repeat(21);
    let long_body = "文".repeat(1001);
    for (t, b) in [
        ("", "正文"),
        (long_title.as_str(), "正文"),
        ("标题", ""),
        ("标题", long_body.as_str()),
    ] {
        assert!(
            post_from_chat(&s, "a1", std::slice::from_ref(&f), "x", t, b).is_err(),
            "{t:?} {}",
            b.len()
        );
    }
    assert!(
        post_from_chat(&s, "a1", &[], "x", "标题", "正文").is_err(),
        "no media"
    );
    assert_eq!(count("SELECT count(*) FROM content"), before);
}
