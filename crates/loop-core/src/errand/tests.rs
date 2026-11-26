use super::*;
use crate::agent::{LocateRequest, LocateResult};
use crate::gateway::Takeover;
use crate::gateway::tests::{FakePhone, screen};
use crate::phone::BoxFut;
use std::collections::VecDeque;

/// Model stand-in: answers `errand_step` with the scripted actions in order, `errand_skill` with
/// the scripted drafts.
#[derive(Default)]
struct Script {
    steps: Mutex<VecDeque<Value>>,
    drafts: Mutex<VecDeque<Value>>,
    calls: Mutex<Vec<(String, Value)>>,
}

impl Script {
    fn new(steps: &[Value]) -> Script {
        Script { steps: Mutex::new(steps.iter().cloned().collect()), ..Default::default() }
    }
}

impl Agent for Script {
    fn locate<'a>(&'a self, _req: &'a LocateRequest) -> BoxFut<'a, Result<LocateResult>> {
        Box::pin(async { Err(anyhow!("no locate here")) })
    }
    fn call<'a>(&'a self, method: &'a str, params: Value) -> BoxFut<'a, Result<Value>> {
        self.calls.lock().unwrap().push((method.to_string(), params));
        let out = match method {
            "errand_step" => match self.steps.lock().unwrap().pop_front() {
                // A scripted model failure.
                Some(a) if a == json!("fail") => return Box::pin(async { Err(anyhow!("No object generated")) }),
                a => a.map(|a| json!({ "action": a, "costCny": 0.01, "model": "m" })),
            },
            "errand_skill" => match self.drafts.lock().unwrap().pop_front() {
                // The model wrote nothing usable (e.g. cut off for length).
                Some(d) if d == json!("fail") => return Box::pin(async { Err(anyhow!("模型这次没有返回内容（输出太长被截断）")) }),
                d => d,
            },
            _ => None,
        };
        Box::pin(async move { out.ok_or_else(|| anyhow!("script ran out")) })
    }
}

fn step(kind: &str, extra: Value) -> Value {
    let mut v = json!({ "kind": kind, "reason": "r", "observation": "o" });
    v.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
    v
}

fn opts() -> Opts {
    Opts { max_steps: 20, wait_user: Duration::from_secs(3), settle: Duration::from_millis(1), launch_wait: Duration::from_millis(1), apps: vec![] }
}

struct Env {
    store: Store,
    thread: String,
}

fn env() -> Env {
    let store = Store::memory().unwrap();
    store.ensure_dev_phone("fake").unwrap();
    let thread = crate::chat::new_thread(&store, "t", &[]).unwrap();
    Env { store, thread }
}

fn new_errand(e: &Env, allow: &[&str]) -> String {
    let allow: Vec<String> = allow.iter().map(|s| s.to_string()).collect();
    create(&e.store, &e.thread, "m1", "fake", "在小红书搜周末去哪儿", Some("com.xingin.xhs"), &allow).unwrap()
}

fn gw(screens: &[String]) -> (Gateway<FakePhone>, Takeover) {
    let t = Takeover::default();
    (Gateway::new(FakePhone::new(screens), t.clone(), commit_buttons(), vec![]), t)
}

fn home() -> String {
    screen(&[("搜索", "", [800, 100, 1000, 200], true), ("首页", "", [0, 1800, 200, 1900], true)])
}

fn stages(env: &Env) -> Vec<String> {
    crate::chat::messages(&env.store, &env.thread).unwrap().iter().map(|m| m.action["stage"].as_str().unwrap_or("").to_string()).collect()
}

