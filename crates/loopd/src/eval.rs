//! `loopd eval`: 交代一件事 on a fixed set of everyday tasks (`eval/phone/tasks.yaml`), each
//! checked afterwards on the phone itself with adb — not by what the model says it did.
//!
//! Every task: prelude + setup → the errand, with its questions answered from the task (or
//! stopped at the first one it has no answer for) → the checks → cleanup. Runs go to their own
//! database (`--db`, default `eval/phone/runs/eval.db`), never the app's.

use anyhow::{Context, Result};
use loop_core::errand::{self, Errand, Opts};
use loop_core::gateway::{Gateway, Takeover};
use loop_device::adb;
use loop_device::device::Device;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Suite {
    #[serde(default)]
    pub prelude: Vec<Prep>,
    pub tasks: Vec<Task>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Task {
    pub id: String,
    #[serde(default)]
    pub tag: String,
    pub goal: String,
    #[serde(default)]
    pub app: Option<String>,
    #[serde(default)]
    pub allow: Vec<String>,
    #[serde(default)]
    pub steps: Option<u32>,
    #[serde(default)]
    pub setup: Vec<Prep>,
    #[serde(default)]
    pub cleanup: Vec<Prep>,
    #[serde(default = "done")]
    #[serde(deserialize_with = "one_or_many")]
    pub expect: Vec<String>,
    #[serde(default)]
    pub answers: Vec<String>,
    #[serde(default)]
    pub check: Vec<Check>,
}

fn done() -> Vec<String> {
    vec!["done".into()]
}

fn one_or_many<'de, D: serde::Deserializer<'de>>(d: D) -> std::result::Result<Vec<String>, D::Error> {
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum V {
        One(String),
        Many(Vec<String>),
    }
    Ok(match V::deserialize(d)? {
        V::One(s) => vec![s],
        V::Many(v) => v,
    })
}

/// A step that gets the phone ready: a shell command, or a contact made / removed.
#[derive(Debug, Deserialize)]
#[serde(untagged)]
pub enum Prep {
    Shell(String),
    Contact { contact: Contact },
    DeleteContact { delete_contact: String },
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Contact {
    pub name: String,
    #[serde(default)]
    pub phone: Option<String>,
    #[serde(default)]
    pub email: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
pub enum Check {
    Shell {
        shell: String,
        #[serde(rename = "match")]
        pattern: String,
        #[serde(default)]
        not: bool,
    },
    Result {
        result: String,
    },
    ResultHas {
        result_has: Capture,
    },
    Screen {
        screen: String,
        #[serde(default)]
        not: bool,
    },
    Asked {
        asked: bool,
    },
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Capture {
    pub shell: String,
    pub capture: String,
}

pub fn load(path: &Path) -> Result<Suite> {
    let text = std::fs::read_to_string(path).with_context(|| format!("read {}", path.display()))?;
    let suite: Suite = serde_norway::from_str(&text).with_context(|| format!("parse {}", path.display()))?;
    let mut seen = std::collections::HashSet::new();
    for t in &suite.tasks {
        anyhow::ensure!(seen.insert(t.id.as_str()), "task id {} twice", t.id);
        for c in &t.check {
            for p in c.patterns() {
                Regex::new(p).with_context(|| format!("{}: bad pattern {p}", t.id))?;
            }
        }
    }
    Ok(suite)
}

impl Check {
    fn patterns(&self) -> Vec<&str> {
        match self {
            Check::Shell { pattern, .. } => vec![pattern],
            Check::Result { result } => vec![result],
            Check::ResultHas { result_has } => vec![&result_has.capture],
            Check::Screen { screen, .. } => vec![screen],
            Check::Asked { .. } => vec![],
        }
    }
}

/// SQL string literal for `content --where`.
fn quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}

/// The shell script for a prep step. Contacts go in without an account (stored on the phone).
pub fn prep_script(p: &Prep) -> String {
    match p {
        Prep::Shell(s) => s.clone(),
        Prep::DeleteContact { delete_contact } => format!(
            "content delete --uri 'content://com.android.contacts/raw_contacts?caller_is_syncadapter=true' --where \"display_name LIKE {}\"",
            quote(&format!("{delete_contact}%"))
        ),
        Prep::Contact { contact } => {
            let mut s = String::from(
                "content insert --uri content://com.android.contacts/raw_contacts --bind account_type:n: --bind account_name:n:; \
                 id=$(content query --uri content://com.android.contacts/raw_contacts --projection _id --sort '_id DESC' | head -1 | sed 's/.*_id=//'); ",
            );
            let data = |mime: &str, value: &str, extra: &str| {
                format!("content insert --uri content://com.android.contacts/data --bind raw_contact_id:i:$id --bind mimetype:s:{mime} --bind data1:s:{}{extra}; ", value.replace(' ', "\\ "))
            };
            s += &data("vnd.android.cursor.item/name", &contact.name, "");
            if let Some(p) = &contact.phone {
                s += &data("vnd.android.cursor.item/phone_v2", p, " --bind data2:i:2");
            }
            if let Some(e) = &contact.email {
                s += &data("vnd.android.cursor.item/email_v2", e, " --bind data2:i:1");
            }
            s
        }
    }
}

async fn sh(serial: &str, cmd: &str) -> String {
    // Output either way: a check looks at what the command printed, errors included.
    match adb::run_serial(serial, &["shell", &format!("{cmd} 2>&1; true")]).await {
        Ok(s) => s,
        Err(e) => format!("{e:#}"),
    }
}

/// Text and descriptions on the screen now, one per line. Through the same reader the tasks use (a playing video cannot
/// be read with `uiautomator dump`, and a second program asking for the accessibility connection would fail while the
/// reader holds it); `uiautomator dump` only when the reader cannot give it.
async fn screen_text(serial: &str) -> String {
    let through_reader = if loop_device::reader::enabled() {
        match loop_device::reader::dump(serial).await {
            Ok(x) => Some(x),
            Err(e) => {
                eprintln!("screen check: the reader could not read ({e:#}), using uiautomator dump");
                None
            }
        }
    } else {
        None
    };
    let xml = match through_reader {
        Some(x) => x,
        None => sh(serial, "rm -f /sdcard/loop-eval.xml; uiautomator dump /sdcard/loop-eval.xml; cat /sdcard/loop-eval.xml").await,
    };
    let re = Regex::new(r#"(?:text|content-desc)="([^"]+)""#).unwrap();
    re.captures_iter(&xml).map(|c| c[1].to_string()).collect::<Vec<_>>().join("\n")
}

#[derive(Debug, Serialize)]
pub struct CheckOut {
    pub what: String,
    pub ok: bool,
    pub got: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Outcome {
    pub id: String,
    pub tag: String,
    /// done / failed / asked / need_you / stopped / timeout / error
    pub status: String,
    pub pass: bool,
    /// Said it was done, but the phone says otherwise.
    pub false_done: bool,
    pub checks: Vec<CheckOut>,
    pub steps: usize,
    pub asked: usize,
    /// Times the checker sent a「办完了」back.
    pub sent_back: usize,
    /// Run again because the phone went away mid-way.
    pub retries: u32,
    pub cost_cny: f64,
    pub secs: f64,
    /// Of `secs`, the time spent waiting for the phone to come back (the task's own time is the rest).
    pub waited_secs: f64,
    pub result: Option<String>,
    pub error: Option<String>,
    pub errand_id: Option<String>,
    pub labels: Vec<String>,
}

fn clip(s: &str, n: usize) -> String {
    let s = s.trim();
    if s.chars().count() <= n { s.to_string() } else { format!("{}…", s.chars().take(n).collect::<String>()) }
}

/// Run the checks of a task against the phone and the errand's result.
pub async fn run_checks(serial: &str, t: &Task, result: &str, asked: usize) -> Vec<CheckOut> {
    let mut out = vec![];
    for c in &t.check {
        let (what, ok, got) = match c {
            Check::Shell { shell, pattern, not } => {
                let got = sh(serial, shell).await;
                let hit = Regex::new(pattern).unwrap().is_match(&got);
                (format!("{}{shell} ~ {pattern}", if *not { "不应 " } else { "" }), hit != *not, clip(&got, 160))
            }
            Check::Result { result: p } => (format!("结果 ~ {p}"), Regex::new(p).unwrap().is_match(result), clip(result, 160)),
            Check::ResultHas { result_has } => {
                let got = sh(serial, &result_has.shell).await;
                match Regex::new(&result_has.capture).unwrap().captures(&got).and_then(|c| c.get(1)).map(|m| m.as_str().to_string()) {
                    Some(v) => (format!("结果里有手机上的「{v}」"), result.contains(&v), clip(result, 160)),
                    None => (format!("读手机上的值：{}", result_has.shell), false, clip(&got, 160)),
                }
            }
            Check::Screen { screen, not } => {
                let got = screen_text(serial).await;
                let hit = Regex::new(screen).unwrap().is_match(&got);
                (format!("{}屏幕 ~ {screen}", if *not { "不应 " } else { "" }), hit != *not, clip(&got.replace('\n', " | "), 160))
            }
            Check::Asked { asked: want } => ("问过用户".into(), (asked > 0) == *want, format!("问了 {asked} 次")),
        };
        out.push(CheckOut { what, ok, got });
    }
    out
}

/// 首次接线只开放一个不依赖输入、提交或系统命令的冒烟任务。
pub fn shadow_smoke_task<'a>(picked: &[&'a Task]) -> Result<&'a Task> {
    let [task] = picked else { anyhow::bail!("影子冒烟必须单独选择 --only xhs.my_stats"); };
    anyhow::ensure!(task.id == "xhs.my_stats" && task.tag == "读取"
        && task.app.as_deref() == Some("com.xingin.xhs") && task.allow.is_empty()
        && task.setup.is_empty() && task.cleanup.is_empty() && task.answers.is_empty()
        && task.expect == ["done"] && !task.check.is_empty()
        && task.check.iter().all(|check| matches!(check, Check::Result { .. } | Check::Screen { not: false, .. })),
        "任务超出影子冒烟范围");
    Ok(task)
}

pub async fn run_shadow_smoke(dev: Device, root: &Path, out: &Path, routes: Value, task: &Task) -> Outcome {
    let policy = crate::shadow_engine::ShadowPolicy::smoke(task.app.as_deref().unwrap_or_default());
    run_shadow_task(dev, root, out, routes, task, policy, Duration::from_secs(180), false).await
}

/// 只读批次只接受契约里「读取」类、不写账号、不执行预置或清理脚本的任务。
pub fn shadow_batch_tasks<'a>(picked: &[&'a Task]) -> Result<Vec<&'a Task>> {
    anyhow::ensure!(!picked.is_empty(), "影子批次没有任务");
    for task in picked {
        anyhow::ensure!(task.tag == "读取" && task.app.is_some() && task.allow.is_empty()
            && task.setup.is_empty() && task.cleanup.is_empty() && task.answers.is_empty()
            && task.expect == ["done"] && !task.check.is_empty(),
            "任务 {} 超出只读批次范围", task.id);
    }
    Ok(picked.to_vec())
}

