use super::*;
fn setup() -> Store {
    let s = Store::memory().unwrap();
    seed(&s);
    s
}
fn seed(s: &Store) {
    s.conn().execute_batch("INSERT INTO persona(id,name) VALUES('p','园丁');
 INSERT INTO phone(id,name,region,endpoint) VALUES ('ph','手机','cn','adb:test');
 INSERT INTO account(id,phone_id,persona_id,platform,handle,status) VALUES('a','ph','p','xhs','@园丁','ok');").unwrap();
}
fn input(w: &Work, action: &str) -> Change {
    serde_json::from_value(json!({"id":w.id,"revision":w.revision,"action":action})).unwrap()
}
#[test]
fn space_activation_gates_autonomous_work() {
    let s = setup();
    let p = configure(&s, "a", 0, "做到一万粉", "followers", 24, true, true, None).unwrap();
    tick(&s, now_ms()).unwrap();
    let board_data = board(&s).unwrap();
    assert_eq!(board_data["reviews"].as_array().unwrap().len(), 1);
    let id = board_data["plans"][0]["lastRun"].as_str().unwrap();
    assert!(!id.is_empty());
    tick(&s, now_ms() + 1000).unwrap();
    assert_eq!(crate::view::runs(&s, None, None, 0).unwrap().len(), 1);
    crate::spaces::set_installed(&s, "ops", false).unwrap();
    assert!(!board(&s).unwrap()["plans"][0]["enabled"].as_bool().unwrap());
    assert!(crate::view::runs(&s, None, None, 0).unwrap().is_empty());
    assert!(
        configure(
            &s,
            "a",
            p.revision + 1,
            "新目标",
            "followers",
            24,
            true,
            true,
            None
        )
        .is_err()
    );
    assert!(submit_signal(&s, "ops", "a", "1", "idea", "提案", "理由").is_err());
}
#[test]
fn opening_a_workspace_preserves_revision_and_reuses_a_live_topic() {
    let s = setup();
    let w = submit_signal(&s, "ops", "a", "s1", "idea", "提案", "证据").unwrap();
    let open = || act(&s, input(&w, "topic")).unwrap();
    let first = open();
    assert_eq!(first.revision, w.revision);
    assert!(!first.thread_id.is_empty());
    assert_eq!(open().thread_id, first.thread_id);
    crate::chat::delete(&s, &first.thread_id).unwrap();
    let next = open();
    assert_ne!(next.thread_id, first.thread_id);
    assert_eq!(
        act(&s, input(&w, "assist")).unwrap().thread_id,
        next.thread_id
    );
}

#[test]
fn revisions_prevent_cross_device_overwrites() {
    let s = setup();
    let w = submit_signal(&s, "ops", "a", "s1", "idea", "提案", "证据").unwrap();
    let a = act(&s, input(&w, "assist")).unwrap();
    assert!(act(&s, input(&w, "decline")).is_err());
    assert!(begin_generation(&s, &w.id, a.revision).is_err());
    assert!(reserve(&s, &w.id, a.revision, None).is_err());
    assert_eq!(crate::view::asks(&s).unwrap().len(), 1);
    let later = act(&s, input(&a, "later")).unwrap();
    assert!(crate::view::asks(&s).unwrap().is_empty());
    tick(&s, later.snooze_until + 1).unwrap();
    assert_eq!(crate::view::asks(&s).unwrap().len(), 1);
}

fn post(title: &str, n: i64) -> crate::stats::PostStat {
    crate::stats::PostStat {
        title: title.into(),
        likes: Some(n),
        comments: Some(4),
        saves: Some(7),
        ..Default::default()
    }
}
fn approve(s: &Store, w: &Work) -> Work {
    let mut a = input(w, "approve");
    a.title = w.title.clone();
    a.body = w.body.clone();
    a.tags = w.tags.clone();
    act(s, a).unwrap()
}
#[test]
fn content_to_proof_to_feedback_survives_reopen() {
    use crate::{publish, stats::save_snapshot};
    use base64::{Engine as _, engine::general_purpose::STANDARD};
    let root = std::env::temp_dir().join(new_id("cycle"));
    let path = root.join("db.sqlite");
    let s = Store::open(&path).unwrap();
    seed(&s);
    submit_signal(
        &s,
        "ops",
        "a",
        "review1",
        "idea",
        "新手种菜",
        "阳台花园的读者需求",
    )
    .unwrap();
    save_snapshot(&s, "a", Some(202), &[post("阳台花园", 51), post("旧稿", 1)]).unwrap();
    tick(&s, now_ms()).unwrap();
    let id = board(&s).unwrap()["work"][0]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let w = get(&s, &id).unwrap();
    assert!(w.evidence.contains("旧稿") == false && w.evidence.contains("阳台花园"));
    let w = act(&s, input(&w, "assist")).unwrap();
    let mut a = input(&w, "supply");
    a.text = "只用泥土和水".into();
    let w = act(&s, a).unwrap();
    let mut pic = std::io::Cursor::new(vec![]);
    image::RgbImage::new(32, 32)
        .write_to(&mut pic, image::ImageFormat::Png)
        .unwrap();
    let bytes = pic.into_inner();
    let chunk = |offset, token: Option<String>, data: &[u8]| media::Chunk {
        id: id.clone(),
        revision: w.revision,
        name: "../../evil.jpg".into(),
        size: bytes.len(),
        offset,
        token,
        data: STANDARD.encode(data),
    };
    let key = media::upload(&s, &root, chunk(0, None, &bytes[..16])).unwrap()["token"]
        .as_str()
        .unwrap()
        .to_string();
    assert!(get(&s, &id).unwrap().files.is_empty());
    assert!(media::upload(&s, &root, chunk(15, Some(key.clone()), &bytes[16..])).is_err());
    media::upload(&s, &root, chunk(16, Some(key), &bytes[16..])).unwrap();
    assert!(
        media::preview(&s, &id, 0)
            .unwrap()
            .starts_with("data:image/")
    );
    drop(s);
    let s = Store::open(&path).unwrap();
    let w = get(&s, &id).unwrap();
    assert_eq!(Path::new(&w.files[0]).parent().unwrap(), root);
    assert!(!w.visible().files[0].contains(".."));
    let gen1 = begin_generation(&s, &id, w.revision).unwrap();
    assert!(gen1.prompt().contains("泥土"));
    let w = generation_error(&s, &id, gen1.revision, "模型离线").unwrap();
    let gen2 = begin_generation(&s, &id, w.revision).unwrap();
    let w = finish_generation(
        &s,
        &id,
        gen2.revision,
        "新手种菜",
        "只用泥土和水\n#种菜",
        "",
    )
    .unwrap();
    assert_eq!(w.tags, "#种菜");
    sync_drafts(&s).unwrap();
    assert_eq!(crate::view::drafts(&s).unwrap().len(), 1);
    assert!(reserve(&s, &id, w.revision, None).is_err());
    let w = approve(&s, &w);
    let mut edit = input(&w, "edit");
    edit.title = w.title.clone();
    edit.body = "第二版".into();
    let w = act(&s, edit).unwrap();
    assert!(reserve(&s, &id, w.revision, None).is_err());
    let w = approve(&s, &w);
    assert!(crate::view::runs(&s, None, None, 0).unwrap().is_empty());
    let w = reserve(&s, &id, w.revision, None).unwrap();
    after_schedule(&s, &w, Err("设备不在线".into())).unwrap();
    let w = get(&s, &id).unwrap();
    assert_eq!(w.state, "approved");
    let schedule = |w: &Work| {
        let w = reserve(&s, &id, w.revision, None).unwrap();
        assert!(reserve(&s, &id, w.revision - 1, None).is_err());
        validate_prepared(&s, &w).unwrap();
        let v = publish::confirm(&s, w.draft_id.as_deref().unwrap(), None, None, None).unwrap();
        after_schedule(&s, &w, Ok(&v)).unwrap();
        v.content_id
    };
    let cid = schedule(&w);
    tick(&s, now_ms()).unwrap();
    publish::cancel(&s, &cid).unwrap();
    tick(&s, now_ms()).unwrap();
    let w = get(&s, &id).unwrap();
    assert_eq!(w.state, "review");
    assert_eq!(w.body, "第二版");
    let cid = schedule(&approve(&s, &w));
    publish::published(&s, &cid).unwrap();
    tick(&s, now_ms()).unwrap();
    let w = get(&s, &id).unwrap();
    assert_eq!(w.state, "verify");
    std::thread::sleep(std::time::Duration::from_millis(10));
    save_snapshot(&s, "a", Some(204), &[post("新手种菜", 66), post("旧稿", 1)]).unwrap();
    tick(&s, now_ms()).unwrap();
    let w = get(&s, &id).unwrap();
    assert_eq!(w.state, "verify");
    assert!(!w.candidate.is_empty());
    assert!(act(&s, input(&w, "verify")).is_err());
    let mut a = input(&w, "verify");
    a.text = "@园丁 已确认主页公开".into();
    act(&s, a).unwrap();
    tick(&s, now_ms()).unwrap();
    tick(&s, now_ms()).unwrap();
    let w = get(&s, &id).unwrap();
    assert_eq!(w.state, "reviewed");
    assert_eq!(w.metrics.len(), 1);
    assert_eq!(
        history(&s, "a")
            .unwrap()
            .as_array()
            .unwrap()
            .iter()
            .filter(|v| v["parent"] == id)
            .count(),
        0
    );
    drop(s);
    std::fs::remove_dir_all(root).unwrap();
}
#[test]
fn queued_sibling_can_dispatch_after_source_account_in_an_earlier_zone() {
    use crate::social::*;
    let s = setup();
    s.conn().execute_batch("INSERT INTO phone(id,name,region,endpoint,timezone) VALUES ('ph2','手机2','gl','adb:two','America/New_York');
        INSERT INTO account(id,phone_id,persona_id,platform,handle,status) VALUES('b','ph2','p','xhs','@纽约','ok');").unwrap();
    let file = std::env::temp_dir()
        .join(new_id("test"))
        .with_extension("jpg");
    std::fs::write(&file, b"jpg").unwrap();
    crate::publish::post_from_chat(
        &s,
        "a",
        &[file.display().to_string()],
        "主题",
        "标题",
        "正文",
    )
    .unwrap();
    sync_drafts(&s).unwrap();
    let w = get(&s, board(&s).unwrap()["work"][0]["id"].as_str().unwrap()).unwrap();
    let w = approve(&s, &w);
    let key = format!("{}:{}", w.id, w.revision);
    let copy = |id: &str, zone: &str, delay| queue::CopyRequest {
        post: Post {
            distribution: Some(Distribution {
                id: "scheduled".into(),
                title: "我的标题".into(),
            }),
            browser_binding: None,
            account_ids: vec![id.into()],
            title: "标题".into(),
            body: "正文".into(),
            files: vec![file.clone()],
        },
        fingerprint: "test".into(),
        planned_at: now_ms() + delay,
        publish_zone: zone.into(),
    };
    queue::schedule(
        &s,
        &[
            copy("a", "Asia/Shanghai", 60_000_i64),
            copy("b", "America/New_York", 43_260_000),
        ],
        Some(&key),
    )
    .unwrap();
    let mut duplicate = copy("a", "Asia/Shanghai", 60_000_i64).post;
    duplicate.distribution = None;
    assert!(inspect(&s, &duplicate).is_ok());
    assert!(prepare_checked(&s, &duplicate, &inspect(&s, &duplicate).unwrap()).is_err());
    for id in ["a", "b"] {
        s.conn()
            .execute(
                "UPDATE broadcast_queue SET planned_at=0 WHERE account_id=?1",
                [id],
            )
            .unwrap();
        let due = queue::next(&s).unwrap().unwrap();
        let targets = inspect(&s, &due.post).unwrap();
        let jobs = queue::dispatch(&s, &due, &targets).unwrap();
        assert_eq!(jobs[0].account_id, id);
        assert_eq!(
            history(&s, id).unwrap()[0]["distribution"]["id"],
            "scheduled"
        );
        assert!(queue::next(&s).unwrap().is_none());
        assert!(checked_source(&s.conn(), Some(&key), "b", false).is_err());
    }
    std::fs::remove_file(file).unwrap();
}

#[test]
fn linked_broadcast_preserves_draft_until_success_and_tracks_result() {
    use crate::social::*;
    let s = setup();
    let file = std::env::temp_dir()
        .join(new_id("test"))
        .with_extension("jpg");
    std::fs::write(&file, b"jpg").unwrap();
    let draft = crate::publish::post_from_chat(
        &s,
        "a",
        &[file.display().to_string()],
        "主题",
        "花园",
        "花园正文",
    )
    .unwrap();
    sync_drafts(&s).unwrap();
    let w = get(&s, board(&s).unwrap()["work"][0]["id"].as_str().unwrap()).unwrap();
    let w = approve(&s, &w);
    let key = format!("{}:{}", w.id, w.revision);
    let p = Post {
        distribution: None,
        browser_binding: None,
        account_ids: vec!["a".into()],
        title: "花园".into(),
        body: "花园正文".into(),
        files: vec![file.clone()],
    };
    let checked = inspect(&s, &p).unwrap();
    assert!(prepare_linked(&s, &p, &checked, Some(&format!("{}:0", w.id))).is_err());
    assert_eq!(crate::view::drafts(&s).unwrap()[0].id, draft.draft_id);
    use crate::social::queue;
    let copy = queue::CopyRequest {
        planned_at: now_ms() + 60_000,
        publish_zone: "Asia/Shanghai".into(),
        post: p,
        fingerprint: "test".into(),
    };
    queue::schedule(&s, std::slice::from_ref(&copy), Some(&key)).unwrap();
    assert!(crate::view::drafts(&s).unwrap().is_empty());
    assert_eq!(board(&s).unwrap()["work"][0]["state"], "queued");
    assert!(reserve(&s, &w.id, w.revision, None).is_err());
    queue::cancel(&s, &queue::list(&s).unwrap()[0].id).unwrap();
    assert_eq!(crate::view::drafts(&s).unwrap()[0].id, draft.draft_id);
    let p = copy.post;
    let receipt = prepare_linked(&s, &p, &checked, Some(&key))
        .unwrap()
        .remove(0);
    let tasks = crate::tasks::assigned(&s, None, None).unwrap().one_offs;
    assert_eq!(tasks[0].id, receipt.task_id);
    assert_eq!(tasks[0].account_id.as_deref(), Some("a"));
    assert!(prepare_linked(&s, &p, &checked, Some(&key)).is_err());
    assert!(crate::view::drafts(&s).unwrap().is_empty());
    tick(&s, now_ms()).unwrap();
    assert_eq!(get(&s, &w.id).unwrap().state, "queued");
    s.conn()
        .execute(
            "UPDATE errand SET status='done',ended_at=?2 WHERE id=?1",
            params![receipt.task_id, now_ms()],
        )
        .unwrap();
    tick(&s, now_ms()).unwrap();
    let pending = get(&s, &w.id).unwrap();
    assert_eq!(pending.state, "verify");
    let intent = pending.intent_id.as_deref().unwrap();
    let status = || {
        s.conn()
            .query_row(
                "SELECT status FROM task_intent WHERE id=?1",
                [intent],
                |r| r.get::<_, String>(0),
            )
            .unwrap()
    };
    assert_eq!(status(), "waiting");
    let mut proof = input(&pending, "verify");
    proof.text = "已核对园丁账号的公开主页和作品".into();
    let tracking = act(&s, proof).unwrap();
    assert_eq!(status(), "completed");
    let mut measure = input(&tracking, "measure");
    measure.likes = Some(23);
    measure.comments = Some(7);
    measure.saves = Some(11);
    let reviewed = act(&s, measure).unwrap();
    assert_eq!(reviewed.state, "reviewed");
    assert_eq!(status(), "completed");
    assert!(
        crate::task_intent::summary(&s, intent)
            .unwrap()
            .unwrap()
            .contains("41")
    );
    let memories = crate::memory::list(&s, crate::memory::Scope::Account, &["active"]).unwrap();
    assert!(memories.iter().all(|m| m.meta["intentId"] != intent));
    std::fs::remove_file(file).unwrap();
}

#[test]
fn authorized_read_result_replans_once_and_stops_at_target() {
    let s = setup();
    let plan = configure(
        &s,
        "a",
        0,
        "达到 1000 粉",
        "followers",
        24,
        true,
        true,
        Some(1000),
    )
    .unwrap();
    tick(&s, plan.next_at).unwrap();
    let run = board(&s).unwrap()["plans"][0]["lastRun"]
        .as_str()
        .unwrap()
        .to_owned();
    s.conn()
        .execute(
            "UPDATE run SET status='done',ended_at=?2 WHERE id=?1",
            params![run, now_ms()],
        )
        .unwrap();
    assert_eq!(board(&s).unwrap()["reviews"][0]["runId"], "");
    assert!(crate::stats::save_observation(&s, "a", Some(1050), &[], Some("other")).is_err());
    crate::stats::save_observation(&s, "a", Some(1050), &[], Some(&run)).unwrap();
    for _ in 0..3 {
        tick(&s, now_ms() + 300).unwrap();
    }
    let b = board(&s).unwrap();
    assert_eq!(b["plans"][0]["enabled"], false);
    assert_eq!(b["reviews"].as_array().unwrap().len(), 2);
    assert_eq!(b["reviews"][0]["value"], 1050);
    assert_eq!(b["reviews"][0]["runId"], run);
    assert!(
        b["reviews"][0]["strategy"]
            .as_str()
            .unwrap()
            .contains("达到")
    );
    assert_eq!(crate::view::runs(&s, None, None, 0).unwrap().len(), 1);
}
#[test]
fn failures_count_once_and_do_not_start_unapproved_work() {
    let s = setup();
    let p = configure(&s, "a", 0, "内容目标", "comments", 12, false, true, None).unwrap();
    tick(&s, p.next_at).unwrap();
    assert!(crate::view::runs(&s, None, None, 0).unwrap().is_empty());
    let p = configure(&s, "a", 1, "增长", "saves", 24, true, true, None).unwrap();
    for n in 0..2 {
        let now = p.next_at + n * 24 * H;
        tick(&s, now).unwrap();
        assert_eq!(
            s.conn()
                .execute(
                    "UPDATE run SET status='failed',ended_at=?1 WHERE status='queued'",
                    [now]
                )
                .unwrap(),
            1
        );
        tick(&s, now + 1).unwrap();
        tick(&s, now + 2).unwrap();
        let plan = &board(&s).unwrap()["plans"][0];
        assert_eq!(plan["failures"], n + 1);
        assert_eq!(plan["enabled"], n == 0);
    }
}
#[test]
fn decline_and_new_observations_are_evidence_for_the_next_decision() {
    let s = setup();
    tick(&s, now_ms()).unwrap();
    assert!(crate::view::asks(&s).unwrap().is_empty());
    crate::stats::save_snapshot(
        &s,
        "a",
        Some(8),
        &[
            post("花盆", 80),
            post("浇水", 60),
            post("选土", 0),
            post("阳台", 1),
        ],
    )
    .unwrap();
    tick(&s, now_ms()).unwrap();
    submit_signal(&s, "ops", "a", "review2", "idea", "花盆", "有对照的试验").unwrap();
    let first = crate::view::asks(&s).unwrap().remove(0);
    let w = get(&s, &first.id).unwrap();
    let mut a = input(&w, "decline");
    a.text = "换个题材".into();
    act(&s, a).unwrap();
    std::thread::sleep(std::time::Duration::from_millis(5));
    crate::stats::save_snapshot(
        &s,
        "a",
        Some(9),
        &[
            post("花盆", 81),
            post("浇水", 62),
            post("选土", 0),
            post("阳台", 1),
        ],
    )
    .unwrap();
    tick(&s, now_ms() + H).unwrap();
    assert!(crate::view::asks(&s).unwrap().is_empty());
    tick(&s, now_ms() + 25 * H).unwrap();
    assert!(crate::view::asks(&s).unwrap().is_empty());
    let facts = crate::research::evidence(&s.conn(), "a", now_ms()).unwrap();
    assert_eq!(facts["works"][0]["feedback"], "换个题材");
    assert_eq!(facts["snapshots"][0]["posts"][1]["title"], "浇水");
}

#[test]
fn binding_and_grant_are_rechecked_after_waiting_in_queue() {
    let s = setup();
    configure(&s, "a", 0, "持续增长", "followers", 24, true, true, None).unwrap();
    tick(&s, now_ms()).unwrap();
    let run = board(&s).unwrap()["plans"][0]["lastRun"]
        .as_str()
        .unwrap()
        .to_string();
    assert!(can_start(&s, &run, now_ms()).unwrap());
    s.conn()
        .execute("UPDATE account SET goal='新的目标' WHERE id='a'", [])
        .unwrap();
    assert!(!can_start(&s, &run, now_ms()).unwrap());
    tick(&s, now_ms()).unwrap();
    assert_eq!(board(&s).unwrap()["plans"][0]["enabled"], false);
    assert!(crate::view::runs(&s, None, None, 0).unwrap().is_empty());
}
#[test]
fn replaced_media_or_unreviewed_draft_cannot_be_scheduled() {
    let s = setup();
    let f = std::env::temp_dir()
        .join(new_id("test"))
        .with_extension("jpg");
    std::fs::write(&f, b"photo").unwrap();
    let post =
        crate::publish::post_from_chat(&s, "a", &[f.display().to_string()], "主题", "花园", "正文")
            .unwrap();
    sync_drafts(&s).unwrap();
    assert!(crate::publish::confirm(&s, &post.draft_id, None, None, None).is_err());
    let w = approve(
        &s,
        &get(&s, board(&s).unwrap()["work"][0]["id"].as_str().unwrap()).unwrap(),
    );
    std::fs::write(&f, b"a new photo").unwrap();
    assert!(reserve(&s, &w.id, w.revision, None).is_err());
    assert_eq!(get(&s, &w.id).unwrap().state, "approved");
    assert!(crate::view::runs(&s, None, None, 0).unwrap().is_empty());
    std::fs::remove_file(f).unwrap();
}

#[test]
fn conversation_workspace_is_local_and_goal_confirmation_is_versioned() {
    use crate::{assistant, chat};
    let s = setup();
    let thread = chat::new_thread(&s, "目标", &[]).unwrap();
    let meta = json!({"meta":{"files":["a.png"]},"localFiles":["/local/a.png"]});
    chat::add_message(&s, &thread, "user", "附件", &meta).unwrap();
    assert_eq!(
        chat::desktop_messages(&s, &thread).unwrap()[0].meta["localFiles"][0],
        "/local/a.png"
    );
    assert!(chat::messages(&s, &thread).unwrap()[0].meta["localFiles"].is_null());
    let other = chat::new_thread(&s, "其他话题", &[]).unwrap();
    assert!(chat::desktop_messages(&s, &other).unwrap().is_empty());
    let propose = |goal: &str| {
        let res = assistant::tool(
            &s,
            std::path::Path::new("."),
            "update_persona",
            &json!({"account":"a","goal":goal}),
        )
        .unwrap();
        assert_eq!(res["pending"], true);
        chat::add_message(
            &s,
            &thread,
            "loop",
            "请确认",
            &json!({"changes":[res["change"]]}),
        )
        .unwrap()
    };
    let first = propose("测试选题");
    let stale = propose("提高收藏");
    assert_eq!(assistant::goal_of(&s, "a"), "");
    chat::resolve_goal(&s, &first, 0, true).unwrap();
    assert_eq!(assistant::goal_of(&s, "a"), "测试选题");
    assert!(chat::resolve_goal(&s, &first, 0, true).is_err());
    assert!(chat::resolve_goal(&s, &stale, 0, true).is_err());
    chat::resolve_goal(&s, &stale, 0, false).unwrap();
    assert_eq!(assistant::goal_of(&s, "a"), "测试选题");
}

#[test]
fn waiting_for_platform_does_not_mark_failed_or_resubmit() {
    let s = setup();
    let mut w = Work::new(
        &s.conn(),
        "a",
        "result:1".into(),
        "ops",
        "标题".into(),
        "依据".into(),
    )
    .unwrap();
    let thread = crate::chat::new_thread(&s, "核实公开", &[]).unwrap();
    let intent =
        crate::task_intent::create(&s, &thread, "发布", Some("a"), Some("ph"), None).unwrap();
    w.intent_id = Some(intent.clone());
    w.save(&s.conn(), "verify", "等待确认", now_ms()).unwrap();
    let pending = act(&s, input(&w, "moderating")).unwrap();
    assert_eq!(pending.state, "verify");
    assert!(pending.snooze_until > now_ms());
    assert!(crate::view::asks(&s).unwrap().is_empty());
    tick(&s, pending.snooze_until + 1).unwrap();
    let w = get(&s, &w.id).unwrap();
    assert_eq!(w.snooze_until, 0);
    assert!(w.verification.is_empty());
    assert_eq!(crate::view::asks(&s).unwrap().len(), 1);
    let private = act(&s, input(&w, "private")).unwrap();
    assert_eq!(private.state, "failed");
    assert!(private.error.contains("仅自己可见"));
    act(&s, input(&private, "close")).unwrap();
    let status: String = s
        .conn()
        .query_row(
            "SELECT status FROM task_intent WHERE id=?1",
            [intent],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(status, "failed");
    assert!(
        crate::memory::list(&s, crate::memory::Scope::Account, &["active"])
            .unwrap()
            .is_empty()
    );
}

#[test]
fn review_reports_observations_without_choosing_a_strategy_by_delta() -> Result<()> {
    let s = setup();
    crate::stats::save_snapshot(&s, "a", Some(90), &[post("旧题", 100)])?;
    let plan = configure(&s, "a", 0, "本地预约", "followers", 24, false, true, None)?;
    std::thread::sleep(std::time::Duration::from_millis(5));
    crate::stats::save_snapshot(
        &s,
        "a",
        Some(80),
        &[post("同行热门", 101), post("预约咨询", 2)],
    )?;
    tick(&s, plan.next_at + 200)?;
    let b = board(&s)?;
    assert_eq!(b["reviews"][0]["delta"], -10);
    assert!(
        !b["reviews"][0]["strategy"]
            .as_str()
            .unwrap()
            .contains("降低同类选题重复度")
    );
    assert!(
        !b["work"]
            .as_array()
            .unwrap()
            .iter()
            .any(|w| w["state"] == "idea")
    );
    Ok(())
}

#[test]
fn proactive_review_links_evidence_trial_and_work_once_and_rechecks_authority() -> Result<()> {
    let s = setup();
    let plan = configure_research(
        &s,
        "a",
        0,
        "提高预约",
        "followers",
        24,
        false,
        true,
        None,
        Some((true, false)),
    )?;
    let at = crate::stats::save_snapshot(&s, "a", Some(25), &[post("预约咨询", 2)])?;
    let now = at + 100;
    tick(&s, now)?;
    let job = review::claim(&s, now)?.expect("review queued");
    assert!(review::claim(&s, now)?.is_none());
    let response = json!({"summary":"核对客片样本","idea":"雨天客片交付说明","finding":{
        "question":"跨城费用", "finding":"低互动作品存在咨询", "scope":"本地跟拍", "counter":"缺少有效咨询数", "next":"补充服务范围",
        "sources":[format!("snapshot:{at}")], "reviewDays":7,"experiment":"同一系列观察七天有效咨询人数"}});
    review::finish(&s, &job, &response, now)?;
    review::finish(&s, &job, &response, now)?;
    tick(&s, now + 1)?;
    assert!(review::claim(&s, now + 1)?.is_none());
    let board = board(&s)?;
    assert_eq!(board["work"].as_array().unwrap().len(), 1);
    let research = crate::evolution::history(&s, "a")?;
    assert_eq!(research["events"].as_array().unwrap().len(), 1);
    assert_eq!(board["work"][0]["trial"], research["events"][0]["trial"]);
    assert_eq!(
        board["work"][0]["researchId"],
        research["research"][0]["id"]
    );
    assert_eq!(board["reviews"][0]["strategy"], "核对客片样本");
    let temp = std::env::temp_dir()
        .join(new_id("research-draft"))
        .with_extension("jpg");
    std::fs::write(&temp, b"photo")?;
    let thread = crate::chat::new_thread(&s, "异地跟拍", &["a".into()])?;
    let post = crate::publish::post_from_chat(
        &s,
        "a",
        &[temp.display().to_string()],
        "雨天客片",
        "跟拍交付",
        "服务范围",
    )?;
    sync_drafts(&s)?;
    assert!(link_research_caption(
        &s,
        &post.content_id,
        &thread,
        research["research"][0]["id"].as_str()
    )?);
    let draft = history(&s, "a")?;
    assert_eq!(
        draft
            .as_array()
            .unwrap()
            .iter()
            .find(|w| w["threadId"] == thread)
            .unwrap()["trial"],
        research["events"][0]["trial"]
    );
    std::fs::remove_file(temp)?;
    let request = job.request(
        &s,
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../skills")
            .as_path(),
    )?;
    assert_eq!(request["web"], false);
    assert!(
        request["methods"]
            .as_array()
            .unwrap()
            .iter()
            .all(|s| s["id"].as_str().is_some_and(|id| !id.starts_with("user:")))
    );
    tick(&s, now + 8 * 24 * H)?;
    let job = review::claim(&s, now + 8 * 24 * H)?.expect("expired finding queued");
    configure(
        &s,
        "a",
        plan.revision,
        "提高预约",
        "followers",
        24,
        false,
        false,
        None,
    )?;
    review::finish(&s, &job, &response, now + 8 * 24 * H)?;
    assert_eq!(
        crate::evolution::history(&s, "a")?["research"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    Ok(())
}

#[test]
fn research_coalesces_in_flight_changes_and_preserves_prior_reviews() -> Result<()> {
    let s = setup();
    let plan = configure_research(
        &s,
        "a",
        0,
        "提高预约",
        "followers",
        24,
        false,
        true,
        None,
        Some((true, false)),
    )?;
    let now = plan.next_at + 100;
    tick(&s, now)?;
    let first = review::claim(&s, now)?.unwrap();
    let at = crate::stats::save_snapshot(&s, "a", Some(15), &[post("客片", 20)])?;
    tick(&s, now + 60_000)?;
    assert!(review::claim(&s, now + 60_000)?.is_none());
    review::finish(&s, &first, &json!({"summary":"旧批次"}), now + 61_000)?;
    let current = review::claim(&s, now + 62_000)?.unwrap();
    let result = json!({"summary":"仍缺少实际咨询记录","idea":"雨天交付说明","finding":{
      "question":"异地来访", "finding":"需要补充服务范围", "scope":"婚礼摄影", "counter":"样本少", "next":"核对受众",
      "sources":[format!("snapshot:{at}")], "reviewDays":7,"experiment":"七天内比较同城咨询"}});
    review::finish(&s, &current, &result, now + 63_000)?;
    let h = crate::evolution::history(&s, "a")?;
    let trial = &h["events"][0]["trial"];
    crate::evolution::record(
        &s,
        "a",
        json!({"trial":trial,"previous":trial,"verdict":"stop","note":"方向不适用"}),
    )?;
    assert!(crate::research::related(&s.conn(), "a", "异地来访", now + 64_000)?.is_empty());
    let work = &board(&s)?["work"][0];
    assert_eq!(work["state"], "closed");
    let facts = crate::research::evidence(&s.conn(), "a", now + 64_000)?;
    assert!(crate::research::source_time(&facts, work["id"].as_str().unwrap()).is_none());
    tick(&s, now + 65_000)?;
    let update = review::claim(&s, now + 66_000)?.unwrap();
    review::finish(&s, &update, &json!({"summary":"已停止试验"}), now + 67_000)?;
    assert_eq!(board(&s)?["reviews"][0]["strategy"], "仍缺少实际咨询记录");
    assert_eq!(board(&s)?["plans"][0]["strategy"], "已停止试验");
    let analyses = crate::evolution::history(&s, "a")?;
    assert_eq!(analyses["analyses"][0]["summary"], "已停止试验");
    assert_eq!(analyses["analyses"][1]["summary"], "仍缺少实际咨询记录");
    Ok(())
}

#[test]
fn verified_export_requires_matching_thread_and_independent_feedback() -> Result<()> {
    let s = setup();
    let t = crate::chat::new_thread(&s, "制作", &["a".into()])?;
    let other = crate::chat::new_thread(&s, "其他", &["a".into()])?;
    let id = crate::computer_task::create(&s, &t, "做视频", "", "workspace-write", false, None)?;
    for topic in [&t, &other] {
        crate::chat::add_message(&s, topic, "user", "字幕太快，下一版多停一秒", &json!([]))?;
    }
    let save = |thread: &str, sources: Value| {
        crate::assistant::chat_tool(
            &s,
            Path::new("skills"),
            "save_research",
            &json!({"_thread":thread,"question":"字幕时长","finding":"用户反馈字幕偏快",
            "scope":"这版演示","counter":"尚无观看数据","next":"复核新版本",
            "sources":sources,"reviewDays":7}),
        )
    };
    assert!(save(&t, json!([id, "message"])).is_err());
    crate::computer_task::append_event(
        &s,
        &id,
        "finished",
        &json!({
            "status":"done","video":{"width":1920,"height":1080,"seconds":3,"bytes":9000,
                "path":"private-export-directory/output.mp4"}
        }),
    )?;
    assert!(save(&other, json!([id, "message"])).is_err());
    assert!(save(&t, json!([id])).is_err());
    assert!(save(&t, json!([id, "message"]))?["id"].is_string());
    let history = crate::evolution::history(&s, "a")?["research"].to_string();
    assert!(!history.contains("private-export-directory"));
    assert!(history.contains("成片核验"));
    Ok(())
}

#[test]
fn only_completed_phone_evidence_in_own_account_topic_can_start_research() -> Result<()> {
    let s = setup();
    let t = crate::chat::new_thread(&s, "同行研究", &["a".into()])?;
    let other = crate::chat::new_thread(&s, "其他话题", &["a".into()])?;
    let task = crate::phone_task::create_from_chat(
        &s,
        &t,
        Some("a"),
        "ph",
        "查同城摄影",
        Some("com.xingin.xhs"),
        "",
        false,
    )?;
    let save = |thread: &str| {
        crate::assistant::chat_tool(
            &s,
            Path::new("skills"),
            "save_research",
            &json!({
      "_thread":thread,"_wake":[task],"question":"本地摄影", "finding":"同行介绍交付过程", "scope":"婚礼摄影",
      "counter":"样本少", "next":"核对受众", "sources":[task], "reviewDays":7}),
        )
    };
    assert!(save(&t).is_err());
    crate::phone_task::record_engine_run(
        &s,
        &task,
        &[],
        "done",
        Some("看到了交付过程".into()),
        None,
        0.,
    )?;
    assert!(save(&other).is_err());
    assert!(save(&t)?["id"].is_string());
    Ok(())
}

#[test]
fn operating_context_is_scoped_and_a_pause_removes_the_next_review() -> Result<()> {
    let s = setup();
    assert!(operating_state(&s.conn(), "a")?.is_none());
    let p = configure(
        &s,
        "a",
        0,
        "跟踪本地预约",
        "followers",
        24,
        true,
        true,
        None,
    )?;
    tick(&s, now_ms())?;
    let state = operating_state(&s.conn(), "a")?.unwrap();
    assert_eq!(state["enabled"], true);
    assert_eq!(state["lastCollection"], "queued");
    assert!(state["nextAt"].is_number());
    let chat = crate::chat::turn_context(&s, Some("a"), "这周怎么做")?;
    assert!(chat.contains("operatingPlan"));
    assert!(!crate::chat::turn_context(&s, None, "这周怎么做")?.contains("operatingPlan"));
    assert!(operating_state(&s.conn(), "different")?.is_none());
    configure(
        &s,
        "a",
        p.revision,
        "跟踪本地预约",
        "followers",
        24,
        false,
        false,
        None,
    )?;
    let paused = operating_state(&s.conn(), "a")?.unwrap();
    assert_eq!(paused["enabled"], false);
    assert_eq!(paused["collect"], false);
    assert!(paused["nextAt"].is_null());
    Ok(())
}

#[test]
fn skipped_failure_pause_does_not_reopen_or_resume() -> Result<()> {
    let s = setup();
    s.conn().execute_batch(
        "
        UPDATE account SET status='paused',status_note='连续 3 次失败：缺少 topics' WHERE id='a';
        INSERT INTO ask(id,kind,account_id,phone_id,title,body)
        VALUES ('pause','decide','a','ph','这个号连续失败，已暂停','缺少 topics');",
    )?;
    let ask = crate::view::asks(&s)?
        .into_iter()
        .find(|a| a.id == "pause")
        .unwrap();
    assert_eq!(ask.payload["failurePause"], true);
    crate::view::close_ask(&s, "pause", false)?;
    tick(&s, now_ms())?;
    assert!(
        !crate::view::asks(&s)?
            .iter()
            .any(|a| a.account_id.as_deref() == Some("a"))
    );
    assert_eq!(
        s.conn()
            .query_row("SELECT status FROM account WHERE id='a'", [], |r| r
                .get::<_, String>(0))?,
        "paused"
    );
    crate::tasks::resume_account(&s, "a")?;
    assert_eq!(
        s.conn()
            .query_row("SELECT status FROM ask WHERE id='pause'", [], |r| r
                .get::<_, String>(0))?,
        "done"
    );
    // A new incident is independent, even with identical evidence.
    s.conn().execute_batch(
        "
        UPDATE account SET status='paused',status_note='连续 3 次失败：缺少 topics' WHERE id='a';
        INSERT INTO ask(id,kind,account_id,phone_id,title,body)
        VALUES ('later','decide','a','ph','这个号连续失败，已暂停','缺少 topics');",
    )?;
    tick(&s, now_ms())?;
    assert!(crate::view::asks(&s)?.iter().any(|a| a.id == "later"));
    Ok(())
}

#[test]
fn paused_account_has_one_actionable_alert_even_after_upgrade() -> Result<()> {
    let s = setup();
    s.conn().execute(
        "UPDATE account SET status='paused',status_note='旧记录' WHERE id='a'",
        [],
    )?;
    let now = now_ms();
    tick(&s, now)?;
    s.conn().execute("INSERT INTO ask(id,kind,account_id,phone_id,title) VALUES ('pause','decide','a','ph','这个号连续失败，已暂停')",[])?;
    for t in 1..=2 {
        tick(&s, now + t)?;
        assert_eq!(
            s.conn().query_row(
                "SELECT group_concat(id) FROM ask WHERE account_id='a' AND status='open'",
                [],
                |r| r.get::<_, String>(0)
            )?,
            "pause"
        );
    }
    crate::tasks::resume_account(&s, "a")?;
    tick(&s, now + 3)?;
    assert_eq!(
        s.conn().query_row(
            "SELECT count(*) FROM ask WHERE account_id='a' AND status='open'",
            [],
            |r| r.get::<_, i64>(0)
        )?,
        0
    );
    Ok(())
}