async fn until(store: &Store, id: &str, status: &str) {
    for _ in 0..200 {
        if get(store, id).unwrap().status == status {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("errand never got to {status}");
}

#[tokio::test]
async fn does_the_task_and_reports_the_result() {
    let env = env();
    let id = new_errand(&env, &[]);
    // Stop and Launch each move the fake phone on a screen.
    let (g, _) = gw(&[home(), home(), home(), screen(&[("结果一", "", [0, 300, 1000, 400], true)])]);
    let agent = Script::new(&[step("tap", json!({ "node": 1 })), step("done", json!({ "result": "- 结果一" }))]);
    let e = run(&env.store, &agent, &g, &id, &opts(), &|_| {}).await.unwrap();
    assert_eq!(e.status, "done");
    assert_eq!(e.result.as_deref(), Some("- 结果一"));
    assert_eq!(e.steps, vec!["打开小红书", "点「搜索」"]);
    assert!(e.cost_cny > 0.0);
    // Started clean in the app, then the tap.
    let acts = g.phone_ref().actions.lock().unwrap().clone();
    assert!(matches!(acts[0], Action::Stop { .. }) && matches!(acts[1], Action::Launch { .. }));
    assert!(matches!(acts[2], Action::Tap { x: 900, y: 150 }));
    assert_eq!(stages(&env), vec!["done"]);
    let msg = &crate::chat::messages(&env.store, &env.thread).unwrap()[0];
    assert!(msg.text.starts_with("- 结果一") && msg.text.contains("存成技能"));
    let run_status: String = env.store.conn().query_row("SELECT status FROM run WHERE id=?1", [e.run_id.unwrap()], |r| r.get(0)).unwrap();
    assert_eq!(run_status, "done");
    // The model saw the goal and what was done so far.
    let calls = agent.calls.lock().unwrap();
    assert_eq!(calls[0].1["goal"], "在小红书搜周末去哪儿");
    assert_eq!(calls[1].1["history"].as_array().unwrap().len(), 2);
}

#[tokio::test]
async fn asks_in_the_thread_and_goes_on_with_the_answer() {
    let env = env();
    let id = new_errand(&env, &[]);
    let (g, _) = gw(&[home()]);
    let agent = Script::new(&[step("ask", json!({ "text": "搜哪个城市？", "options": ["上海", "杭州"] })), step("done", json!({ "result": "好了" }))]);
    let answer_it = async {
        until(&env.store, &id, "asking").await;
        assert!(asking_in(&env.store, &env.thread).unwrap().is_some());
        assert!(answer(&id, "杭州"));
    };
    let o = opts();
    let (r, _) = tokio::join!(run(&env.store, &agent, &g, &id, &o, &|_| {}), answer_it);
    assert_eq!(r.unwrap().status, "done");
    let last = agent.calls.lock().unwrap().last().unwrap().1.clone();
    assert!(last["history"].to_string().contains("用户回答：杭州"));
    assert_eq!(stages(&env), vec!["ask", "done"]);
    let ask = &crate::chat::messages(&env.store, &env.thread).unwrap()[0];
    assert_eq!(ask.text, "搜哪个城市？");
    assert_eq!(ask.action["options"], json!(["上海", "杭州"]));
}

#[tokio::test]
async fn allowed_submits_go_through_others_are_asked_first() {
    let env = env();
    let id = new_errand(&env, &["发布"]);
    let s = screen(&[("关注", "", [800, 100, 1000, 200], true), ("发布", "", [800, 1700, 1000, 1800], true)]);
    let (g, _) = gw(&[s.clone(), s.clone(), s.clone(), s.clone(), s]);
    let agent = Script::new(&[
        step("tap", json!({ "node": 1 })), // 关注: not allowed
        step("tap", json!({ "node": 2 })), // 发布: allowed
        step("done", json!({ "result": "发好了" })),
    ]);
    let refuse = async {
        until(&env.store, &id, "asking").await;
        let q = get(&env.store, &id).unwrap().question.unwrap();
        assert_eq!((q["kind"].as_str(), q["word"].as_str()), (Some("commit"), Some("关注")));
        answer(&id, "不点");
    };
    let o = opts();
    let (r, _) = tokio::join!(run(&env.store, &agent, &g, &id, &o, &|_| {}), refuse);
    let e = r.unwrap();
    assert_eq!(e.status, "done");
    let taps: Vec<Action> = g.phone_ref().actions.lock().unwrap().iter().filter(|a| matches!(a, Action::Tap { .. })).cloned().collect();
    assert!(matches!(taps[..], [Action::Tap { x: 900, y: 1750 }]), "only 发布 was pressed: {taps:?}");
    assert!(e.history.iter().any(|h| h["result"].as_str().unwrap_or("").contains("用户不同意点「关注」")));
    assert!(!e.allow.contains(&"关注".to_string()));
}

#[tokio::test]
async fn a_yes_lets_that_submit_through_for_the_rest_of_the_task() {
    let env = env();
    let id = new_errand(&env, &[]);
    let s = screen(&[("关注", "", [800, 100, 1000, 200], true)]);
    let (g, _) = gw(&[s.clone(), s.clone(), s.clone(), s]);
    let agent = Script::new(&[step("tap", json!({ "node": 1 })), step("tap", json!({ "node": 1 })), step("done", json!({ "result": "关注了" }))]);
    let approve = async {
        until(&env.store, &id, "asking").await;
        answer(&id, "点吧");
    };
    let o = opts();
    let (r, _) = tokio::join!(run(&env.store, &agent, &g, &id, &o, &|_| {}), approve);
    let e = r.unwrap();
    assert_eq!(e.allow, vec!["关注".to_string()]);
    assert_eq!(g.phone_ref().actions.lock().unwrap().iter().filter(|a| matches!(a, Action::Tap { .. })).count(), 1);
}

#[tokio::test]
async fn login_screen_waits_for_the_user_then_goes_on() {
    let env = env();
    let id = new_errand(&env, &[]);
    let (g, takeover) = gw(&[screen(&[("登录已失效，请重新登录", "", [0, 500, 1000, 600], false)])]);
    let agent = Script::new(&[step("done", json!({ "result": "好了" }))]);
    let user = async {
        until(&env.store, &id, "need_you").await;
        let open: i64 = env.store.conn().query_row("SELECT count(*) FROM ask WHERE status='open' AND kind='login'", [], |r| r.get(0)).unwrap();
        assert_eq!(open, 1, "a 需要你 is open");
        // The user takes the phone over, logs in, and hands it back.
        takeover.take();
        tokio::time::sleep(Duration::from_millis(400)).await;
        g.phone_ref().show(home());
        takeover.release();
    };
    let o = opts();
    let (r, _) = tokio::join!(run(&env.store, &agent, &g, &id, &o, &|_| {}), user);
    assert_eq!(r.unwrap().status, "done");
    let open: i64 = env.store.conn().query_row("SELECT count(*) FROM ask WHERE status='open'", [], |r| r.get(0)).unwrap();
    assert_eq!(open, 0);
    assert_eq!(stages(&env), vec!["need_you", "done"]);
}

#[tokio::test]
async fn waiting_too_long_lets_the_phone_go_and_a_later_answer_picks_it_up() {
    let env = env();
    let id = new_errand(&env, &[]);
    let (g, _) = gw(&[home()]);
    let agent = Script::new(&[step("ask", json!({ "text": "哪个？" })), step("done", json!({ "result": "好了" }))]);
    let o = Opts { wait_user: Duration::from_millis(200), ..opts() };
    let e = run(&env.store, &agent, &g, &id, &o, &|_| {}).await.unwrap();
    assert_eq!(e.status, "asking");
    assert!(!is_active(&id));
    assert!(!answer(&id, "第二个"), "nobody is listening");
    resume_answer(&env.store, &id, "第二个").unwrap();
    let e = run(&env.store, &agent, &g, &id, &o, &|_| {}).await.unwrap();
    assert_eq!(e.status, "done");
    assert!(e.history.iter().any(|h| h["result"] == "用户回答：第二个"));
}

#[tokio::test]
async fn stop_ends_it_while_waiting() {
    let env = env();
    let id = new_errand(&env, &[]);
    let (g, _) = gw(&[home()]);
    let agent = Script::new(&[step("ask", json!({ "text": "哪个？" }))]);
    let stop_it = async {
        until(&env.store, &id, "asking").await;
        assert!(stop(&env.store, &id).unwrap());
    };
    let o = opts();
    let (r, _) = tokio::join!(run(&env.store, &agent, &g, &id, &o, &|_| {}), stop_it);
    assert_eq!(r.unwrap().status, "stopped");
    assert!(get(&env.store, &id).unwrap().question.is_none());
}

fn user_dir() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        let dir = std::env::temp_dir().join(format!("loop-errand-{}-{}", std::process::id(), rand::random::<u32>()));
        crate::teach::set_user_dir(dir);
    });
}