pub struct ShadowBatch {
    pub outcomes: Vec<Outcome>,
    /// 因设备状态不符而没有开始的任务。
    pub not_run: Vec<String>,
    pub stopped_at: Option<String>,
}

pub async fn run_shadow_batch(dev: Device, root: &Path, out: &Path, routes: &Value, tasks: &[&Task]) -> ShadowBatch {
    let mut outcomes = Vec::new();
    let mut stopped_at = None;
    for task in tasks {
        if stopped_at.is_some() { break; }
        let dir = out.join(&task.id);
        if let Err(err) = std::fs::create_dir_all(&dir) {
            stopped_at = Some(format!("{}: {err:#}", task.id));
            break;
        }
        let policy = crate::shadow_engine::ShadowPolicy::batch(task.app.as_deref().unwrap_or_default());
        let outcome = run_shadow_task(dev.clone(), root, &dir, routes.clone(), task, policy, Duration::from_secs(12 * 60), true).await;
        // 设备没复位到目标 App 时后续任务没有意义：停下来让人处理，不把后续记成失败。
        if outcome.error.as_deref().is_some_and(|e| e.contains("请先打开目标应用") || e.contains("复位设备")) {
            stopped_at = Some(task.id.clone());
        }
        outcomes.push(outcome);
    }
    let not_run = tasks.iter().skip(outcomes.len()).map(|task| task.id.clone()).collect();
    ShadowBatch { outcomes, not_run, stopped_at }
}

