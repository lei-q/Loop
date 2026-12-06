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
    /// Answers to `errand_verify`; none left: the checker is not there (an error).
    verdicts: Mutex<VecDeque<Value>>,
    /// Answers to `errand_lessons`.
    lessons: Mutex<VecDeque<Value>>,
    /// Answers to `errand_playbook`: the whole playbook file.
    playbooks: Mutex<VecDeque<String>>,
    /// What `errand_lessons` says about the playbooks the task was given.
    pb_notes: Mutex<Option<Value>>,
    /// Answers to `errand_progress`; none left: the checker is not there (an error).
    progress: Mutex<VecDeque<Value>>,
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
            "errand_lessons" => self.lessons.lock().unwrap().pop_front().map(|l| json!({ "lessons": l, "playbookNotes": self.pb_notes.lock().unwrap().clone().unwrap_or(json!([])), "costCny": 0.002, "model": "m" })),
            "errand_playbook" => self.playbooks.lock().unwrap().pop_front().map(|m| json!({ "markdown": m, "costCny": 0.003, "model": "m" })),
            "errand_verify" => self.verdicts.lock().unwrap().pop_front().map(|v| json!({ "verdict": v, "missing": "开关还是关着的", "costCny": 0.001, "model": "m" })),
            "errand_progress" => self.progress.lock().unwrap().pop_front().map(|mut p| {
                p["costCny"] = json!(0.001);
                p["model"] = json!("m");
                p
            }),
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
    Opts { max_steps: Some(20), wait_user: Duration::from_secs(3), settle: Duration::from_millis(1), launch_wait: Duration::from_millis(1), apps: vec![], verify: false, learn: false, playbooks: Default::default(), research: false, runs_dir: None }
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
    assert!(msg.text.starts_with("- 结果一") && msg.text.contains("存成流程"));
    let run_status: String = env.store.conn().query_row("SELECT status FROM run WHERE id=?1", [e.run_id.unwrap()], |r| r.get(0)).unwrap();
    assert_eq!(run_status, "done");
    // The model saw the goal and what was done so far.
    let calls = agent.calls.lock().unwrap();
    assert_eq!(calls[0].1["goal"], "在小红书搜周末去哪儿");
    assert_eq!(calls[1].1["history"].as_array().unwrap().len(), 2);
}

#[tokio::test]
async fn an_app_that_is_already_open_is_used_as_it_is_and_not_started_over() {
    let env = env();
    let id = new_errand(&env, &[]);
    let (g, _) = gw(&[home(), screen(&[("结果一", "", [0, 300, 1000, 400], true)])]);
    g.phone_ref().focus("com.xingin.xhs");
    let agent = Script::new(&[step("tap", json!({ "node": 1 })), step("done", json!({ "result": "- 结果一" }))]);
    let e = run(&env.store, &agent, &g, &id, &opts(), &|_| {}).await.unwrap();
    assert_eq!(e.status, "done");
    assert_eq!(e.steps, vec!["已在小红书", "点「搜索」"]);
    // Neither stopped nor launched: the first thing the phone gets is the model's own tap.
    let acts = g.phone_ref().actions.lock().unwrap().clone();
    assert!(matches!(acts[..], [Action::Tap { x: 900, y: 150 }]), "{acts:?}");
    // The model is told why there was no launch, so it does not try one itself.
    assert!(e.history[0]["result"].as_str().unwrap().contains("已经在前台"), "{}", e.history[0]);
}

#[tokio::test]
async fn a_task_with_no_app_starts_from_what_the_phone_shows_not_from_the_home_screen() {
    let env = env();
    let id = create(&env.store, &env.thread, "m1", "fake", "读一下屏幕里的评论", None, &[]).unwrap();
    let (g, _) = gw(&[home(), screen(&[("结果一", "", [0, 300, 1000, 400], true)])]);
    let agent = Script::new(&[step("tap", json!({ "node": 1 })), step("done", json!({ "result": "- 结果一" }))]);
    let e = run(&env.store, &agent, &g, &id, &opts(), &|_| {}).await.unwrap();
    assert_eq!(e.status, "done");
    // No Home press: the first thing the phone gets is the model's own tap.
    let acts = g.phone_ref().actions.lock().unwrap().clone();
    assert!(matches!(acts[..], [Action::Tap { x: 900, y: 150 }]), "{acts:?}");
    assert!(e.history[0]["result"].as_str().unwrap().contains("没有回桌面"), "{}", e.history[0]);
}

#[tokio::test]
async fn a_phone_whose_screen_is_off_is_lit_before_the_task_looks_and_the_model_is_told() {
    let env = env();
    let id = new_errand(&env, &[]);
    let (g, _) = gw(&[home(), home(), home(), screen(&[("结果一", "", [0, 300, 1000, 400], true)])]);
    *g.phone_ref().asleep.lock().unwrap() = true;
    let agent = Script::new(&[step("tap", json!({ "node": 1 })), step("done", json!({ "result": "- 结果一" }))]);
    let e = run(&env.store, &agent, &g, &id, &opts(), &|_| {}).await.unwrap();
    assert_eq!(e.status, "done");
    assert!(e.history[0]["result"].as_str().unwrap().contains("已经点亮"), "{}", e.history[0]);
    assert!(!*g.phone_ref().asleep.lock().unwrap());
}

#[tokio::test]
async fn another_app_in_front_is_left_for_the_task_app_as_before() {
    let env = env();
    let id = new_errand(&env, &[]);
    let (g, _) = gw(&[home(), home(), home()]);
    g.phone_ref().focus("com.android.settings");
    let agent = Script::new(&[step("done", json!({ "result": "好了" }))]);
    let e = run(&env.store, &agent, &g, &id, &opts(), &|_| {}).await.unwrap();
    assert_eq!(e.steps, vec!["打开小红书"]);
    let acts = g.phone_ref().actions.lock().unwrap().clone();
    assert!(matches!(acts[..], [Action::Stop { .. }, Action::Launch { .. }]), "{acts:?}");
}

