use super::*;
use crate::social::{inspect, prepare_checked, queue};
fn fixture() -> (Store, Post) {
    let s = Store::memory().unwrap();
    let id = s.add_phone_account("A", "cn", "@主号").unwrap();
    let binding = bind(&s, "owner", "xhs", &id, "uid123").unwrap();
    (
        s,
        Post {
            distribution: None,
            account_ids: vec![id],
            browser_binding: Some(binding),
            title: "标题".into(),
            body: "测试".into(),
            files: vec![],
        },
    )
}
#[test]
fn separate_preserves_samples_and_guards_scheduled_posts() -> Result<()> {
    let (s, post) = fixture();
    let b = bindings(&s, "owner")?.remove(0);
    sample(
        &s,
        &b.id,
        &b.account_id,
        "主页",
        &BTreeMap::from([("粉丝".into(), "123".into())]),
    )?;
    assert!(separate(&s, "other", &b.id, "网页账号").is_err());
    queue::schedule(
        &s,
        &[queue::CopyRequest {
            post,
            planned_at: now_ms() + 60_000,
            publish_zone: "Asia/Shanghai".into(),
            fingerprint: "test".into(),
        }],
        None,
    )?;
    assert!(separate(&s, "owner", &b.id, "网页账号").is_err());
    s.conn().execute("DELETE FROM broadcast_queue", [])?;
    separate(&s, "owner", &b.id, "网页账号")?;
    let after = bindings(&s, "owner")?.remove(0);
    assert!(after.standalone && after.valid && after.account_id == b.id);
    assert_eq!(after.handle, "网页账号");
    assert_eq!(after.identity, b.identity);
    assert_eq!(after.samples[0].metrics["粉丝"], "123");
    assert!(!matches_account(&s, &b)?);
    assert!(associate(&s, "other", &b.id, &b.account_id, &b.identity).is_err());
    assert!(associate(&s, "owner", &b.id, &b.account_id, "wrong").is_err());
    associate(&s, "owner", &b.id, &b.account_id, &b.identity)?;
    let linked = bindings(&s, "owner")?.remove(0);
    assert!(!linked.standalone && linked.valid);
    assert_eq!(linked.account_id, b.account_id);
    assert_eq!(linked.samples[0].metrics["粉丝"], "123");
    assert!(!matches_account(&s, &after)?);
    Ok(())
}
#[test]
fn xhs_correction_requires_a_current_standalone_mismatch_without_pending_work() -> Result<()> {
    let (s, mut post) = fixture();
    let b = bindings(&s, "owner")?.remove(0);
    let correct = || correct_xhs_identity(&s, "owner", &b.id, &b.identity, "new");
    record_check(&s, "owner", &b, "mismatch", "请核对")?;
    assert!(correct().is_err()); // linked to phone
    separate(&s, "owner", &b.id, "网页备注")?;
    assert!(correct().is_err()); // unknown
    let old = bindings(&s, "owner")?.remove(0);
    record_check(&s, "owner", &old, "mismatch", "请核对")?;
    let duplicate = add_browser_account_in_profile(&s, "owner", "xhs", "new", "另一个", 1)?;
    assert!(correct().is_err());
    unbind(&s, "owner", &duplicate)?;
    assert!(correct_xhs_identity(&s, "owner", &b.id, "stale", "new").is_err());
    assert!(correct_xhs_identity(&s, "other", &b.id, &b.identity, "new").is_err());
    post.account_ids = vec![b.id.clone()];
    queue::schedule(
        &s,
        &[queue::CopyRequest {
            post,
            planned_at: now_ms() + 60_000,
            publish_zone: "Asia/Shanghai".into(),
            fingerprint: "test".into(),
        }],
        None,
    )?;
    assert!(correct().is_err());
    s.conn().execute("DELETE FROM broadcast_queue", [])?;
    correct()?;
    assert!(record_check(&s, "owner", &old, "mismatch", "过期检查").is_err());
    let updated = bindings(&s, "owner")?.remove(0);
    assert_eq!(updated.identity, "new");
    assert_eq!(updated.handle, "网页备注");
    assert_eq!(updated.health, "online");
    Ok(())
}
#[test]
fn independent_account_has_no_phone_or_phone_actions() -> Result<()> {
    let s = Store::memory()?;
    let id = add_browser_account(&s, "owner", "weibo", "456", "小蓝")?;
    assert!(add_browser_account(&s, "owner", "weibo", "123", "小白").is_err());
    let row = bindings(&s, "owner")?.remove(0);
    assert!(row.standalone && row.valid && row.account_id == id);
    assert!(bindings(&s, "other")?.is_empty());
    assert!(crate::view::phones(&s)?.is_empty());
    sample(
        &s,
        &id,
        &id,
        "主页",
        &BTreeMap::from([("粉丝".into(), "111".into())]),
    )?;
    let mut post = Post {
        distribution: Some(crate::social::Distribution {
            id: "web".into(),
            title: "原稿".into(),
        }),
        account_ids: vec![id.clone()],
        browser_binding: None,
        title: "测试".into(),
        body: "hello".into(),
        files: vec![],
    };
    assert!(inspect(&s, &post).is_err());
    post.browser_binding = Some(id.clone());
    let copy = queue::CopyRequest {
        post: serde_json::from_value(serde_json::to_value(&post)?)?,
        planned_at: now_ms() + 60_000,
        publish_zone: "Asia/Shanghai".into(),
        fingerprint: "test".into(),
    };
    queue::schedule(&s, &[copy], None)?;
    s.conn()
        .execute("UPDATE broadcast_queue SET planned_at=0", [])?;
    let due = queue::next(&s)?.unwrap();
    let jobs = queue::dispatch(&s, &due, &inspect(&s, &post)?)?;
    assert_eq!(jobs[0].phone, "");
    let task = &jobs[0].task_id;
    assert!(unbind(&s, "owner", &id).is_err());
    claim(&s, "owner", task)?;
    resolve(&s, "owner", task, true)?;
    assert_eq!(results(&s, "owner")?[0].handle, "小蓝");
    assert_eq!(
        results(&s, "owner")?[0].distribution.as_ref().unwrap().id,
        "web"
    );
    unbind(&s, "owner", &id)?;
    assert!(inspect(&s, &post).is_err());
    Ok(())
}
#[test]
fn monitoring_is_opt_in_and_alerts_are_deduplicated() -> Result<()> {
    let (s, p) = fixture();
    let id = p.browser_binding.unwrap();
    let t = now_ms();
    assert!(!due(&s, "owner", t)?);
    assert!(schedule(&s, "owner", &id, 1).is_err());
    assert!(schedule(&s, "other", &id, 30).is_err());
    schedule(&s, "owner", &id, 30)?;
    let b = bindings(&s, "owner")?.remove(0);
    assert!(reserve(&s, "owner", &b, t)?);
    assert!(!reserve(&s, "owner", &b, t)?);
    assert!(!due(&s, "owner", t + 1799999)?);
    assert!(due(&s, "owner", t + 1800000)?);
    record_check(&s, "owner", &b, "expired", "登录已失效")?;
    let alert = alerts(&s, "owner")?.remove(0);
    assert!(alerts(&s, "other")?.is_empty());
    assert!(acknowledge(&s, "other", &id, &alert).is_err());
    acknowledge(&s, "owner", &id, &alert)?;
    record_check(&s, "owner", &b, "expired", "登录已失效")?;
    assert!(alerts(&s, "owner")?.is_empty());
    record_check(&s, "owner", &b, "network", "网络异常")?;
    assert!(acknowledge(&s, "owner", &id, &alert).is_err());
    assert!(alerts(&s, "owner")?[0].ends_with("网络异常"));
    let m = BTreeMap::from([("粉丝".to_string(), "23".to_string())]);
    assert!(auto_sample(&s, "owner", &b, "近 7 天", &m).is_err());
    record_check(&s, "owner", &b, "online", "已核对")?;
    assert!(alerts(&s, "owner")?.is_empty());
    auto_sample(&s, "owner", &b, "近 7 天", &m)?;
    auto_sample(&s, "owner", &b, "近 7 天", &BTreeMap::new())?;
    let current = &bindings(&s, "owner")?[0];
    assert_eq!(current.samples.len(), 1);
    assert!(current.samples[0].automatic);
    assert!(current.sample_note.contains("未保存"));
    schedule(&s, "owner", &id, 0)?;
    assert!(auto_sample(&s, "owner", &b, "近 7 天", &m).is_err());
    unbind(&s, "owner", &id)?;
    assert!(record_check(&s, "owner", &b, "expired", "过期").is_err());
    Ok(())
}
#[test]
fn result_candidates_are_owner_scoped_and_survive_unbinding() -> Result<()> {
    let (s, p) = fixture();
    let task = &prepare_checked(&s, &p, &inspect(&s, &p)?)?[0].task_id;
    let url = Some("https://www.xiaohongshu.com/explore/abc");
    assert!(link_result(&s, "owner", task, url, false).is_err());
    assert!(crate::phone_task::stop(&s, task).is_err());
    resolve(&s, "owner", task, true)?;
    assert!(link_result(&s, "other", task, url, true).is_err());
    link_result(&s, "owner", task, url, false)?;
    let row = &results(&s, "owner")?[0];
    assert_eq!(row.candidate.as_deref(), url);
    assert!(row.link.is_none());
    link_result(&s, "owner", task, url, true)?;
    assert!(link_result(&s, "owner", task, url, true).is_err());
    unbind(&s, "owner", p.browser_binding.as_ref().unwrap())?;
    let new = bind(&s, "owner", "xhs", &p.account_ids[0], "new")?;
    let row = &results(&s, "owner")?[0];
    assert_ne!(row.binding, new);
    assert_eq!(row.link.as_deref(), url);
    assert!(results(&s, "other")?.is_empty());
    Ok(())
}
#[test]
fn platform_profiles_are_isolated_and_generations_pinned() {
    let (s, p) = fixture();
    let other = s.add_phone_account("B", "cn", "@副号").unwrap();
    assert!(bind(&s, "owner", "xhs", &other, "uid456").is_err());
    assert!(bind(&s, "owner", "douyin", &other, "uid456").is_err());
    let second = bind_in_profile(&s, "owner", "xhs", &other, "uid456", 1).unwrap();
    let third = add_browser_account_in_profile(&s, "owner", "xhs", "uid789", "同名", 2).unwrap();
    assert!(add_browser_account_in_profile(&s, "owner", "xhs", "uid789", "重名", 3).is_err());
    assert!(bind_in_profile(&s, "owner", "xhs", &other, "uid000", 3).is_err());
    let all = bindings(&s, "owner").unwrap();
    assert_eq!(all.len(), 3);
    assert!(
        all.iter()
            .any(|b| b.id == second && b.account_id == other && b.profile == 1)
    );
    assert!(
        all.iter()
            .any(|b| b.id == third && b.standalone && b.profile == 2)
    );
    assert!(!matches(&s.conn(), &second, &p.account_ids[0]).unwrap());
    assert!(bindings(&s, "user2").unwrap().is_empty());
    let b = p.browser_binding.as_ref().unwrap();
    let pre = inspect(&s, &p).unwrap();
    assert!(unbind(&s, "user2", b).is_err());
    unbind(&s, "owner", b).unwrap();
    bind(&s, "owner", "xhs", &p.account_ids[0], "uid123").unwrap();
    assert!(prepare_checked(&s, &p, &pre).is_err());
}
#[test]
fn schedule_and_user_hand_off_do_not_replay_on_phone() {
    let (s, mut p) = fixture();
    let binding = p.browser_binding.take().unwrap();
    let mut copy = queue::CopyRequest {
        planned_at: now_ms() + 90000,
        publish_zone: "Asia/Shanghai".into(),
        post: serde_json::from_value(serde_json::to_value(&p).unwrap()).unwrap(),
        fingerprint: "fp".into(),
    };
    copy.post.browser_binding = Some(binding.clone());
    queue::schedule(&s, &[copy], None).unwrap();
    assert!(queue::list(&s).unwrap()[0].browser);
    assert!(prepare_checked(&s, &p, &inspect(&s, &p).unwrap()).is_err());
    s.conn()
        .execute("UPDATE broadcast_queue SET planned_at=0", [])
        .unwrap();
    let due = queue::next(&s).unwrap().unwrap();
    let r = queue::dispatch(&s, &due, &inspect(&s, &due.post).unwrap()).unwrap();
    let task = &r[0].task_id;
    assert_eq!(crate::phone_task::get(&s, task).unwrap().mode, "browser");
    assert!(jobs(&s, "other").unwrap().is_empty());
    assert_eq!(jobs(&s, "owner").unwrap().len(), 1);
    assert!(!inspect(&s, &p).unwrap()[0].blocked.is_empty());
    assert!(unbind(&s, "owner", &binding).is_err());
    claim(&s, "owner", task).unwrap();
    assert!(claim(&s, "owner", task).is_err());
    assert!(resolve(&s, "other", task, true).is_err());
    resolve(&s, "owner", task, true).unwrap();
    assert!(resolve(&s, "owner", task, false).is_err());
    assert_eq!(crate::phone_task::get(&s, task).unwrap().status, "done");
    assert!(
        inspect(&s, &p).unwrap()[0]
            .blocked
            .contains("已在浏览器提交")
    );
    p.body.push_str("新版");
    assert!(inspect(&s, &p).unwrap()[0].blocked.is_empty());
}
#[test]
fn changed_files_are_not_uploaded_and_samples_remain_separate() {
    let (s, mut p) = fixture();
    let b = p.browser_binding.as_deref().unwrap();
    let id = &p.account_ids[0];
    let metrics = BTreeMap::from([("曝光量".into(), "12,345".into())]);
    sample(&s, b, id, "作品 A · 近 7 天", &metrics).unwrap();
    let results = bindings(&s, "owner").unwrap();
    assert_eq!(results[0].samples[0].metrics, metrics);
    assert!(bindings(&s, "other").unwrap().is_empty());
    let file = std::env::temp_dir().join(format!("{}.jpg", new_id("media-test")));
    std::fs::write(&file, b"selected").unwrap();
    p.files.push(file.clone());
    let r = prepare_checked(&s, &p, &inspect(&s, &p).unwrap()).unwrap();
    std::fs::write(&file, b"different-file").unwrap();
    assert!(claim(&s, "owner", &r[0].task_id).is_err());
    assert!(!jobs(&s, "owner").unwrap()[0].attempted);
    resolve(&s, "owner", &r[0].task_id, false).unwrap();
    assert!(inspect(&s, &p).unwrap()[0].blocked.is_empty());
    std::fs::remove_file(file).unwrap();
    unbind(&s, "owner", b).unwrap();
    assert_eq!(
        s.conn()
            .query_row("SELECT count(*) FROM browser_sample", [], |r| r
                .get::<_, i64>(0))
            .unwrap(),
        0
    );
}