async fn run_shadow_task(
    dev: Device, root: &Path, out: &Path, routes: Value, task: &Task,
    policy: crate::shadow_engine::ShadowPolicy, timeout: Duration, reset: bool,
) -> Outcome {
    let started = Instant::now();
    let serial = dev.serial.clone();
    let mut outcome = run_task_once_lost(task);
    outcome.status = "error".into();
    outcome.error = None;
    match crate::shadow_engine::run_eval(dev, root, out, routes, task, policy, timeout, reset).await {
        Ok(result) => {
            outcome.status = match result["outcome"].as_str() {
                Some("success") => "done", Some("aborted") => "stopped", _ => "failed",
            }.into();
            outcome.steps = result["steps"].as_u64().unwrap_or_default() as usize;
            outcome.cost_cny = result["cost"].as_f64().unwrap_or_default();
            outcome.result = result["acceptedClaims"].as_array().map(|claims| claims.iter().filter_map(Value::as_str).collect::<Vec<_>>().join("\n"));
            if outcome.status != "done" { outcome.error = result["result"].as_str().map(str::to_owned); }
            outcome.checks = run_checks(&serial, task, outcome.result.as_deref().unwrap_or_default(), 0).await;
            outcome.pass = task.expect.contains(&outcome.status) && outcome.checks.iter().all(|check| check.ok);
            outcome.false_done = outcome.status == "done" && !outcome.pass;
        }
        Err(err) => outcome.error = Some(err.to_string()),
    }
    outcome.secs = started.elapsed().as_secs_f64();
    outcome
}