#[tokio::test]
async fn a_finished_task_becomes_a_skill_after_a_trial_run() {
    user_dir();
    let env = env();
    let id = new_errand(&env, &[]);
    let (g, _) = gw(&[home(), home(), home(), home()]);
    let agent = Script::new(&[step("tap", json!({ "node": 1 })), step("done", json!({ "result": "好了" }))]);
    run(&env.store, &agent, &g, &id, &opts(), &|_| {}).await.unwrap();
    // 1: not a skill. 2: parses but taps something that isn't there. 3: works.
    agent.drafts.lock().unwrap().extend([
        json!({ "title": "搜周末", "yaml": "id: mine.x\napp: com.xingin.xhs\nversion: 1\nsteps:\n  - fly: {}\n" }),
        json!({ "title": "搜周末", "yaml": "id: mine.x\napp: com.xingin.xhs\nversion: 1\nsteps:\n  - tap: { sel: { text: 没有这个 }, timeout: 1s }\n  - finish: {}\n" }),
        json!({ "title": "搜周末", "yaml": "id: mine.x\ntitle: 别的\napp: com.xingin.xhs\nversion: 1\nsteps:\n  - tap: { sel: { text: 搜索 }, intent: 右上角的搜索, timeout: 1s }\n  - finish: {}\n", "model": "m", "costCny": 0.02 }),
    ]);
    let skill = draft_skill(&env.store, &agent, &g, &id).await.unwrap();
    assert!(skill.id.starts_with("mine.t"));
    assert_eq!(skill.title, "搜周末");
    let calls = agent.calls.lock().unwrap().clone();
    let drafts: Vec<&Value> = calls.iter().filter(|(m, _)| m == "errand_skill").map(|(_, p)| p).collect();
    assert_eq!(drafts.len(), 3);
    assert!(drafts[1]["error"].as_str().unwrap().contains("脚本格式不对"));
    let trial_error = drafts[2]["error"].as_str().unwrap();
    assert!(trial_error.contains("试跑在") && trial_error.contains("失败时的屏幕") && trial_error.contains("搜索"), "{trial_error}");
    let saved = crate::teach::user_skill_path(&skill.id).unwrap();
    let text = std::fs::read_to_string(&saved).expect("saved with the user's skills");
    assert!(text.starts_with("# 在小红书搜周末去哪儿"), "first line says what it does: {text}");
    assert_eq!(get(&env.store, &id).unwrap().skill_id.as_deref(), Some(skill.id.as_str()));
    assert!(draft_skill(&env.store, &agent, &g, &id).await.is_err(), "only once");
}

