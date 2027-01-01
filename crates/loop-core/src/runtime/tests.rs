use super::*;
use crate::Store;
use crate::agent::{LocateResult, NoAgent};
use crate::gateway::Takeover;
use crate::gateway::tests::{FakePhone, screen};
use crate::phone::BoxFut;
use crate::runlog::{NewRun, trace};

fn store_with_account() -> Store {
    let s = Store::memory().unwrap();
    s.conn()
        .execute_batch(
            "INSERT INTO persona(id, name) VALUES ('p1', '小鹿');
             INSERT INTO phone(id, name, region, endpoint) VALUES ('B', '小鹿', 'cn', 'usb:x');
             INSERT INTO account(id, phone_id, persona_id, platform, handle) VALUES ('a1', 'B', 'p1', 'xhs', '@deer');",
        )
        .unwrap();
    s
}

async fn run_skill<A: Agent>(
    skill: &Skill,
    screens: &[String],
    agent: &A,
    opts: RunOptions,
) -> (Outcome, Vec<Action>, Store, String) {
    let store = store_with_account();
    let phone = FakePhone::new(screens);
    if skill.prompt.is_some() {
        let (platform, _) = skill.id.split_once('.').unwrap();
        store
            .conn()
            .execute("UPDATE account SET platform=?1 WHERE id='a1'", [platform])
            .unwrap();
        phone.focus(&skill.app);
    }
    let gw = Gateway::new(
        phone,
        Takeover::default(),
        skill.commit_buttons(),
        extra_human_only(skill),
    );
    let log = RunLog::start(
        &store,
        NewRun {
            phone_id: "B",
            account_id: Some("a1"),
            job_id: None,
            skill_id: &skill.id,
            skill_version: skill.version,
            priority: 3,
        },
        None,
    )
    .unwrap();
    let run_id = log.run_id.clone();
    let out = Runtime::new(
        &gw,
        agent,
        log,
        skill,
        RunOptions {
            phone_id: "B".into(),
            ..opts
        },
    )
    .run()
    .await;
    let actions = std::mem::take(&mut *gw.phone_ref().actions.lock().unwrap());
    (out, actions, store, run_id)
}

/// 技能第一步就是 `launch: { fresh: true }`，而人已经停在这个 App 里——接管交还后最常见的样子。
/// 返回这次运行做了什么。
async fn run_on_the_app_already_open() -> (Outcome, Vec<Action>) {
    let skill = Skill::parse(
        r#"
id: t.already-open
app: com.xingin.xhs
version: 1
steps:
  - launch: { fresh: true }
  - wait: { any: [{ text: 首页 }], timeout: 1s }
"#,
    )
    .unwrap();
    let store = store_with_account();
    let phone = FakePhone::new(&[home()]);
    phone.focus("com.xingin.xhs");
    let gw = Gateway::new(
        phone,
        Takeover::default(),
        skill.commit_buttons(),
        extra_human_only(&skill),
    );
    let log = RunLog::start(
        &store,
        NewRun {
            phone_id: "B",
            account_id: Some("a1"),
            job_id: None,
            skill_id: &skill.id,
            skill_version: skill.version,
            priority: 3,
        },
        None,
    )
    .unwrap();
    let out = Runtime::new(
        &gw,
        &NoAgent,
        log,
        &skill,
        RunOptions {
            phone_id: "B".into(),
            ..Default::default()
        },
    )
    .run()
    .await;
    let actions = std::mem::take(&mut *gw.phone_ref().actions.lock().unwrap());
    (out, actions)
}

#[tokio::test]
async fn a_fresh_launch_leaves_the_app_that_is_already_open() {
    let (out, actions) = run_on_the_app_already_open().await;
    assert!(matches!(out, Outcome::Done { .. }), "{out:?}");
    assert!(
        !actions.iter().any(|a| matches!(a, Action::Stop { .. })),
        "人已经在这个 App 里，force-stop 会把他正看的页面拆掉：{actions:?}"
    );
    assert!(
        !actions.iter().any(|a| matches!(a, Action::Launch { .. })),
        "已经在 App 里，再启动一次会退回入口页：{actions:?}"
    );
}

#[tokio::test]
async fn repeated_fresh_launch_is_idempotent() {
    // 连续两次接管交还：每次回到第一步都不该 force-stop，也不该有任何动作。
    for _ in 0..2 {
        let (out, actions) = run_on_the_app_already_open().await;
        assert!(matches!(out, Outcome::Done { .. }), "{out:?}");
        assert!(
            actions.is_empty(),
            "第二次也一样，什么都不该发：{actions:?}"
        );
    }
}

const MORNING: &str = r#"
id: t.morning
app: com.xingin.xhs
version: 1
steps:
  - launch: {}
  - wait: { any: [{text: 首页}, {text: 登录}], timeout: 1s }
  - if:
      exists: { text: 登录 }
      then: [ { ask: { kind: login, title: 需要重新登录 } } ]
  - tap: { sel: { desc: 我 }, intent: 底部导航「我」, timeout: 500ms }
  - read: { into: followers, near: { label: 粉丝 }, as: count }
  - finish: { result: { followers: "{followers}" } }
"#;

fn desktop() -> String {
    screen(&[("小红书", "", [0, 0, 200, 200], true)])
}
fn home() -> String {
    screen(&[
        ("首页", "", [0, 1800, 200, 1900], true),
        ("", "我", [880, 1800, 1080, 1900], true),
    ])
}
fn home_renamed() -> String {
    // App update: the "我" tab lost its content-desc and became text "我的".
    screen(&[
        ("首页", "", [0, 1800, 200, 1900], true),
        ("我的", "", [880, 1800, 1080, 1900], true),
    ])
}
fn profile() -> String {
    screen(&[
        ("1.2万", "", [260, 700, 420, 760], false),
        ("粉丝", "", [260, 770, 420, 820], false),
    ])
}

#[tokio::test]
async fn morning_check_reads_followers() {
    let skill = Skill::parse(MORNING).unwrap();
    let (out, actions, store, run) = run_skill(
        &skill,
        &[desktop(), home(), profile()],
        &NoAgent,
        RunOptions::default(),
    )
    .await;
    assert_eq!(
        out,
        Outcome::Done {
            result: json!({ "followers": 12000 })
        }
    );
    assert!(matches!(actions[0], Action::Launch { .. }));
    assert!(matches!(actions[1], Action::Tap { x: 980, y: 1850 }));
    let steps = trace(&store, &run).unwrap();
    assert!(steps.iter().all(|s| s.method == "auto"));
    let last = steps.last().unwrap();
    assert_eq!(
        (last.result.as_str(), last.reason.as_str()),
        ("ok", "finish")
    );
    assert_eq!((last.confidence, last.cost_cny), (None, 0.0));
    let status: String = store
        .conn()
        .query_row("SELECT status FROM run WHERE id=?1", [&run], |r| r.get(0))
        .unwrap();
    assert_eq!(status, "done");
}