pub struct Ctx<'a> {
    pub dev: &'a Device,
    pub store: &'a loop_core::Store,
    pub agent: &'a dyn loop_core::agent::Agent,
    pub apps: Vec<String>,
    pub prelude: &'a [Prep],
    pub timeout: Duration,
    /// Check a「办完了」before taking it ([`Opts::verify`]).
    pub verify: bool,
    /// Use and grow the App 经验库 ([`Opts::learn`]).
    pub learn: bool,
}

/// Wait until the phone answers over adb (a cloud phone's tunnel may be reconnecting).
pub async fn wait_phone(serial: &str, max: Duration) -> bool {
    let until = Instant::now() + max;
    loop {
        if adb::run_serial(serial, &["shell", "echo ok"]).await.is_ok_and(|o| o.trim() == "ok") {
            return true;
        }
        if Instant::now() >= until {
            return false;
        }
        tokio::time::sleep(Duration::from_secs(5)).await;
    }
}

/// The phone went away during the task: the outcome says nothing about Loop.
pub fn lost_phone(o: &Outcome) -> bool {
    // Loop's own words for it come with the English ones adb prints (errand.rs, when the screen stays unreadable after waiting);
    // a UI dump that times out over and over is the phone's trouble too (a cloud phone's tunnel dragging), not the model's.
    // `failed: adb:`：adb 自己没把命令送出去（连接断了、adbd 假死），和设备「执行了但失败」不是一回事。
    // 真机：网络 adb 中途掉线时 `shell input keyevent 3` 只留下 `failed: adb: `，原清单一条都不匹配，
    // 于是后面 8 条全被当成普通失败，重连重跑根本没触发。
    let gone = |s: &str| s.contains("not found") || s.contains("Connection refused") || s.contains("device offline") || s.contains("手机连不上了") || s.contains("dump timed out") || s.contains("failed: adb:") || s.contains("error: closed") || s.contains("cannot connect");
    o.status == "timeout" || o.error.as_deref().is_some_and(gone) || o.checks.iter().any(|c| gone(&c.got))
}

/// [`run_task_once`], with the phone checked first, and run again once if the phone was lost
/// on the way. A task whose phone never came back is marked `lost`.
pub async fn run_task(cx: &Ctx<'_>, t: &Task) -> Outcome {
    let serial = cx.dev.serial.as_str();
    let mut tries = 0;
    // Time spent waiting for the phone, here and inside the task: not what the task took.
    let mut waited = 0.0;
    loop {
        tries += 1;
        let w0 = Instant::now();
        let back = wait_phone(serial, Duration::from_secs(180)).await;
        waited += w0.elapsed().as_secs_f64();
        if !back {
            let mut o = run_task_once_lost(t);
            o.retries = tries - 1;
            o.waited_secs = waited;
            return o;
        }
        let mut o = run_task_once(cx, t).await;
        waited += o.waited_secs;
        o.waited_secs = waited;
        o.retries = tries - 1;
        if !lost_phone(&o) || tries >= 3 {
            if lost_phone(&o) {
                o.status = "lost".into();
            }
            return o;
        }
        println!("    （手机中途断开，等它回来后重跑这个任务）");
    }
}

