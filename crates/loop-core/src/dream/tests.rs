use super::*;
use crate::agent::{LocateRequest, LocateResult};
use crate::phone::BoxFut;

fn mem(s: &Store, scope: Scope, kind: &str, source: &str, text: &str) -> String {
    let m = NewMemory {
        scope,
        kind,
        source,
        text,
        ..Default::default()
    };
    memory::add_new(s, &m, if source == "you" { "chat" } else { "loop" }, "")
        .unwrap()
        .id
}

fn age(s: &Store, id: &str, days: i64) {
    s.conn().execute("UPDATE memory SET updated_at = updated_at - ?2, created_at = created_at - ?2 WHERE id=?1", params![id, days * DAY]).unwrap();
}

#[test]
fn rules_expire_drop_and_archive_but_leave_what_the_user_said() {
    let s = Store::memory().unwrap();
    let trip = mem(
        &s,
        Scope::User,
        "fact",
        "you",
        "11 月 30 日到 12 月 4 日在日本",
    );
    s.conn()
        .execute(
            "UPDATE memory SET valid_until=?2 WHERE id=?1",
            params![trip, now_ms() - 1],
        )
        .unwrap();
    let guess = memory::add_new(
        &s,
        &NewMemory {
            scope: Scope::User,
            kind: "preference",
            source: "loop",
            status: "pending",
            text: "喜欢早上看数据",
            ..Default::default()
        },
        "chat",
        "",
    )
    .unwrap()
    .id;
    memory::ask_to_confirm(&s, &guess).unwrap();
    age(&s, &guess, PENDING_DAYS + 1);
    let old = mem(
        &s,
        Scope::Loop,
        "lesson",
        "loop",
        "小红书发布页的按钮叫发笔记",
    );
    age(&s, &old, UNUSED_DAYS + 1);
    let said = mem(&s, Scope::User, "preference", "you", "不要 emoji");
    age(&s, &said, UNUSED_DAYS + 1);
    assert_eq!(rules(&s, now_ms(), "b1").unwrap(), (1, 1, 1));
    assert_eq!(memory::get(&s, &trip).unwrap().unwrap().status, "archived");
    assert_eq!(memory::get(&s, &guess).unwrap().unwrap().status, "rejected");
    assert_eq!(memory::get(&s, &old).unwrap().unwrap().status, "archived");
    assert_eq!(
        memory::get(&s, &said).unwrap().unwrap().status,
        "active",
        "old but the user's: stays"
    );
    assert!(
        crate::view::asks(&s).unwrap().is_empty(),
        "the unanswered question is closed too"
    );
}

