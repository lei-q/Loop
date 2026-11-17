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

async fn run_skill<A: Agent>(skill: &Skill, screens: &[String], agent: &A, opts: RunOptions) -> (Outcome, Vec<Action>, Store, String) {
    let store = store_with_account();
    let gw = Gateway::new(FakePhone::new(screens), Takeover::default(), skill.commit_buttons(), extra_human_only(skill));
    let log = RunLog::start(
        &store,
        NewRun { phone_id: "B", account_id: Some("a1"), job_id: None, skill_id: &skill.id, skill_version: skill.version, priority: 3 },
        None,
    )
    .unwrap();
    let run_id = log.run_id.clone();
    let out = Runtime::new(&gw, agent, log, skill, RunOptions { phone_id: "B".into(), ..opts }).run().await;
    let actions = std::mem::take(&mut *gw.phone_ref().actions.lock().unwrap());
    (out, actions, store, run_id)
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
    screen(&[("首页", "", [0, 1800, 200, 1900], true), ("", "我", [880, 1800, 1080, 1900], true)])
}
fn home_renamed() -> String {
    // App update: the "我" tab lost its content-desc and became text "我的".
    screen(&[("首页", "", [0, 1800, 200, 1900], true), ("我的", "", [880, 1800, 1080, 1900], true)])
}
fn profile() -> String {
    screen(&[("1.2万", "", [260, 700, 420, 760], false), ("粉丝", "", [260, 770, 420, 820], false)])
}

#[tokio::test]
async fn morning_check_reads_followers() {
    let skill = Skill::parse(MORNING).unwrap();
    let (out, actions, store, run) = run_skill(&skill, &[desktop(), home(), profile()], &NoAgent, RunOptions::default()).await;
    assert_eq!(out, Outcome::Done { result: json!({ "followers": 12000 }) });
    assert!(matches!(actions[0], Action::Launch { .. }));
    assert!(matches!(actions[1], Action::Tap { x: 980, y: 1850 }));
    let steps = trace(&store, &run).unwrap();
    assert!(steps.iter().all(|s| s.method == "auto"));
    let status: String = store.conn().query_row("SELECT status FROM run WHERE id=?1", [&run], |r| r.get(0)).unwrap();
    assert_eq!(status, "done");
}

#[tokio::test]
async fn login_screen_becomes_an_ask() {
    let skill = Skill::parse(MORNING).unwrap();
    let login = screen(&[("登录", "", [0, 900, 1080, 1000], true)]);
    let (out, _, store, _) = run_skill(&skill, &[desktop(), login], &NoAgent, RunOptions::default()).await;
    assert!(matches!(out, Outcome::Waiting { kind: AskKind::Login, .. }));
    let n: i64 = store.conn().query_row("SELECT count(*) FROM ask WHERE kind='login' AND status='open'", [], |r| r.get(0)).unwrap();
    assert_eq!(n, 1);
}

#[tokio::test]
async fn verification_screen_freezes_the_run() {
    let skill = Skill::parse(MORNING).unwrap();
    let verify = screen(&[("拖动滑块完成安全验证", "", [0, 900, 1080, 1000], false)]);
    let (out, actions, _, _) = run_skill(&skill, &[desktop(), verify], &NoAgent, RunOptions::default()).await;
    assert!(matches!(out, Outcome::Waiting { kind: AskKind::Verify, .. }), "{out:?}");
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
            Ok(LocateResult { node: idx, x: None, y: None, found: idx.is_some(), confidence: 0.9, reason: "stub".into(), cost_cny: 0.01 })
        })
    }
}

#[tokio::test]
async fn vision_fallback_recovers_and_records_patch() {
    let skill = Skill::parse(MORNING).unwrap();
    let screens = [desktop(), home_renamed(), profile()];
    let (out, actions, store, run) = run_skill(&skill, &screens, &FindText("我的"), RunOptions::default()).await;
    assert_eq!(out, Outcome::Done { result: json!({ "followers": 12000 }) });
    assert!(actions.iter().any(|a| matches!(a, Action::Tap { x: 980, y: 1850 })));
    let steps = trace(&store, &run).unwrap();
    assert!(steps.iter().any(|s| s.method == "vision" && s.result == "ok"));
    let patch: String = store.conn().query_row("SELECT patch FROM skill_patch WHERE evidence_run=?1", [&run], |r| r.get(0)).unwrap();
    let patch: Value = serde_json::from_str(&patch).unwrap();
    assert_eq!(patch["new"], json!({ "text": "我的" }));
    assert_eq!(patch["old"], json!({ "desc": "我" }));
    let vision: i64 = store.conn().query_row("SELECT vision_calls FROM run WHERE id=?1", [&run], |r| r.get(0)).unwrap();
    assert_eq!(vision, 1);
}