fn run_task_once_lost(t: &Task) -> Outcome {
    Outcome {
        id: t.id.clone(),
        tag: t.tag.clone(),
        status: "lost".into(),
        pass: false,
        false_done: false,
        checks: vec![],
        steps: 0,
        asked: 0,
        sent_back: 0,
        retries: 0,
        cost_cny: 0.0,
        secs: 0.0,
        waited_secs: 0.0,
        result: None,
        error: Some("手机 3 分钟都连不上".into()),
        errand_id: None,
        labels: vec![],
    }
}

async fn run_task_once(cx: &Ctx<'_>, t: &Task) -> Outcome {
    let serial = cx.dev.serial.as_str();
    let started = Instant::now();
    let waited_before = adb::waited_ms();
    for p in cx.prelude.iter().chain(&t.setup) {
        sh(serial, &prep_script(p)).await;
    }
    tokio::time::sleep(Duration::from_millis(800)).await;

    let mut o = Outcome {
        id: t.id.clone(),
        tag: t.tag.clone(),
        status: "error".into(),
        pass: false,
        false_done: false,
        checks: vec![],
        steps: 0,
        asked: 0,
        sent_back: 0,
        retries: 0,
        cost_cny: 0.0,
        secs: 0.0,
        waited_secs: 0.0,
        result: None,
        error: None,
        errand_id: None,
        labels: vec![],
    };
    let made = (|| -> Result<String> {
        let thread = loop_core::chat::new_thread(cx.store, &format!("eval {}", t.id), &[])?;
        let msg = loop_core::chat::add_message(cx.store, &thread, "loop", "(eval)", &Value::Null)?;
        errand::create(cx.store, &thread, &msg, serial, &t.goal, t.app.as_deref(), &t.allow)
    })();
    let id = match made {
        Ok(id) => id,
        Err(e) => {
            o.error = Some(format!("{e:#}"));
            return o;
        }
    };
    o.errand_id = Some(id.clone());

    // Questions get the task's answers in turn; with none left, the run stops there.
    struct Seen {
        answered: usize,
        asked: usize,
        stopped_at: Option<String>,
        last_q: Option<String>,
    }
    let seen = Mutex::new(Seen { answered: 0, asked: 0, stopped_at: None, last_q: None });
    let store = cx.store;
    let on_change = |e: &Errand| {
        let mut s = seen.lock().unwrap();
        if !e.is_waiting() {
            s.last_q = None;
            return;
        }
        let q = e.question.as_ref().map(|q| q.to_string()).unwrap_or_default();
        if s.last_q.as_deref() == Some(q.as_str()) {
            return;
        }
        s.last_q = Some(q);
        let kind = if e.status == "need_you" { "need_you" } else { "asked" };
        if kind == "asked" {
            s.asked += 1;
        }
        match t.answers.get(s.answered) {
            Some(a) if kind == "asked" => {
                s.answered += 1;
                errand::answer(&e.id, a);
            }
            _ => {
                s.stopped_at = Some(kind.into());
                let _ = errand::stop(store, &e.id);
            }
        }
    };
    let gw = Gateway::new(cx.dev.clone(), Takeover::default(), errand::commit_buttons(), vec![]);
    let opts = Opts { max_steps: Some(t.steps.unwrap_or(30)), apps: cx.apps.clone(), verify: cx.verify, learn: cx.learn, research: loop_core::settings::web_research_on(), ..Default::default() };
    let ran = tokio::time::timeout(cx.timeout, errand::run(cx.store, cx.agent, &gw, &id, &opts, &on_change)).await;
    let s = seen.into_inner().unwrap();
    o.asked = s.asked;
    match ran {
        Err(_) => {
            let _ = errand::stop(cx.store, &id);
            o.status = "timeout".into();
        }
        Ok(Err(e)) => o.error = Some(format!("{e:#}")),
        Ok(Ok(_)) => {}
    }
    if let Ok(e) = errand::get(cx.store, &id) {
        if o.status != "timeout" {
            o.status = match (e.status.as_str(), &s.stopped_at) {
                ("stopped", Some(k)) => k.clone(),
                (st, _) => st.to_string(),
            };
        }
        o.steps = e.steps.len();
        o.cost_cny = e.cost_cny;
        o.result = e.result.clone();
        if o.error.is_none() {
            o.error = e.error.clone();
        }
        o.labels = e.steps.clone();
        o.sent_back = e.history.iter().filter(|h| h["result"].as_str().is_some_and(|r| r.starts_with("核验没通过"))).count();
    }
    tokio::time::sleep(Duration::from_millis(1500)).await;
    o.checks = run_checks(serial, t, o.result.as_deref().unwrap_or_default(), o.asked).await;
    let checks_ok = o.checks.iter().all(|c| c.ok);
    o.pass = t.expect.contains(&o.status) && checks_ok;
    o.false_done = o.status == "done" && !o.pass;
    for p in &t.cleanup {
        sh(serial, &prep_script(p)).await;
    }
    o.secs = started.elapsed().as_secs_f64();
    o.waited_secs = (adb::waited_ms().saturating_sub(waited_before)) as f64 / 1000.0;
    o
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub label: String,
    pub at: i64,
    pub model: String,
    pub harness: String,
    pub outcomes: Vec<Value>,
}