#[tokio::test]
async fn a_draft_the_model_fails_to_write_does_not_end_the_saving() {
    user_dir();
    let env = env();
    let id = new_errand(&env, &[]);
    let (g, _) = gw(&[home(), home()]);
    let agent = Script::new(&[step("done", json!({ "result": "好了" }))]);
    run(&env.store, &agent, &g, &id, &opts(), &|_| {}).await.unwrap();
    agent.drafts.lock().unwrap().extend([
        json!("fail"),
        json!({ "title": "搜周末", "yaml": "id: mine.x\napp: com.xingin.xhs\nversion: 1\nsteps:\n  - tap: { sel: { text: \"搜索\" }, intent: \"右上角的搜索\", timeout: 1s }\n  - finish: {}\n" }),
    ]);
    let skill = draft_skill(&env.store, &agent, &g, &id).await.unwrap();
    assert_eq!(skill.title, "搜周末");
    let calls = agent.calls.lock().unwrap().clone();
    let drafts: Vec<&Value> = calls.iter().filter(|(m, _)| m == "errand_skill").map(|(_, p)| p).collect();
    assert_eq!(drafts.len(), 2);
    assert!(drafts[1]["error"].as_str().unwrap().contains("没有返回内容"), "the next draft is told what went wrong");
}

#[tokio::test]
async fn a_skill_that_never_runs_through_is_not_saved() {
    user_dir();
    let env = env();
    let id = new_errand(&env, &[]);
    let (g, _) = gw(&[home()]);
    let agent = Script::new(&[step("done", json!({ "result": "好了" }))]);
    run(&env.store, &agent, &g, &id, &opts(), &|_| {}).await.unwrap();
    let bad = json!({ "title": "t", "yaml": "id: mine.x\napp: a\nversion: 1\nsteps:\n  - foreach: { items: { text: 没有 }, min: 1, do: [] }\n  - finish: {}\n" });
    agent.drafts.lock().unwrap().extend([bad.clone(), bad.clone(), bad]);
    let err = draft_skill(&env.store, &agent, &g, &id).await.unwrap_err().to_string();
    assert!(err.contains("没能在手机上跑通"), "{err}");
    assert!(get(&env.store, &id).unwrap().skill_id.is_none());
}