#[tokio::test]
async fn login_screen_becomes_an_ask() {
    let skill = Skill::parse(MORNING).unwrap();
    let login = screen(&[("登录", "", [0, 900, 1080, 1000], true)]);
    let (out, _, store, _) =
        run_skill(&skill, &[desktop(), login], &NoAgent, RunOptions::default()).await;
    assert!(matches!(
        out,
        Outcome::Waiting {
            kind: AskKind::Login,
            ..
        }
    ));
    let n: i64 = store
        .conn()
        .query_row(
            "SELECT count(*) FROM ask WHERE kind='login' AND status='open'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(n, 1);
}

#[tokio::test]
async fn verification_screen_freezes_the_run() {
    let skill = Skill::parse(MORNING).unwrap();
    let verify = screen(&[("拖动滑块完成安全验证", "", [0, 900, 1080, 1000], false)]);
    let (out, actions, _, _) = run_skill(
        &skill,
        &[desktop(), verify],
        &NoAgent,
        RunOptions::default(),
    )
    .await;
    assert!(
        matches!(
            out,
            Outcome::Waiting {
                kind: AskKind::Verify,
                ..
            }
        ),
        "{out:?}"
    );
    assert_eq!(actions.len(), 1, "only the launch happened");
}

/// Agent stub that points at the node whose text matches.
struct FindText(&'static str);
impl Agent for FindText {
    fn locate<'a>(&'a self, req: &'a LocateRequest) -> BoxFut<'a, anyhow::Result<LocateResult>> {
        let idx = req
            .tree
            .lines()
            .find(|l| l.contains(&format!("\"{}\"", self.0)))
            .and_then(|l| l.trim_start_matches('[').split(']').next()?.parse().ok());
        Box::pin(async move {
            Ok(LocateResult {
                node: idx,
                x: None,
                y: None,
                found: idx.is_some(),
                confidence: 0.9,
                reason: "stub".into(),
                cost_cny: 0.01,
                model: Some("stub-vl".into()),
                usage: Some(crate::agent::Usage {
                    input_tokens: Some(800),
                    output_tokens: Some(60),
                    cached_tokens: Some(0),
                }),
            })
        })
    }
}

#[tokio::test]
async fn vision_fallback_recovers_and_records_patch() {
    let skill = Skill::parse(MORNING).unwrap();
    let screens = [desktop(), home_renamed(), profile()];
    let (out, actions, store, run) =
        run_skill(&skill, &screens, &FindText("我的"), RunOptions::default()).await;
    assert_eq!(
        out,
        Outcome::Done {
            result: json!({ "followers": 12000 })
        }
    );
    assert!(
        actions
            .iter()
            .any(|a| matches!(a, Action::Tap { x: 980, y: 1850 }))
    );
    let steps = trace(&store, &run).unwrap();
    assert!(
        steps
            .iter()
            .any(|s| s.method == "vision" && s.result == "ok")
    );
    let patch: String = store
        .conn()
        .query_row(
            "SELECT patch FROM skill_patch WHERE evidence_run=?1",
            [&run],
            |r| r.get(0),
        )
        .unwrap();
    let patch: Value = serde_json::from_str(&patch).unwrap();
    assert_eq!(patch["new"], json!({ "text": "我的" }));
    assert_eq!(patch["old"], json!({ "desc": "我" }));
    let vision: i64 = store
        .conn()
        .query_row("SELECT vision_calls FROM run WHERE id=?1", [&run], |r| {
            r.get(0)
        })
        .unwrap();
    assert_eq!(vision, 1);
    let u = crate::runlog::usage_since(&store, Some("a1"), 0).unwrap();
    assert_eq!((u.calls, u.tokens_in, u.tokens_out), (1, 800, 60));
    assert!((u.cost_cny - 0.01).abs() < 1e-9);
    let cost: f64 = store
        .conn()
        .query_row("SELECT cost_cny FROM run WHERE id=?1", [&run], |r| r.get(0))
        .unwrap();
    assert!((cost - 0.01).abs() < 1e-9);
}

#[tokio::test]
async fn without_a_model_a_broken_selector_fails_cleanly() {
    let skill = Skill::parse(MORNING).unwrap();
    let (out, _, _, _) = run_skill(
        &skill,
        &[desktop(), home_renamed()],
        &NoAgent,
        RunOptions::default(),
    )
    .await;
    match out {
        Outcome::Failed { step, reason } => {
            assert_eq!(step, "steps[3]");
            assert!(reason.contains("找不到"));
        }
        o => panic!("{o:?}"),
    }
}

const REPLY: &str = r#"
id: t.reply
app: com.xingin.xhs
version: 1
commits:
  reply: { button: { text: 发送 } }
steps:
  - commit:
      kind: reply
      target: "{comment.user}|{comment.text|head:4}"
      payload: { text: "{draft}" }
      intent: 发送按钮
      assert: { sel: { text_contains: "{draft|head:4}" } }
  - finish: {}
"#;

fn reply_box() -> String {
    screen(&[
        ("谢谢喜欢", "", [0, 1700, 800, 1780], false),
        ("发送", "", [900, 1700, 1060, 1780], true),
    ])
}

fn reply_opts(trust: Trust, confirmed: Vec<String>) -> RunOptions {
    let mut vars = BTreeMap::new();
    vars.insert(
        "comment".into(),
        json!({ "user": "阿花", "text": "好好看啊求教程" }),
    );
    vars.insert("draft".into(), json!("谢谢喜欢"));
    RunOptions {
        trust,
        confirmed,
        vars,
        ..Default::default()
    }
}

#[tokio::test]
async fn confirm_trust_creates_draft_and_does_not_tap() {
    let skill = Skill::parse(REPLY).unwrap();
    let (out, actions, store, _) = run_skill(
        &skill,
        &[reply_box()],
        &NoAgent,
        reply_opts(Trust::Confirm, vec![]),
    )
    .await;
    assert!(matches!(out, Outcome::Done { .. }));
    assert!(actions.is_empty(), "nothing may be tapped: {actions:?}");
    let (text, status): (String, String) = store
        .conn()
        .query_row("SELECT text, status FROM draft", [], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .unwrap();
    assert_eq!((text.as_str(), status.as_str()), ("谢谢喜欢", "pending"));
    let decision: String = store
        .conn()
        .query_row("SELECT decision FROM commit_log", [], |r| r.get(0))
        .unwrap();
    assert_eq!(decision, "queued_confirm");
}

#[tokio::test]
async fn confirmed_item_is_sent_once_then_skipped() {
    let skill = Skill::parse(REPLY).unwrap();
    let target = "阿花|好好看啊".to_string();
    let store = store_with_account();
    for round in 0..2 {
        let gw = Gateway::new(
            FakePhone::new(&[reply_box()]),
            Takeover::default(),
            skill.commit_buttons(),
            vec![],
        );
        let log = RunLog::start(
            &store,
            NewRun {
                phone_id: "B",
                account_id: Some("a1"),
                job_id: None,
                skill_id: &skill.id,
                skill_version: 1,
                priority: 3,
            },
            None,
        )
        .unwrap();
        let out = Runtime::new(
            &gw,
            &NoAgent,
            log,
            &skill,
            RunOptions {
                phone_id: "B".into(),
                ..reply_opts(Trust::Confirm, vec![target.clone()])
            },
        )
        .run()
        .await;
        assert!(matches!(out, Outcome::Done { .. }), "{out:?}");
        let taps = gw.phone_ref().actions.lock().unwrap().len();
        assert_eq!(taps, if round == 0 { 1 } else { 0 }, "round {round}");
    }
    let done: i64 = store
        .conn()
        .query_row(
            "SELECT count(*) FROM progress WHERE key='阿花|好好看啊'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(done, 1);
}

const ROGUE: &str = r#"
id: t.rogue
app: com.xingin.xhs
version: 1
commits:
  reply: { button: { text: 发送 } }
steps:
  - tap: { sel: { text: 发送 }, intent: 直接点发送 }
"#;

#[tokio::test]
async fn plain_tap_on_submit_button_is_refused_by_gateway() {
    let skill = Skill::parse(ROGUE).unwrap();
    let (out, actions, _, _) =
        run_skill(&skill, &[reply_box()], &NoAgent, RunOptions::default()).await;
    match out {
        Outcome::Failed { reason, .. } => assert!(reason.contains("网关拒绝"), "{reason}"),
        o => panic!("{o:?}"),
    }
    assert!(actions.is_empty());
}

#[test]
fn templates_render() {
    let skill = Skill::parse(MORNING).unwrap();
    let store = store_with_account();
    let gw = Gateway::new(FakePhone::new(&[]), Takeover::default(), vec![], vec![]);
    let log = RunLog::start(
        &store,
        NewRun {
            phone_id: "B",
            account_id: None,
            job_id: None,
            skill_id: "t",
            skill_version: 1,
            priority: 0,
        },
        None,
    )
    .unwrap();
    let mut vars = BTreeMap::new();
    vars.insert("c".into(), json!({ "user": "阿花", "n": 3 }));
    let rt = Runtime::new(
        &gw,
        &NoAgent,
        log,
        &skill,
        RunOptions {
            vars,
            ..Default::default()
        },
    );
    assert_eq!(
        rt.render("{c.user}|{c.user|head:1}|{c.n}|{missing}|{"),
        "阿花|阿|3||{"
    );
    let mut rt = rt;
    rt.vars
        .insert("d".into(), json!("笔记,夏天,来自树语,1.2万赞，30阅读"));
    assert_eq!(rt.render("{d|before:赞}"), "笔记,夏天,来自树语");
    assert_eq!(rt.render("{d|after:来自}"), "树语,1.2万赞，30阅读");
    rt.vars.insert("topics".into(), json!(["周末", "散步"]));
    assert_eq!(rt.render("{topics.1}|{topics.5}"), "散步|");
    // default: for what is empty (a nickname that could not be read) or missing.
    assert_eq!(
        rt.render("「{c.user|default:有位用户}」|「{nobody|default:有位用户}」"),
        "「阿花」|「有位用户」"
    );
    assert_eq!(
        rt.render_value(&json!({ "n": "{c.n}", "s": "x{c.n}" })),
        json!({ "n": 3, "s": "x3" })
    );
}

#[test]
fn reads_png_size() {
    let mut png = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR".to_vec();
    png.extend_from_slice(&1080u32.to_be_bytes());
    png.extend_from_slice(&1920u32.to_be_bytes());
    assert_eq!(png_size(Some(&png)), Some((1080, 1920)));
    assert_eq!(png_size(Some(b"nope")), None);
}

/// Agent that only finds things when it gets a screenshot, and reports whether it got one.
struct NeedsImage(std::sync::Mutex<Vec<bool>>);
impl Agent for NeedsImage {
    fn locate<'a>(&'a self, req: &'a LocateRequest) -> BoxFut<'a, anyhow::Result<LocateResult>> {
        let has = req.screenshot_b64.is_some();
        self.0.lock().unwrap().push(has);
        Box::pin(async move {
            Ok(LocateResult {
                node: None,
                x: has.then_some(490),
                y: has.then_some(925),
                found: has,
                confidence: 0.9,
                reason: "stub".into(),
                cost_cny: 0.0,
                model: None,
                usage: None,
            })
        })
    }
}

#[tokio::test]
async fn vision_tries_tree_first_then_screenshot() {
    // FakePhone returns no screenshot, so the image tier is skipped: one call, tree only.
    let skill = Skill::parse(MORNING).unwrap();
    let agent = NeedsImage(Default::default());
    let (out, _, _, _) = run_skill(
        &skill,
        &[desktop(), home_renamed()],
        &agent,
        RunOptions::default(),
    )
    .await;
    assert!(matches!(out, Outcome::Failed { .. }));
    assert_eq!(*agent.0.lock().unwrap(), vec![false]);
}

const NOTES: &str = r#"
id: t.notes
app: com.xingin.xhs
version: 1
steps:
  - foreach:
      items: { desc_regex: "^笔记," }
      max: 3
      key: "{item.desc}"
      into: posts
      scroll: { max_swipes: 1 }
      do:
        - parse:
            from: "{item.desc}"
            regex: "^笔记,(?P<title>.*?),来自.*?,(?P<likes>[\\d.]+[万w]?)赞"
            into: n
            counts: [likes]
        - emit: { title: "{n.title}", likes: "{n.likes}" }
  - finish: { result: { posts: "{posts}" } }
"#;

fn notes_page(items: &[(&str, &str)]) -> String {
    let nodes: Vec<(String, [i32; 4])> = items
        .iter()
        .enumerate()
        .map(|(i, (t, l))| {
            (
                format!("笔记,{t},来自树语,{l}赞，3阅读"),
                [0, 300 + i as i32 * 400, 700, 650 + i as i32 * 400],
            )
        })
        .collect();
    let refs: Vec<(&str, &str, [i32; 4], bool)> = nodes
        .iter()
        .map(|(d, b)| ("", d.as_str(), *b, true))
        .collect();
    screen(&refs)
}

#[tokio::test]
async fn foreach_parses_items_and_scrolls_for_more() {
    let skill = Skill::parse(NOTES).unwrap();
    // First screen has two notes; after one swipe, the third appears (plus a repeat).
    let first = notes_page(&[("夏天", "12"), ("捉迷藏", "1.2万")]);
    let second = notes_page(&[("捉迷藏", "1.2万"), ("大山", "0")]);
    let (out, actions, _, _) =
        run_skill(&skill, &[first, second], &NoAgent, RunOptions::default()).await;
    assert_eq!(
        out,
        Outcome::Done {
            result: json!({ "posts": [
                { "title": "夏天", "likes": 12 },
                { "title": "捉迷藏", "likes": 12000 },
                { "title": "大山", "likes": 0 },
            ] })
        }
    );
    assert_eq!(
        actions
            .iter()
            .filter(|a| matches!(a, Action::Swipe { .. }))
            .count(),
        1
    );
}

#[tokio::test]
async fn foreach_stops_when_nothing_new_after_scrolling() {
    let skill = Skill::parse(NOTES).unwrap();
    let page = notes_page(&[("夏天", "12")]);
    let (out, actions, _, _) = run_skill(
        &skill,
        &[page.clone(), page],
        &NoAgent,
        RunOptions::default(),
    )
    .await;
    assert_eq!(
        out,
        Outcome::Done {
            result: json!({ "posts": [{ "title": "夏天", "likes": 12 }] })
        }
    );
    assert_eq!(actions.len(), 1, "one swipe, then give up");
}

#[tokio::test]
async fn foreach_with_min_fails_when_it_finds_too_few() {
    let yaml = NOTES.replace("      into: posts\n", "      into: posts\n      min: 1\n");
    let skill = Skill::parse(&yaml).unwrap();
    let empty = notes_page(&[]);
    let (out, _, _, _) = run_skill(
        &skill,
        &[empty.clone(), empty],
        &NoAgent,
        RunOptions::default(),
    )
    .await;
    assert!(
        matches!(&out, Outcome::Failed { reason, .. } if reason.contains("只找到 0 个")),
        "{out:?}"
    );
    // Without min, finding none is fine.
    let (out, _, _, _) = run_skill(
        &Skill::parse(NOTES).unwrap(),
        &[notes_page(&[]), notes_page(&[])],
        &NoAgent,
        RunOptions::default(),
    )
    .await;
    assert!(matches!(out, Outcome::Done { .. }));
}

#[tokio::test]
async fn foreach_yields_at_safe_point_and_resumes() {
    let yaml = NOTES.replace(
        "      into: posts\n",
        "      into: posts\n      checkpoint: true\n",
    );
    let skill = Skill::parse(&yaml).unwrap();
    let page = notes_page(&[("夏天", "12"), ("捉迷藏", "1.2万"), ("大山", "0")]);
    let flag = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true));
    let opts = RunOptions {
        yield_flag: Some(flag.clone()),
        ..Default::default()
    };
    let (out, _, _, _) = run_skill(&skill, std::slice::from_ref(&page), &NoAgent, opts).await;
    let Outcome::Yielded { checkpoint } = out else {
        panic!("{out:?}")
    };
    assert_eq!(
        checkpoint["foreach"]["steps[0]"],
        json!(["笔记,夏天,来自树语,12赞，3阅读"])
    );
    // Resume without the flag: the first item is skipped, the other two are processed.
    let opts = RunOptions {
        resume: Some(checkpoint),
        ..Default::default()
    };
    let (out, _, _, _) = run_skill(&skill, &[page], &NoAgent, opts).await;
    let Outcome::Done { result } = out else {
        panic!("{out:?}")
    };
    let titles: Vec<&str> = result["posts"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| p["title"].as_str().unwrap())
        .collect();
    assert_eq!(
        titles,
        vec!["夏天", "捉迷藏", "大山"],
        "items from before the yield are kept"
    );
}

// ---- replies (W4) ----

const REPLIES: &str = r#"
id: t.reply_comments
app: com.xingin.xhs
version: 1
commits:
  reply: { button: { text: 发送 } }
steps:
  - foreach:
      items: { desc_regex: "^评论," }
      key: "{item.desc}"
      max: 5
      checkpoint: true
      do:
        - parse: { from: "{item.desc}", regex: "^评论,(?P<user>[^,]+),(?P<text>.+)$", into: c }
        - llm: { cap: reply, input: { user: "{c.user}", text: "{c.text}" }, into: r, target: "{c.user}|{c.text|head:20}" }
        - if:
            var: r.action
            equals: ask
            then:
              - ask: { kind: decide, title: "「{c.user}」的评论需要你看一下", body: "{c.text}", continue: true }
              - next
        - if: { var: r.action, equals: skip, then: [ next ] }
        - commit:
            kind: reply
            target: "{c.user}|{c.text|head:20}"
            payload: { text: "{r.text}", comment: { user: "{c.user}", text: "{c.text}" } }
            intent: 发送按钮
            prepare:
              - tap_item: {}
              - input: { text: "{r.text}", verify: false }
"#;

fn comments_page() -> String {
    screen(&[
        ("", "评论,阿花,好可爱", [0, 200, 1080, 400], true),
        ("", "评论,路人,多少钱怎么买", [0, 450, 1080, 650], true),
        ("", "评论,机器人,[赞R]", [0, 700, 1080, 900], true),
        ("发送", "", [900, 1800, 1060, 1900], true),
    ])
}

/// Reply writer stub: price questions -> ask, emoji -> skip, else a reply.
struct Writer(std::sync::Mutex<Vec<String>>);
impl Agent for Writer {
    fn locate<'a>(&'a self, _req: &'a LocateRequest) -> BoxFut<'a, anyhow::Result<LocateResult>> {
        Box::pin(async { anyhow::bail!("no") })
    }
    fn call<'a>(&'a self, method: &'a str, params: Value) -> BoxFut<'a, anyhow::Result<Value>> {
        if method == "skill_step" {
            let action = if params["progress"]["processed"] == 0 {
                json!({"kind":"reply","node":6})
            } else {
                json!({"kind":"done"})
            };
            return Box::pin(async move { Ok(json!({"action":action})) });
        }
        let text = params["comment"]["text"]
            .as_str()
            .unwrap_or_default()
            .to_string();
        self.0.lock().unwrap().push(format!("{method}:{text}"));
        Box::pin(async move {
            Ok(if let Some(answer) = params["approvedReply"].as_str() {
                json!({ "action":"reply","text":answer,"reason":"固定问答" })
            } else if text.contains("多少钱") {
                json!({ "action": "ask", "sensitive": "询价", "text": null, "reason": "询价", "costCny": 0.001, "model": "w" })
            } else if text.starts_with('[') {
                json!({ "action": "skip", "text": null, "reason": "表情", "costCny": 0.001, "model": "w" })
            } else {
                json!({ "action": "reply", "text": "谢谢喜欢～", "reason": "夸奖", "costCny": 0.001, "model": "w" })
            })
        })
    }
}

#[tokio::test]
async fn confirm_mode_drafts_without_touching_the_phone_then_send_run_sends_once() {
    let skill = Skill::parse(REPLIES).unwrap();
    let writer = Writer(Default::default());
    let store = store_with_account();
    let run_once = |resume: Option<Value>| {
        let store = &store;
        let skill = &skill;
        let writer = &writer;
        async move {
            let gw = Gateway::new(
                FakePhone::new(&[comments_page()]),
                Takeover::default(),
                skill.commit_buttons(),
                vec![],
            );
            let log = RunLog::start(
                store,
                NewRun {
                    phone_id: "B",
                    account_id: Some("a1"),
                    job_id: None,
                    skill_id: &skill.id,
                    skill_version: 1,
                    priority: 20,
                },
                None,
            )
            .unwrap();
            let out = Runtime::new(
                &gw,
                writer,
                log,
                skill,
                RunOptions {
                    phone_id: "B".into(),
                    resume,
                    ..Default::default()
                },
            )
            .run()
            .await;
            let actions = gw.phone_ref().actions.lock().unwrap().clone();
            (out, actions)
        }
    };

    // 1) 先给我看: one draft, one ask, one skip, and nothing typed or tapped.
    let (out, actions) = run_once(None).await;
    assert!(matches!(out, Outcome::Done { .. }), "{out:?}");
    assert!(
        actions.is_empty(),
        "confirm mode must not touch the phone: {actions:?}"
    );
    let drafts = crate::memory::pending_drafts(&store, Some("a1")).unwrap();
    assert_eq!(drafts.len(), 1);
    assert_eq!(
        (drafts[0].comment_user.as_str(), drafts[0].text.as_str()),
        ("阿花", "谢谢喜欢～")
    );
    let asks: Vec<String> = {
        let c = store.conn();
        let mut st = c.prepare("SELECT title FROM ask").unwrap();
        st.query_map([], |r| r.get(0)).unwrap().flatten().collect()
    };
    assert_eq!(asks, vec!["「路人」的评论需要你看一下"]);
    let ledger: i64 = store
        .conn()
        .query_row("SELECT count(*) FROM ledger WHERE cap='reply'", [], |r| {
            r.get(0)
        })
        .unwrap();
    assert_eq!(ledger, 3);

    // 2) The user edits and confirms; the send run uses the edited text and sends exactly once.
    store.conn().execute_batch(
        "INSERT INTO skill(id, app) VALUES ('t.reply_comments', 'x');
         INSERT INTO job(id, account_id, skill_id, schedule, priority) VALUES ('j1', 'a1', 't.reply_comments', 'every 2h', 20);",
    ).unwrap();
    store
        .conn()
        .execute("UPDATE run SET job_id='j1'", [])
        .unwrap();
    let d = crate::memory::confirm(&store, &drafts[0].id, Some("谢谢你呀，下次多拍点～")).unwrap();
    let send_run = d.send_run.unwrap();
    let cp: String = store
        .conn()
        .query_row("SELECT checkpoint FROM run WHERE id=?1", [&send_run], |r| {
            r.get(0)
        })
        .unwrap();
    let calls_before = writer.0.lock().unwrap().len();
    let (out, actions) = run_once(Some(serde_json::from_str(&cp).unwrap())).await;
    assert_eq!(
        out,
        Outcome::Done {
            result: json!({ "sent": "阿花|好可爱" })
        }
    );
    assert_eq!(
        writer.0.lock().unwrap().len(),
        calls_before,
        "send run must not call the model"
    );
    assert!(
        matches!(actions.as_slice(), [Action::Tap { .. }, Action::Text { text }, Action::Tap { x: 980, y: 1850 }] if text == "谢谢你呀，下次多拍点～"),
        "{actions:?}"
    );

    // 3) A later normal run does not reply to 阿花 again.
    let (_, actions) = run_once(None).await;
    assert!(actions.is_empty());
    let pending = crate::memory::pending_drafts(&store, Some("a1")).unwrap();
    assert!(
        pending.is_empty(),
        "no new draft for an already-sent comment: {pending:?}"
    );
}

#[tokio::test]
async fn chat_task_sends_replies_without_button_grants() {
    let skill = Skill::parse(REPLIES).unwrap();
    for (chat_task, expected) in [(true, 1), (false, 0)] {
        let opts = RunOptions {
            chat_task,
            ..Default::default()
        };
        let writer = Writer(Default::default());
        let (_, actions, _, _) = run_skill(&skill, &[comments_page()], &writer, opts).await;
        let sends = actions
            .iter()
            .filter(|a| matches!(a, Action::Tap { x: 980, y: 1850 }))
            .count();
        assert_eq!(sends, expected);
    }
}

#[tokio::test]
async fn auto_trust_types_and_sends_through_the_gateway() {
    let skill = Skill::parse(REPLIES).unwrap();
    let writer = Writer(Default::default());
    let (out, actions, store, _) = run_skill(
        &skill,
        &[comments_page()],
        &writer,
        RunOptions {
            trust: Trust::Auto,
            ..Default::default()
        },
    )
    .await;
    assert!(matches!(out, Outcome::Done { .. }), "{out:?}");
    let sends = actions
        .iter()
        .filter(|a| matches!(a, Action::Tap { x: 980, y: 1850 }))
        .count();
    assert_eq!(sends, 1, "only the normal comment is replied to");
    let done: i64 = store
        .conn()
        .query_row(
            "SELECT count(*) FROM commit_log WHERE status='done'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(done, 1);
}

#[test]
fn human_only_asks_cannot_continue() {
    let bad = REPLIES.replace("kind: decide", "kind: verify");
    assert!(Skill::parse(&bad).is_err());
}

// ---- publishing (W5) ----

const PUBLISH: &str = r#"
id: t.publish
app: com.xingin.xhs
version: 1
commits:
  publish: { button: { text: 发笔记 } }
steps:
  - tap: { sel: { text: 添加标题 }, intent: 标题 }
  - input: { text: "{post.title}", verify: false }
  - commit:
      kind: publish
      target: "{post.id}"
      payload: { title: "{post.title}" }
      intent: 发笔记
  - finish: {}
"#;

fn post_page() -> String {
    screen(&[
        ("添加标题", "", [0, 400, 1440, 600], true),
        ("发笔记", "", [1200, 100, 1400, 200], true),
        ("发笔记", "", [800, 2380, 1100, 2460], true),
    ])
}

#[tokio::test]
async fn publish_only_with_a_confirmed_post_and_reports_it() {
    let skill = Skill::parse(PUBLISH).unwrap();
    let post = json!({ "send": { "target": "ct_1", "content": { "id": "ct_1", "title": "周末野餐", "body": "b", "count": 1 } } });
    let (out, actions, _, _) = run_skill(
        &skill,
        &[post_page()],
        &NoAgent,
        RunOptions {
            resume: Some(post),
            ..Default::default()
        },
    )
    .await;
    assert_eq!(
        out,
        Outcome::Done {
            result: json!({ "published": "ct_1" })
        }
    );
    assert!(matches!(actions.last(), Some(Action::Tap { .. })));
    assert!(
        actions
            .iter()
            .any(|a| matches!(a, Action::Text { text } if text == "周末野餐"))
    );
    // Without a confirmed post (a plain scheduled run), 先给我看 means: draft only, never tap 发笔记.
    let (out, actions, _, _) =
        run_skill(&skill, &[post_page()], &NoAgent, RunOptions::default()).await;
    assert!(matches!(out, Outcome::Done { .. }));
    assert!(
        !actions.iter().any(|a| matches!(
            a,
            Action::Tap { x: 1300, y: 150 } | Action::Tap { x: 950, y: 2420 }
        )),
        "{actions:?}"
    );
}

#[tokio::test]
async fn both_publish_buttons_are_guarded() {
    let rogue = PUBLISH.replace("  - commit:\n      kind: publish\n      target: \"{post.id}\"\n      payload: { title: \"{post.title}\" }\n      intent: 发笔记\n", "  - tap: { sel: { text: 发笔记, index: 1 }, intent: 底部发笔记 }\n");
    let skill = Skill::parse(&rogue).unwrap();
    let post = json!({ "send": { "target": "ct_1", "content": { "id": "ct_1", "title": "t" } } });
    let (out, _, _, _) = run_skill(
        &skill,
        &[post_page()],
        &NoAgent,
        RunOptions {
            resume: Some(post),
            ..Default::default()
        },
    )
    .await;
    assert!(
        matches!(&out, Outcome::Failed { reason, .. } if reason.contains("网关拒绝")),
        "{out:?}"
    );
}

// ---- warm-up (W6) ----

const WARMUP: &str = r#"
id: t.warmup
app: com.xingin.xhs
version: 1
budget: { steps: 200, max_minutes: 0.02 }
commits:
  like: { button: { desc_regex: "^点赞" } }
steps:
  - foreach:
      items: { label_regex: "^笔记 ", clickable: true }
      max: 50
      key: "{item.desc}"
      do:
        - tap_item: {}
        - sleep: { time: 200ms }
        - if:
            var: like
            equals: true
            then:
              - commit: { kind: like, target: "like|{item.desc}", intent: 点赞, confirmable: false }
        - back
  - finish: { result: { ok: true } }
"#;

// Exercise safeguards for old checkpoints with test-only metadata, outside the skill registry.
fn legacy_fixture(name: &str) -> Skill {
    let mut meta =
        json!({"id":format!("xhs.{name}"),"app":"com.xingin.xhs","version":1,"steps":[]});
    match name {
        "warmup" => {
            meta["params"] = json!([
                {"name":"topics","type":"list","required":false},
                {"name":"like","type":"bool","required":false,"default":"否"},
                {"name":"follow","type":"bool","required":false,"default":"否"}
            ]);
            meta["commits"] = json!({"like":{"button":{"label_regex":"^点赞( [0-9]+)?$"}},"follow":{"button":{"text":"关注"}}});
        }
        "publish" => meta["commits"] = json!({"publish":{"button":{"text":"发笔记"}}}),
        "reply_comments" => {
            meta["params"] =
                json!([{"name":"limit","type":"number","required":false,"default":"20"}]);
            meta["commits"] = json!({"reply":{"button":{"text":"发送"}}});
        }
        "morning_check" => {}
        _ => panic!("unknown fixture"),
    }
    let mut skill: Skill = serde_json::from_value(meta).unwrap();
    skill.prompt =
        Some(std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/runtime/mock-prompt.md"));
    skill
}

struct Decisions(std::sync::Mutex<std::collections::VecDeque<Value>>);
impl Agent for Decisions {
    fn locate<'a>(&'a self, req: &'a LocateRequest) -> BoxFut<'a, anyhow::Result<LocateResult>> {
        NoAgent.locate(req)
    }
    fn call<'a>(&'a self, method: &'a str, params: Value) -> BoxFut<'a, anyhow::Result<Value>> {
        assert_eq!(method, "skill_step");
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../skills");
        let id = params["skill"].as_str().unwrap();
        let skill = match id {
            "xhs.morning_check" | "xhs.publish" | "xhs.reply_comments" | "xhs.warmup" => {
                legacy_fixture(id.strip_prefix("xhs.").unwrap())
            }
            _ => Skill::load(&crate::orchestrator::skill_path(&dir, id)).unwrap(),
        };
        assert_eq!(params["app"], skill.app);
        let file = skill.prompt.unwrap();
        let text = std::fs::read_to_string(file).unwrap();
        assert_eq!(
            params["instructions"],
            text.split_once("\n---").unwrap().1.trim()
        );
        assert!(!params["instructions"].as_str().unwrap().contains("steps:"));
        let action = self.0.lock().unwrap().pop_front().unwrap();
        Box::pin(async move { Ok(json!({"action":action})) })
    }
}

#[tokio::test]
async fn prompt_reads_real_nodes_only_and_rejects_unapproved_submits() {
    let page = screen(&[
        ("1.2万", "", [40, 300, 140, 380], false),
        ("发送", "", [40, 400, 140, 480], true),
    ]);
    let skill = legacy_fixture("morning_check");
    for (action, ok) in [
        (
            json!({"kind":"done","fields":{"followers":1,"published":"bad"}}),
            true,
        ),
        (json!({"kind":"done","fields":{"followers":12000}}), false),
        (json!({"kind":"tap","node":2}), false),
        (json!({"kind":"publish"}), false),
    ] {
        let agent = Decisions(std::sync::Mutex::new([action].into()));
        let (out, actions, _, _) = run_skill(
            &skill,
            std::slice::from_ref(&page),
            &agent,
            RunOptions::default(),
        )
        .await;
        assert!(actions.is_empty());
        if ok {
            assert_eq!(
                out,
                Outcome::Done {
                    result: json!({"followers":12000})
                }
            );
        } else {
            assert!(matches!(out, Outcome::Failed { .. }));
        }
    }
}

#[tokio::test]
async fn reply_stops_unproductive_waits_without_guessing_account_status() {
    let skill = legacy_fixture("reply_comments");
    let page = screen(&[("加载中", "", [10, 300, 500, 800], false)]);
    let agent = Decisions(std::sync::Mutex::new(
        vec![json!({"kind":"wait"}); 4].into(),
    ));
    let (out, actions, _, _) = run_skill(&skill, &[page], &agent, RunOptions::default()).await;
    assert!(
        matches!(&out, Outcome::Failed { reason, .. } if reason.contains("连续等待")),
        "{out:?}"
    );
    assert!(actions.is_empty());
}

#[tokio::test]
async fn douyin_profile_rejects_author_on_recommendation_tab() {
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../skills");
    let skill = Skill::load(&crate::orchestrator::skill_path(
        &dir,
        "douyin.profile_sync",
    ))
    .unwrap();
    let page = screen(&[
        ("推荐", "", [10, 10, 100, 100], true),
        ("作者", "", [10, 300, 500, 800], false),
        ("我", "", [900, 1700, 1050, 1800], true),
    ])
    .replace("com.xingin.xhs", &skill.app)
    .replace(r#"text="推荐""#, r#"text="推荐" selected="true""#);
    let agent = Decisions(std::sync::Mutex::new(
        vec![json!({"kind":"done","fields":{"handle":2}}); 2].into(),
    ));
    let (out, actions, _, _) = run_skill(&skill, &[page], &agent, RunOptions::default()).await;
    assert!(
        matches!(&out, Outcome::Failed { reason, .. } if reason.contains("推荐页")),
        "{out:?}"
    );
    assert!(actions.is_empty());
}

#[tokio::test]
async fn warmup_without_topics_reads_feed_without_search_or_engagement() {
    let skill = legacy_fixture("warmup");
    let page = screen(&[("", "笔记 首页推荐", [10, 300, 500, 800], true)]);
    for input in [json!({}), json!({"topics":[]})] {
        let agent = Decisions(std::sync::Mutex::new(
            [
                json!({"kind":"fail","reason":"授权参数未提供 topics"}),
                json!({"kind":"note","node":1}),
                json!({"kind":"done","reason":"浏览了首页推荐"}),
            ]
            .into(),
        ));
        let (out, actions, _, _) = run_skill(
            &skill,
            &[page.clone()],
            &agent,
            RunOptions {
                vars: skill.bind(&input).unwrap(),
                ..Default::default()
            },
        )
        .await;
        assert!(matches!(out, Outcome::Done { .. }), "{out:?}");
        assert!(matches!(actions.as_slice(), [Action::Tap { .. }]));
    }
}

#[tokio::test]
async fn warmup_only_likes_when_enabled_and_skips_missing_buttons() {
    let skill = legacy_fixture("warmup");
    for (like, button, expected) in [
        (true, "点赞 8", true),
        (false, "点赞 8", false),
        (true, "已点赞", false),
        (true, "", false),
        (true, "点赞，已有123456人点赞，双击直播间", false),
    ] {
        let page = screen(&[
            ("", "笔记 第一篇", [10, 300, 500, 800], true),
            ("", button, [700, 1400, 800, 1500], true),
        ]);
        let agent = Decisions(std::sync::Mutex::new(
            [
                json!({"kind":"note","node":1}),
                json!({"kind":"like"}),
                json!({"kind":"done"}),
            ]
            .into(),
        ));
        let vars = skill
            .bind(&json!({"like":like,"topics":"泡泡玛特新品"}))
            .unwrap();
        assert_eq!(vars["topics"], json!(["泡泡玛特新品"]));
        let (out, actions, _, _) = run_skill(
            &skill,
            &[page],
            &agent,
            RunOptions {
                vars,
                ..Default::default()
            },
        )
        .await;
        assert_eq!(matches!(out, Outcome::Done { .. }), like, "{out:?}");
        assert_eq!(actions.len(), 1 + usize::from(expected));
        if expected {
            assert!(matches!(
                actions.last(),
                Some(Action::Tap { x: 750, y: 1450 })
            ));
        }
    }
}

#[tokio::test]
async fn profile_prompts_sync_the_bound_platform_and_preserve_local_names() -> Result<()> {
    use crate::orchestrator::{Config, Orchestrator, queue_once, skill_path};
    use std::sync::{Arc, Mutex};
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../skills");
    let runs = std::env::temp_dir().join(crate::runlog::new_id("profile-test"));
    for platform in ["bilibili", "douyin", "kuaishou", "weibo", "xhs"] {
        let store = Arc::new(Store::memory()?);
        let account = store.add_platform_account("B", "cn", "@本地名称", platform)?;
        let skill = Skill::load(&skill_path(&dir, &format!("{platform}.profile_sync")))?;
        let package = skill.app.clone();
        let agent = Decisions(Mutex::new(
            [json!({"kind":"done","fields":{"handle":1,"bio":2,"avatar_bounds":3}})].into(),
        ));
        let orch = Orchestrator::new(
            store.clone(),
            Arc::new(agent),
            Arc::new(move |_| {
                let xml = screen(&[
                    ("屏幕昵称", "", [32, 0, 100, 20], false),
                    ("本人简介", "", [32, 24, 100, 44], false),
                    ("", "", [0, 0, 30, 30], false),
                ])
                .replace("com.xingin.xhs", &package)
                .replace(
                    "text=\"\" class=\"android.widget.TextView\"",
                    "text=\"\" class=\"android.widget.ImageView\"",
                );
                let phone = FakePhone::new(&[xml]);
                phone.focus(&package);
                let mut png = std::io::Cursor::new(vec![]);
                image::RgbImage::new(100, 48)
                    .write_to(&mut png, image::ImageFormat::Png)
                    .unwrap();
                *phone.screenshot.lock().unwrap() = Some(png.into_inner());
                Box::new(phone)
            }),
            Config {
                skills_dir: dir.clone(),
                runs_dir: Some(runs.clone()),
                ..Default::default()
            },
        );
        let other = store.add_platform_account("B", "cn", "@另一个账号", "qq")?;
        assert!(queue_once(&store, &skill, "B", Some(&other), &json!({}), None).is_err());
        queue_once(&store, &skill, "B", Some(&account), &json!({}), None)?;
        orch.tick(crate::runlog::now_ms() + 100)?;
        tokio::time::timeout(Duration::from_secs(5), async {
            while !orch.is_idle() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await?;
        let saved = crate::view::accounts(&store)?
            .into_iter()
            .find(|a| a.id == account)
            .unwrap();
        assert_eq!(
            saved.profile_status, "ok",
            "{platform}: {:?}",
            saved.profile_error
        );
        assert_eq!(saved.profile_bio, "本人简介");
        assert_eq!(
            saved.handle,
            if platform == "xhs" {
                "屏幕昵称"
            } else {
                "@本地名称"
            }
        );
        assert!(
            saved
                .avatar_data
                .unwrap()
                .starts_with("data:image/png;base64,")
        );
    }
    std::fs::remove_dir_all(runs)?;
    Ok(())
}

#[tokio::test]
async fn prompt_job_uses_live_nodes_and_saves_the_snapshot_with_plugin_installed() -> Result<()> {
    use crate::orchestrator::{Config, Orchestrator};
    use std::sync::{Arc, Mutex};
    let store = Arc::new(store_with_account());
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../skills");
    let description =
        crate::assistant::tool(&store, &dir, "skill", &json!({"id":"xhs.read_stats"}))?;
    assert_eq!(description["runs"]["id"], "xhs.read_stats");
    assert!(
        description["instructions"]
            .as_str()
            .unwrap()
            .contains("逐篇记录")
    );
    let agent = Arc::new(Decisions(Mutex::new(
        [
            json!({"kind":"account","fields":{"followers":1}}),
            json!({"kind":"tap","node":2}),
            json!({"kind":"post","fields":{"comments":1,"saves":2}}),
            json!({"kind":"done"}),
        ]
        .into(),
    )));
    let orch = Orchestrator::new(
        store.clone(),
        agent,
        Arc::new(|_| {
            let phone = FakePhone::new(&[
                screen(&[
                    ("粉丝 1.2万", "", [0, 200, 200, 300], false),
                    (
                        "",
                        "笔记,早餐3种,来自小鹿,8赞，35阅读",
                        [0, 400, 600, 700],
                        true,
                    ),
                ]),
                screen(&[
                    ("评论 5", "", [0, 1200, 200, 1300], true),
                    ("收藏 7", "", [300, 1200, 500, 1300], true),
                ]),
            ]);
            phone.focus("com.xingin.xhs");
            Box::new(phone)
        }),
        Config {
            skills_dir: dir,
            ..Default::default()
        },
    );
    orch.register_mcp(
        "sma",
        crate::sma::schedule::resolve,
        Arc::new(|_| panic!("unexpected plugin execution")),
    );
    let job = crate::spaces::assign(
        &store,
        "a1",
        "xhs.read_stats",
        "at 09:00",
        None,
        json!({"notes":1}),
    )?;
    let run = orch.trigger(&job)?;
    orch.tick(crate::runlog::now_ms() + 100)?;
    tokio::time::timeout(Duration::from_secs(5), async {
        while !orch.is_idle() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await?;
    let snapshot = crate::stats::latest(&store, "a1")?.unwrap();
    assert_eq!(snapshot.followers, Some(12000));
    let post = &snapshot.posts[0];
    assert_eq!(post.title, "早餐3种");
    assert_eq!(
        (post.likes, post.comments, post.saves, post.views),
        (Some(8), Some(5), Some(7), Some(35))
    );
    assert_eq!(trace(&store, &run)?.len(), 4);
    Ok(())
}

#[tokio::test]
async fn prompt_publication_rechecks_approval_and_only_finishes_after_receipt() -> Result<()> {
    let store = store_with_account();
    let skill = legacy_fixture("publish");
    for changed in [true, false] {
        let content = crate::publish::create(
            &store,
            "a1",
            &[skill.prompt.as_ref().unwrap().display().to_string()],
            "早饭",
        )?;
        let draft = crate::publish::propose_caption(&store, &content, "早饭", "米粥")?;
        crate::publish::set_device_media(
            &store,
            &content,
            &[format!("/sdcard/Pictures/LoopPost-{content}/001.jpg")],
        )?;
        let run = crate::publish::confirm(&store, &draft, None, None, None)?.run_id;
        let checkpoint: String =
            store
                .conn()
                .query_row("SELECT checkpoint FROM run WHERE id=?1", [&run], |r| {
                    r.get(0)
                })?;
        if changed {
            store
                .conn()
                .execute("UPDATE content SET title='已修改' WHERE id=?1", [&content])?;
        }
        let phone = FakePhone::new(&[
            screen(&[
                ("", "首页", [0, 1700, 200, 1850], true),
                ("", "发布", [460, 1700, 620, 1850], true),
                ("", "我", [850, 1700, 1060, 1850], true),
            ]),
            screen(&[
                ("早饭", "", [0, 100, 200, 200], false),
                ("米粥", "", [0, 220, 200, 300], false),
                ("公开可见", "", [0, 500, 200, 600], false),
                ("发笔记", "", [0, 1700, 500, 1850], true),
            ]),
            screen(&[("发布成功", "", [300, 500, 600, 650], false)]),
        ]);
        phone.focus(&skill.app);
        let gw = Gateway::new(
            phone,
            Takeover::default(),
            skill.commit_buttons(),
            extra_human_only(&skill),
        );
        let log = RunLog::resume(&store, &run, None)?;
        let agent = Decisions(std::sync::Mutex::new(
            [json!({"kind":"tap","node":2}), json!({"kind":"publish"})].into(),
        ));
        let out = Runtime::new(
            &gw,
            &agent,
            log,
            &skill,
            RunOptions {
                phone_id: "B".into(),
                resume: Some(serde_json::from_str(&checkpoint)?),
                ..Default::default()
            },
        )
        .run()
        .await;
        let actions = gw.phone_ref().actions.lock().unwrap();
        if changed {
            assert!(actions.is_empty() && matches!(out, Outcome::Failed { .. }));
        } else {
            assert_eq!(actions.len(), 2, "{out:?}");
            assert_eq!(
                out,
                Outcome::Done {
                    result: json!({"published":content})
                }
            );
        }
    }
    Ok(())
}

fn feed() -> String {
    let items: Vec<(String, [i32; 4])> = (0..8)
        .map(|i| {
            (
                format!("笔记 第{i}篇 来自x 3赞"),
                [0, 300 + i * 200, 700, 480 + i * 200],
            )
        })
        .collect();
    let mut nodes: Vec<(&str, &str, [i32; 4], bool)> = items
        .iter()
        .map(|(d, b)| ("", d.as_str(), *b, true))
        .collect();
    nodes.push(("", "点赞 3", [800, 2380, 950, 2460], true));
    screen(&nodes)
}

#[tokio::test]
async fn warmup_browses_until_time_runs_out_and_never_likes_by_default() {
    let skill = Skill::parse(WARMUP).unwrap();
    let started = std::time::Instant::now();
    let (out, actions, store, run) = run_skill(
        &skill,
        &[feed()],
        &NoAgent,
        RunOptions {
            trust: Trust::Auto,
            ..Default::default()
        },
    )
    .await;
    assert_eq!(
        out,
        Outcome::Done {
            result: json!({ "ok": true })
        }
    );
    assert!(started.elapsed().as_secs_f64() < 5.0);
    assert!(
        !actions
            .iter()
            .any(|a| matches!(a, Action::Tap { x: 875, y: 2420 })),
        "no like without `like: true`"
    );
    let stopped: i64 = store
        .conn()
        .query_row(
            "SELECT count(*) FROM run_step WHERE run_id=?1 AND reason LIKE '到时间了%'",
            [&run],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(
        stopped, 1,
        "loop stopped by max_minutes, not by running out of items"
    );
}

#[tokio::test]
async fn likes_are_skipped_not_drafted_without_trust() {
    let skill = Skill::parse(WARMUP).unwrap();
    let mut vars = BTreeMap::new();
    vars.insert("like".into(), json!(true));
    let (_, actions, store, _) = run_skill(
        &skill,
        &[feed()],
        &NoAgent,
        RunOptions {
            vars: vars.clone(),
            ..Default::default()
        },
    )
    .await;
    assert!(
        !actions
            .iter()
            .any(|a| matches!(a, Action::Tap { x: 875, y: 2420 }))
    );
    let drafts: i64 = store
        .conn()
        .query_row("SELECT count(*) FROM draft", [], |r| r.get(0))
        .unwrap();
    assert_eq!(drafts, 0, "likes never go to the confirm stream");
    // With trust auto and like on, the gateway lets the like through.
    let (_, actions, _, _) = run_skill(
        &skill,
        &[feed()],
        &NoAgent,
        RunOptions {
            vars,
            trust: Trust::Auto,
            ..Default::default()
        },
    )
    .await;
    assert!(
        actions
            .iter()
            .any(|a| matches!(a, Action::Tap { x: 875, y: 2420 }))
    );
}

#[test]
fn chance_and_pick_validate() {
    assert!(
        Skill::parse("id: x\napp: y\nversion: 1\nsteps:\n  - if: { chance: 1.5, then: [] }\n")
            .is_err()
    );
    assert!(
        Skill::parse("id: x\napp: y\nversion: 1\nsteps:\n  - pick: { into: t, from: [] }\n")
            .is_err()
    );
    assert!(Skill::parse("id: x\napp: y\nversion: 1\nsteps:\n  - if: { chance: 0.5, then: [ back ] }\n  - pick: { into: t, from: [a, b] }\n").is_ok());
}

#[tokio::test]
async fn foreach_keyed_by_inner_text_does_not_repeat_cards_after_scrolling() {
    // Cards with no text of their own (the title is inside), shifted up after a scroll.
    let page = |dy: i32| {
        let card = |y: i32, t: &str| {
            format!(
                r#"<node text="" class="android.widget.FrameLayout" package="p" content-desc="" clickable="true" bounds="[0,{y}][700,{}]"><node text="{t}" class="android.widget.TextView" package="p" content-desc="" bounds="[10,{}][690,{}]" /></node>"#,
                y + 800,
                y + 700,
                y + 780
            )
        };
        format!(
            r#"<?xml version='1.0' ?><hierarchy rotation="0"><node text="" class="android.widget.FrameLayout" package="p" content-desc="" bounds="[0,0][1440,2560]">{}{}</node></hierarchy>"#,
            card(300 - dy, "海边看云"),
            card(1200 - dy, "红枫公园")
        )
    };
    let skill = Skill::parse(
        "id: t.cards\napp: p\nversion: 1\nsteps:\n  - foreach:\n      items: { class: FrameLayout, clickable: true, min_h: 500 }\n      key: \"{item.inner}\"\n      max: 5\n      into: cards\n      scroll: { max_swipes: 1 }\n      do:\n        - emit: { title: \"{item.inner}\" }\n  - finish: { result: { cards: \"{cards}\" } }\n",
    )
    .unwrap();
    let (out, _, _, _) = run_skill(
        &skill,
        &[page(0), page(150)],
        &NoAgent,
        RunOptions::default(),
    )
    .await;
    assert_eq!(
        out,
        Outcome::Done {
            result: json!({ "cards": [{ "title": "海边看云" }, { "title": "红枫公园" }] })
        }
    );
}

// ---- self-healing: popups, off-route, vision on waits ---------------------------------------

/// A dump whose window belongs to `pkg` (e.g. the system permission dialog).
fn window(pkg: &str, nodes: &[(&str, [i32; 4], bool)]) -> String {
    let mut s = format!(
        r#"<?xml version='1.0' ?><hierarchy rotation="0"><node text="" class="android.widget.FrameLayout" package="{pkg}" content-desc="" bounds="[0,0][1080,1920]">"#
    );
    for (text, b, click) in nodes {
        s.push_str(&format!(
            r#"<node text="{text}" class="android.widget.Button" package="{pkg}" content-desc="" clickable="{click}" bounds="[{},{}][{},{}]" />"#,
            b[0], b[1], b[2], b[3]
        ));
    }
    s.push_str("</node></hierarchy>");
    s
}

fn permission_dialog() -> String {
    window(
        "com.google.android.permissioncontroller",
        &[
            ("允许“小红书”发送通知吗？", [100, 800, 980, 900], false),
            ("允许", [100, 1000, 980, 1100], true),
            ("不允许", [100, 1120, 980, 1220], true),
        ],
    )
}

#[tokio::test]
async fn permission_dialog_is_allowed_and_the_run_goes_on() {
    let skill = Skill::parse(MORNING).unwrap();
    let screens = [desktop(), permission_dialog(), home(), profile()];
    let (out, actions, store, run) =
        run_skill(&skill, &screens, &NoAgent, RunOptions::default()).await;
    assert_eq!(
        out,
        Outcome::Done {
            result: json!({ "followers": 12000 })
        },
        "{actions:?}"
    );
    assert!(
        matches!(actions[1], Action::Tap { x: 540, y: 1050 }),
        "tapped 允许: {actions:?}"
    );
    let steps = trace(&store, &run).unwrap();
    assert!(
        steps
            .iter()
            .any(|s| s.step_path.ends_with(".recover") && s.reason.contains("允许")),
        "{steps:?}"
    );
}

#[tokio::test]
async fn ad_over_a_page_is_skipped_when_a_step_is_stuck() {
    let skill = Skill::parse(MORNING).unwrap();
    let ad = screen(&[("跳过 3", "", [900, 80, 1040, 140], true)]);
    let (out, actions, _, _) = run_skill(
        &skill,
        &[desktop(), ad, home(), profile()],
        &NoAgent,
        RunOptions::default(),
    )
    .await;
    assert_eq!(
        out,
        Outcome::Done {
            result: json!({ "followers": 12000 })
        },
        "{actions:?}"
    );
    assert!(matches!(actions[1], Action::Tap { x: 970, y: 110 }));
}

#[tokio::test]
async fn wrong_app_goes_back_then_relaunches_and_runs_recover_steps() {
    let yaml = r#"
id: t.recover
app: com.xingin.xhs
version: 1
recover:
  - tap: { sel: { desc: 我 }, timeout: 500ms }
steps:
  - launch: {}
  - wait: { sel: { text: 粉丝 }, timeout: 500ms }
  - read: { into: followers, near: { label: 粉丝 }, as: count }
  - finish: { result: { followers: "{followers}" } }
"#;
    let skill = Skill::parse(yaml).unwrap();
    let other = window("com.other.app", &[("别的 App", [0, 400, 1080, 500], false)]);
    // launch -> another app; back -> still there; relaunch -> home; recover tap 我 -> profile.
    let screens = [desktop(), other.clone(), other, home(), profile()];
    let (out, actions, _, _) = run_skill(&skill, &screens, &NoAgent, RunOptions::default()).await;
    assert_eq!(
        out,
        Outcome::Done {
            result: json!({ "followers": 12000 })
        },
        "{actions:?}"
    );
    assert!(matches!(actions[1], Action::Back));
    assert!(matches!(actions[2], Action::Launch { .. }));
    assert!(matches!(actions[3], Action::Tap { x: 980, y: 1850 }));
}

#[tokio::test]
async fn recover_budget_is_respected() {
    let yaml = r#"
id: t.budget
app: com.xingin.xhs
version: 1
budget: { recover_rounds: 1 }
steps:
  - launch: {}
  - wait: { sel: { text: 粉丝 }, timeout: 300ms }
"#;
    let skill = Skill::parse(yaml).unwrap();
    let other = window("com.other.app", &[("别的 App", [0, 400, 1080, 500], false)]);
    let (out, actions, _, _) = run_skill(
        &skill,
        &[desktop(), other.clone(), other.clone(), other],
        &NoAgent,
        RunOptions::default(),
    )
    .await;
    assert!(matches!(out, Outcome::Failed { .. }));
    assert_eq!(actions.len(), 2, "launch + one back: {actions:?}");
}

#[tokio::test]
async fn wait_falls_back_to_vision_when_the_page_looks_different() {
    let yaml = r#"
id: t.wait
app: com.xingin.xhs
version: 1
steps:
  - launch: {}
  - wait: { sel: { desc: 首页 }, timeout: 300ms, intent: 小红书首页底部的「首页」 }
  - finish: { result: { ok: true } }
"#;
    let skill = Skill::parse(yaml).unwrap();
    let (out, _, store, run) = run_skill(
        &skill,
        &[desktop(), home_renamed()],
        &FindText("首页"),
        RunOptions::default(),
    )
    .await;
    assert_eq!(
        out,
        Outcome::Done {
            result: json!({ "ok": true })
        }
    );
    let steps = trace(&store, &run).unwrap();
    assert!(
        steps
            .iter()
            .any(|s| s.method == "vision" && s.result == "ok")
    );
}

#[tokio::test]
async fn missing_model_is_reported_not_passed_off_as_not_found() {
    let skill = Skill::parse(MORNING).unwrap();
    let (_, _, store, run) = run_skill(
        &skill,
        &[desktop(), home_renamed()],
        &NoAgent,
        RunOptions::default(),
    )
    .await;
    let steps = trace(&store, &run).unwrap();
    assert!(
        steps
            .iter()
            .any(|s| s.method == "vision" && s.reason.starts_with("看屏幕不可用")),
        "{steps:?}"
    );
}

/// Agent that can't find anything, but answers `triage` by tapping the node with this text.
struct Triager(&'static str, std::sync::Mutex<u32>);
impl Agent for Triager {
    fn locate<'a>(&'a self, _req: &'a LocateRequest) -> BoxFut<'a, anyhow::Result<LocateResult>> {
        Box::pin(async {
            Ok(LocateResult {
                node: None,
                x: None,
                y: None,
                found: false,
                confidence: 0.0,
                reason: "没有".into(),
                cost_cny: 0.0,
                model: Some("stub-vl".into()),
                usage: None,
            })
        })
    }
    fn call<'a>(&'a self, method: &'a str, params: Value) -> BoxFut<'a, anyhow::Result<Value>> {
        *self.1.lock().unwrap() += 1;
        let tree = params["tree"].as_str().unwrap_or_default().to_string();
        let want = self.0;
        Box::pin(async move {
            assert_eq!(method, "triage");
            let node = tree
                .lines()
                .find(|l| l.contains(&format!("\"{want}\"")))
                .and_then(|l| {
                    l.trim_start_matches('[')
                        .split(']')
                        .next()?
                        .parse::<usize>()
                        .ok()
                });
            Ok(
                json!({ "state": "popup", "action": "tap", "node": node, "x": null, "y": null, "confidence": 0.9, "reason": "活动弹窗", "costCny": 0.002, "model": "stub-vl" }),
            )
        })
    }
}

#[tokio::test]
async fn triage_closes_a_popup_the_rules_dont_know() {
    let skill = Skill::parse(MORNING).unwrap();
    let promo = screen(&[
        ("新人福利已到账", "", [100, 700, 980, 800], false),
        ("收下了", "", [300, 1100, 780, 1200], true),
    ]);
    let agent = Triager("收下了", Default::default());
    let (out, actions, store, run) = run_skill(
        &skill,
        &[desktop(), promo, home(), profile()],
        &agent,
        RunOptions::default(),
    )
    .await;
    assert_eq!(
        out,
        Outcome::Done {
            result: json!({ "followers": 12000 })
        },
        "{actions:?}"
    );
    assert!(
        matches!(actions[1], Action::Tap { x: 540, y: 1150 }),
        "{actions:?}"
    );
    let steps = trace(&store, &run).unwrap();
    assert!(
        steps
            .iter()
            .any(|s| s.method == "vision" && s.reason.contains("判断卡住原因")),
        "{steps:?}"
    );
    let ledger: i64 = store
        .conn()
        .query_row(
            "SELECT count(*) FROM ledger WHERE cap='triage' AND run_id=?1",
            [&run],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(ledger, 1, "triage is billed");
}

#[tokio::test]
async fn triage_never_taps_a_submit_or_never_tap_button() {
    let skill = Skill::parse(MORNING).unwrap();
    let send = screen(&[
        ("说点什么", "", [100, 700, 980, 800], false),
        ("发送", "", [800, 1100, 1000, 1200], true),
    ]);
    let agent = Triager("发送", Default::default());
    let (out, actions, store, run) =
        run_skill(&skill, &[desktop(), send], &agent, RunOptions::default()).await;
    assert!(matches!(out, Outcome::Failed { .. }));
    assert_eq!(actions.len(), 1, "only the launch: {actions:?}");
    let steps = trace(&store, &run).unwrap();
    assert!(
        steps.iter().any(|s| s.reason.contains("不点「发送」")),
        "{steps:?}"
    );
}

async fn run_in<A: Agent>(
    store: &Store,
    skill: &Skill,
    screens: &[String],
    agent: &A,
) -> (Outcome, String) {
    let gw = Gateway::new(
        FakePhone::new(screens),
        Takeover::default(),
        skill.commit_buttons(),
        extra_human_only(skill),
    );
    let log = RunLog::start(
        store,
        NewRun {
            phone_id: "B",
            account_id: Some("a1"),
            job_id: None,
            skill_id: &skill.id,
            skill_version: skill.version,
            priority: 3,
        },
        None,
    )
    .unwrap();
    let run_id = log.run_id.clone();
    let out = Runtime::new(
        &gw,
        agent,
        log,
        skill,
        RunOptions {
            phone_id: "B".into(),
            ..Default::default()
        },
    )
    .run()
    .await;
    (out, run_id)
}

#[tokio::test]
async fn what_vision_learned_is_used_next_time_until_rejected() {
    let skill = Skill::parse(MORNING).unwrap();
    let store = store_with_account();
    let screens = [desktop(), home_renamed(), profile()];
    let (out, first) = run_in(&store, &skill, &screens, &FindText("我的")).await;
    assert!(matches!(out, Outcome::Done { .. }));
    let steps = trace(&store, &first).unwrap();
    let patch = steps
        .iter()
        .find_map(|s| s.patch.clone())
        .expect("the vision step shows what it learned");
    assert_eq!(
        (patch.status.as_str(), patch.selector.as_str()),
        ("pending", &*Selector::text("我的").describe())
    );

    // Next run: no model at all, the learned selector finds it.
    let (out, second) = run_in(&store, &skill, &screens, &NoAgent).await;
    assert_eq!(
        out,
        Outcome::Done {
            result: json!({ "followers": 12000 })
        }
    );
    let vision: i64 = store
        .conn()
        .query_row("SELECT vision_calls FROM run WHERE id=?1", [&second], |r| {
            r.get(0)
        })
        .unwrap();
    assert_eq!(vision, 0);
    assert!(
        trace(&store, &second)
            .unwrap()
            .iter()
            .any(|s| s.reason.contains("学到的"))
    );

    // Rejected: not used any more.
    crate::runlog::set_patch_status(&store, &patch.id, "rejected").unwrap();
    let (out, _) = run_in(&store, &skill, &screens, &NoAgent).await;
    assert!(matches!(out, Outcome::Failed { .. }));
}

#[test]
fn step_paths_drop_foreach_numbers() {
    assert_eq!(
        crate::runlog::normalize_path("steps[5].do#12[1].prepare[0]"),
        "steps[5].do[1].prepare[0]"
    );
    assert_eq!(crate::runlog::normalize_path("steps[3]"), "steps[3]");
}

#[tokio::test]
async fn xhs_notification_review_and_rule_routing() {
    let skill = legacy_fixture("reply_comments");
    let s = store_with_account();
    s.conn().execute_batch(
        "INSERT INTO skill(id, app) VALUES ('xhs.reply_comments','x');
         INSERT INTO job(id,account_id,skill_id,schedule,priority,trust) VALUES ('j','a1','xhs.reply_comments','every 2h',20,'auto');").unwrap();
    let rules = vec![crate::tasks::ReplyRule {
        questions: vec!["怎么买".into(), "哪里拍".into()],
        answer: "请看主页店铺".into(),
    }];
    crate::tasks::set_reply_rules(&s, "j", rules.clone()).unwrap();
    assert!(crate::tasks::set_reply_rules(&s, "j", [rules.clone(), rules].concat()).is_err());
    assert_eq!(
        crate::tasks::assigned(&s, Some("a1"), None).unwrap().jobs[0]
            .reply_rules
            .len(),
        1
    );
    let writer = Writer(Default::default());
    let dir = std::env::temp_dir().join(crate::runlog::new_id("test-comment"));
    let make_card = |text: &str, title: &str| {
        screen(&[
            ("无机盐", "", [170, 270, 360, 330], true),
            ("评论了你的笔记", "", [170, 350, 490, 390], false),
            ("6天前", "", [510, 350, 630, 390], false),
            (text, "", [170, 410, 610, 470], false),
            ("", title, [920, 270, 1040, 390], true),
            ("回复", "", [205, 525, 310, 570], false),
        ])
    };
    let mut png = std::io::Cursor::new(vec![]);
    let mut frame = image::RgbImage::new(1080, 640);
    for x in 920..980 {
        for y in 270..390 {
            frame.put_pixel(x, y, image::Rgb([255, 0, 0]));
        }
    }
    frame.write_to(&mut png, image::ImageFormat::Png).unwrap();
    let scan = |screens: Vec<String>, trust: Trust, resume: Option<Value>| {
        let (s, skill, dir, writer, png) = (&s, &skill, &dir, &writer, png.get_ref().clone());
        async move {
            let phone = FakePhone::new(&screens);
            phone.focus(&skill.app);
            *phone.screenshot.lock().unwrap() = Some(png);
            let gw = Gateway::new(phone, Takeover::default(), skill.commit_buttons(), vec![]);
            let log = RunLog::start(
                s,
                NewRun {
                    phone_id: "B",
                    account_id: Some("a1"),
                    job_id: Some("j"),
                    skill_id: &skill.id,
                    skill_version: skill.version,
                    priority: 20,
                },
                Some(dir),
            )
            .unwrap();
            let out = Runtime::new(
                &gw,
                writer,
                log,
                skill,
                RunOptions {
                    phone_id: "B".into(),
                    trust,
                    resume,
                    ..Default::default()
                },
            )
            .run()
            .await;
            let actions = std::mem::take(&mut *gw.phone_ref().actions.lock().unwrap());
            (out, actions)
        }
    };
    for (text, title) in [
        ("多少钱", "笔记：春装"),
        ("多少钱", "笔记：秋装"),
        ("怎么买，三代能用吗", "笔记：春装"),
        ("[赞R]", "笔记：春装"),
    ] {
        let (out, actions) = scan(vec![make_card(text, title)], Trust::Auto, None).await;
        assert!(matches!(out, Outcome::Done { .. }), "{out:?}");
        assert!(actions.is_empty());
    }
    let drafts = crate::view::drafts(&s).unwrap();
    assert_eq!(drafts.len(), 3);
    let d = drafts
        .iter()
        .find(|d| d.context["comment"]["postTitle"] == "秋装")
        .unwrap();
    assert_eq!(d.context["reviewReason"], "询价");
    assert_eq!(d.context["comment"]["time"], "6天前");
    assert!(d.text.is_empty());
    let shot = image::open(d.context["shot"].as_str().unwrap()).unwrap();
    assert_eq!(shot.height(), 330);
    assert!(crate::memory::confirm(&s, &d.id, None).is_err());
    let sent = crate::memory::confirm(&s, &d.id, Some("看商品页")).unwrap();
    let cp: String = s
        .conn()
        .query_row(
            "SELECT checkpoint FROM run WHERE id=?1",
            [sent.send_run.unwrap()],
            |r| r.get(0),
        )
        .unwrap();
    let (out, actions) = scan(
        vec![make_card("多少钱", "笔记：春装")],
        Trust::Auto,
        Some(serde_json::from_str(&cp).unwrap()),
    )
    .await;
    assert!(matches!(out, Outcome::Failed { .. }) && actions.is_empty());
    assert!(
        crate::view::drafts(&s)
            .unwrap()
            .iter()
            .any(|r| r.id == d.id && r.text == "看商品页")
    );
    // Bring forward old drafts with full-text evidence, retaining the owner's original draft.
    s.conn().execute_batch(r#"
        INSERT INTO run(id,job_id,account_id,phone_id,skill_id,skill_version,priority,status) VALUES('old','j','a1','B','xhs.reply_comments',4,20,'done');
        INSERT INTO commit_log(id,run_id,account_id,kind,target,decision) VALUES('old-c','old','a1','reply','无机盐|旧留言','queued_confirm');
        INSERT INTO draft(id,account_id,commit_id,kind,context,text) VALUES('old-d','a1','old-c','reply','{"comment":{"user":"无机盐","text":"旧留言"}}','旧草稿');
    "#).unwrap();
    let old = || {
        crate::view::drafts(&s)
            .unwrap()
            .into_iter()
            .find(|d| d.id == "old-d")
            .unwrap()
    };
    assert_eq!(old().context["needsSource"], true);
    let legacy = make_card("旧留言", "笔记：冬装");
    let (_, actions) = scan(vec![legacy.clone()], Trust::Auto, None).await;
    assert!(actions.is_empty());
    assert_eq!(old().context["comment"]["postTitle"], "冬装");
    assert!(old().context["shot"].is_string());
    assert_eq!(old().text, "旧草稿");
    crate::memory::drop_draft(&s, "old-d", None).unwrap();
    let before = writer.0.lock().unwrap().len();
    scan(vec![legacy], Trust::Auto, None).await;
    assert_eq!(writer.0.lock().unwrap().len(), before);
    let (_, actions) = scan(
        vec![make_card("哪里拍", "笔记：秋装")],
        Trust::Confirm,
        None,
    )
    .await;
    assert!(actions.is_empty());
    assert!(
        crate::view::drafts(&s)
            .unwrap()
            .iter()
            .any(|d| d.context["reviewReason"] == "已匹配问答 · 逐条确认")
    );
    let auto = make_card("怎么买？", "笔记：春装");
    let (out, actions) = scan(
        vec![auto.clone(), make_card("怎么买？", "笔记：秋装")],
        Trust::Auto,
        None,
    )
    .await;
    assert!(matches!(out, Outcome::Failed { .. }), "{out:?}");
    assert!(actions.iter().all(|a| matches!(a, Action::Keyboard { .. })));
    let edit = screen(&[
        ("请看主页店铺", "", [0, 1700, 800, 1780], false),
        ("发送", "", [900, 1700, 1060, 1780], true),
    ])
    .replacen("android.widget.TextView", "android.widget.EditText", 1);
    let (out, actions) = scan(vec![auto.clone(), auto, edit], Trust::Auto, None).await;
    assert!(matches!(out, Outcome::Done { .. }), "{out:?}");
    assert!(
        actions
            .iter()
            .any(|a| matches!(a, Action::Tap { x: 980, y: 1740 }))
    );
    std::fs::remove_dir_all(dir).unwrap();
}