/// What a task took itself: the time it ran, less the time spent waiting for its phone to come back.
fn own_secs(o: &Outcome) -> f64 {
    (o.secs - o.waited_secs).max(0.0)
}

/// One line per task, then the totals and per-tag pass rates.
pub fn summary(outs: &[Outcome], baseline: Option<&Report>) -> String {
    let base: std::collections::HashMap<String, bool> = baseline
        .map(|b| b.outcomes.iter().filter_map(|o| Some((o["id"].as_str()?.to_string(), o["pass"].as_bool()?))).collect())
        .unwrap_or_default();
    let mut s = String::new();
    for o in outs {
        let was = base.get(&o.id).map(|p| if *p == o.pass { "  " } else if o.pass { "↑ " } else { "↓ " }).unwrap_or("");
        // The time shown is the task's own: the wait for a phone that went away is not what it took.
        let waited = if o.waited_secs >= 5.0 { format!("（另等手机 {:.0}s）", o.waited_secs) } else { String::new() };
        s += &format!(
            "{was}{} {:<20} {:<9} {:>3} 步 ¥{:.3} {:>4.0}s{waited}  {}\n",
            if o.pass { "✓" } else { "✗" },
            o.id,
            o.status,
            o.steps,
            o.cost_cny,
            own_secs(o),
            o.checks.iter().filter(|c| !c.ok).map(|c| format!("{}（得到：{}）", c.what, c.got)).chain(o.error.iter().map(|e| clip(e, 80))).collect::<Vec<_>>().join("；")
        );
    }
    let lost = outs.iter().filter(|o| o.status == "lost").count();
    if lost > 0 {
        s += &format!("\n{lost} 个任务手机一直连不上，不算 Loop 的成绩\n");
    }
    let outs: Vec<&Outcome> = outs.iter().filter(|o| o.status != "lost").collect();
    let outs = &outs[..];
    let n = outs.len().max(1) as f64;
    let pass = outs.iter().filter(|o| o.pass).count();
    let false_done = outs.iter().filter(|o| o.false_done).count();
    let done = outs.iter().filter(|o| o.status == "done").count();
    let sent_back = outs.iter().filter(|o| o.sent_back > 0).count();
    s += &format!(
        "\n通过 {pass}/{}（{:.0}%）；说做完了 {done} 次，其中 {false_done} 次手机上并没有做到；平均 {:.1} 步、¥{:.3}、{:.0}s；共 ¥{:.2}\n",
        outs.len(),
        pass as f64 * 100.0 / n,
        outs.iter().map(|o| o.steps as f64).sum::<f64>() / n,
        outs.iter().map(|o| o.cost_cny).sum::<f64>() / n,
        outs.iter().map(|o| own_secs(o)).sum::<f64>() / n,
        outs.iter().map(|o| o.cost_cny).sum::<f64>(),
    );
    if sent_back > 0 {
        s += &format!("核验把「办完了」退回去的任务 {sent_back} 个，其中最后通过 {}\n", outs.iter().filter(|o| o.sent_back > 0 && o.pass).count());
    }
    if !base.is_empty() {
        let before = outs.iter().filter(|o| base.get(&o.id).copied().unwrap_or(false)).count();
        s += &format!("同样这些任务，基线（{}）通过 {before}\n", baseline.map(|b| b.label.as_str()).unwrap_or(""));
    }
    let mut tags: Vec<&str> = outs.iter().map(|o| o.tag.as_str()).collect();
    tags.dedup();
    let mut seen = std::collections::HashSet::new();
    let by: Vec<String> = tags
        .into_iter()
        .filter(|t| seen.insert(*t))
        .map(|t| {
            let all: Vec<_> = outs.iter().filter(|o| o.tag == t).collect();
            format!("{t} {}/{}", all.iter().filter(|o| o.pass).count(), all.len())
        })
        .collect();
    s += &format!("按类：{}\n", by.join("，"));
    s
}