#[test]
fn what_the_user_said_is_asked_about_never_changed_and_the_rest_is_applied() {
    let s = Store::memory().unwrap();
    let a = mem(
        &s,
        Scope::Loop,
        "lesson",
        "loop",
        "抖音第一次打开会弹定位权限",
    );
    let b = mem(
        &s,
        Scope::Loop,
        "lesson",
        "loop",
        "打开抖音时先关掉定位弹窗",
    );
    let short = mem(&s, Scope::User, "preference", "you", "回答简短");
    let ops = vec![
        Op {
            op: "merge".into(),
            ids: vec![a.clone(), b.clone()],
            text: Some("抖音第一次打开会弹定位权限，点「不允许」".into()),
            reason: "说的是一回事".into(),
            ..Default::default()
        },
        Op {
            op: "update".into(),
            id: Some(short.clone()),
            text: Some("回答写详细一点".into()),
            reason: "最近几次都让写详细".into(),
            ..Default::default()
        },
        Op {
            op: "retire".into(),
            id: Some("mem_nope".into()),
            reason: "x".into(),
            ..Default::default()
        },
        Op {
            op: "add".into(),
            scope: Some("user".into()),
            kind: Some("preference".into()),
            text: Some("常在晚上十点后看数据".into()),
            reason: "三个话题都在深夜".into(),
            ..Default::default()
        },
        Op {
            op: "add".into(),
            scope: Some("loop".into()),
            kind: Some("lesson".into()),
            text: Some("用户愿意配合解锁手机".into()),
            ..Default::default()
        },
        Op {
            op: "add".into(),
            scope: Some("loop".into()),
            text: Some("铭铭这部云机重启后要等 30 秒才连得上".into()),
            reason: "日志".into(),
            ..Default::default()
        },
        Op {
            op: "dance".into(),
            ..Default::default()
        },
    ];
    let st = apply(&s, &ops, "b1").unwrap();
    assert_eq!(
        (st.merged, st.asked, st.added, st.skipped),
        (1, 1, 1, 4),
        "{st:?}"
    );
    assert_eq!(
        memory::get(&s, &a).unwrap().unwrap().text,
        "抖音第一次打开会弹定位权限，点「不允许」"
    );
    assert_eq!(memory::get(&s, &b).unwrap().unwrap().status, "archived");
    assert_eq!(
        memory::get(&s, &short).unwrap().unwrap().text,
        "回答简短",
        "not changed without the user"
    );
    let asks = crate::view::asks(&s).unwrap();
    assert!(!asks.iter().any(|x| x.title.contains("配合解锁")));
    assert!(
        asks.iter()
            .any(|x| x.title.contains("回答简短") && x.title.contains("回答写详细一点")),
        "{:?}",
        asks.iter().map(|x| &x.title).collect::<Vec<_>>()
    );
    assert!(
        !asks.iter().any(|x| x.title.contains("晚上十点")),
        "a summary cannot manufacture a new user preference"
    );
    assert_eq!(
        memory::list(&s, Scope::Loop, &["active"]).unwrap().len(),
        1,
        "the merged one"
    );
    let lesson = memory::list(&s, Scope::Loop, &["pending"]).unwrap();
    assert_eq!(lesson.len(), 1, "Loop's own new lesson waits for a yes too");
    assert!(
        asks.iter()
            .any(|x| x.title.starts_with("Loop 学到一条做法：铭铭这部云机")
                && x.body.contains("日志")),
        "{:?}",
        asks.iter().map(|x| (&x.title, &x.body)).collect::<Vec<_>>()
    );
    memory::confirm_pending(&s, &lesson[0].id).unwrap();
    assert_eq!(
        memory::list(&s, Scope::Loop, &["active"]).unwrap().len(),
        2,
        "after the yes"
    );
    // The user says yes to the change.
    accept_proposal(&s, &short).unwrap();
    assert_eq!(
        memory::get(&s, &short).unwrap().unwrap().text,
        "回答写详细一点"
    );
    let by: Vec<String> = memory::history(&s, &short)
        .unwrap()
        .into_iter()
        .map(|h| h.1)
        .collect();
    assert_eq!(by, ["chat", "you"], "the change is the user's");
}

#[test]
fn one_tidy_up_can_be_undone() {
    let s = Store::memory().unwrap();
    let a = mem(&s, Scope::Loop, "lesson", "loop", "甲");
    let b = mem(&s, Scope::Loop, "lesson", "loop", "乙");
    let before_a = memory::get(&s, &a).unwrap().unwrap();
    apply(
        &s,
        &[
            Op {
                op: "merge".into(),
                ids: vec![a.clone(), b.clone()],
                text: Some("甲和乙".into()),
                ..Default::default()
            },
            Op {
                op: "add".into(),
                scope: Some("loop".into()),
                text: Some("丙".into()),
                ..Default::default()
            },
        ],
        "b1",
    )
    .unwrap();
    assert_eq!(undo_batch(&s, "b1").unwrap(), 3);
    assert_eq!(memory::get(&s, &a).unwrap().unwrap(), before_a);
    assert_eq!(memory::get(&s, &b).unwrap().unwrap().status, "active");
    assert!(
        memory::search(&s, "丙", None, 5).unwrap().is_empty(),
        "what it added is gone"
    );
}

#[test]
fn accepting_a_stale_proposal_is_idempotent() {
    let s = Store::memory().unwrap();
    let id = mem(&s, Scope::User, "preference", "you", "回答简短");

    // A second client can resolve the ask between rendering Today and the
    // click. The retry from the stale card should succeed harmlessly.
    accept_proposal(&s, &id).unwrap();
    assert_eq!(memory::get(&s, &id).unwrap().unwrap().status, "active");
}