#[test]
fn commit_buttons_match_labels_and_icon_descriptions() {
    let tree = loop_device::uitree::UiTree::parse(&screen(&[("关注", "", [0, 0, 10, 10], true), ("", "点赞 52790", [0, 20, 10, 30], true), ("关注我们的理由", "", [0, 40, 10, 50], true)])).unwrap();
    let buttons = commit_buttons();
    let hits: Vec<&str> = buttons.iter().filter(|(_, s)| !s.find_all(&tree).is_empty()).map(|(k, _)| k.as_str()).collect();
    assert!(hits.contains(&"关注") && hits.contains(&"点赞"));
    assert!(!hits.contains(&"发布"));
}

#[test]
fn recover_stops_errands_that_were_going() {
    let env = env();
    let id = new_errand(&env, &[]);
    recover(&env.store).unwrap();
    let e = get(&env.store, &id).unwrap();
    assert_eq!(e.status, "stopped");
    assert!(e.error.is_some());
}

#[tokio::test]
async fn a_bad_model_answer_is_retried_not_fatal() {
    let env = env();
    let id = new_errand(&env, &[]);
    let (g, _) = gw(&[home()]);
    let agent = Script::new(&[json!("fail"), json!("fail"), step("done", json!({ "result": "好了" }))]);
    let e = run(&env.store, &agent, &g, &id, &opts(), &|_| {}).await.unwrap();
    assert_eq!(e.status, "done");
    let agent = Script::new(&[json!("fail"), json!("fail"), json!("fail")]);
    let id = new_errand(&env, &[]);
    let e = run(&env.store, &agent, &g, &id, &opts(), &|_| {}).await.unwrap();
    assert_eq!(e.status, "failed", "three in a row ends it");
}

#[test]
fn a_card_is_called_by_its_title() {
    let xml = r#"<?xml version='1.0' ?><hierarchy rotation="0"><node text="" class="android.widget.FrameLayout" package="com.xingin.xhs" content-desc="" bounds="[0,0][1080,1920]"><node text="" class="android.widget.FrameLayout" package="com.xingin.xhs" content-desc="" clickable="true" bounds="[0,300][540,900]"><node text="去吹海风看云海，把周末交给大好河山" class="android.widget.TextView" package="com.xingin.xhs" content-desc="" bounds="[10,800][530,880]" /></node></node></hierarchy>"#;
    let tree = loop_device::uitree::UiTree::parse(xml).unwrap();
    let a: ModelAction = serde_json::from_value(json!({ "kind": "tap", "node": 1 })).unwrap();
    assert_eq!(label(&a, &tree, tree.nodes.get(1), None), "点「去吹海风看云海，把周末交…」");
}

#[test]
fn feed_cards_get_a_list_selector_that_skips_small_rows() {
    // Two related-search rows (short) and two note cards (tall), all clickable FrameLayouts.
    let row = |y: i32| format!(r#"<node text="" class="android.widget.FrameLayout" package="p" content-desc="" clickable="true" bounds="[0,{y}][700,{}]"><node text="周末短途" class="android.widget.TextView" package="p" content-desc="" bounds="[10,{}][600,{}]" /></node>"#, y + 200, y + 10, y + 100);
    let card = |y: i32, h: i32| format!(r#"<node text="" class="android.widget.FrameLayout" package="p" content-desc="" clickable="true" bounds="[0,{y}][710,{}]"><node text="上海！小众秋日公园" class="android.widget.TextView" package="p" content-desc="" bounds="[10,{}][700,{}]" /></node>"#, y + h, y + h - 100, y + h - 10);
    let xml = format!(r#"<?xml version='1.0' ?><hierarchy rotation="0"><node text="" class="android.widget.FrameLayout" package="p" content-desc="" bounds="[0,0][1440,2560]">{}{}{}{}</node></hierarchy>"#, row(300), row(520), card(800, 900), card(1000, 1100));
    let tree = loop_device::uitree::UiTree::parse(&xml).unwrap();
    let first_card = tree.nodes.iter().find(|n| n.bounds.top == 800).unwrap();
    let (sel, n) = crate::selector::suggest_like(&tree, first_card).unwrap();
    assert_eq!(n, 2, "both cards, not the rows: {sel:?}");
    assert!(sel.find_all(&tree).iter().all(|m| m.bounds.height() >= 900));
    assert_eq!(crate::selector::inner_text(&tree, first_card).as_deref(), Some("上海！小众秋日公园"));
}