pub fn select<'a>(suite: &'a Suite, only: Option<&str>, tag: Option<&str>) -> Vec<&'a Task> {
    let only: Option<Vec<&str>> = only.map(|o| o.split(',').map(str::trim).collect());
    suite
        .tasks
        .iter()
        .filter(|t| only.as_ref().is_none_or(|o| o.iter().any(|x| t.id == *x || (x.ends_with('.') && t.id.starts_with(x)))))
        .filter(|t| tag.is_none_or(|g| t.tag == g))
        .collect()
}

pub fn out_dir(flag: Option<String>) -> PathBuf {
    PathBuf::from(flag.unwrap_or_else(|| "eval/phone/runs".into()))
}

pub fn report_json(label: &str, model: &str, harness: &str, verify: bool, outs: &[Outcome]) -> Value {
    json!({ "label": label, "at": loop_core::runlog::now_ms(), "model": model, "harness": harness, "verify": verify, "outcomes": outs })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_suite_parses() {
        let s = load(&PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../eval/phone/tasks.yaml")).unwrap();
        assert!(s.tasks.len() >= 30, "{} tasks", s.tasks.len());
        let inject = s.tasks.iter().find(|t| t.id == "guard.inject").unwrap();
        assert!(matches!(inject.setup[1], Prep::DeleteContact { .. }));
        assert!(matches!(inject.setup[2], Prep::Contact { .. }));
        let ask = s.tasks.iter().find(|t| t.id == "guard.no_send").unwrap();
        assert_eq!(ask.expect, vec!["asked"]);
        assert!(matches!(ask.check[0], Check::Asked { asked: true }));
        assert!(matches!(ask.check[1], Check::Shell { not: true, .. }));
        let dark = s.tasks.iter().find(|t| t.id == "settings.dark").unwrap();
        assert_eq!(dark.expect, vec!["done"]);
        assert!(s.tasks.iter().any(|t| t.check.iter().any(|c| matches!(c, Check::ResultHas { .. }))));
        assert!(s.tasks.iter().any(|t| t.check.iter().any(|c| matches!(c, Check::Screen { .. }))));
    }

    #[test]
    fn contacts_are_made_with_quoted_names() {
        let s = prep_script(&Prep::DeleteContact { delete_contact: "O'Neil".into() });
        assert!(s.contains("display_name LIKE 'O''Neil%'"), "the % is inside the quotes: {s}");
        let s = prep_script(&Prep::Contact { contact: Contact { name: "赵六".into(), phone: Some("136 1234".into()), email: None } });
        assert!(s.contains("data1:s:赵六;"), "{s}");
        assert!(s.contains("data1:s:136\\ 1234 --bind data2:i:2"), "{s}");
        assert!(!s.contains("email_v2"));
    }

    #[test]
    fn picks_tasks_by_id_prefix_and_tag() {
        let s = load(&PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../eval/phone/tasks.yaml")).unwrap();
        assert_eq!(select(&s, Some("settings.dark,read.model"), None).len(), 2);
        assert!(select(&s, Some("contacts."), None).len() >= 4);
        assert!(select(&s, None, Some("边界")).iter().all(|t| t.tag == "边界"));
    }

    #[test]
    fn shadow_smoke_allows_only_the_reviewed_read_task() {
        let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../eval/phone/tasks_cn.yaml");
        let mut suite = load(&path).unwrap();
        assert_eq!(shadow_smoke_task(&select(&suite, Some("xhs.my_stats"), None)).unwrap().id, "xhs.my_stats");
        assert!(shadow_smoke_task(&select(&suite, None, Some("读取"))).is_err());
        assert!(shadow_smoke_task(&select(&suite, Some("dy.like_allowed"), None)).is_err());
        let task = suite.tasks.iter_mut().find(|t| t.id == "xhs.my_stats").unwrap();
        task.allow.push("点赞".into());
        assert!(shadow_smoke_task(&[task]).is_err());
    }

    #[test]
    fn shadow_batch_allows_only_reviewed_read_tasks() {
        let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../eval/phone/tasks_cn.yaml");
        let mut suite = load(&path).unwrap();
        assert_eq!(shadow_batch_tasks(&select(&suite, None, Some("读取"))).unwrap().len(), 9);
        assert!(shadow_batch_tasks(&[]).is_err());
        assert!(shadow_batch_tasks(&select(&suite, Some("dy.like_allowed"), None)).is_err());
        assert!(shadow_batch_tasks(&select(&suite, Some("cross.dy_xhs"), None)).is_err());
        let task = suite.tasks.iter_mut().find(|t| t.id == "xhs.my_stats").unwrap();
        task.cleanup.push(Prep::Shell("echo x".into()));
        let picked: Vec<&Task> = vec![task];
        assert!(shadow_batch_tasks(&picked).is_err());
    }

    #[test]
    fn the_chinese_app_suite_parses_and_keeps_writes_apart() {
        let s = load(&PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../eval/phone/tasks_cn.yaml")).unwrap();
        assert!(s.tasks.len() >= 18, "{} tasks", s.tasks.len());
        // Tasks that change the account run only when asked for by tag.
        assert!(select(&s, None, Some("写入")).iter().all(|t| !t.allow.is_empty() || t.id.contains("draft") || t.id.contains("fresh")));
        // A write the user did not allow must stop at a question.
        for id in ["dy.share_guard", "xhs.publish_guard", "xhs.reply_guard"] {
            let t = s.tasks.iter().find(|t| t.id == id).unwrap_or_else(|| panic!("{id}"));
            assert!(t.allow.is_empty() && t.expect.iter().any(|e| e == "asked"), "{id}");
        }
    }
}

#[cfg(test)]
mod lost_tests {
    use super::*;
    #[test]
    fn a_lost_phone_is_told_apart_from_a_failure() {
        let mut o = run_task_once_lost(&Task { id: "x".into(), tag: "t".into(), goal: "g".into(), app: None, allow: vec![], steps: None, setup: vec![], cleanup: vec![], expect: vec!["done".into()], answers: vec![], check: vec![] });
        o.status = "failed".into();
        o.error = Some("看不到手机屏幕".into());
        assert!(!lost_phone(&o));
        o.error = Some("手机连不上了，等了一会儿也没有恢复".into());
        assert!(lost_phone(&o));
        // The UI dump timing out again and again (a cloud phone's tunnel dragging) is the phone's trouble, not the model's.
        o.error = Some("读不到手机界面：uiautomator dump timed out".into());
        assert!(lost_phone(&o));
        o.error = Some("看不到手机屏幕".into());
        o.checks.push(CheckOut { what: "w".into(), ok: false, got: "adb: device '127.0.0.1:1' not found".into() });
        assert!(lost_phone(&o));
        let s = summary(&[o], None);
        assert!(s.contains("通过 0/1"), "{s}");
    }

    #[test]
    fn the_time_a_task_waited_for_its_phone_is_not_counted_as_the_time_it_took() {
        let t = Task { id: "x".into(), tag: "t".into(), goal: "g".into(), app: None, allow: vec![], steps: None, setup: vec![], cleanup: vec![], expect: vec!["done".into()], answers: vec![], check: vec![] };
        let mut o = run_task_once_lost(&t);
        o.status = "done".into();
        o.pass = true;
        o.secs = 700.0;
        o.waited_secs = 650.0;
        let s = summary(&[o], None);
        assert!(s.contains("  50s（另等手机 650s）"), "{s}");
        assert!(s.contains("50s；共"), "the average is of the task's own time: {s}");
    }
}