/// The model for a tidy-up: answers `dream` with fixed operations.
struct Dreamer(Value);
impl Agent for Dreamer {
    fn locate<'a>(&'a self, _req: &'a LocateRequest) -> BoxFut<'a, Result<LocateResult>> {
        Box::pin(async { Err(anyhow!("no")) })
    }
    fn call<'a>(&'a self, method: &'a str, params: Value) -> BoxFut<'a, Result<Value>> {
        let out = self.0.clone();
        Box::pin(async move {
            anyhow::ensure!(method == "dream", "unexpected {method}");
            anyhow::ensure!(
                params["today"].is_string() && params["memories"].is_array(),
                "input shape"
            );
            Ok(out)
        })
    }
}

#[tokio::test]
async fn a_tidy_up_runs_once_a_day_and_says_what_it_did() {
    let s = Store::memory().unwrap();
    let a = mem(&s, Scope::Loop, "lesson", "loop", "甲");
    let b = mem(&s, Scope::Loop, "lesson", "loop", "乙");
    let agent = Dreamer(
        json!({ "ops": [{ "op": "merge", "ids": [a, b], "text": "甲乙", "reason": "重复" }], "note": "合并了一对重复的", "model": "m", "costCny": 0.01 }),
    );
    let now = now_ms();
    assert!(due(&s, now, 480).unwrap(), "never ran");
    let (id, st) = run(&s, &agent).await.unwrap();
    assert_eq!((st.merged, st.note.as_str()), (1, "合并了一对重复的"));
    let l = latest(&s).unwrap().unwrap();
    assert_eq!(l["id"], id);
    assert_eq!(l["stats"]["merged"], 1);
    assert!(
        l["changes"]
            .as_array()
            .unwrap()
            .iter()
            .any(|c| c["op"] == "update" && c["after"] == "甲乙")
    );
    assert!(!due(&s, now_ms(), 480).unwrap(), "just ran");
    assert!(
        due(&s, now_ms() + 37 * 3_600_000, 480).unwrap(),
        "a day and a half later, whatever the hour"
    );
}

fn app_note(s: &Store, app: &str, text: &str) -> String {
    let m = NewMemory {
        scope: Scope::App,
        subject: Some(app),
        kind: "lesson",
        source: "loop",
        text,
        meta: json!({ "ok": 0, "fail": 0 }),
        ..Default::default()
    };
    memory::add_new(s, &m, "loop", "").unwrap().id
}

#[test]
fn app_notes_are_tidied_with_their_app_and_are_merged_only_within_one_app() {
    let s = Store::memory().unwrap();
    let a1 = app_note(
        &s,
        "com.ss.android.ugc.aweme",
        "读主页资料：点用户卡片进主页，首屏一次读全",
    );
    let a2 = app_note(
        &s,
        "com.ss.android.ugc.aweme",
        "主页首屏就能读全昵称、粉丝和简介，不用下滑",
    );
    let x1 = app_note(
        &s,
        "com.xingin.xhs",
        "主页首屏就能读全昵称、粉丝和简介，不用下滑，笔记在下面",
    );
    // The model sees them, with the app each is about.
    let seen = input(&s, 0, now_ms()).unwrap();
    let subjects: Vec<&str> = seen["memories"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|m| m["scope"] == "app")
        .filter_map(|m| m["subject"].as_str())
        .collect();
    assert_eq!(subjects.len(), 3, "{seen}");
    // A merge that reaches over to another app is refused; within one app it goes through and can be undone.
    let ops = vec![
        Op {
            op: "merge".into(),
            ids: vec![a1.clone(), x1.clone()],
            text: Some("读主页资料".into()),
            ..Default::default()
        },
        Op {
            op: "merge".into(),
            ids: vec![a1.clone(), a2.clone()],
            text: Some("读主页资料：点用户卡片进主页，首屏一次读全，不用下滑".into()),
            reason: "说的是一回事".into(),
            ..Default::default()
        },
    ];
    let st = apply(&s, &ops, "b-app").unwrap();
    assert_eq!((st.merged, st.skipped), (1, 1), "{st:?}");
    assert_eq!(
        memory::get(&s, &x1).unwrap().unwrap().status,
        "active",
        "the other app's note is untouched"
    );
    assert_eq!(memory::get(&s, &a2).unwrap().unwrap().status, "archived");
    assert!(
        memory::get(&s, &a1)
            .unwrap()
            .unwrap()
            .text
            .contains("不用下滑")
    );
    undo_batch(&s, "b-app").unwrap();
    assert_eq!(memory::get(&s, &a2).unwrap().unwrap().status, "active");
}