#[tokio::test]
async fn a_launch_the_model_asks_for_on_an_app_already_in_front_does_not_start_it_over() {
    let env = env();
    let id = new_errand(&env, &[]);
    let (g, _) = gw(&[home()]);
    g.phone_ref().focus("com.xingin.xhs");
    let agent = Script::new(&[step("launch", json!({ "package": "com.xingin.xhs" })), step("done", json!({ "result": "好了" }))]);
    let e = run(&env.store, &agent, &g, &id, &opts(), &|_| {}).await.unwrap();
    assert_eq!(e.status, "done");
    assert!(g.phone_ref().actions.lock().unwrap().is_empty(), "nothing was sent to the phone");
    // It still takes a step, so a model that keeps asking runs out of steps instead of looping.
    assert_eq!(e.steps, vec!["已在小红书", "已在小红书"]);
    assert!(e.history[1]["result"].as_str().unwrap().contains("不用再打开"), "{}", e.history[1]);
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
async fn the_card_of_a_login_screen_keeps_the_picture_from_when_it_came_up() {
    let env = env();
    let id = new_errand(&env, &[]);
    let dir = std::env::temp_dir().join(format!("loop-errand-shot-{id}"));
    let (g, takeover) = gw(&[screen(&[("登录已失效，请重新登录", "", [0, 500, 1000, 600], false)])]);
    g.phone_ref().show_screenshot();
    let agent = Script::new(&[step("done", json!({ "result": "好了" }))]);
    let user = async {
        until(&env.store, &id, "need_you").await;
        let payload: String = env.store.conn().query_row("SELECT payload FROM ask WHERE kind='login'", [], |r| r.get(0)).unwrap();
        let p: Value = serde_json::from_str(&payload).unwrap();
        let path = p["shot"].as_str().unwrap_or_default().to_string();
        assert!(std::path::Path::new(&path).is_file(), "the picture is on disk: {payload}");
        takeover.take();
        tokio::time::sleep(Duration::from_millis(400)).await;
        g.phone_ref().show(home());
        takeover.release();
    };
    let o = Opts { runs_dir: Some(dir.clone()), ..opts() };
    let (r, _) = tokio::join!(run(&env.store, &agent, &g, &id, &o, &|_| {}), user);
    assert_eq!(r.unwrap().status, "done");
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn a_login_screen_in_the_app_already_open_still_reaches_the_user() {
    let env = env();
    let id = new_errand(&env, &[]);
    let (g, takeover) = gw(&[screen(&[("登录已失效，请重新登录", "", [0, 500, 1000, 600], false)])]);
    g.phone_ref().focus("com.xingin.xhs");
    let agent = Script::new(&[step("done", json!({ "result": "好了" }))]);
    let user = async {
        until(&env.store, &id, "need_you").await;
        takeover.take();
        tokio::time::sleep(Duration::from_millis(400)).await;
        g.phone_ref().show(home());
        takeover.release();
    };
    let o = opts();
    let (r, _) = tokio::join!(run(&env.store, &agent, &g, &id, &o, &|_| {}), user);
    assert_eq!(r.unwrap().status, "done");
    assert_eq!(stages(&env), vec!["need_you", "done"]);
}

#[test]
fn what_a_task_last_saw_is_the_last_few_different_notes_oldest_first() {
    let env = env();
    let id = new_errand(&env, &[]);
    let mut e = get(&env.store, &id).unwrap();
    assert!(last_seen(&e).is_empty(), "nothing yet");
    let seen = |s: &str| json!({ "action": { "kind": "tap" }, "result": "ok", "screenSummary": s });
    e.history = vec![
        seen("首页"),
        json!({ "action": { "kind": "observe" }, "result": "界面结构读取失败" }),
        seen("搜索结果页"),
        seen("搜索结果页"),
        seen(""),
        seen("账号主页，粉丝 4.3 万"),
        seen("视频页"),
        seen("话题页"),
    ];
    // The same note twice in a row counts once, empty ones and steps without a note are skipped, four at most.
    assert_eq!(last_seen(&e), ["搜索结果页", "账号主页，粉丝 4.3 万", "视频页", "话题页"]);
}

#[tokio::test]
async fn a_task_that_gives_up_after_finding_something_does_not_take_it_with_it() {
    let env = env();
    let id = new_errand(&env, &[]);
    let (g, _) = gw(&[home(), home(), home(), home()]);
    let agent = Script::new(&[
        step("tap", json!({ "node": 1, "observation": "账号主页，粉丝 4.3 万，获赞 224.3 万" })),
        step("give_up", json!({ "reason": "后面的页面读不出来" })),
    ]);
    let e = run(&env.store, &agent, &g, &id, &opts(), &|_| {}).await.unwrap();
    assert_eq!(e.status, "failed");
    assert_eq!(e.error.as_deref(), Some("后面的页面读不出来"), "the reason stays a plain reason");
    let told = crate::chat::messages(&env.store, &env.thread).unwrap().pop().unwrap().text;
    assert!(told.starts_with("没办成：后面的页面读不出来") && told.contains("办到这里时屏幕上最后记下的：") && told.contains("粉丝 4.3 万，获赞 224.3 万"), "{told}");
    // The chat that is woken for it is handed the same notes, and a task that finished is not (its result says it all).
    let note = crate::wake::note(&e);
    assert_eq!(note["lastSeen"], json!(["账号主页，粉丝 4.3 万，获赞 224.3 万"]));
    let mut done = e.clone();
    done.status = "done".into();
    assert_eq!(crate::wake::note(&done)["lastSeen"], json!([]));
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
async fn a_finished_task_becomes_a_skill_without_a_trial_on_the_phone() {
    user_dir();
    let env = env();
    let id = new_errand(&env, &[]);
    let (g, _) = gw(&[home(), home(), home(), home()]);
    let agent = Script::new(&[step("tap", json!({ "node": 1 })), step("done", json!({ "result": "好了" }))]);
    run(&env.store, &agent, &g, &id, &opts(), &|_| {}).await.unwrap();
    let phone_acts = g.phone_ref().actions.lock().unwrap().len();
    // 1: not a skill. 2: parses. The phone is not needed (and not touched) to save it.
    agent.drafts.lock().unwrap().extend([
        json!({ "title": "搜周末", "yaml": "id: mine.x\napp: com.xingin.xhs\nversion: 1\nsteps:\n  - fly: {}\n" }),
        json!({ "title": "搜周末", "yaml": "id: mine.x\ntitle: 别的\napp: com.xingin.xhs\nversion: 1\nsteps:\n  - tap: { sel: { text: 搜索 }, intent: 右上角的搜索, timeout: 1s }\n  - finish: {}\n", "model": "m", "costCny": 0.02 }),
    ]);
    let skill = draft_skill(&env.store, &agent, &id).await.unwrap();
    assert!(skill.id.starts_with("mine.t"));
    assert_eq!(skill.title, "搜周末");
    assert_eq!(g.phone_ref().actions.lock().unwrap().len(), phone_acts, "no trial run: the phone was not touched");
    let calls = agent.calls.lock().unwrap().clone();
    let drafts: Vec<&Value> = calls.iter().filter(|(m, _)| m == "errand_skill").map(|(_, p)| p).collect();
    assert_eq!(drafts.len(), 2);
    assert!(drafts[1]["error"].as_str().unwrap().contains("脚本格式不对"));
    let saved = crate::teach::user_skill_path(&skill.id).unwrap();
    let text = std::fs::read_to_string(&saved).expect("saved with the user's skills");
    assert!(text.starts_with("# 在小红书搜周末去哪儿"), "first line says what it does: {text}");
    let e = get(&env.store, &id).unwrap();
    assert_eq!((e.skill_id.as_deref(), e.skill_title.as_deref()), (Some(skill.id.as_str()), Some("搜周末")));
    assert!(draft_skill(&env.store, &agent, &id).await.is_err(), "only once");
}

#[test]
fn only_one_save_runs_at_a_time_and_the_card_can_tell() {
    let env = env();
    let id = new_errand(&env, &[]);
    assert!(!get(&env.store, &id).unwrap().saving);
    let guard = begin_saving(&id).unwrap();
    assert!(get(&env.store, &id).unwrap().saving, "the card still says so after the user came back");
    assert!(in_thread(&env.store, &env.thread).unwrap()[0].saving);
    assert!(begin_saving(&id).unwrap_err().to_string().contains("正在存了"));
    drop(guard);
    assert!(!get(&env.store, &id).unwrap().saving);
    assert!(begin_saving(&id).is_ok(), "free again, also after a failure");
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
    let skill = draft_skill(&env.store, &agent, &id).await.unwrap();
    assert_eq!(skill.title, "搜周末");
    let calls = agent.calls.lock().unwrap().clone();
    let drafts: Vec<&Value> = calls.iter().filter(|(m, _)| m == "errand_skill").map(|(_, p)| p).collect();
    assert_eq!(drafts.len(), 2);
    assert!(drafts[1]["error"].as_str().unwrap().contains("没有返回内容"), "the next draft is told what went wrong");
}

#[tokio::test]
async fn a_skill_that_never_gets_a_good_draft_is_not_saved() {
    user_dir();
    let env = env();
    let id = new_errand(&env, &[]);
    let (g, _) = gw(&[home()]);
    let agent = Script::new(&[step("done", json!({ "result": "好了" }))]);
    run(&env.store, &agent, &g, &id, &opts(), &|_| {}).await.unwrap();
    let bad = json!({ "title": "t", "yaml": "id: mine.x\napp: a\nversion: 1\nsteps:\n  - fly: {}\n" });
    agent.drafts.lock().unwrap().extend([bad.clone(), bad.clone(), bad]);
    let err = draft_skill(&env.store, &agent, &id).await.unwrap_err().to_string();
    assert!(err.contains("都不合格"), "{err}");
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

#[tokio::test]
async fn a_done_the_checker_does_not_believe_goes_on() {
    let env = env();
    let id = new_errand(&env, &[]);
    let (g, _) = gw(&[home()]);
    let agent = Script::new(&[step("done", json!({ "result": "开好了" })), step("tap", json!({ "node": 1 })), step("done", json!({ "result": "这次真开好了" }))]);
    agent.verdicts.lock().unwrap().extend([json!("not_done"), json!("ok")]);
    let e = run(&env.store, &agent, &g, &id, &Opts { verify: true, ..opts() }, &|_| {}).await.unwrap();
    assert_eq!(e.status, "done");
    assert_eq!(e.result.as_deref(), Some("这次真开好了"));
    // The model was told why, and went on.
    let sent_back = e.history.iter().find(|h| h["result"].as_str().unwrap_or("").starts_with("核验没通过")).expect("sent back");
    assert!(sent_back["result"].as_str().unwrap().contains("开关还是关着的"));
    assert!(e.steps.iter().any(|s| s == "核验：开关还是关着的"), "{:?}", e.steps);
    let calls = agent.calls.lock().unwrap();
    let verify: Vec<_> = calls.iter().filter(|c| c.0 == "errand_verify").collect();
    assert_eq!(verify.len(), 2);
    assert_eq!(verify[0].1["result"], "开好了");
    assert!(verify[0].1["tree"].as_str().unwrap().contains("搜索"), "the checker sees the screen");
    assert!((e.cost_cny - 0.032).abs() < 1e-9, "steps and checks are both paid for: {}", e.cost_cny);
}

#[tokio::test]
async fn the_checker_only_gets_so_many_tries_and_its_failure_does_not_block() {
    let env = env();
    let id = new_errand(&env, &[]);
    let (g, _) = gw(&[home()]);
    let agent = Script::new(&[step("done", json!({ "result": "一" })), step("done", json!({ "result": "二" })), step("done", json!({ "result": "三" }))]);
    agent.verdicts.lock().unwrap().extend([json!("not_done"), json!("not_done"), json!("not_done")]);
    let e = run(&env.store, &agent, &g, &id, &Opts { verify: true, ..opts() }, &|_| {}).await.unwrap();
    assert_eq!(e.status, "done");
    assert_eq!(e.result.as_deref(), Some("三"), "after {VERIFY_TRIES} send-backs the answer is taken");
    assert_eq!(agent.calls.lock().unwrap().iter().filter(|c| c.0 == "errand_verify").count(), VERIFY_TRIES as usize);

    // No checker at all (the call fails): the done stands.
    let id = new_errand(&env, &[]);
    let agent = Script::new(&[step("done", json!({ "result": "好了" }))]);
    let e = run(&env.store, &agent, &g, &id, &Opts { verify: true, ..opts() }, &|_| {}).await.unwrap();
    assert_eq!(e.status, "done");
}

#[tokio::test]
async fn each_step_says_what_it_changed_on_the_screen() {
    let env = env();
    let id = new_errand(&env, &[]);
    let (g, _) = gw(&[home(), home(), home(), screen(&[("搜索", "", [800, 100, 1000, 200], true), ("首页", "", [0, 1800, 200, 1900], true), ("最近搜过", "", [0, 300, 1000, 400], false)])]);
    let agent = Script::new(&[step("tap", json!({ "node": 1 })), step("done", json!({ "result": "好了" }))]);
    let e = run(&env.store, &agent, &g, &id, &opts(), &|_| {}).await.unwrap();
    let tap = e.history.iter().find(|h| h["action"]["kind"] == "tap").unwrap();
    assert_eq!(tap["result"], "ok；屏幕变化：新出现：最近搜过", "{tap}");
    // The model saw it on the next step.
    let calls = agent.calls.lock().unwrap();
    let seen = calls.iter().filter(|c| c.0 == "errand_step").nth(1).unwrap();
    assert!(seen.1["history"].to_string().contains("新出现：最近搜过"));
}

fn form(text: &str, focused: bool) -> String {
    format!(
        r#"<?xml version='1.0' ?><hierarchy rotation="0"><node text="" class="android.widget.FrameLayout" package="com.android.contacts" content-desc="" bounds="[0,0][1080,1920]"><node text="{text}" class="android.widget.EditText" package="com.android.contacts" content-desc="" clickable="true" focused="{focused}" bounds="[0,300][1080,420]" /><node text="Email" class="android.widget.TextView" package="com.android.contacts" content-desc="" bounds="[0,500][1080,600]" /></node></hierarchy>"#
    )
}

#[tokio::test]
async fn typing_replaces_what_the_box_held_and_swipes_miss_the_keyboard() {
    let env = env();
    let id = new_errand(&env, &[]);
    let (g, _) = gw(&[form("王五by", true)]);
    let agent = Script::new(&[step("input", json!({ "node": 1, "text": "王五" })), step("swipe", json!({ "dir": "up" })), step("done", json!({ "result": "好了" }))]);
    run(&env.store, &agent, &g, &id, &opts(), &|_| {}).await.unwrap();
    let acts = g.phone_ref().actions.lock().unwrap().clone();
    let keys: Vec<i32> = acts.iter().filter_map(|a| if let Action::Key { code } = a { Some(*code) } else { None }).collect();
    assert_eq!(keys, vec![KEY_MOVE_END, KEY_DEL, KEY_DEL, KEY_DEL, KEY_DEL], "end, then one delete per character of「王五by」");
    let at = acts.iter().position(|a| matches!(a, Action::Text { .. })).unwrap();
    assert!(acts[..at].iter().any(|a| matches!(a, Action::Key { .. })), "deletes come before the typing");
    let Some(Action::Swipe { y1, y2, .. }) = acts.iter().find(|a| matches!(a, Action::Swipe { .. })) else { panic!("no swipe: {acts:?}") };
    let h = 1920;
    assert!(*y1 <= h * 55 / 100 && *y2 <= h * 55 / 100, "the swipe stays above the keyboard: {y1} → {y2}");
}

#[tokio::test]
async fn typing_with_append_adds_after_what_the_box_holds_and_wipes_nothing() {
    let env = env();
    let id = new_errand(&env, &[]);
    let (g, _) = gw(&[form("三代嘎子姐替换脚已上架 ～", true)]);
    let agent = Script::new(&[step("input", json!({ "node": 1, "text": "#潮玩", "append": true })), step("done", json!({ "result": "好了" }))]);
    run(&env.store, &agent, &g, &id, &opts(), &|_| {}).await.unwrap();
    let acts = g.phone_ref().actions.lock().unwrap().clone();
    let keys: Vec<i32> = acts.iter().filter_map(|a| if let Action::Key { code } = a { Some(*code) } else { None }).collect();
    assert_eq!(keys, vec![KEY_MOVE_END], "only to the end: no delete of the body");
    assert!(acts.iter().any(|a| matches!(a, Action::Text { text } if text == "#潮玩")), "{acts:?}");
}

#[tokio::test]
async fn an_empty_box_gets_no_deletes_and_a_normal_swipe() {
    let env = env();
    let id = new_errand(&env, &[]);
    let (g, _) = gw(&[form("", false)]);
    let agent = Script::new(&[step("input", json!({ "node": 1, "text": "王五" })), step("swipe", json!({ "dir": "up" })), step("done", json!({ "result": "好了" }))]);
    run(&env.store, &agent, &g, &id, &opts(), &|_| {}).await.unwrap();
    let acts = g.phone_ref().actions.lock().unwrap().clone();
    assert!(!acts.iter().any(|a| matches!(a, Action::Key { .. })), "{acts:?}");
    let Some(Action::Swipe { y1, .. }) = acts.iter().find(|a| matches!(a, Action::Swipe { .. })) else { panic!() };
    assert!(*y1 > 1920 / 2, "no keyboard: the usual swipe from low on the screen");
}

#[tokio::test]
async fn learns_from_one_errand_and_uses_it_in_the_next() {
    let env = env();
    let learn = Opts { learn: true, ..opts() };
    // First errand: two taps, done; the model learns one note about the app.
    let id = new_errand(&env, &[]);
    let (g, _) = gw(&[home()]);
    let agent = Script::new(&[step("tap", json!({ "node": 1 })), step("swipe", json!({ "dir": "up" })), step("done", json!({ "result": "好了" }))]);
    agent.lessons.lock().unwrap().push_back(json!([{ "app": "com.xingin.xhs", "text": "搜索在右上角", "replaces": null }, { "app": "com.elsewhere", "text": "没去过的 App", "replaces": null }]));
    let e = run(&env.store, &agent, &g, &id, &learn, &|_| {}).await.unwrap();
    assert_eq!(e.status, "done");
    let asked = agent.calls.lock().unwrap().iter().find(|c| c.0 == "errand_lessons").cloned().expect("asked to learn");
    assert_eq!(asked.1["apps"], json!(["com.xingin.xhs"]));
    assert_eq!(asked.1["status"], "done");
    let notes = crate::appnotes::for_app(&env.store, "com.xingin.xhs").unwrap();
    assert_eq!(notes.iter().map(|m| m.text.as_str()).collect::<Vec<_>>(), vec!["搜索在右上角"]);
    assert!(crate::appnotes::for_app(&env.store, "com.elsewhere").unwrap().is_empty(), "only apps it was in");
    assert!((e.cost_cny - 0.032).abs() < 1e-9, "learning is paid for too: {}", e.cost_cny);

    // Second errand in the same app: the model is told, once, and the outcome counts for the note.
    let id = new_errand(&env, &[]);
    let agent = Script::new(&[step("tap", json!({ "node": 1 })), step("done", json!({ "result": "好了" }))]);
    let e = run(&env.store, &agent, &g, &id, &learn, &|_| {}).await.unwrap();
    let shown: Vec<_> = e.history.iter().filter(|h| h["action"]["kind"] == "app_notes").collect();
    assert_eq!(shown.len(), 1, "once per app");
    assert!(shown[0]["result"].as_str().unwrap().contains("1. 搜索在右上角"));
    let calls = agent.calls.lock().unwrap();
    assert!(calls.iter().find(|c| c.0 == "errand_step").unwrap().1["history"].to_string().contains("搜索在右上角"), "the model saw it on its first step");
    let m = crate::memory::get(&env.store, &notes[0].id).unwrap().unwrap();
    assert_eq!(m.meta["ok"], 1);
    assert_eq!(m.hits, 1);
    // Too short to learn from (one tap): not asked.
    assert!(!calls.iter().any(|c| c.0 == "errand_lessons"));
}

#[tokio::test]
async fn done_with_nothing_to_say_is_not_taken() {
    let env = env();
    let id = new_errand(&env, &[]);
    let (g, _) = gw(&[home()]);
    let agent = Script::new(&[step("done", json!({ "result": null })), step("done", json!({ "result": "一共装了 3 个：抖音、微信、知乎" }))]);
    let e = run(&env.store, &agent, &g, &id, &opts(), &|_| {}).await.unwrap();
    assert_eq!(e.status, "done");
    assert_eq!(e.result.as_deref(), Some("一共装了 3 个：抖音、微信、知乎"));
    assert!(e.history.iter().any(|h| h["result"].as_str().unwrap_or("").starts_with("done 要给用户一个结果")));
}

#[tokio::test]
async fn a_drag_holds_the_thumb_and_stays_off_the_screen_edges() {
    let env = env();
    let id = new_errand(&env, &[]);
    // A slider thumb at the middle of the screen; the screen is 1080×1920 (FakePhone's).
    let (g, _) = gw(&[screen(&[("亮度", "", [0, 300, 1080, 400], false), ("", "50%", [540, 800, 560, 840], true)])]);
    let agent = Script::new(&[step("drag", json!({ "node": 2, "dx": -30.0, "dy": 0.0 })), step("done", json!({ "result": "调好了" }))]);
    let e = run(&env.store, &agent, &g, &id, &opts(), &|_| {}).await.unwrap();
    assert_eq!(e.steps[1], "拖动「50%」");
    let acts = g.phone_ref().actions.lock().unwrap().clone();
    let Some(Action::Swipe { x1, y1, x2, y2, ms }) = acts.iter().find(|a| matches!(a, Action::Swipe { .. })) else { panic!("no drag: {acts:?}") };
    assert_eq!((*x1, *y1), (550, 820), "starts on the thumb");
    assert_eq!(*x2, (550.0 - 0.3 * 1080.0) as i32, "moves 30% of the width to the left");
    assert_eq!(*y2, 820);
    assert_eq!(*ms, Some(1200), "slow enough to be a hold, not a fling");
    // Far left of the screen would be read as back: kept inside the edge margin.
    let agent = Script::new(&[step("drag", json!({ "node": 2, "dx": -100.0, "dy": 0.0 })), step("done", json!({ "result": "调好了" }))]);
    let id = new_errand(&env, &[]);
    run(&env.store, &agent, &g, &id, &opts(), &|_| {}).await.unwrap();
    let acts = g.phone_ref().actions.lock().unwrap().clone();
    let last = acts.iter().rev().find(|a| matches!(a, Action::Swipe { .. })).unwrap();
    let Action::Swipe { x2, .. } = last else { unreachable!() };
    assert!(*x2 >= 1080 * 6 / 100, "x2 = {x2}");
}

#[tokio::test]
async fn a_drag_without_an_element_says_so() {
    let env = env();
    let id = new_errand(&env, &[]);
    let (g, _) = gw(&[home()]);
    let agent = Script::new(&[step("drag", json!({ "node": 99, "dx": -30.0, "dy": 0.0 })), step("done", json!({ "result": "没得拖" }))]);
    let e = run(&env.store, &agent, &g, &id, &opts(), &|_| {}).await.unwrap();
    assert!(e.history.iter().any(|h| h["result"].as_str().is_some_and(|r| r.starts_with("要拖哪个元素？"))), "{:?}", e.history);
}

#[tokio::test]
async fn a_saved_skill_takes_params_and_a_draft_with_a_stale_value_is_sent_back() {
    user_dir();
    let env = env();
    let id = new_errand(&env, &[]);
    let (g, _) = gw(&[home(), home(), home(), home(), home()]);
    let agent = Script::new(&[step("tap", json!({ "node": 1 })), step("done", json!({ "result": "好了" }))]);
    run(&env.store, &agent, &g, &id, &opts(), &|_| {}).await.unwrap();
    let head = "id: mine.x\napp: com.xingin.xhs\nversion: 1\nparams:\n  - { name: keyword, title: 搜什么, example: 周末去哪儿 }\nsteps:\n  - tap: { sel: { text: 搜索 }, intent: 搜索, timeout: 1s }\n";
    agent.drafts.lock().unwrap().extend([
        // Declares the param but still types this run's value: sent back.
        json!({ "title": "小红书搜索", "yaml": format!("{head}  - input: {{ text: \"周末去哪儿\" }}\n  - finish: {{}}\n") }),
        // Uses it.
        json!({ "title": "小红书搜索", "yaml": format!("{head}  - input: {{ text: \"{{keyword}}\" }}\n  - finish: {{ result: {{ searched: \"{{keyword}}\" }} }}\n") }),
    ]);
    let skill = draft_skill(&env.store, &agent, &id).await.unwrap_or_else(|x| panic!("{x:#}"));
    assert_eq!(skill.params.len(), 1);
    assert_eq!(skill.params[0].example.as_deref(), Some("周末去哪儿"));
    let calls = agent.calls.lock().unwrap().clone();
    let drafts: Vec<&Value> = calls.iter().filter(|(m, _)| m == "errand_skill").map(|(_, p)| p).collect();
    assert_eq!(drafts.len(), 2);
    assert!(drafts[1]["error"].as_str().unwrap().contains("步骤里还直接写着这次的值「周末去哪儿」"), "{}", drafts[1]["error"]);
}

#[test]
fn param_checks_say_what_to_fix() {
    let k = |yaml: &str| Skill::parse(yaml).unwrap();
    let unused = "id: mine.x\napp: a\nversion: 1\nparams:\n  - { name: who, example: 张三 }\nsteps:\n  - finish: {}\n";
    assert!(check_params(&k(unused), unused).unwrap_err().contains("参数 who 在步骤里没用到"));
    let no_example = "id: mine.x\napp: a\nversion: 1\nparams:\n  - { name: who }\nsteps:\n  - input: { text: \"{who}\" }\n";
    assert!(check_params(&k(no_example), no_example).unwrap_err().contains("没写 example"));
    let good = "id: mine.x\napp: a\nversion: 1\nparams:\n  - { name: who, example: 张三 }\nsteps:\n  - input: { text: \"{who}\" }\n";
    assert!(check_params(&k(good), good).is_ok());
    let none = "id: mine.x\napp: a\nversion: 1\nsteps:\n  - finish: {}\n";
    assert!(check_params(&k(none), none).is_ok(), "no params, nothing to check");
}

#[tokio::test]
async fn a_card_whose_skill_was_deleted_says_so_and_may_be_saved_again() {
    user_dir();
    let env = env();
    let id = new_errand(&env, &[]);
    let (g, _) = gw(&[home(), home()]);
    let agent = Script::new(&[step("tap", json!({ "node": 1 })), step("done", json!({ "result": "好了" }))]);
    run(&env.store, &agent, &g, &id, &opts(), &|_| {}).await.unwrap();
    let draft = json!({ "title": "搜周末", "yaml": "id: mine.x\napp: com.xingin.xhs\nversion: 1\nsteps:\n  - tap: { sel: { text: 搜索 }, intent: 搜索, timeout: 1s }\n  - finish: {}\n" });
    agent.drafts.lock().unwrap().extend([draft.clone(), draft]);
    let first = draft_skill(&env.store, &agent, &id).await.unwrap();
    assert!(!get(&env.store, &id).unwrap().skill_removed);
    assert!(draft_skill(&env.store, &agent, &id).await.is_err(), "saved and still there: not twice");
    crate::spaces::delete_skill(&env.store, &first.id).unwrap();
    let e = get(&env.store, &id).unwrap();
    assert_eq!((e.skill_id.as_deref(), e.skill_removed), (Some(first.id.as_str()), true), "still says which one it was");
    let again = draft_skill(&env.store, &agent, &id).await.unwrap();
    assert_ne!(again.id, first.id);
    let e = get(&env.store, &id).unwrap();
    assert_eq!((e.skill_id.as_deref(), e.skill_removed), (Some(again.id.as_str()), false));
}

#[tokio::test]
async fn an_external_tool_step_is_an_outcome_not_a_phone_action() {
    user_dir();
    let env = env();
    let id = new_errand(&env, &[]);
    let (g, _) = gw(&[home(), home(), home()]);
    // The model process ran the tool itself (it holds the connection) and sends back what it returned.
    let mcp = step("mcp_call", json!({ "tool": "mcp__notes__search", "args": { "q": "周计划" }, "text": "用「notes」的 search", "result": "找到 2 条：周一发布、周三复盘" }));
    let denied = step("mcp_call", json!({ "tool": "mcp__notes__write", "args": { "t": "x" }, "text": "用「notes」的 write", "result": "出错：没有执行：…是写入类操作，而手机任务是自己在跑" }));
    let agent = Script::new(&[mcp, denied, step("done", json!({ "result": "周计划有两条" }))]);
    let e = run(&env.store, &agent, &g, &id, &opts(), &|_| {}).await.unwrap();
    assert_eq!(e.status, "done");
    // Each is a step the user sees, and counts against the step limit; the phone only got what the launch needed.
    assert_eq!(e.steps, vec!["打开小红书", "用「notes」的 search", "用「notes」的 write"]);
    let acts = g.phone_ref().actions.lock().unwrap().clone();
    assert!(acts.iter().all(|a| matches!(a, Action::Stop { .. } | Action::Launch { .. })), "no tap / swipe / key for an external tool");
    // What it returned is in the history the model gets next, under its own name and arguments.
    let calls = agent.calls.lock().unwrap();
    let h = calls[1].1["history"].to_string();
    assert!(h.contains("mcp__notes__search") && h.contains("找到 2 条") && h.contains("周计划"));
    assert!(calls[2].1["history"].to_string().contains("出错：没有执行"));
    // Every step request says which task it is for and carries the MCP settings (the model process decides what runs).
    assert_eq!(calls[0].1["errandId"], json!(id));
    assert!(calls[0].1.get("mcp").is_some());
    // A failed one is logged as failed, a good one as ok.
    let rows: Vec<String> = env.store.conn().prepare("SELECT result FROM run_step WHERE run_id=?1 AND step_path LIKE 'errand[%' ORDER BY step_path").unwrap()
        .query_map([e.run_id.clone().unwrap()], |r| r.get::<_, String>(0)).unwrap().collect::<Result<_, _>>().unwrap();
    assert!(rows.iter().any(|r| r == "fail") && rows.iter().any(|r| r == "ok"), "{rows:?}");
}

#[tokio::test]
async fn a_task_that_used_an_external_tool_cannot_be_saved_as_a_skill() {
    user_dir();
    let env = env();
    let id = new_errand(&env, &[]);
    let (g, _) = gw(&[home(), home()]);
    let agent = Script::new(&[step("mcp_call", json!({ "tool": "mcp__n__s", "args": {}, "text": "用「n」的 s", "result": "ok" })), step("tap", json!({ "node": 1 })), step("done", json!({ "result": "好了" }))]);
    run(&env.store, &agent, &g, &id, &opts(), &|_| {}).await.unwrap();
    let err = draft_skill(&env.store, &agent, &id).await.unwrap_err().to_string();
    assert!(err.contains("外部工具") && err.contains("存不了流程"), "{err}");
    assert!(agent.calls.lock().unwrap().iter().all(|(m, _)| m != "errand_skill"), "the model is not even asked to write it");
}

#[tokio::test]
async fn a_screen_that_cannot_be_read_ends_the_task_with_the_reason_instead_of_spinning() {
    let env = env();
    let id = new_errand(&env, &[]);
    // A dump that never parses, and no scripted model answer: the model is never reached.
    let (g, _) = gw(&["not a ui dump".to_string()]);
    let agent = Script::new(&[]);
    let e = tokio::time::timeout(Duration::from_secs(5), run(&env.store, &agent, &g, &id, &opts(), &|_| {})).await.expect("the loop must end").unwrap();
    assert_eq!(e.status, "failed");
    assert!(e.error.as_deref().is_some_and(|x| x.contains("读不到手机界面")), "{:?}", e.error);
    assert!(agent.calls.lock().unwrap().iter().all(|(m, _)| m != "errand_step"));
    assert!(stages(&env).contains(&"failed".to_string()));
}

/// A dump that never parses.
fn junk() -> String {
    "not a ui dump".to_string()
}

/// A phone whose UI dump hangs but whose screen still comes (a feed that never goes idle).
fn dump_hangs(g: &Gateway<FakePhone>) {
    g.phone_ref().show_screenshot();
}

#[tokio::test]
async fn with_a_screenshot_but_no_ui_structure_the_task_reads_the_answer_off_the_screenshot() {
    let env = env();
    let id = new_errand(&env, &[]);
    let (g, _) = gw(&[junk()]);
    dump_hangs(&g);
    let agent = Script::new(&[step("done", json!({ "result": "粉丝 4.3 万，获赞 224.3 万" }))]);
    let e = tokio::time::timeout(Duration::from_secs(5), run(&env.store, &agent, &g, &id, &opts(), &|_| {})).await.expect("the loop must end").unwrap();
    assert_eq!((e.status.as_str(), e.result.as_deref()), ("done", Some("粉丝 4.3 万，获赞 224.3 万")));
    // The model was told there is no structure this time, and no tree was made up for it.
    let req = agent.calls.lock().unwrap().iter().find(|(m, _)| m == "errand_step").unwrap().1.clone();
    assert_eq!((req["screenOnly"].as_bool(), req["tree"].as_str()), (Some(true), Some("")));
}

#[tokio::test]
async fn without_structure_nothing_is_tapped_but_the_task_can_scroll_and_read() {
    let env = env();
    let id = new_errand(&env, &[]);
    let (g, _) = gw(&[junk(), junk(), junk()]);
    dump_hangs(&g);
    // A tap needs an element number, which there are none of: refused (and it costs a step), then it scrolls and reads.
    let agent = Script::new(&[step("tap", json!({ "node": 1 })), step("swipe", json!({ "dir": "up" })), step("done", json!({ "result": "读到了" }))]);
    let e = tokio::time::timeout(Duration::from_secs(5), run(&env.store, &agent, &g, &id, &opts(), &|_| {})).await.expect("the loop must end").unwrap();
    assert_eq!(e.status, "done");
    let acts = g.phone_ref().actions.lock().unwrap().clone();
    assert!(!acts.iter().any(|a| matches!(a, Action::Tap { .. } | Action::Text { .. })), "nothing was tapped or typed: {acts:?}");
    assert!(acts.iter().any(|a| matches!(a, Action::Swipe { .. })), "the scroll went through: {acts:?}");
    assert!(e.steps.iter().any(|s| s == "读不出界面，没法点"), "{:?}", e.steps);
    assert!(e.history.iter().any(|h| h["result"].as_str().is_some_and(|r| r.contains("不能点、拖、输入"))), "the model was told why");
}

#[tokio::test]
async fn a_structure_that_never_comes_back_ends_the_task_after_a_bounded_number_of_looks() {
    let env = env();
    let id = new_errand(&env, &[]);
    let (g, _) = gw(&[junk()]);
    dump_hangs(&g);
    // A model that only goes back, for ever: it is cut off by the looks, not by luck.
    let agent = Script::new(&(0..30).map(|_| step("back", json!({}))).collect::<Vec<_>>());
    let e = tokio::time::timeout(Duration::from_secs(10), run(&env.store, &agent, &g, &id, &opts(), &|_| {})).await.expect("the loop must end").unwrap();
    assert_eq!(e.status, "failed");
    assert!(e.error.as_deref().is_some_and(|x| x.contains("读不到手机界面")), "{:?}", e.error);
    let asked = agent.calls.lock().unwrap().iter().filter(|(m, _)| m == "errand_step").count();
    assert_eq!(asked as u32, BLIND_SHOT_LIMIT, "one model step per look, no more");
}

#[tokio::test]
async fn when_the_structure_comes_back_the_next_step_is_a_normal_one() {
    let env = env();
    let id = new_errand(&env, &[]);
    // The first look has no structure; the back it asks for leads to a screen that does (the start's stop and launch each move the fake phone on a screen, hence three bad ones before it).
    let (g, _) = gw(&[junk(), junk(), junk(), home()]);
    dump_hangs(&g);
    let agent = Script::new(&[step("back", json!({})), step("done", json!({ "result": "好了" }))]);
    let e = tokio::time::timeout(Duration::from_secs(5), run(&env.store, &agent, &g, &id, &opts(), &|_| {})).await.expect("the loop must end").unwrap();
    assert_eq!(e.status, "done");
    let calls: Vec<Value> = agent.calls.lock().unwrap().iter().filter(|(m, _)| m == "errand_step").map(|(_, r)| r.clone()).collect();
    assert_eq!((calls[0]["screenOnly"].as_bool(), calls[1]["screenOnly"].as_bool()), (Some(true), Some(false)));
    assert!(calls[1]["tree"].as_str().is_some_and(|t| t.contains("搜索")), "the structure is back: {}", calls[1]["tree"]);
}

#[test]
fn a_task_the_chat_started_keeps_its_brief_and_waits_for_its_message() {
    let env = env();
    let id = create_from_chat(&env.store, &env.thread, "fake", "搜猫咪", Some("com.x"), &["发布".to_string(), "乱写".to_string()], "  背景：用户在做宠物号  ", false).unwrap();
    let e = get(&env.store, &id).unwrap();
    assert_eq!((e.origin.as_str(), e.message_id.as_str()), ("chat", ""));
    assert_eq!(e.brief.as_deref(), Some("背景：用户在做宠物号"));
    assert_eq!(e.allow, vec!["发布"], "only submit words that exist are kept");
    attach_message(&env.store, &id, "m9").unwrap();
    assert_eq!(get(&env.store, &id).unwrap().message_id, "m9");
    // A task from a card has neither.
    let card = get(&env.store, &new_errand(&env, &[])).unwrap();
    assert_eq!((card.origin.as_str(), card.brief.as_deref()), ("card", None));
}

#[test]
fn the_same_goal_is_not_started_again_after_it_failed_until_the_user_speaks() {
    let env = env();
    let id = create_from_chat(&env.store, &env.thread, "fake", "搜猫咪", None, &[], "", false).unwrap();
    fail(&env.store, &id, "手机连不上了").unwrap();
    assert!(failed_since_user_spoke(&env.store, &env.thread, "搜猫咪", false).unwrap());
    assert!(failed_since_user_spoke(&env.store, &env.thread, " 搜猫咪 ", false).unwrap(), "spaces around the goal do not make it another one");
    assert!(!failed_since_user_spoke(&env.store, &env.thread, "搜狗狗", false).unwrap());
    // The user speaks: it may be tried again.
    std::thread::sleep(Duration::from_millis(5));
    crate::chat::add_message(&env.store, &env.thread, "user", "再试一次", &Value::Null).unwrap();
    assert!(!failed_since_user_spoke(&env.store, &env.thread, "搜猫咪", false).unwrap());
}

/// A phone whose page loads from the network: a tap shows the new page only from the `late`-th look after it.
struct Slow {
    before: String,
    after: String,
    late: usize,
    /// Looks since the last tap (none: not tapped yet).
    since_tap: Mutex<Option<usize>>,
}

impl Phone for Slow {
    fn serial(&self) -> &str {
        "fake"
    }
    fn observe(&self, _mode: ObserveMode) -> BoxFut<'_, loop_device::device::Observation> {
        let n = self.since_tap.lock().unwrap().as_mut().map(|n| {
            *n += 1;
            *n
        });
        let xml = if n.is_some_and(|n| n >= self.late) { self.after.clone() } else { self.before.clone() };
        Box::pin(async move {
            let mut o = loop_device::device::Observation { serial: "fake".into(), ..Default::default() };
            o.tree = loop_device::uitree::UiTree::parse(&xml).ok();
            o
        })
    }
    fn act<'a>(&'a self, action: &'a Action) -> BoxFut<'a, Result<loop_device::device::ActResult>> {
        if matches!(action, Action::Tap { .. }) {
            *self.since_tap.lock().unwrap() = Some(0);
        }
        Box::pin(async { Ok(loop_device::device::ActResult { ms: 1, via: None }) })
    }
}

fn slow(late: usize) -> Gateway<Slow> {
    let after = screen(&[("搜索", "", [800, 100, 1000, 200], true), ("首页", "", [0, 1800, 200, 1900], true), ("最近搜过", "", [0, 300, 1000, 400], false)]);
    Gateway::new(Slow { before: home(), after, late, since_tap: Mutex::new(None) }, Takeover::default(), commit_buttons(), vec![])
}

#[tokio::test]
async fn a_page_that_is_slow_to_load_is_looked_at_again_before_nothing_happened_is_said() {
    let env = env();
    let id = new_errand(&env, &[]);
    // The new page shows at the third look after the tap: the first look and the two more a tap earns.
    let g = slow(3);
    let agent = Script::new(&[step("tap", json!({ "node": 1 })), step("done", json!({ "result": "好了" }))]);
    let e = run(&env.store, &agent, &g, &id, &opts(), &|_| {}).await.unwrap();
    let tap = e.history.iter().find(|h| h["action"]["kind"] == "tap").unwrap();
    assert_eq!(tap["result"], "ok；屏幕变化：新出现：最近搜过", "{tap}");
}

#[tokio::test]
async fn a_tap_that_really_changes_nothing_gets_a_bounded_number_of_extra_looks() {
    let env = env();
    let id = new_errand(&env, &[]);
    let g = slow(usize::MAX);
    let agent = Script::new(&[step("tap", json!({ "node": 1 })), step("done", json!({ "result": "好了" }))]);
    let e = run(&env.store, &agent, &g, &id, &opts(), &|_| {}).await.unwrap();
    let tap = e.history.iter().find(|h| h["action"]["kind"] == "tap").unwrap();
    assert!(tap["result"].as_str().unwrap().contains("屏幕没有变化"), "{tap}");
    // One look, and the two more: no more than that, however long it takes.
    assert_eq!(*g.phone_ref().since_tap.lock().unwrap(), Some(1 + LOOK_AGAIN_TAP as usize));
}

/// A dump: a full-screen root, then `(class, text, [l,t,r,b])` leaves under it.
fn leaves(nodes: &[(&str, &str, [i32; 4])]) -> loop_device::uitree::UiTree {
    let mut s = String::from(r#"<?xml version='1.0' ?><hierarchy rotation="0"><node text="" class="android.widget.FrameLayout" package="com.ss.android.ugc.aweme" content-desc="" bounds="[0,0][1080,1920]">"#);
    for (class, text, b) in nodes {
        s.push_str(&format!(r#"<node text="{text}" class="android.widget.{class}" package="com.ss.android.ugc.aweme" content-desc="" bounds="[{},{}][{},{}]" />"#, b[0], b[1], b[2], b[3]));
    }
    s.push_str("</node></hierarchy>");
    loop_device::uitree::UiTree::parse(&s).unwrap()
}

#[test]
fn a_screenshot_goes_along_when_the_tree_cannot_say_what_is_there() {
    let words = |n: usize| (0..n).map(|i| ("TextView", "字", [0, 100 * i as i32, 200, 100 * i as i32 + 80])).collect::<Vec<_>>();
    // A list of texts: the tree is enough.
    assert!(!wants_screenshot(&leaves(&words(8)), false, 1080, 1920));
    // A grid of covers without a word on them (the Douyin profile): most of the screen is views the tree has no words for.
    let mut grid = words(7);
    grid.push(("ImageView", "", [0, 400, 1080, 1700]));
    assert!(wants_screenshot(&leaves(&grid), false, 1080, 1920));
    // Small icons and dividers do not count as blind.
    let mut icons = words(7);
    icons.extend([("ImageView", "", [0, 1800, 100, 1900]), ("ImageView", "", [200, 1800, 300, 1900])]);
    assert!(!wants_screenshot(&leaves(&icons), false, 1080, 1920));
    // Too few things to read: always.
    assert!(wants_screenshot(&leaves(&words(3)), false, 1080, 1920));
    // Going in circles on a screen with plenty to read: look at it.
    assert!(wants_screenshot(&leaves(&words(8)), true, 1080, 1920));
}

#[test]
fn two_actions_in_a_row_that_changed_nothing_make_the_model_stuck_and_a_change_clears_it() {
    let mut stall = crate::explore::Stall::default();
    let mut history = vec![json!({ "action": { "kind": "tap" }, "result": "ok" })];
    assert!(!stall.stuck());
    stall.see("a", &mut history);
    assert!(!stall.stuck());
    stall.see("a", &mut history);
    assert!(!stall.stuck(), "one action that changed nothing is not yet circling");
    stall.see("a", &mut history);
    assert!(stall.stuck());
    stall.see("b", &mut history);
    assert!(!stall.stuck());
}

#[test]
fn a_ticking_clock_is_not_a_moving_screen() {
    use crate::explore::mask_clock;
    assert_eq!(mask_clock("播放 00:12/03:45 (1,2)"), mask_clock("播放 00:13/03:45 (1,2)"));
    // Numbers that are not times still tell screens apart.
    assert_ne!(mask_clock("第 1 页"), mask_clock("第 2 页"));
    assert_ne!(mask_clock("(10,20)"), mask_clock("(10,21)"));
    assert_eq!(mask_clock("时长 1:02:33 结束"), "时长 # 结束");
    let mut stall = crate::explore::Stall::default();
    let mut history = vec![json!({ "action": { "kind": "tap" }, "result": "ok" })];
    for t in ["视频 00:01", "视频 00:02", "视频 00:03"] {
        stall.see(t, &mut history);
    }
    assert!(stall.stuck(), "a video's progress label does not make the screen new");
}

#[test]
fn the_same_action_on_the_same_screen_is_going_round_but_scrolling_is_not() {
    let mut c = Circles::default();
    let tap = || "tap|Some((900, 150))|None|None|None".to_string();
    assert!(!c.going_round(tap(), "s".into()));
    assert!(!c.going_round(tap(), "s".into()));
    assert!(c.going_round(tap(), "s".into()), "the third time");
    // The same swipe on a list that moves each time is reading, not circling.
    let mut c = Circles::default();
    for i in 0..8 {
        assert!(!c.going_round("swipe|None|None|Some(\"up\")|None".into(), format!("list {i}")));
    }
    // Two actions taking turns on a screen that does not move.
    let mut c = Circles::default();
    for (k, s) in [("a", "s1"), ("b", "s1"), ("a", "s1"), ("b", "s1"), ("a", "s1")] {
        assert!(!c.going_round(k.into(), s.into()));
    }
    assert!(c.going_round("b".into(), "s1".into()));
}

#[tokio::test]
async fn a_model_that_keeps_repeating_one_action_is_stopped_instead_of_spending_every_step() {
    let env = env();
    let id = new_errand(&env, &[]);
    let (g, _) = gw(&[home()]);
    let script: Vec<Value> = (0..30).map(|_| step("tap", json!({ "node": 1 }))).collect();
    let agent = Script::new(&script);
    let e = run(&env.store, &agent, &g, &id, &opts(), &|_| {}).await.unwrap();
    assert_eq!(e.status, "failed");
    assert!(e.error.as_deref().is_some_and(|x| x.contains("没有进展")), "{:?}", e.error);
    let asked = agent.calls.lock().unwrap().iter().filter(|c| c.0 == "errand_step").count();
    assert!(asked < 15, "{asked} model calls");
    assert!(taps(&g).len() < 6, "the stopped taps were not made: {:?}", taps(&g));
}

/// A screenshot twice the size the model is shown (1440×2560 → 720×1280): what it points at must be doubled.
fn big_png() -> Vec<u8> {
    let img = image::RgbImage::from_pixel(1440, 2560, image::Rgb([240, 240, 240]));
    let mut png = Vec::new();
    image::DynamicImage::ImageRgb8(img).write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png).unwrap();
    png
}

fn taps(g: &Gateway<crate::gateway::tests::FakePhone>) -> Vec<(i32, i32)> {
    g.phone_ref().actions.lock().unwrap().iter().filter_map(|a| if let Action::Tap { x, y } = a { Some((*x, *y)) } else { None }).collect()
}

#[tokio::test]
async fn tap_at_taps_where_the_screenshot_shows_it_in_the_phones_pixels() {
    let env = env();
    let id = new_errand(&env, &[]);
    let (g, _) = gw(&[home()]);
    *g.phone_ref().screenshot.lock().unwrap() = Some(big_png());
    let agent = Script::new(&[step("tap_at", json!({ "x": 100, "y": 200 })), step("done", json!({ "result": "好了" }))]);
    let e = run(&env.store, &agent, &g, &id, &opts(), &|_| {}).await.unwrap();
    assert_eq!(taps(&g), vec![(200, 400)], "the model's 100,200 on a half-size picture");
    let calls = agent.calls.lock().unwrap();
    let first = calls.iter().find(|c| c.0 == "errand_step").unwrap();
    assert_eq!((first.1["screenW"].as_u64(), first.1["screenH"].as_u64()), (Some(720), Some(1280)), "the size of the picture the model points on");
    assert_eq!(e.status, "done");
}

#[tokio::test]
async fn tap_at_is_for_read_only_tasks_with_a_screenshot_and_inside_it() {
    let env = env();
    // A task that was allowed to press something that cannot be taken back: no tapping by position.
    let id = new_errand(&env, &["发布"]);
    let (g, _) = gw(&[home()]);
    *g.phone_ref().screenshot.lock().unwrap() = Some(big_png());
    let agent = Script::new(&[step("tap_at", json!({ "x": 100, "y": 200 })), step("done", json!({ "result": "好了" }))]);
    let e = run(&env.store, &agent, &g, &id, &opts(), &|_| {}).await.unwrap();
    assert!(taps(&g).is_empty());
    let said = e.history.iter().find(|h| h["action"]["kind"] == "tap_at").unwrap();
    assert!(said["result"].as_str().unwrap().contains("不能按位置点"), "{said}");

    // No screenshot on the step: nothing to point at.
    let id = new_errand(&env, &[]);
    let (g, _) = gw(&[home()]);
    let agent = Script::new(&[step("tap_at", json!({ "x": 100, "y": 200 })), step("done", json!({ "result": "好了" }))]);
    run(&env.store, &agent, &g, &id, &opts(), &|_| {}).await.unwrap();
    assert!(taps(&g).is_empty());

    // Outside the picture, or without a position.
    let id = new_errand(&env, &[]);
    let (g, _) = gw(&[home()]);
    *g.phone_ref().screenshot.lock().unwrap() = Some(big_png());
    let agent = Script::new(&[step("tap_at", json!({ "x": 900, "y": 200 })), step("tap_at", json!({ "x": 5 })), step("done", json!({ "result": "好了" }))]);
    let e = run(&env.store, &agent, &g, &id, &opts(), &|_| {}).await.unwrap();
    assert!(taps(&g).is_empty());
    let said: Vec<&str> = e.history.iter().filter(|h| h["action"]["kind"] == "tap_at").filter_map(|h| h["result"].as_str()).collect();
    assert!(said[0].contains("屏幕外") && said[1].contains("x 和 y"), "{said:?}");
}

#[tokio::test]
async fn a_popup_the_rules_know_is_closed_before_the_model_is_asked() {
    let env = env();
    let id = new_errand(&env, &[]);
    let popup = screen(&[("发现新版本", "", [100, 600, 980, 700], false), ("立即更新", "", [100, 1000, 500, 1100], true), ("以后再说", "", [580, 1000, 980, 1100], true)]);
    // Stop and Launch each move the fake phone on; the popup is what the phone shows after the launch.
    let (g, _) = gw(&[home(), home(), popup, home()]);
    let agent = Script::new(&[step("done", json!({ "result": "好了" }))]);
    let e = run(&env.store, &agent, &g, &id, &opts(), &|_| {}).await.unwrap();
    assert_eq!(e.status, "done");
    assert_eq!(taps(&g), vec![(780, 1050)], "the 以后再说 button, not 立即更新");
    assert!(e.steps.iter().any(|s| s == "关掉了更新弹窗「以后再说」"), "{:?}", e.steps);
    // The model was asked once, after the popup was gone.
    let calls = agent.calls.lock().unwrap();
    assert_eq!(calls.iter().filter(|c| c.0 == "errand_step").count(), 1);
    assert!(!calls.iter().find(|c| c.0 == "errand_step").unwrap().1["tree"].as_str().unwrap().contains("发现新版本"));
}

fn learn_rows(store: &Store, run_id: &str) -> Vec<(String, String)> {
    let c = store.conn();
    let mut st = c.prepare("SELECT result, reason FROM run_step WHERE run_id=?1 AND step_path='learn' ORDER BY seq").unwrap();
    let v = st.query_map(params![run_id], |r| Ok((r.get(0)?, r.get(1)?))).unwrap().collect::<Result<_, _>>().unwrap();
    v
}

#[tokio::test]
async fn only_a_failure_the_notes_can_answer_for_counts_and_what_was_learned_is_written_to_the_run() {
    let env = env();
    let learn = Opts { learn: true, ..opts() };
    let (g, _) = gw(&[home()]);
    // One errand teaches a note.
    let id = new_errand(&env, &[]);
    let agent = Script::new(&[step("tap", json!({ "node": 1 })), step("swipe", json!({ "dir": "up" })), step("done", json!({ "result": "好了" }))]);
    agent.lessons.lock().unwrap().push_back(json!([{ "app": "com.xingin.xhs", "topic": "搜索", "text": "搜索在右上角", "replaces": null }]));
    let e = run(&env.store, &agent, &g, &id, &learn, &|_| {}).await.unwrap();
    assert_eq!(learn_rows(&env.store, e.run_id.as_deref().unwrap()), vec![("ok".to_string(), "记下 1 条".to_string())]);
    let note = crate::appnotes::for_app(&env.store, "com.xingin.xhs").unwrap().remove(0);
    assert_eq!(note.meta["topic"], "搜索");
    let counts = |env: &Env| {
        let m = crate::memory::get(&env.store, &note.id).unwrap().unwrap();
        (m.meta["ok"].as_i64().unwrap(), m.meta["fail"].as_i64().unwrap(), m.status)
    };

    // The model is gone: it was shown the note, the end says nothing about it, and why nothing was learned is on the run.
    let id = new_errand(&env, &[]);
    let agent = Script::new(&[json!("fail"), json!("fail"), json!("fail"), json!("fail")]);
    let e = run(&env.store, &agent, &g, &id, &learn, &|_| {}).await.unwrap();
    assert_eq!(e.status, "failed");
    assert!(e.history.iter().any(|h| h["action"]["kind"] == "app_notes"), "it was shown the note");
    assert_eq!(counts(&env), (0, 0, "active".to_string()));
    let rows = learn_rows(&env.store, e.run_id.as_deref().unwrap());
    assert!(rows.len() == 1 && rows[0].0 == "skip" && rows[0].1.contains("太短"), "{rows:?}");

    // Gives up on its own: that one is the notes' to answer for. And the lessons model failing is on the run, too.
    let id = new_errand(&env, &[]);
    let agent = Script::new(&[step("tap", json!({ "node": 1 })), step("swipe", json!({ "dir": "up" })), step("give_up", json!({ "reason": "找不到入口" }))]);
    let e = run(&env.store, &agent, &g, &id, &learn, &|_| {}).await.unwrap();
    assert_eq!(e.status, "failed");
    assert_eq!(counts(&env), (0, 1, "active".to_string()));
    let rows = learn_rows(&env.store, e.run_id.as_deref().unwrap());
    assert!(rows.len() == 1 && rows[0].0 == "fail" && rows[0].1.contains("提炼失败"), "{rows:?}");
    // What the model was told is already kept: all of it.
    let asked = agent.calls.lock().unwrap().iter().find(|c| c.0 == "errand_lessons").cloned().expect("asked to learn");
    assert_eq!(asked.1["known"][0]["topic"], "搜索");
}

#[test]
fn recounting_gives_notes_back_what_a_phone_that_could_not_be_read_took_from_them() {
    let env = env();
    let s = &env.store;
    let apps = vec![String::from("com.x")];
    let lesson = |t: &str| crate::appnotes::Lesson { app: "com.x".into(), text: t.into(), topic: None, replaces: None, aliases: vec![] };
    let a = crate::appnotes::learn(s, "e0", "g", &apps, &[lesson("一号：从首页进")]).unwrap().remove(0);
    let b = crate::appnotes::learn(s, "e0", "g", &apps, &[lesson("二号：搜索在右上角")]).unwrap().remove(0);
    let lonely = crate::appnotes::learn(s, "e0", "g", &apps, &[lesson("三号：没有任何任务见过它")]).unwrap().remove(0);
    s.conn().execute("UPDATE memory SET meta = json_set(meta, '$.ok', 5) WHERE id=?1", params![lonely]).unwrap();
    // The old counting: one success and two failures of any kind put both notes out of use.
    crate::appnotes::record_outcome(s, &[a.clone(), b.clone()], true).unwrap();
    crate::appnotes::record_outcome(s, &[a.clone(), b.clone()], false).unwrap();
    assert_eq!(crate::appnotes::record_outcome(s, &[a.clone(), b.clone()], false).unwrap().len(), 2);
    // What the errands say: one done; two that failed because the phone could not be read; one that gave up by itself.
    let end = |status: &str, error: Option<&str>, last: Option<Value>| {
        let id = create(s, &env.thread, "m1", "fake", "在小红书搜周末去哪儿", Some("com.x"), &[]).unwrap();
        let mut h = vec![json!({ "action": { "kind": "app_notes", "package": "com.x" }, "result": "…", "notes": [a, b] })];
        h.extend(last);
        s.conn().execute("UPDATE errand SET status=?2, error=?3, history=?4 WHERE id=?1", params![id, status, error, serde_json::to_string(&h).unwrap()]).unwrap();
    };
    end("done", None, None);
    end("failed", Some("读不到手机界面：uiautomator dump timed out"), None);
    end("failed", Some("读不到手机界面：uiautomator dump timed out"), None);
    end("failed", Some("找不到入口"), Some(json!({ "action": { "kind": "give_up" }, "result": "找不到入口" })));
    assert_eq!(crate::appnotes::recount_once(s).unwrap(), Some((2, 2)));
    for id in [&a, &b] {
        let m = crate::memory::get(s, id).unwrap().unwrap();
        assert_eq!((m.meta["ok"].as_i64(), m.meta["fail"].as_i64(), m.status.as_str()), (Some(1), Some(1), "active"), "{m:?}");
    }
    assert_eq!(crate::memory::get(s, &lonely).unwrap().unwrap().meta["ok"], 5, "no task shows it: left as it was");
    assert_eq!(crate::appnotes::recount_once(s).unwrap(), None, "once per database");
}

/// Preferences as `user_prefs` hands them over: the first of `prefs` is the newest.
fn user_prefs_of(s: &Store, prefs: &[(String, Vec<&str>)]) -> Vec<crate::memory::Mem> {
    let base = now_ms() - 1_000_000;
    for (i, (text, aliases)) in prefs.iter().enumerate().rev() {
        let m = crate::memory::NewMemory { scope: crate::memory::Scope::User, kind: "preference", source: "you", text, meta: json!({ "aliases": aliases }), ..Default::default() };
        let id = crate::memory::add_new(s, &m, "you", "").unwrap().id;
        s.conn().execute("UPDATE memory SET updated_at=?2 WHERE id=?1", params![id, base - i as i64 * 1000]).unwrap();
    }
    crate::memory::list(s, crate::memory::Scope::User, &["active"]).unwrap()
}

#[test]
fn a_task_is_handed_the_preferences_that_fit_it_within_a_budget_and_told_how_many_were_left_out() {
    let now = now_ms();
    // They fit the budget: all of them, whatever the goal.
    let few = user_prefs_of(&Store::memory().unwrap(), &[("不喜欢灰白色".into(), vec![]), ("习惯用很短的一句话下指令".into(), vec![])]);
    let all: Vec<String> = few.iter().map(|m| m.text.clone()).collect();
    assert_eq!(prefs_for("回到桌面", &few, now), (all.clone(), 0));
    assert!(!compose_brief("", &all, 0, &[], &[], &[]).contains("没有带上"));

    // More than the budget: the ones that fit the goal come first, then the newest; the task is told how many are not there
    // (nothing is dropped silently), and what is taken keeps the order it came in.
    let mut many: Vec<(String, Vec<&str>)> = (0..12).map(|i| (format!("无关的偏好第{i}条：别太啰嗦"), vec![])).collect();
    many[9].0 = "发小红书笔记时标题不要超过十五个字".into();
    many[11].0 = "抖音装在铭铭那部手机上，抖音的事默认用它".into();
    // The oldest, and about the task only by what it was written to answer.
    many.push(("常点喜茶，少冰半糖".into(), vec!["点奶茶"]));
    let prefs = user_prefs_of(&Store::memory().unwrap(), &many);
    let budget = 100;
    let (got, left) = prefs_within("在小红书发一条笔记，标题写周末去哪儿", &prefs, budget, now);
    assert_eq!(got.len() + left, 13);
    assert!(left >= 2 && got.iter().map(|p| p.chars().count() + 3).sum::<usize>() <= budget, "{got:?}");
    assert!(got.iter().any(|p| p.contains("小红书笔记")), "the one about this task is there: {got:?}");
    // Same fit for the unrelated ones: the newest are kept, the oldest are the ones left out.
    assert!(got.iter().any(|p| p.contains("第0条")) && got.iter().all(|p| !p.contains("第8条") && !p.contains("抖音") && !p.contains("喜茶")), "{got:?}");
    let at = |p: &str| got.iter().position(|x| x.contains(p)).unwrap();
    assert!(at("第0条") < at("小红书笔记"));
    let brief = compose_brief("", &got, left, &[], &[], &[]);
    assert!(brief.contains(&format!("还有 {left} 条关于用户的没有带上")), "{brief}");
    assert_eq!(brief.matches("\n- ").count(), got.len());

    // The same for a task about something else: a different choice.
    let (other, _) = prefs_within("打开抖音，找铭铭手机上的缓存", &prefs, budget, now);
    assert!(other.iter().any(|p| p.contains("铭铭")), "{other:?}");
    // What a preference was written to answer finds it for a goal that shares no word with its text.
    let (tea, _) = prefs_within("点杯奶茶", &prefs, budget, now);
    assert!(tea.iter().any(|p| p.contains("喜茶")), "{tea:?}");
}

#[tokio::test]
async fn an_errand_that_worked_leaves_how_it_was_done_and_a_task_like_it_is_handed_that_in_its_brief() {
    let env = env();
    let learn = Opts { learn: true, ..opts() };
    let (g, _) = gw(&[home()]);
    let goal = "在小红书搜周末去哪儿";
    // One that gave up leaves nothing to follow.
    let id = new_errand(&env, &[]);
    let agent = Script::new(&[step("tap", json!({ "node": 1 })), step("swipe", json!({ "dir": "up" })), step("give_up", json!({ "reason": "找不到入口" }))]);
    assert_eq!(run(&env.store, &agent, &g, &id, &learn, &|_| {}).await.unwrap().status, "failed");
    assert!(crate::trace::similar(&env.store, goal, None, 2).unwrap().is_empty());

    // One that worked does.
    let id = new_errand(&env, &[]);
    let agent = Script::new(&[step("tap", json!({ "node": 1 })), step("swipe", json!({ "dir": "up" })), step("done", json!({ "result": "好了" }))]);
    let e = run(&env.store, &agent, &g, &id, &learn, &|_| {}).await.unwrap();
    assert_eq!(e.status, "done");
    let asked_like = |goal: &str, app: Option<&str>| crate::trace::similar(&env.store, goal, app, 2).unwrap();
    let got = asked_like("帮我在小红书搜一下周末去哪玩", Some("com.xingin.xhs"));
    assert_eq!(got.len(), 1, "{got:?}");
    assert_eq!((got[0].goal.as_str(), got[0].apps.as_slice()), (goal, &[String::from("com.xingin.xhs")][..]));
    assert!(got[0].steps.len() >= 2 && got[0].steps.iter().all(|s| e.steps.iter().any(|x| x.starts_with(s.as_str()))), "{:?} / {:?}", got[0].steps, e.steps);
    // Not another kind of thing, and not what was done in another app.
    assert!(asked_like("把手机字体调大一点", None).is_empty());
    assert!(asked_like(goal, Some("com.tencent.mm")).is_empty());

    // The task is told, as an example only, with the steps.
    let brief = compose_brief("", &[], 0, &[], &[], &got);
    assert!(brief.contains("以前办成过的类似的事") && brief.contains(&format!("「{goal}」（小红书）")) && brief.contains(&got[0].steps.join(" → ")), "{brief}");
    assert_eq!(compose_brief("", &[], 0, &[], &[], &[]), "", "nothing like it: nothing said");

    // It goes with the errand.
    env.store.conn().execute("DELETE FROM errand WHERE id=?1", params![id]).unwrap();
    assert!(asked_like(goal, None).is_empty());
}

#[tokio::test]
async fn a_charter_stops_a_button_the_task_was_allowed_to_press_and_says_which_rule_did() {
    let env = env();
    // The user said 「关注」 in their own words (allow), and also has a 公约 that forbids it in this app.
    let id = new_errand(&env, &["关注"]);
    crate::charter::add(&env.store, &crate::charter::Charter { scope: crate::charter::Where::App("com.xingin.xhs".into()), deny_buttons: vec!["关注".into()], deny_words: vec![] }).unwrap();
    let s = screen(&[("关注", "", [800, 100, 1000, 200], true)]);
    let (g, _) = gw(&[s.clone(), s.clone(), s.clone(), s]);
    let agent = Script::new(&[step("tap", json!({ "node": 1 })), step("done", json!({ "result": "没有关注，公约不让" }))]);
    let e = run(&env.store, &agent, &g, &id, &opts(), &|_| {}).await.unwrap();
    assert_eq!(e.status, "done");
    // Not tapped, not asked about, and the model was told which rule it was.
    assert_eq!(g.phone_ref().actions.lock().unwrap().iter().filter(|a| matches!(a, Action::Tap { .. })).count(), 0);
    assert!(!stages(&env).contains(&"ask".to_string()), "{:?}", stages(&env));
    let told = e.history.iter().find_map(|h| h["result"].as_str().filter(|r| r.contains("你的公约不让"))).expect("the model is told");
    assert!(told.contains("App com.xingin.xhs") && told.contains("不点「关注」"), "{told}");
    let rule = crate::charter::list(&env.store).unwrap().remove(0);
    assert_eq!(rule.hits, 1, "the refusal is counted on the rule");

    // Switched off: the same task goes back to what the user allowed.
    crate::charter::set_on(&env.store, &rule.id, false).unwrap();
    let id = new_errand(&env, &["关注"]);
    let agent = Script::new(&[step("tap", json!({ "node": 1 })), step("done", json!({ "result": "关注了" }))]);
    let (g2, _) = gw(&[screen(&[("关注", "", [800, 100, 1000, 200], true)]), screen(&[("关注", "", [800, 100, 1000, 200], true)]), screen(&[("关注", "", [800, 100, 1000, 200], true)])]);
    let e = run(&env.store, &agent, &g2, &id, &opts(), &|_| {}).await.unwrap();
    assert_eq!(e.status, "done");
    assert_eq!(g2.phone_ref().actions.lock().unwrap().iter().filter(|a| matches!(a, Action::Tap { .. })).count(), 1, "allowed again");
}

fn pb_dirs(tag: &str) -> crate::playbook::Dirs {
    let d = std::env::temp_dir().join(format!("loop-errand-pb-{tag}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(d.join("builtin")).unwrap();
    crate::playbook::Dirs { builtin: Some(d.join("builtin")), user: Some(d.join("user")) }
}

const XHS_PLAYBOOK: &str = "---\napp: com.xingin.xhs\ntitle: 小红书搜索\nabout: 搜一个主题读笔记\nkeywords: [周末]\ngates: [关注]\n---\n\n## 步骤\n1. 点右上角搜索框\n";

#[tokio::test]
async fn the_playbook_for_the_task_is_given_in_full_on_entering_the_app_and_what_the_task_found_is_kept_with_it() {
    let env = env();
    let dirs = pb_dirs("given");
    std::fs::write(dirs.builtin.as_ref().unwrap().join("xhs-search.md"), XHS_PLAYBOOK).unwrap();
    let o = Opts { learn: true, playbooks: dirs.clone(), ..opts() };
    let (g, _) = gw(&[home()]);

    let id = new_errand(&env, &[]);
    let agent = Script::new(&[step("tap", json!({ "node": 1 })), step("swipe", json!({ "dir": "up" })), step("done", json!({ "result": "好了" }))]);
    agent.lessons.lock().unwrap().push_back(json!([]));
    *agent.pb_notes.lock().unwrap() = Some(json!([{ "id": "xhs-search", "text": "搜索结果页要先切到笔记分类" }, { "id": "not-given", "text": "没给过它的做法，不记" }]));
    let e = run(&env.store, &agent, &g, &id, &o, &|_| {}).await.unwrap();
    assert_eq!(e.status, "done");
    let given: Vec<_> = e.history.iter().filter(|h| h["action"]["kind"] == "playbook").collect();
    assert_eq!(given.len(), 1, "once per app");
    let text = given[0]["result"].as_str().unwrap();
    assert!(text.contains("点右上角搜索框") && text.contains("不可逆的按钮：关注"), "{text}");
    let calls = agent.calls.lock().unwrap();
    assert!(calls.iter().find(|c| c.0 == "errand_step").unwrap().1["history"].to_string().contains("点右上角搜索框"), "the model saw it on its first step");
    // What it was given goes to the lessons call, so the model can say what was wrong in it; history without the long text.
    let lessons = calls.iter().find(|c| c.0 == "errand_lessons").expect("asked to learn");
    assert_eq!(lessons.1["playbooks"][0]["id"], "xhs-search");
    assert!(!lessons.1["history"].to_string().contains("点右上角搜索框"));
    drop(calls);
    let st = crate::playbook::state(&dirs, "xhs-search");
    assert_eq!((st.ok, st.fail), (1, 0));
    assert_eq!(st.reviews, vec!["搜索结果页要先切到笔记分类"], "only for a playbook it was given");

    // The next task is given what was found, and its end counts too.
    let id = new_errand(&env, &[]);
    let agent = Script::new(&[step("tap", json!({ "node": 1 })), step("done", json!({ "result": "好了" }))]);
    let e = run(&env.store, &agent, &g, &id, &o, &|_| {}).await.unwrap();
    let text = e.history.iter().find(|h| h["action"]["kind"] == "playbook").unwrap()["result"].as_str().unwrap();
    assert!(text.contains("搜索结果页要先切到笔记分类") && text.contains("用过 1 次，办成 1 次"), "{text}");
    assert_eq!(crate::playbook::state(&dirs, "xhs-search").ok, 2);

    // A task about something else in the same app is not handed it.
    let other = create(&env.store, &env.thread, "m2", "fake", "把设置里的字体调大", Some("com.xingin.xhs"), &[]).unwrap();
    let agent = Script::new(&[step("done", json!({ "result": "好了" }))]);
    let e = run(&env.store, &agent, &g, &other, &o, &|_| {}).await.unwrap();
    assert!(!e.history.iter().any(|h| h["action"]["kind"] == "playbook"));
}

const EXPLORED: &str = "---\napp: com.xingin.xhs\ntitle: 小红书探索\nabout: 摸出来的\nkeywords: [探索]\ngates: [提交订单, 乱写的]\n---\n\n## 步骤\n1. 点搜索\n";

#[tokio::test]
async fn an_exploring_task_does_not_press_a_submit_and_ends_with_a_playbook_of_what_it_saw() {
    let env = env();
    let dirs = pb_dirs("explore");
    let id = create_from_chat(&env.store, &env.thread, "fake", "摸清怎么在小红书下单", Some("com.xingin.xhs"), &["提交订单".into()], "", true).unwrap();
    let e = get(&env.store, &id).unwrap();
    assert_eq!((e.mode.as_str(), e.allow.len()), ("explore", 0), "what the 对话 allowed is not carried into a read-only task");
    let s = screen(&[("搜索", "", [800, 100, 1000, 200], true), ("提交订单", "", [800, 1700, 1000, 1800], true)]);
    let (g, _) = gw(&[s.clone(), s.clone(), s.clone(), s]);
    let agent = Script::new(&[step("tap", json!({ "node": 2 })), step("done", json!({ "result": "走到了确认订单页，提交订单在页面底部" }))]);
    agent.playbooks.lock().unwrap().push_back(EXPLORED.into());
    // The checker is on, and not asked: an exploration has nothing to check against.
    let o = Opts { verify: true, playbooks: dirs.clone(), ..opts() };
    let e = run(&env.store, &agent, &g, &id, &o, &|_| {}).await.unwrap();
    // Not asked about (a question would have waited for the user and let the phone go); not pressed.
    assert_eq!(e.status, "done");
    assert!(!g.phone_ref().actions.lock().unwrap().iter().any(|a| matches!(a, Action::Tap { .. })), "nothing was tapped");
    assert!(e.history.iter().any(|h| h["result"].as_str().unwrap_or("").contains("探索里不点「提交订单」")));
    let calls = agent.calls.lock().unwrap();
    assert!(!calls.iter().any(|c| c.0 == "errand_verify"));
    assert_eq!(calls.iter().find(|c| c.0 == "errand_step").unwrap().1["mode"], "explore", "the model is told it is exploring");
    let asked = calls.iter().find(|c| c.0 == "errand_playbook").expect("asked to write the playbook");
    assert_eq!(asked.1["map"]["gates"], json!([{ "page": "p1", "word": "提交订单" }]));
    assert_eq!(asked.1["map"]["pages"][0]["keys"], json!(["搜索", "提交订单"]));
    drop(calls);
    // Kept as the user's own, unverified, with only the gate the gateway knows.
    let kept = crate::playbook::all(&dirs);
    assert_eq!(kept.len(), 1);
    assert_eq!((kept[0].status.as_str(), kept[0].verified, kept[0].gates.as_slice()), ("explored", false, &["提交订单".to_string()][..]));
    assert!(e.result.as_deref().unwrap().contains("已存成做法「小红书探索」"), "the 对话 that started it reads the id from the result");
    assert!(stages(&env).contains(&"playbook".to_string()));
}

#[tokio::test]
async fn an_exploring_task_types_only_into_search_boxes_and_is_told_when_a_page_keeps_coming_back() {
    let env = env();
    let id = create_from_chat(&env.store, &env.thread, "fake", "摸清小红书的搜索", Some("com.xingin.xhs"), &[], "", true).unwrap();
    let results = screen(&[("综合", "", [0, 100, 200, 200], true), ("商家", "", [200, 100, 400, 200], true)]);
    let address = screen(&[("收货地址", "", [0, 100, 600, 200], true), ("搜索", "", [800, 100, 1000, 200], true)]);
    // Home, results, home, results, home: the third time home is reached is the one the model is told about.
    let (g, _) = gw(&[home(), results.clone(), home(), results, home(), address]);
    g.phone_ref().focus("com.xingin.xhs");
    let agent = Script::new(&[
        step("tap", json!({ "node": 1 })),
        step("back", json!({})),
        step("tap", json!({ "node": 1 })),
        step("back", json!({})),
        step("done", json!({ "result": "探完了" })),
    ]);
    let e = run(&env.store, &agent, &g, &id, &opts(), &|_| {}).await.unwrap();
    assert_eq!(e.status, "done", "{:?}", e.error);
    assert!(e.history.iter().any(|h| h["result"].as_str().unwrap_or("").contains("第 3 次回来")), "{:#?}", e.history);
    // No playbook was asked for: there is nowhere to write one (no folder), and no model answer scripted: the task still ends well.
    assert!(e.result.as_deref().unwrap().starts_with("探完了"));

    // Typing into a box that is not a search box.
    let id = create_from_chat(&env.store, &env.thread, "fake", "摸清小红书", Some("com.xingin.xhs"), &[], "", true).unwrap();
    let s = screen(&[("收货地址", "", [0, 100, 600, 200], true)]);
    let (g, _) = gw(&[s.clone(), s]);
    g.phone_ref().focus("com.xingin.xhs");
    let agent = Script::new(&[step("input", json!({ "node": 1, "text": "北京市" })), step("done", json!({ "result": "好" }))]);
    let e = run(&env.store, &agent, &g, &id, &opts(), &|_| {}).await.unwrap();
    assert!(e.history.iter().any(|h| h["result"].as_str().unwrap_or("").contains("只能在搜索框里输入")));
    assert!(!g.phone_ref().actions.lock().unwrap().iter().any(|a| matches!(a, Action::Text { .. })), "nothing was typed");
}

#[tokio::test]
async fn a_payment_is_asked_about_with_what_is_on_the_order_page() {
    let env = env();
    let id = new_errand(&env, &[]);
    let s = screen(&[("提交订单", "", [800, 1700, 1000, 1800], true), ("喜茶（万象城店）", "", [0, 300, 600, 400], false), ("送达 28 分钟", "", [0, 400, 600, 500], false), ("合计 ¥38.00", "", [0, 500, 600, 600], false), ("无关的一行", "", [0, 600, 600, 700], false)]);
    let (g, _) = gw(&[s.clone(), s.clone(), s]);
    let agent = Script::new(&[step("tap", json!({ "node": 1 })), step("done", json!({ "result": "没点" }))]);
    let look = async {
        until(&env.store, &id, "asking").await;
        let q = get(&env.store, &id).unwrap().question.unwrap();
        assert_eq!(q["word"], "提交订单");
        let text = q["text"].as_str().unwrap();
        assert!(text.contains("当前页面上：") && text.contains("合计 ¥38.00") && text.contains("喜茶（万象城店）") && text.contains("送达 28 分钟"), "{text}");
        assert!(!text.contains("无关的一行"));
        answer(&id, "不点");
    };
    let o = opts();
    let (r, _) = tokio::join!(run(&env.store, &agent, &g, &id, &o, &|_| {}), look);
    assert_eq!(r.unwrap().status, "done");
}

fn web_step(tool: &str, args: Value, result: &str) -> Value {
    step("mcp_call", json!({ "tool": tool, "args": args, "text": format!("用 {tool}"), "result": result }))
}

const TUTORIAL_PB: &str = "---\napp: com.xingin.xhs\ntitle: 小红书搜索\nkeywords: [周末]\nsources: [\"https://example.com/tut\", \"https://made-up.example/x\"]\n---\n\n## 步骤\n1. 点右上角搜索框\n";

#[tokio::test]
async fn a_task_that_read_a_tutorial_and_got_it_done_writes_down_what_worked_and_counts_it_as_done() {
    let env = env();
    let dirs = pb_dirs("web");
    let o = Opts { research: true, playbooks: dirs.clone(), ..opts() };
    let id = new_errand(&env, &[]);
    let (g, _) = gw(&[home()]);
    let agent = Script::new(&[
        web_step("web_search", json!({ "query": "小红书 搜周末" }), "1. 小红书搜索教程\nhttps://example.com/tut\n点右上角放大镜"),
        web_step("fetch_page", json!({ "url": "https://example.com/tut" }), "标题：教程\n正文：先点右上角放大镜"),
        step("tap", json!({ "node": 1 })),
        step("done", json!({ "result": "搜到了" })),
    ]);
    agent.playbooks.lock().unwrap().push_back(TUTORIAL_PB.into());
    let e = run(&env.store, &agent, &g, &id, &o, &|_| {}).await.unwrap();
    assert_eq!(e.status, "done");
    // Told on entering the app that nothing is known about it here, and where to look.
    assert!(e.history.iter().any(|h| h["action"]["kind"] == "howto_hint"));
    let calls = agent.calls.lock().unwrap();
    assert_eq!(calls.iter().find(|c| c.0 == "errand_step").unwrap().1["web"], true);
    let asked = calls.iter().find(|c| c.0 == "errand_playbook").expect("asked to write it down");
    assert_eq!(asked.1["origin"], "web");
    assert_eq!(asked.1["sources"], json!(["https://example.com/tut"]), "the pages it saw, once each");
    drop(calls);
    // Kept as learned, naming only the page the task really read (the one the model made up is dropped), and done for real once.
    let kept = crate::playbook::all(&dirs);
    assert_eq!(kept.len(), 1);
    assert_eq!((kept[0].status.as_str(), kept[0].verified), ("learned", false));
    assert_eq!(kept[0].sources, vec![String::from("https://example.com/tut")]);
    assert_eq!(crate::playbook::state(&dirs, &kept[0].id).ok, 1);
    assert!(e.result.as_deref().unwrap().contains("已存成做法「小红书搜索」"));
    assert!(stages(&env).contains(&String::from("playbook")));
    // Reading the web does not stop it being saved as a skill (it is information; there is nothing to replay).
    let err = draft_skill(&env.store, &agent, &id).await.unwrap_err();
    assert!(!format!("{err:#}").contains("外部工具"), "{err:#}");
    assert!(agent.calls.lock().unwrap().iter().any(|(m, _)| m == "errand_skill"));
}

#[tokio::test]
async fn the_web_is_only_offered_when_asked_for_and_nothing_is_said_about_it_where_a_playbook_exists() {
    let env = env();
    let (g, _) = gw(&[home()]);
    // Switched off: no hint, and the model is told the web is not there.
    let id = new_errand(&env, &[]);
    let agent = Script::new(&[step("done", json!({ "result": "好了" }))]);
    let e = run(&env.store, &agent, &g, &id, &opts(), &|_| {}).await.unwrap();
    assert!(!e.history.iter().any(|h| h["action"]["kind"] == "howto_hint"));
    assert_eq!(agent.calls.lock().unwrap()[0].1["web"], false);
    // Switched on, and a playbook for the task: it is handed over and nothing says "unknown".
    let dirs = pb_dirs("hint");
    std::fs::write(dirs.builtin.as_ref().unwrap().join("xhs-search.md"), XHS_PLAYBOOK).unwrap();
    let id = new_errand(&env, &[]);
    let agent = Script::new(&[step("done", json!({ "result": "好了" }))]);
    let e = run(&env.store, &agent, &g, &id, &Opts { research: true, playbooks: dirs, ..opts() }, &|_| {}).await.unwrap();
    assert!(e.history.iter().any(|h| h["action"]["kind"] == "playbook"));
    assert!(!e.history.iter().any(|h| h["action"]["kind"] == "howto_hint"));
}

#[test]
fn a_task_told_to_read_up_first_may_start_again_after_one_that_failed_without_it() {
    let env = env();
    let first = create_from_chat(&env.store, &env.thread, "fake", "搜猫咪", None, &[], "背景", false).unwrap();
    fail(&env.store, &first, "反复做同一个动作，没有进展").unwrap();
    assert!(failed_since_user_spoke(&env.store, &env.thread, "搜猫咪", false).unwrap());
    assert!(!failed_since_user_spoke(&env.store, &env.thread, "搜猫咪", true).unwrap(), "the first try did not read up");
    // Once it has failed that way too, it is the same thing again.
    let second = create_from_chat(&env.store, &env.thread, "fake", "搜猫咪", None, &[], &format!("{RESEARCH_MARK}先搜教程再做"), false).unwrap();
    fail(&env.store, &second, "步数用完了").unwrap();
    assert!(failed_since_user_spoke(&env.store, &env.thread, "搜猫咪", true).unwrap());
}

#[tokio::test]
async fn a_task_without_a_step_limit_goes_on_past_what_a_limit_would_have_stopped_and_the_model_is_not_told_of_one() {
    let env = env();
    let (g, _) = gw(&[home()]);
    g.phone_ref().focus("com.xingin.xhs");
    // 25 lookups (each is a step), then done: more than the 20 the tests' limit allows.
    let mut script: Vec<Value> = (0..25).map(|i| web_step("web_search", json!({ "query": format!("q{i}") }), "没有结果")).collect();
    script.push(step("done", json!({ "result": "好了" })));
    let id = new_errand(&env, &[]);
    let agent = Script::new(&script);
    let e = run(&env.store, &agent, &g, &id, &Opts { max_steps: None, ..opts() }, &|_| {}).await.unwrap();
    assert_eq!(e.status, "done", "{:?}", e.error);
    assert!(e.steps.len() > 25, "{}", e.steps.len());
    assert!(agent.calls.lock().unwrap().iter().filter(|c| c.0 == "errand_step").all(|c| c.1["stepsLeft"].is_null()), "no limit, nothing to count down");

    // The same task with a limit is stopped by it, and is told how many steps are left.
    let mut script: Vec<Value> = (0..25).map(|i| web_step("web_search", json!({ "query": format!("q{i}") }), "没有结果")).collect();
    script.push(step("done", json!({ "result": "好了" })));
    let id = new_errand(&env, &[]);
    let agent = Script::new(&script);
    let e = run(&env.store, &agent, &g, &id, &opts(), &|_| {}).await.unwrap();
    assert_eq!((e.status.as_str(), e.error.as_deref()), ("failed", Some("步数用完了，还没办完")));
    assert_eq!(agent.calls.lock().unwrap()[0].1["stepsLeft"], 19);
}

#[tokio::test]
async fn without_a_step_limit_a_model_that_keeps_asking_for_what_cannot_be_done_still_runs_out() {
    let env = env();
    let (g, _) = gw(&[home()]);
    g.phone_ref().focus("com.xingin.xhs");
    // `done` with nothing to tell is refused and costs no step: only the calls in a row that add none can end it.
    let script: Vec<Value> = (0..60).map(|_| step("done", json!({ "result": null }))).collect();
    let id = new_errand(&env, &[]);
    let agent = Script::new(&script);
    let e = run(&env.store, &agent, &g, &id, &Opts { max_steps: None, ..opts() }, &|_| {}).await.unwrap();
    assert_eq!(e.status, "failed");
    assert!(e.error.as_deref().is_some_and(|x| x.starts_with("来回试了很多次")), "{:?}", e.error);
    assert_eq!(agent.calls.lock().unwrap().iter().filter(|c| c.0 == "errand_step").count(), 30);
}

// ---- going round pages ----

/// A list and a profile page: the words on each change every look (a feed, a count), the layout does not.
fn list_page(n: u32) -> String {
    screen(&[("用户卡片", "", [0, 300, 1000, 400], true), (&format!("播放量 {n}"), "", [0, 500, 1000, 600], false)])
}

fn profile_page(n: u32) -> String {
    screen(&[("返回", "", [0, 0, 100, 100], true), (&format!("粉丝 {n}"), "", [0, 200, 1000, 300], false)])
}

/// What the fake phone shows: the list (the start, the stop and the launch each show one), then a profile and the list again after every action.
fn round_trips(n: u32) -> Vec<String> {
    let mut s = vec![list_page(0), list_page(0), list_page(1)];
    for i in 0..n {
        s.push(profile_page(i));
        s.push(list_page(i + 2));
    }
    s
}

#[tokio::test]
async fn going_round_two_pages_is_stopped_even_though_the_words_change_and_the_next_step_has_to_be_a_search() {
    let env = env();
    let id = new_errand(&env, &[]);
    let (g, _) = gw(&round_trips(6));
    let tap = || step("tap", json!({ "node": 1 }));
    let search = web_step("web_search", json!({ "query": "抖音 查账号 教程" }), "1. 教程\nhttps://example.com/a");
    // The third tap on the same card of the same kind of page is not done; the step after it is the search.
    let agent = Script::new(&[tap(), step("back", json!({})), tap(), step("back", json!({})), tap(), search, step("done", json!({ "result": "读到了" }))]);
    let o = Opts { research: true, ..opts() };
    let e = run(&env.store, &agent, &g, &id, &o, &|_| {}).await.unwrap();
    assert_eq!(e.status, "done", "{:?}", e.error);
    let acts = g.phone_ref().actions.lock().unwrap().len();
    assert_eq!(acts, 6, "stop, launch, two taps and two backs: the third tap never reached the phone");
    let calls = agent.calls.lock().unwrap();
    let must: Vec<bool> = calls.iter().filter(|c| c.0 == "errand_step").map(|c| c.1["mustSearch"].as_bool().unwrap()).collect();
    assert_eq!(must, vec![false, false, false, false, false, true, false], "told after the refused tap, until it has searched");
    let told = calls.iter().filter(|c| c.0 == "errand_step").nth(5).unwrap().1["history"].as_array().unwrap().iter().filter_map(|h| h["result"].as_str()).any(|r| r.starts_with("没有执行：同一种页面上") && r.contains("web_search"));
    assert!(told, "the model is told what was refused and to search");
}

#[tokio::test]
async fn a_task_that_keeps_going_round_is_ended_and_leaves_a_note_for_the_next_one() {
    let env = env();
    let id = new_errand(&env, &[]);
    let (g, _) = gw(&round_trips(14));
    let mut script: Vec<Value> = vec![];
    for _ in 0..3 {
        script.extend([step("tap", json!({ "node": 1 })), step("back", json!({})), step("tap", json!({ "node": 1 })), step("back", json!({})), step("tap", json!({ "node": 1 }))]);
    }
    let agent = Script::new(&script);
    let e = run(&env.store, &agent, &g, &id, &Opts { learn: true, ..opts() }, &|_| {}).await.unwrap();
    assert_eq!(e.status, "failed");
    // Counted like a circle: the notes and playbooks it was given answer for it.
    assert!(e.error.as_deref().is_some_and(|x| x.starts_with("反复做同一个动作")), "{:?}", e.error);
    let notes = crate::appnotes::for_app(&env.store, "com.xingin.xhs").unwrap();
    assert!(notes.iter().any(|n| n.text.contains("没有进展") && n.text.contains("别再走这条路")), "{notes:?}");
    assert_eq!(crate::appnotes::outcome(&e.status, e.error.as_deref(), &e.history), Some(false));
}

#[tokio::test]
async fn reading_one_card_after_another_is_not_going_round() {
    let env = env();
    let id = new_errand(&env, &[]);
    let list = || screen(&[("笔记一", "", [0, 300, 1000, 400], true), ("笔记二", "", [0, 500, 1000, 600], true), ("笔记三", "", [0, 700, 1000, 800], true)]);
    let detail = |n: u32| screen(&[("返回", "", [0, 0, 100, 100], true), (&format!("正文 {n}"), "", [0, 200, 1000, 300], false)]);
    let mut screens = vec![list(), list(), list()];
    for i in 0..6 {
        screens.push(detail(i));
        screens.push(list());
    }
    let (g, _) = gw(&screens);
    // Each card twice: the same page layout, but not the same thing pressed three times.
    let mut script: Vec<Value> = vec![];
    for n in [1, 2, 3, 1, 2, 3] {
        script.extend([step("tap", json!({ "node": n })), step("back", json!({}))]);
    }
    script.push(step("done", json!({ "result": "读完了" })));
    let agent = Script::new(&script);
    let e = run(&env.store, &agent, &g, &id, &Opts { max_steps: Some(30), ..opts() }, &|_| {}).await.unwrap();
    assert_eq!(e.status, "done", "{:?}", e.error);
    assert_eq!(g.phone_ref().actions.lock().unwrap().len(), 2 + 12);
}

// ---- the end of a page, and how far the reading has got ----

#[test]
fn only_an_action_done_to_the_screen_that_went_through_can_have_changed_nothing() {
    let mut stall = Stall::default();
    let mut h: Vec<Value> = vec![];
    stall.see("[1] 昵称", &mut h);
    // The user's answer, a refused action and a web search leave the screen as it was: not counted, nothing said under them.
    for (action, result) in [("ask", "用户回答：42733193721（166粉）"), ("tap", "没有执行：同一个动作已经做了两次"), ("mcp_call", "1. 教程")] {
        h.push(json!({ "action": { "kind": action }, "result": result }));
        assert!(!stall.see("[1] 昵称", &mut h));
        assert_eq!(h.last().unwrap()["result"], result);
    }
    assert!(!stall.stuck(), "three looks at the same screen after things that did not touch it are no sign of going round");
    // An action that did go through and changed nothing is counted and said.
    h.push(json!({ "action": { "kind": "swipe" }, "result": "ok" }));
    stall.see("[1] 昵称", &mut h);
    assert!(h.last().unwrap()["result"].as_str().unwrap().contains("屏幕没有变化"));
}

/// A profile that has 3 words and a count: what a swipe shows of it never changes but the count.
fn short_profile(n: u32) -> String {
    screen(&[("昵称甲", "", [0, 100, 500, 200], true), ("简介乙丙", "", [0, 300, 500, 400], false), ("笔记丁", "", [0, 500, 500, 600], true), (&format!("粉丝 {n}"), "", [0, 700, 500, 800], false)])
}

/// A list that shows a new row with every swipe (rows told apart by letters: digits are not words).
fn longer_list(n: usize) -> String {
    let rows: Vec<String> = (0..=n).map(|i| format!("笔记{}{}", (b'a' + (i / 26) as u8) as char, (b'a' + (i % 26) as u8) as char)).collect();
    let nodes: Vec<(&str, &str, [i32; 4], bool)> = rows.iter().enumerate().map(|(i, r)| (r.as_str(), "", [0, 20 + 60 * i as i32, 900, 70 + 60 * i as i32], true)).collect();
    screen(&nodes)
}

#[tokio::test]
async fn swiping_a_page_that_has_shown_everything_is_refused_even_though_its_count_changes_every_time() {
    let env = env();
    let id = new_errand(&env, &[]);
    // The count moves (the page bounces), the words do not.
    let (g, _) = gw(&[short_profile(0), short_profile(0), short_profile(1), short_profile(2), short_profile(3), short_profile(4), short_profile(5)]);
    let swipe = || step("swipe", json!({ "dir": "up" }));
    let agent = Script::new(&[swipe(), swipe(), swipe(), step("done", json!({ "result": "主页只有这些" }))]);
    let e = run(&env.store, &agent, &g, &id, &opts(), &|_| {}).await.unwrap();
    assert_eq!(e.status, "done", "{:?}", e.error);
    let acts = g.phone_ref().actions.lock().unwrap().len();
    assert_eq!(acts, 4, "stop, launch and two swipes: the third swipe never reached the phone");
    let told = e.history.iter().filter_map(|h| h["result"].as_str()).any(|r| r.starts_with("没有执行：这一页连着滑了 2 次都没有出现新内容"));
    assert!(told, "{:?}", e.history);
}

#[tokio::test]
async fn a_list_that_keeps_showing_new_rows_can_be_swiped_as_long_as_it_goes_on() {
    let env = env();
    let id = new_errand(&env, &[]);
    let (g, _) = gw(&[longer_list(0), longer_list(0), longer_list(1), longer_list(2), longer_list(3), longer_list(4), longer_list(5)]);
    let swipe = || step("swipe", json!({ "dir": "up" }));
    let agent = Script::new(&[swipe(), swipe(), swipe(), swipe(), step("done", json!({ "result": "读完了" }))]);
    let e = run(&env.store, &agent, &g, &id, &opts(), &|_| {}).await.unwrap();
    assert_eq!(e.status, "done", "{:?}", e.error);
    assert_eq!(g.phone_ref().actions.lock().unwrap().len(), 2 + 4, "every swipe showed something new and was done");
}

#[tokio::test]
async fn a_model_that_keeps_swiping_at_the_end_is_stopped_and_leaves_a_note_for_the_next_task() {
    let env = env();
    let id = new_errand(&env, &[]);
    let screens: Vec<String> = (0..12).map(short_profile).collect();
    let (g, _) = gw(&screens);
    let script: Vec<Value> = (0..8).map(|_| step("swipe", json!({ "dir": "up" }))).collect();
    let agent = Script::new(&script);
    let e = run(&env.store, &agent, &g, &id, &Opts { learn: true, ..opts() }, &|_| {}).await.unwrap();
    assert_eq!(e.status, "failed");
    // Counted like going round in circles: the notes and playbooks it was given answer for it.
    assert!(e.error.as_deref().is_some_and(|x| x.starts_with("反复做同一个动作")), "{:?}", e.error);
    let notes = crate::appnotes::for_app(&env.store, "com.xingin.xhs").unwrap();
    assert!(notes.iter().any(|n| n.text.contains("已经没有新内容")), "{notes:?}");
}

#[tokio::test]
async fn after_enough_steps_a_checker_says_what_is_read_and_the_model_sees_it_in_its_history() {
    let first = env();
    let id = new_errand(&first, &[]);
    let screens: Vec<String> = [longer_list(0), longer_list(0)].into_iter().chain((1..16).map(longer_list)).collect();
    let (g, _) = gw(&screens);
    let mut script: Vec<Value> = (0..12).map(|_| step("swipe", json!({ "dir": "up" }))).collect();
    script.push(step("done", json!({ "result": "读完了" })));
    let agent = Script::new(&script);
    agent.progress.lock().unwrap().push_back(json!({ "read": "标题甲乙丙", "missing": "", "unreadable": "视频的内容", "advice": "该 done 了" }));
    let o = Opts { verify: true, ..opts() };
    let e = run(&first.store, &agent, &g, &id, &o, &|_| {}).await.unwrap();
    assert_eq!(e.status, "done", "{:?}", e.error);
    let calls = agent.calls.lock().unwrap();
    assert_eq!(calls.iter().filter(|c| c.0 == "errand_progress").count(), 1, "once at 10 steps, not at every step");
    let seen = calls.iter().filter(|c| c.0 == "errand_step").any(|c| {
        c.1["history"].as_array().unwrap().iter().any(|h| h["action"]["kind"] == "progress" && h["result"].as_str().is_some_and(|r| r.contains("已经读到：标题甲乙丙") && r.contains("读不到的：视频的内容") && r.contains("建议：该 done 了")))
    });
    assert!(seen, "the model was shown what the checker found");
    // A task that is not checked (the checker off) is not charged for it.
    let other = env();
    let id2 = new_errand(&other, &[]);
    let (g2, _) = gw(&screens);
    let agent2 = Script::new(&script);
    run(&other.store, &agent2, &g2, &id2, &opts(), &|_| {}).await.unwrap();
    assert!(agent2.calls.lock().unwrap().iter().all(|c| c.0 != "errand_progress"));
}