#[tokio::test]
async fn without_a_model_a_broken_selector_fails_cleanly() {
    let skill = Skill::parse(MORNING).unwrap();
    let (out, _, _, _) = run_skill(&skill, &[desktop(), home_renamed()], &NoAgent, RunOptions::default()).await;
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
    screen(&[("谢谢喜欢", "", [0, 1700, 800, 1780], false), ("发送", "", [900, 1700, 1060, 1780], true)])
}

fn reply_opts(trust: Trust, confirmed: Vec<String>) -> RunOptions {
    let mut vars = BTreeMap::new();
    vars.insert("comment".into(), json!({ "user": "阿花", "text": "好好看啊求教程" }));
    vars.insert("draft".into(), json!("谢谢喜欢"));
    RunOptions { trust, confirmed, vars, ..Default::default() }
}

#[tokio::test]
async fn confirm_trust_creates_draft_and_does_not_tap() {
    let skill = Skill::parse(REPLY).unwrap();
    let (out, actions, store, _) = run_skill(&skill, &[reply_box()], &NoAgent, reply_opts(Trust::Confirm, vec![])).await;
    assert!(matches!(out, Outcome::Done { .. }));
    assert!(actions.is_empty(), "nothing may be tapped: {actions:?}");
    let (text, status): (String, String) =
        store.conn().query_row("SELECT text, status FROM draft", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
    assert_eq!((text.as_str(), status.as_str()), ("谢谢喜欢", "pending"));
    let decision: String = store.conn().query_row("SELECT decision FROM commit_log", [], |r| r.get(0)).unwrap();
    assert_eq!(decision, "queued_confirm");
}

#[tokio::test]
async fn confirmed_item_is_sent_once_then_skipped() {
    let skill = Skill::parse(REPLY).unwrap();
    let target = "阿花|好好看啊".to_string();
    let store = store_with_account();
    for round in 0..2 {
        let gw = Gateway::new(FakePhone::new(&[reply_box()]), Takeover::default(), skill.commit_buttons(), vec![]);
        let log = RunLog::start(&store, NewRun { phone_id: "B", account_id: Some("a1"), job_id: None, skill_id: &skill.id, skill_version: 1, priority: 3 }, None).unwrap();
        let out = Runtime::new(&gw, &NoAgent, log, &skill, RunOptions { phone_id: "B".into(), ..reply_opts(Trust::Confirm, vec![target.clone()]) }).run().await;
        assert!(matches!(out, Outcome::Done { .. }), "{out:?}");
        let taps = gw.phone_ref().actions.lock().unwrap().len();
        assert_eq!(taps, if round == 0 { 1 } else { 0 }, "round {round}");
    }
    let done: i64 = store.conn().query_row("SELECT count(*) FROM progress WHERE key='阿花|好好看啊'", [], |r| r.get(0)).unwrap();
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
    let (out, actions, _, _) = run_skill(&skill, &[reply_box()], &NoAgent, RunOptions::default()).await;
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
    let log = RunLog::start(&store, NewRun { phone_id: "B", account_id: None, job_id: None, skill_id: "t", skill_version: 1, priority: 0 }, None).unwrap();
    let mut vars = BTreeMap::new();
    vars.insert("c".into(), json!({ "user": "阿花", "n": 3 }));
    let rt = Runtime::new(&gw, &NoAgent, log, &skill, RunOptions { vars, ..Default::default() });
    assert_eq!(rt.render("{c.user}|{c.user|head:1}|{c.n}|{missing}|{"), "阿花|阿|3||{");
    assert_eq!(rt.render_value(&json!({ "n": "{c.n}", "s": "x{c.n}" })), json!({ "n": 3, "s": "x3" }));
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
            Ok(LocateResult { node: None, x: has.then_some(490), y: has.then_some(925), found: has, confidence: 0.9, reason: "stub".into(), cost_cny: 0.0 })
        })
    }
}

#[tokio::test]
async fn vision_tries_tree_first_then_screenshot() {
    // FakePhone returns no screenshot, so the image tier is skipped: one call, tree only.
    let skill = Skill::parse(MORNING).unwrap();
    let agent = NeedsImage(Default::default());
    let (out, _, _, _) = run_skill(&skill, &[desktop(), home_renamed()], &agent, RunOptions::default()).await;
    assert!(matches!(out, Outcome::Failed { .. }));
    assert_eq!(*agent.0.lock().unwrap(), vec![false]);
}