/// A model for the tidy-up that also writes aliases: `dream` has nothing to change, `aliases` answers with a fixed list and
/// keeps what it was asked.
struct Aliaser {
    asked: std::sync::Mutex<Vec<Value>>,
    answer: Value,
}
impl Agent for Aliaser {
    fn locate<'a>(&'a self, _req: &'a LocateRequest) -> BoxFut<'a, Result<LocateResult>> {
        Box::pin(async { Err(anyhow!("no")) })
    }
    fn call<'a>(&'a self, method: &'a str, params: Value) -> BoxFut<'a, Result<Value>> {
        Box::pin(async move {
            match method {
                "dream" => Ok(json!({ "ops": [] })),
                "aliases" => {
                    self.asked.lock().unwrap().push(params);
                    Ok(self.answer.clone())
                }
                _ => Err(anyhow!("unexpected {method}")),
            }
        })
    }
}

#[tokio::test]
async fn the_tidy_up_writes_the_other_ways_a_memory_may_be_asked_after_once_and_not_as_a_change() {
    let s = Store::memory().unwrap();
    let tea = mem(&s, Scope::User, "preference", "you", "常点喜茶，少冰半糖");
    let city = memory::add_new(
        &s,
        &NewMemory {
            scope: Scope::User,
            kind: "fact",
            source: "you",
            text: "住在杭州",
            meta: json!({ "aliases": ["所在城市"] }),
            ..Default::default()
        },
        "chat",
        "",
    )
    .unwrap()
    .id;
    let before = memory::get(&s, &tea).unwrap().unwrap();
    let agent = Aliaser {
        asked: Default::default(),
        answer: json!({ "aliases": [{ "id": tea, "aliases": [" 点奶茶 ", "买饮品", "点奶茶", "叫外卖喝的", "第四个"] }, { "id": "mem_nope", "aliases": ["别人的"] }], "model": "m", "costCny": 0.01 }),
    };
    run(&s, &agent).await.unwrap();
    {
        let asked = agent.asked.lock().unwrap();
        assert_eq!(asked.len(), 1);
        let ids: Vec<&str> = asked[0]["memories"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|m| m["id"].as_str())
            .collect();
        assert_eq!(
            ids,
            [tea.as_str()],
            "the one that has them is not asked about again: {ids:?} / {city}"
        );
    }
    let after = memory::get(&s, &tea).unwrap().unwrap();
    assert_eq!(
        after.meta["aliases"],
        json!(["点奶茶", "买饮品", "叫外卖喝的"]),
        "cleaned: trimmed, once each, three at most"
    );
    assert_eq!(after.updated_at, before.updated_at);
    assert_eq!(
        memory::history(&s, &tea).unwrap().len(),
        1,
        "only the add: aliases are derived, not a change"
    );
    assert_eq!(
        memory::search(&s, "奶茶偏好", None, 5).unwrap()[0].id,
        tea,
        "found by what it was written to answer"
    );
    // Nothing without them left: the next tidy-up does not ask.
    run(&s, &agent).await.unwrap();
    assert_eq!(agent.asked.lock().unwrap().len(), 1);
    // The text changes: what was written for the old one goes, and the next tidy-up writes them again.
    memory::update_text(&s, &tea, "常点霸王茶姬，不要甜", None, "you", "", None).unwrap();
    assert!(memory::get(&s, &tea).unwrap().unwrap().meta["aliases"].is_null());
    assert_eq!(
        memory::needing_aliases(&s, 10)
            .unwrap()
            .iter()
            .map(|m| m.id.as_str())
            .collect::<Vec<_>>(),
        [tea.as_str()]
    );
}
