//! 交代一件事: a one-off task the user gave Loop in 对话 and started from the task card.
//!
//! Like exploration ([`crate::explore`]) the model drives the phone one step at a time (observe →
//! `errand_step` → act through the gateway), but an errand may change things: it types into any
//! field and opens any app. Buttons that change something for good ([`COMMIT_WORDS`]) are
//! gateway commit buttons: the ones the user asked for in the task (`allow`) are granted when
//! tapped, any other one turns into a question in the thread first.
//!
//! The errand talks to the user in its chat thread:
//! - `ask`: the model needs something only the user can decide; it waits for the answer (the
//!   user's next message in the thread, or a button).
//! - `need_you`: an only-you screen (login, verification, payment; [`crate::policy`]) or the
//!   model saw one; a「需要你」is opened too. It goes on when the user hands the phone back after
//!   taking it over, or says 好了.
//! - `paused`: the user took the phone over mid-way; it goes on when it is handed back.
//! - `done`: the result, and the offer to keep the way it was done as a skill ([`draft_skill`]).
//!
//! While it waits, it keeps the phone (other runs wait) for at most [`Opts::wait_user`]; after
//! that it lets the phone go and is picked up again when the user answers ([`resume_answer`]).

use crate::Store;
use crate::agent::{Agent, Usage, model_image};
use crate::explore::{Stall, swipe_for};
use crate::gateway::{GateError, Gateway};
use crate::phone::Phone;
use crate::policy::AskKind;
use crate::runlog::{Method, NewRun, RunLog, StepRecord, StepResult, new_id, now_ms, record_call};
use crate::runtime::png_size;
use crate::selector::{Selector, tap_target};
use crate::skill::Skill;
use anyhow::{Context, Result, anyhow, bail};
use base64::Engine;
use loop_device::device::{Action, ObserveMode};
use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tokio::sync::Notify;

/// Buttons that change something for good. Same list as the model side (`agent/src/errand.ts`).
pub const COMMIT_WORDS: &[&str] = &[
    "发送", "发布", "发表", "发笔记", "关注", "回关", "点赞", "赞", "收藏", "评论", "删除", "支付", "付款", "购买", "立即购买",
    "确认支付", "退出登录", "注销", "举报", "拉黑", "投诉", "分享", "转发", "提交", "确定删除",
    "提交订单", "立即支付", "去支付", "确认下单",
];

/// One commit kind per word (the kind is the word), matched on the label or the description
/// (icon buttons often carry it only there, e.g. desc="点赞 52790").
pub fn commit_buttons() -> Vec<(String, Selector)> {
    COMMIT_WORDS
        .iter()
        .flat_map(|w| {
            [
                (w.to_string(), Selector { text_any: Some(vec![w.to_string()]), ..Default::default() }),
                (w.to_string(), Selector { desc_regex: Some(format!("^{}( |$)", regex::escape(w))), ..Default::default() }),
            ]
        })
        .collect()
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Errand {
    pub id: String,
    pub thread_id: String,
    pub message_id: String,
    pub phone_id: String,
    pub goal: String,
    pub app: Option<String>,
    pub allow: Vec<String>,
    /// `running` / `asking` / `need_you` / `paused` / `done` / `failed` / `stopped`.
    pub status: String,
    /// One short label per step taken: 打开 小红书, 点「搜索」, 输入「周末去哪儿」…
    pub steps: Vec<String>,
    /// What it waits for: `{kind: ask|commit|need_you, text, options, word?, askId?}`.
    pub question: Option<Value>,
    pub result: Option<String>,
    pub error: Option<String>,
    pub run_id: Option<String>,
    pub cost_cny: f64,
    pub skill_id: Option<String>,
    pub skill_title: Option<String>,
    /// The skill is being written right now ([`begin_saving`]): the card keeps saying so wherever
    /// the user went in the meantime.
    pub saving: bool,
    /// The skill it was saved as has been deleted since. The card still says it was saved (and
    /// offers to save it again), instead of quietly looking as if it never was.
    pub skill_removed: bool,
    pub created_at: i64,
    pub ended_at: Option<i64>,
    /// What the model did and saw, as sent to it each step.
    #[serde(skip)]
    pub history: Vec<Value>,
    #[serde(skip)]
    pub answer: Option<String>,
    /// `card` (the user pressed 开始 on a task card) or `chat` (the 对话 started it itself, `phone_task`).
    pub origin: String,
    /// What the 对话 handed over with a task it started: background, what is known about the user, the skills.
    #[serde(skip)]
    pub brief: Option<String>,
    /// `do` (办事), or `explore` (摸索: only reads, keeps a map of the pages, and writes how it went as a playbook).
    pub mode: String,
}

impl Errand {
    pub fn is_waiting(&self) -> bool {
        matches!(self.status.as_str(), "asking" | "need_you" | "paused")
    }
    pub fn is_over(&self) -> bool {
        matches!(self.status.as_str(), "done" | "failed" | "stopped")
    }
}

const COLS: &str = "id, thread_id, message_id, phone_id, goal, app, allow, status, history, steps, question, answer, result, error, run_id, cost_cny, skill_id, skill_title, created_at, ended_at, origin, brief, mode";

fn from_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<Errand> {
    let j = |i: usize| -> rusqlite::Result<Value> { Ok(r.get::<_, Option<String>>(i)?.and_then(|s| serde_json::from_str(&s).ok()).unwrap_or(Value::Null)) };
    let id: String = r.get(0)?;
    let skill_id: Option<String> = r.get(16)?;
    // Only when it can tell (the user's skill folder is known): a file that is no longer there.
    let skill_removed = skill_id.as_deref().and_then(crate::teach::user_skill_path).is_some_and(|p| !p.is_file());
    Ok(Errand {
        saving: is_saving(&id),
        skill_removed,
        id,
        thread_id: r.get(1)?,
        message_id: r.get(2)?,
        phone_id: r.get(3)?,
        goal: r.get(4)?,
        app: r.get(5)?,
        allow: serde_json::from_value(j(6)?).unwrap_or_default(),
        status: r.get(7)?,
        history: serde_json::from_value(j(8)?).unwrap_or_default(),
        steps: serde_json::from_value(j(9)?).unwrap_or_default(),
        question: Some(j(10)?).filter(|v| !v.is_null()),
        answer: r.get(11)?,
        result: r.get(12)?,
        error: r.get(13)?,
        run_id: r.get(14)?,
        cost_cny: r.get(15)?,
        skill_id: r.get(16)?,
        skill_title: r.get(17)?,
        created_at: r.get(18)?,
        ended_at: r.get(19)?,
        origin: r.get(20)?,
        brief: r.get(21)?,
        mode: r.get(22)?,
    })
}

// ---- 存成流程 in progress ----

fn saving_now() -> &'static Mutex<std::collections::HashSet<String>> {
    static S: std::sync::OnceLock<Mutex<std::collections::HashSet<String>>> = std::sync::OnceLock::new();
    S.get_or_init(Default::default)
}

pub fn is_saving(id: &str) -> bool {
    saving_now().lock().unwrap().contains(id)
}

/// Held while an errand's skill is being written; one at a time per errand.
#[derive(Debug)]
pub struct Saving(String);

impl Drop for Saving {
    fn drop(&mut self) {
        saving_now().lock().unwrap().remove(&self.0);
    }
}

pub fn begin_saving(id: &str) -> Result<Saving> {
    if !saving_now().lock().unwrap().insert(id.to_string()) {
        bail!("正在存了，等它写完");
    }
    Ok(Saving(id.to_string()))
}

/// A new errand from a task card. `allow` is kept to [`COMMIT_WORDS`].
pub fn create(store: &Store, thread_id: &str, message_id: &str, phone_id: &str, goal: &str, app: Option<&str>, allow: &[String]) -> Result<String> {
    if goal.trim().is_empty() {
        bail!("要做的事是空的");
    }
    let allow: Vec<&String> = allow.iter().filter(|w| COMMIT_WORDS.contains(&w.as_str())).collect();
    let id = new_id("err");
    store.conn().execute(
        "INSERT INTO errand(id, thread_id, message_id, phone_id, goal, app, allow, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        params![id, thread_id, message_id, phone_id, goal.trim(), app.filter(|a| !a.trim().is_empty()), serde_json::to_string(&allow)?, now_ms()],
    )?;
    Ok(id)
}

/// A new errand the 对话 started (`phone_task`). It has no card message yet: the reply that
/// shows it is stored after the turn ([`attach_message`]), and only then does the task start.
#[allow(clippy::too_many_arguments)]
pub fn create_from_chat(store: &Store, thread_id: &str, phone_id: &str, goal: &str, app: Option<&str>, allow: &[String], brief: &str, explore: bool) -> Result<String> {
    // Exploring only reads: whatever the 对话 allowed is not carried over.
    let allow: &[String] = if explore { &[] } else { allow };
    let id = create(store, thread_id, "", phone_id, goal, app, allow)?;
    store.conn().execute("UPDATE errand SET origin='chat', brief=?2, mode=?3 WHERE id=?1", params![id, Some(brief.trim()).filter(|b| !b.is_empty()), if explore { "explore" } else { "do" }])?;
    Ok(id)
}

/// The message that shows an errand the 对话 started.
pub fn attach_message(store: &Store, id: &str, message_id: &str) -> Result<()> {
    store.conn().execute("UPDATE errand SET message_id=?2 WHERE id=?1", params![id, message_id])?;
    Ok(())
}

/// Whether a task with this very goal already failed since the user last spoke in the thread:
/// the 对话 may not start the same thing again (it would only fail the same way).
pub fn failed_since_user_spoke(store: &Store, thread_id: &str, goal: &str, research: bool) -> Result<bool> {
    // A task told to read up on the web first is another way of doing it: only an earlier failure of that kind stops it.
    let n: i64 = store.conn().query_row(
        "SELECT count(*) FROM errand WHERE thread_id=?1 AND goal=?2 AND status='failed'
           AND created_at > (SELECT coalesce(max(at), 0) FROM message WHERE thread_id=?1 AND role='user')
           AND (?3 = 0 OR instr(coalesce(brief, ''), ?4) > 0)",
        params![thread_id, goal.trim(), research, RESEARCH_MARK],
        |r| r.get(0),
    )?;
    Ok(n > 0)
}

pub fn get(store: &Store, id: &str) -> Result<Errand> {
    store
        .conn()
        .query_row(&format!("SELECT {COLS} FROM errand WHERE id=?1"), params![id], from_row)
        .optional()?
        .ok_or_else(|| anyhow!("没有这件事（{id}）"))
}

/// The errands of a thread, oldest first.
pub fn in_thread(store: &Store, thread_id: &str) -> Result<Vec<Errand>> {
    let c = store.conn();
    let mut st = c.prepare(&format!("SELECT {COLS} FROM errand WHERE thread_id=?1 ORDER BY created_at, rowid"))?;
    let rows = st.query_map(params![thread_id], from_row)?;
    Ok(rows.collect::<Result<_, _>>()?)
}

/// The errand of a thread waiting for the user's words, if any: it asked a question, or waits for
/// the user to deal with a screen (then「好了」says it is done). The user's next message in the
/// thread goes to it.
pub fn asking_in(store: &Store, thread_id: &str) -> Result<Option<Errand>> {
    Ok(in_thread(store, thread_id)?.into_iter().rev().find(|e| e.status == "asking" || e.status == "need_you"))
}

/// 引擎跑完一次任务后把步骤、终态与结果写回。卡片、续做和统计读的是同一份记录，
/// 与 errand 自己的循环共用状态机，不另造一套。
pub fn record_engine_run(store: &Store, id: &str, steps: &[String], status: &str, result: Option<String>, error: Option<String>, cost_cny: f64) -> Result<()> {
    let mut e = get(store, id)?;
    e.steps = steps.to_vec();
    e.status = status.to_owned();
    e.cost_cny = cost_cny;
    e.result = result;
    e.error = error;
    e.question = None;
    if matches!(status, "done" | "failed" | "stopped") {
        e.ended_at = Some(crate::runlog::now_ms());
    }
    save(store, &e)
}

fn save(store: &Store, e: &Errand) -> Result<()> {
    store.conn().execute(
        "UPDATE errand SET allow=?2, status=?3, history=?4, steps=?5, question=?6, answer=?7, result=?8, error=?9, run_id=?10, cost_cny=?11, skill_id=?12, skill_title=?13, ended_at=?14 WHERE id=?1",
        params![
            e.id,
            serde_json::to_string(&e.allow)?,
            e.status,
            serde_json::to_string(&e.history)?,
            serde_json::to_string(&e.steps)?,
            e.question.as_ref().map(|q| q.to_string()),
            e.answer,
            e.result,
            e.error,
            e.run_id,
            e.cost_cny,
            e.skill_id,
            e.skill_title,
            e.ended_at,
        ],
    )?;
    Ok(())
}

/// After a restart: errands that were going are stopped (the card offers 接着做), and their run
/// rows closed so the orchestrator does not try to run them as skills.
pub fn recover(store: &Store) -> Result<usize> {
    let n = store.conn().execute(
        "UPDATE errand SET status='stopped', error='Loop 重启了，停在这里', ended_at=?1 WHERE status IN ('running','paused')",
        params![now_ms()],
    )?;
    store.conn().execute(
        "UPDATE run SET status='failed', error='Loop 重启了', ended_at=?1 WHERE skill_id IN ('errand','explore') AND status='running'",
        params![now_ms()],
    )?;
    Ok(n)
}

// ---- 和正在做的事说话 ----

#[derive(Default)]
pub struct Ctl {
    answer: Mutex<Option<String>>,
    stop: AtomicBool,
    notify: Notify,
}

fn active() -> &'static Mutex<HashMap<String, Arc<Ctl>>> {
    static A: OnceLock<Mutex<HashMap<String, Arc<Ctl>>>> = OnceLock::new();
    A.get_or_init(Mutex::default)
}

/// Is this errand being worked on right now (in this process)?
pub fn is_active(id: &str) -> bool {
    active().lock().unwrap().contains_key(id)
}

/// Hand the user's answer to the errand that is waiting for it. False when it is not running
/// (it let the phone go after waiting too long): then use [`resume_answer`] and start it again.
pub fn answer(id: &str, text: &str) -> bool {
    let Some(c) = active().lock().unwrap().get(id).cloned() else { return false };
    *c.answer.lock().unwrap() = Some(text.to_string());
    c.notify.notify_waiters();
    true
}

/// Store the answer for an errand that is not running, so it picks it up when started again.
pub fn resume_answer(store: &Store, id: &str, text: &str) -> Result<()> {
    store.conn().execute("UPDATE errand SET answer=?2 WHERE id=?1", params![id, text])?;
    Ok(())
}

/// Stop a running errand (it stops before its next step, or while waiting). Returns false when
/// it is not running; then it is marked stopped here.
pub fn stop(store: &Store, id: &str) -> Result<bool> {
    if let Some(c) = active().lock().unwrap().get(id).cloned() {
        c.stop.store(true, Ordering::SeqCst);
        c.notify.notify_waiters();
        return Ok(true);
    }
    let mut e = get(store, id)?;
    if !e.is_over() {
        e.status = "stopped".into();
        e.question = None;
        e.ended_at = Some(now_ms());
        save(store, &e)?;
        close_asks(store, &e)?;
    }
    Ok(false)
}

/// It could not start (phone busy, unreachable …): mark it failed and say why in the thread.
pub fn fail(store: &Store, id: &str, reason: &str) -> Result<()> {
    let mut e = get(store, id)?;
    e.status = "failed".into();
    e.error = Some(reason.to_string());
    e.question = None;
    e.ended_at = Some(now_ms());
    save(store, &e)?;
    say(store, &e, &format!("没开始做：{reason}"), "failed", json!({}))?;
    Ok(())
}

/// Registered while [`run`] works on an errand.
struct Active(String);
impl Active {
    fn new(id: &str) -> Result<(Active, Arc<Ctl>)> {
        let mut a = active().lock().unwrap();
        if a.contains_key(id) {
            bail!("这件事已经在做了");
        }
        let c = Arc::new(Ctl::default());
        a.insert(id.to_string(), c.clone());
        Ok((Active(id.to_string()), c))
    }
}
impl Drop for Active {
    fn drop(&mut self) {
        active().lock().unwrap().remove(&self.0);
    }
}

// ---- 干活 ----

pub struct Opts {
    /// Steps a task may take at most; `None`: no limit, which is how a task that does something runs. What ends one then is
    /// what ends it with a limit too: it says it is done or cannot, the user stops it, it goes round in circles ([`Circles`]),
    /// or the model keeps asking for what cannot be done ([`MAX_IDLE_CALLS`]).
    pub max_steps: Option<u32>,
    /// How long to keep the phone while waiting for the user.
    pub wait_user: Duration,
    /// Pause after each action, for the screen to settle.
    pub settle: Duration,
    /// After launching an app.
    pub launch_wait: Duration,
    /// Apps installed on the phone (package names), for the model to pick from.
    pub apps: Vec<String>,
    /// Before taking「办完了」for an answer, a second look checks it ([`VERIFY_TRIES`] at most).
    pub verify: bool,
    /// Use the App 经验库 and add to it afterwards ([`crate::appnotes`]).
    pub learn: bool,
    /// Where the playbooks are (the bundled ones and the user's).
    pub playbooks: crate::playbook::Dirs,
    /// The task may search the web for how something is done and read a tutorial (`web_search`, `fetch_page`), and what it
    /// learned that way is written down as a playbook when the task is done.
    pub research: bool,
    /// Where a run's screenshots are kept (`<dir>/<run id>/…`), so a「需要你」card can show what the phone showed. `None`: not kept.
    pub runs_dir: Option<std::path::PathBuf>,
}

/// Steps an exploring task gets (a task that does something has no limit): it has to find the way, not walk all of it,
/// and an app's feed will take every step it is given.
pub const EXPLORE_STEPS: u32 = 30;
/// The time a page is reached again at which an exploring task is told it keeps coming back.
const REVISITS: u32 = 3;
/// Written at the head of the brief of a task told to read up on the web first (`phone_task` with `research`): a task with
/// the same goal may be started again after one that failed without having done so.
pub const RESEARCH_MARK: &str = "【先查教程】";

const KEY_MOVE_END: i32 = 123;
const KEY_DEL: i32 = 67;
/// Characters deleted at most before typing into a box that already holds text.
const CLEAR_MAX: usize = 40;

/// Popups the rules close in one task: a screen that keeps showing them is not what the rules know.
const POPUPS_MAX: u32 = 5;

/// Fewer interesting nodes than this: the tree says too little, the screenshot is attached.
const THIN_NODES: usize = 6;
/// When more than this share of the screen is leaf views that carry no text (images, video, a canvas), the tree
/// cannot say what is there (a grid of covers, a playing video): the screenshot is attached.
const BLIND_SHARE: f64 = 0.5;

/// The share of the screen's area that leaf views without text or description (and big enough to matter) cover.
fn unlabelled_share(tree: &loop_device::uitree::UiTree, w: u32, h: u32) -> f64 {
    let screen = (w as f64) * (h as f64);
    if screen <= 0.0 {
        return 0.0;
    }
    let parents: std::collections::HashSet<usize> = tree.nodes.iter().filter_map(|n| n.parent).collect();
    let area: f64 = tree
        .nodes
        .iter()
        .filter(|n| !parents.contains(&n.idx) && !n.has_label() && !n.password)
        .map(|n| (n.bounds.width().max(0) as f64) * (n.bounds.height().max(0) as f64))
        // A small icon or a divider is not what the tree is blind to.
        .filter(|a| *a >= screen * 0.04)
        .sum();
    (area / screen).min(1.0)
}

/// Whether this step carries a screenshot: the tree is thin, the screen has not moved for two actions, or most of it is
/// views the tree has no words for.
fn wants_screenshot(tree: &loop_device::uitree::UiTree, stuck: bool, w: u32, h: u32) -> bool {
    tree.interesting().count() < THIN_NODES || stuck || unlabelled_share(tree, w, h) > BLIND_SHARE
}

/// How many more looks a tap (or back, home) may get when the screen still shows what it showed before it. The model
/// process reads the phone's screen at once, no longer waiting for it to be idle (uiautomator did), so a page that is
/// still loading looks like nothing happened: v0.1.30 saw "屏幕没有变化" five times in a sixteen-step task on a search
/// result list, the kind of page that loads from the network after the tap.
const LOOK_AGAIN_TAP: u32 = 2;
/// A swipe's scrolling ends sooner; and a list that has ended really does not change, so it gets one more look only.
const LOOK_AGAIN_SWIPE: u32 = 1;

/// More looks the last action earns: only one that went through, on a screen equal to the one it was done on.
fn looks_again(before: Option<&loop_device::uitree::UiTree>, last: Option<&Value>, lines: &str) -> u32 {
    let (Some(before), Some(last)) = (before, last) else { return 0 };
    if !last["result"].as_str().is_some_and(|r| r.starts_with("ok")) || before.to_lines() != lines {
        return 0;
    }
    match last["action"]["kind"].as_str() {
        Some("tap" | "tap_at" | "long_press" | "back" | "home") => LOOK_AGAIN_TAP,
        Some("swipe") => LOOK_AGAIN_SWIPE,
        _ => 0,
    }
}

/// A swipe that stays in the top 55% of the screen, clear of an open keyboard.
fn swipe_above_keyboard(dir: Option<&str>, w: u32, h: u32) -> Action {
    let (cx, top, bottom, dx) = (w as i32 / 2, h as i32 * 18 / 100, h as i32 * 52 / 100, w as i32 / 4);
    let mid = (top + bottom) / 2;
    match dir {
        Some("down") => Action::Swipe { x1: cx, y1: top, x2: cx, y2: bottom, ms: Some(350) },
        Some("left") => Action::Swipe { x1: cx + dx, y1: mid, x2: cx - dx, y2: mid, ms: Some(300) },
        Some("right") => Action::Swipe { x1: cx - dx, y1: mid, x2: cx + dx, y2: mid, ms: Some(300) },
        _ => Action::Swipe { x1: cx, y1: bottom, x2: cx, y2: top, ms: Some(350) },
    }
}

/// How many times a「办完了」can be sent back as not done before it is taken as it is.
pub const VERIFY_TRIES: u32 = 2;
/// Looks at the screen in a row that may come back without a UI tree (a dump that failed, a phone
/// that dropped) before the task is given up. Each one waits a settle; a dropped phone has
/// already been waited for by the device itself.
const BLIND_TRIES: u32 = 5;
/// With a screenshot but no UI tree, the task goes on from the screenshot (read it out, scroll, back, wait) for this many
/// looks in a row; a tree that comes back ends the count. Taps, typing and drags need an element, so they wait for one.
const BLIND_SHOT_LIMIT: u32 = 10;

/// Calls to the model in a row that add no step (a refused action, a look, a wait): a model that keeps asking for something
/// that cannot be done would never run out of steps, so the task ends after this many.
const MAX_IDLE_CALLS: u32 = 30;
/// The same action on the same screen this many times in a row: nothing is coming of it.
const REPEATS: usize = 3;
/// Times the model is told it is going in circles (the action is not done) before the task is given up.
const CIRCLE_WARNINGS: u32 = 2;

/// What the model keeps doing while the screen does not move: one action again and again, or two taking turns.
#[derive(Default)]
struct Circles {
    /// The last six actions, each with the screen it was chosen on (clocks blanked, see [`crate::explore::mask_clock`]).
    recent: Vec<(String, String)>,
    /// Times the model was stopped and told so.
    told: u32,
}

impl Circles {
    /// The action the model just chose, on this screen: is it going round?
    fn going_round(&mut self, action: String, screen: String) -> bool {
        self.recent.push((action, screen));
        if self.recent.len() > 6 {
            self.recent.remove(0);
        }
        let r = &self.recent;
        let n = r.len();
        let same = n >= REPEATS && r[n - REPEATS..].iter().all(|x| *x == r[n - 1]);
        let turns = n == 6 && r[0] != r[1] && (0..4).all(|i| r[i] == r[i + 2]);
        same || turns
    }
}

/// The same thing pressed on the same kind of page (the layout, not the words on it) this often within [`WANDER_WINDOW`]
/// actions: the model is going round pages, e.g. search list → a profile → back → the same card again.
const WANDER_REPEATS: usize = 3;
const WANDER_WINDOW: usize = 12;
/// Times the model is told so (the action is not done) before the task is given up.
const WANDER_WARNINGS: u32 = 2;

/// [`Circles`] only sees a screen whose text did not change. A feed or a view count changes it every time, so a model that goes
/// round two pages gets past it for as long as it has steps: this counts what is pressed on which layout instead.
#[derive(Default)]
struct Wander {
    recent: Vec<String>,
    /// Times the model was stopped and told so.
    told: u32,
}

impl Wander {
    /// The press the model just chose (page layout + what it presses): is it going round? Starts counting again once it said so.
    fn going_round(&mut self, key: String) -> bool {
        self.recent.push(key.clone());
        if self.recent.len() > WANDER_WINDOW {
            self.recent.remove(0);
        }
        if self.recent.iter().filter(|k| **k == key).count() >= WANDER_REPEATS {
            self.recent.clear();
            return true;
        }
        false
    }
}

/// What a press is, for telling presses apart: the words of the thing pressed (a card is told by its title, so reading
/// one card after another is not going round), where it is when it has none; for typing, the text.
fn wander_key(a: &ModelAction, tree: &loop_device::uitree::UiTree, picked: Option<&loop_device::uitree::Node>, target: Option<&loop_device::uitree::Node>) -> String {
    if a.kind == "input" {
        return clip(a.text.as_deref().unwrap_or_default(), 20);
    }
    let name = label(a, tree, picked, target);
    // `label` has nothing but these for an element without words.
    if matches!(name.as_str(), "点屏幕" | "长按屏幕") {
        format!("{name}@{:?}", target.or(picked).map(|n| n.bounds.center()))
    } else {
        name
    }
}

/// Swipes in a row on the same kind of page after which nothing new appeared: the page has no more to show.
const SWIPES_DRY: u32 = 2;
/// Times a swipe is refused for it before the task is given up (the model was told it is at the end, and swipes anyway).
const SWIPE_WARNINGS: u32 = 2;
/// From this many steps on, and then every [`PROGRESS_EVERY`], a checker says how far the reading has got.
const PROGRESS_FROM: usize = 10;
const PROGRESS_EVERY: usize = 8;

/// The words a screen shows, without digits (a count or a clock changes every look and is no news): what a swipe is
/// judged by. A list that came to its end shows the same words again; a longer one shows new ones.
fn words_of(tree: &loop_device::uitree::UiTree) -> std::collections::HashSet<String> {
    tree.interesting()
        .filter(|n| !n.password)
        .flat_map(|n| [n.text.as_str(), n.desc.as_str()])
        .filter_map(|t| {
            let w: String = t.chars().filter(|c| c.is_alphabetic()).take(24).collect();
            (w.chars().count() >= 2).then_some(w)
        })
        .collect()
}

/// Whether swiping still shows anything new. The scroll of a short page bounces (the top, a little lower, the top again), so
/// the screen text changes with every swipe and [`Stall`] never sees the end; the words on it do not change. Words are
/// gathered over a run of swipes (the page's layout may change as it scrolls); anything else done to the screen starts a new run.
#[derive(Default)]
struct Swipes {
    seen: std::collections::HashSet<String>,
    /// Swipes in a row that showed nothing this run had not shown.
    dry: u32,
    /// Times a swipe was refused and the model told so.
    told: u32,
}

impl Swipes {
    /// The screen just read; `done`: the kind of the action that led to it, when it went through (a refused action or a note
    /// from the system leaves the screen as it was, so it neither counts nor starts a new run).
    fn look(&mut self, tree: &loop_device::uitree::UiTree, done: Option<&str>) {
        let words = words_of(tree);
        match done {
            Some("swipe") => {
                // A page of pictures has no words to tell one view from the next: nothing can be said about its end.
                if words.len() >= 3 && words.is_subset(&self.seen) { self.dry += 1 } else { self.dry = 0 }
                self.seen.extend(words);
            }
            Some(_) => {
                self.seen = words;
                self.dry = 0;
            }
            None if self.seen.is_empty() => self.seen = words,
            None => {}
        }
    }

    fn at_the_end(&self) -> bool {
        self.dry >= SWIPES_DRY
    }
}

/// What the progress checker found: what the task asked to read, what is read, what is not and cannot be.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Progress {
    #[serde(default)]
    read: String,
    #[serde(default)]
    missing: String,
    #[serde(default)]
    unreadable: String,
    #[serde(default)]
    advice: String,
    #[serde(default)]
    cost_cny: f64,
    #[serde(default)]
    model: String,
    usage: Option<Usage>,
}

impl Progress {
    /// As the model reads it, in its history.
    fn note(&self) -> String {
        let mut parts = vec![String::from("进度核对（另一个助手对照要办的事，看了你走过的步骤和现在的屏幕）：")];
        for (what, text) in [("已经读到", &self.read), ("还缺", &self.missing), ("在这个 App 里读不到的", &self.unreadable), ("建议", &self.advice)] {
            if !text.trim().is_empty() {
                parts.push(format!("{what}：{}", text.trim()));
            }
        }
        parts.join("\n")
    }
}

impl Default for Opts {
    fn default() -> Self {
        Opts { max_steps: None, wait_user: Duration::from_secs(30 * 60), settle: Duration::from_millis(1200), launch_wait: Duration::from_secs(4), apps: vec![], verify: true, learn: true, playbooks: Default::default(), research: true, runs_dir: None }
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelAction {
    pub kind: String,
    #[serde(default)]
    pub node: Option<usize>,
    #[serde(default)]
    pub dir: Option<String>,
    #[serde(default)]
    pub text: Option<String>,
    /// input: add to what the box holds instead of replacing it (a topic after the body).
    #[serde(default)]
    pub append: Option<bool>,
    #[serde(default)]
    pub package: Option<String>,
    #[serde(default)]
    pub options: Option<Vec<String>>,
    /// drag: how far to move from the element, in percent of the screen (negative = left / up).
    #[serde(default)]
    pub dx: Option<f64>,
    #[serde(default)]
    pub dy: Option<f64>,
    /// tap_at: where to tap, in pixels of the screenshot the model was shown (not of the screen: see `scale`).
    #[serde(default)]
    pub x: Option<f64>,
    #[serde(default)]
    pub y: Option<f64>,
    #[serde(default)]
    pub result: Option<String>,
    /// mcp_call: the external tool's name and what was passed (it ran in the model process; `result` is what it returned).
    #[serde(default)]
    pub tool: Option<String>,
    #[serde(default)]
    pub args: Option<Value>,
    #[serde(default)]
    pub reason: String,
    #[serde(default)]
    pub observation: String,
}

/// The second look at a「办完了」.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Verdict {
    /// ok / not_done / unsure
    verdict: String,
    #[serde(default)]
    missing: String,
    #[serde(default)]
    cost_cny: f64,
    #[serde(default)]
    model: String,
    usage: Option<Usage>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StepReply {
    action: ModelAction,
    #[serde(default)]
    cost_cny: f64,
    #[serde(default)]
    model: String,
    usage: Option<Usage>,
}

enum Wait {
    Answered(String),
    Released,
    Stopped,
    TimedOut,
}

/// Wait for the user: an answer, a stop, or (with `watch`) the phone being handed back after it
/// was taken over.
async fn wait_user(ctl: &Ctl, takeover: &crate::gateway::Takeover, timeout: Duration, watch: bool) -> Wait {
    let deadline = Instant::now() + timeout;
    let mut held = false;
    loop {
        if ctl.stop.load(Ordering::SeqCst) {
            return Wait::Stopped;
        }
        if let Some(a) = ctl.answer.lock().unwrap().take() {
            return Wait::Answered(a);
        }
        if watch {
            if takeover.is_held() {
                held = true;
            } else if held {
                return Wait::Released;
            }
        }
        if Instant::now() >= deadline {
            return Wait::TimedOut;
        }
        let _ = tokio::time::timeout(Duration::from_millis(300), ctl.notify.notified()).await;
    }
}

/// How the run ended this time.
enum Pause {
    /// Over: done, failed or stopped.
    Over,
    /// Waits for the user without holding the phone.
    LetGo,
}

/// Say something in the errand's thread. `stage`: what the message is about, for its buttons.
fn say(store: &Store, e: &Errand, text: &str, stage: &str, extra: Value) -> Result<String> {
    let mut action = json!({ "kind": "errand", "errandId": e.id, "stage": stage, "phoneId": e.phone_id });
    if let (Value::Object(a), Value::Object(x)) = (&mut action, extra) {
        a.extend(x);
    }
    crate::chat::add_message(store, &e.thread_id, "loop", text, &action)
}

fn close_asks(store: &Store, e: &Errand) -> Result<()> {
    if let Some(ask) = e.question.as_ref().and_then(|q| q["askId"].as_str()) {
        store.conn().execute("UPDATE ask SET status='done', resolved_at=?2 WHERE id=?1 AND status='open'", params![ask, now_ms()])?;
    }
    Ok(())
}

/// Does the user's answer say yes?
fn approves(text: &str) -> bool {
    let t = text.trim();
    !(t.contains('不') || t.contains("别") || t.contains("算了") || t.contains("取消")) && !t.is_empty()
}

/// Put the user's answer to the question the errand asked into its history.
fn take_answer(e: &mut Errand, text: &str) {
    let q = e.question.take().unwrap_or(Value::Null);
    let note = match q["kind"].as_str() {
        Some("commit") => {
            let word = q["word"].as_str().unwrap_or_default().to_string();
            if approves(text) {
                if !e.allow.contains(&word) {
                    e.allow.push(word.clone());
                }
                format!("用户同意点「{word}」（这次都可以点），再点一次")
            } else {
                format!("用户不同意点「{word}」：别点它，换个做法，或者把能做的做完后 done")
            }
        }
        Some("need_you") => format!("用户处理好了（{}），继续", text.trim()),
        _ => format!("用户回答：{}", text.trim()),
    };
    e.history.push(json!({ "action": { "kind": q["kind"].as_str().unwrap_or("ask"), "text": q["text"] }, "result": note }));
    e.status = "running".into();
}

/// Work on an errand until it is over or waits for the user longer than [`Opts::wait_user`].
/// The caller owns the phone for the duration (see `Orchestrator::reserve`); `gw` must use the
/// phone's real takeover flag and [`commit_buttons`]. `changed` is called after every change, to
/// refresh the chat.
pub async fn run<P: Phone, A: Agent + ?Sized>(
    store: &Store,
    agent: &A,
    gw: &Gateway<P>,
    id: &str,
    opts: &Opts,
    changed: &(dyn Fn(&Errand) + Send + Sync),
) -> Result<Errand> {
    let (_active, ctl) = Active::new(id)?;
    let mut e = get(store, id)?;
    if e.status == "done" {
        bail!("这件事已经做完了");
    }
    let mut log = match &e.run_id {
        Some(r) => RunLog::resume(store, r, opts.runs_dir.as_deref())?,
        None => {
            let l = RunLog::start(store, NewRun { phone_id: &e.phone_id, account_id: None, job_id: None, skill_id: "errand", skill_version: 0, priority: 0 }, opts.runs_dir.as_deref())?;
            e.run_id = Some(l.run_id.clone());
            l
        }
    };
    // Picked up again: an answer that came while it was not running, or 接着做.
    if let Some(a) = e.answer.take() {
        if e.question.is_some() {
            close_asks(store, &e)?;
            take_answer(&mut e, &a);
        }
    }
    if e.status == "need_you" || e.status == "paused" {
        gw.resolve_human_only();
        close_asks(store, &e)?;
        e.question = None;
        e.history.push(json!({ "action": { "kind": "resume" }, "result": "用户让你接着做；屏幕可能变了，先看清楚" }));
    }
    e.status = "running".into();
    e.error = None;
    e.ended_at = None;
    save(store, &e)?;
    changed(&e);

    let mut map = crate::pagemap::PageMap::default();
    let r = work(store, agent, gw, &ctl, &mut e, &mut log, opts, &mut map, changed).await;
    let r = match r {
        Ok(p) => p,
        Err(err) => {
            e.status = "failed".into();
            e.error = Some(format!("{err:#}"));
            say(store, &e, &format!("没办成：{err:#}{}", last_seen_tail(&e)), "failed", json!({}))?;
            Pause::Over
        }
    };
    match r {
        Pause::Over => {
            if e.status == "done" && (e.mode == "explore" || researched(&e)) {
                write_playbook(store, agent, &mut e, &mut log, opts, &map).await;
            }
            if opts.learn && (e.status == "done" || e.status == "failed") {
                learn_from(store, agent, &mut e, &mut log, opts).await;
            }
            e.ended_at = Some(now_ms());
            let st = if e.status == "done" { "done" } else { "failed" };
            log.end(st, e.error.as_deref())?;
        }
        // Waits without the phone: the run row stays open until it goes on.
        Pause::LetGo => {
            store.conn().execute("UPDATE run SET status='waiting' WHERE id=?1", params![log.run_id])?;
        }
    }
    save(store, &e)?;
    changed(&e);
    Ok(e)
}

/// A short label for a step, as the user would say it. A card without a label of its own is
/// called by the first text inside it (a note's title).
fn label(a: &ModelAction, tree: &loop_device::uitree::UiTree, node: Option<&loop_device::uitree::Node>, target: Option<&loop_device::uitree::Node>) -> String {
    let named = |n: &loop_device::uitree::Node| {
        let own = if n.text.trim().is_empty() { n.desc.trim() } else { n.text.trim() };
        if own.is_empty() { crate::selector::inner_text(tree, n) } else { Some(own.to_string()) }
    };
    let name = node
        .and_then(named)
        .or_else(|| target.and_then(named))
        .filter(|s| !s.is_empty())
        .map(|s| clip(&s, 12));
    match a.kind.as_str() {
        "tap" => name.map(|n| format!("点「{n}」")).unwrap_or_else(|| "点屏幕".into()),
        "tap_at" => "按位置点屏幕".into(),
        "long_press" => name.map(|n| format!("长按「{n}」")).unwrap_or_else(|| "长按屏幕".into()),
        "input" => format!("输入「{}」", clip(a.text.as_deref().unwrap_or_default(), 12)),
        "swipe" => match a.dir.as_deref() {
            Some("down") => "往下滑".into(),
            Some("left") => "往左滑".into(),
            Some("right") => "往右滑".into(),
            _ => "往上滑".into(),
        },
        "launch" => format!("打开{}", a.package.as_deref().map(app_name).unwrap_or("App")),
        "back" => "返回".into(),
        "home" => "回到桌面".into(),
        "wait" => "等页面加载".into(),
        "drag" => name.map(|n| format!("拖动「{n}」")).unwrap_or_else(|| "拖动".into()),
        k => k.to_string(),
    }
}

/// What the user calls an app, for the step labels (the package when unknown).
fn app_name(package: &str) -> &str {
    match package {
        "com.xingin.xhs" => "小红书",
        "com.tencent.mm" => "微信",
        "com.ss.android.ugc.aweme" => "抖音",
        "com.zhiliaoapp.musically" => "TikTok",
        "com.taobao.taobao" => "淘宝",
        "com.android.settings" => "设置",
        p => p,
    }
}

fn clip(s: &str, n: usize) -> String {
    if s.chars().count() <= n { s.to_string() } else { format!("{}…", s.chars().take(n).collect::<String>()) }
}

/// Characters of what Loop knows about the user that a task is handed at most (what does not fit is counted, and the task is told).
pub const PREFS_BUDGET: usize = 1200;

/// What a preference takes up in the brief: its text and the line's dash.
fn pref_cost(m: &crate::memory::Mem) -> usize {
    m.text.trim().chars().count() + 3
}

/// What Loop knows about the user that this task is handed: all of it while it fits [`PREFS_BUDGET`], else the ones that fit
/// the goal best (what they say and the questions they were written to answer, `retrieval::rank`) until the budget is used.
/// `prefs` comes newest first and the lines keep that order. Returns the lines and how many were left out.
pub fn prefs_for(goal: &str, prefs: &[crate::memory::Mem], now: i64) -> (Vec<String>, usize) {
    prefs_within(goal, prefs, PREFS_BUDGET, now)
}

pub(crate) fn prefs_within(goal: &str, prefs: &[crate::memory::Mem], budget: usize, now: i64) -> (Vec<String>, usize) {
    let mut chosen = vec![true; prefs.len()];
    if prefs.iter().map(pref_cost).sum::<usize>() > budget {
        chosen.fill(false);
        let mut left = budget;
        for (i, _) in crate::retrieval::rank(goal, prefs, now) {
            let cost = pref_cost(&prefs[i]);
            if cost <= left {
                chosen[i] = true;
                left -= cost;
            }
        }
    }
    let out: Vec<String> = prefs.iter().zip(&chosen).filter(|(_, c)| **c).map(|(m, _)| String::from(m.text.trim())).collect();
    let left_out = prefs.len() - out.len();
    (out, left_out)
}

/// Characters of past examples a task is handed at most.
const TRACES_BUDGET: usize = 600;

/// What a task the 对话 started is handed to work from: the background from the conversation, what
/// Loop knows about the user, the 技能 it may read (the ones installed in 设置) and the 流程 (saved,
/// shown on the phone, the ones that come with Loop). Both are `(id, name, description)`, and both are read with
/// `use_skill`. Everything in it is fixed when the task starts, so the model's context does not change from
/// step to step (the provider's prompt cache keeps it). `prefs` is what [`prefs_for`] gave, `left_out` how many it did not.
/// `traces` are how tasks like this one were done before and worked (`trace::similar`), as an example only.
pub fn compose_brief(background: &str, prefs: &[String], left_out: usize, skills: &[(String, String, String)], flows: &[(String, String, String)], traces: &[crate::trace::Trace]) -> String {
    let mut out: Vec<String> = vec![];
    let background = clip(background.trim(), 1500);
    if !background.is_empty() {
        out.push(format!("对话里的背景：{background}"));
    }
    if !prefs.is_empty() {
        out.push("关于用户（办事时照着来）：".into());
        out.extend(prefs.iter().map(|p| format!("- {p}")));
        if left_out > 0 {
            out.push(format!("（还有 {left_out} 条关于用户的没有带上，和这件事关系不大；拿不准某件事该不该做，问用户。）"));
        }
    }
    if !skills.is_empty() {
        out.push("可以先读的技能（用 use_skill，参数是 id；和这件事无关的别读）：".into());
        out.extend(skills.iter().take(20).map(|(id, name, desc)| format!("- {id}「{name}」：{}", clip(desc.trim(), 80))));
    }
    if !flows.is_empty() {
        out.push("可以参考的流程（在手机上办成过的做法；用 use_skill 读它的步骤，参数是 id；元素按文字找，别照抄坐标；和这件事无关的别读）：".into());
        out.extend(flows.iter().take(20).map(|(id, name, desc)| format!("- {id}「{name}」：{}", clip(desc.trim(), 80))));
    }
    if !traces.is_empty() {
        out.push("以前办成过的类似的事（只供参考：界面可能变了，里面的具体内容属于那一次，别照搬）：".into());
        let mut left = TRACES_BUDGET;
        for t in traces {
            let apps: Vec<&str> = t.apps.iter().map(|a| app_name(a)).collect();
            let line = clip(&format!("- 「{}」（{}）：{}", t.goal, apps.join("、"), t.steps.join(" → ")), 300);
            let n = line.chars().count();
            if n > left {
                break;
            }
            left -= n;
            out.push(line);
        }
    }
    out.join("\n")
}

fn kind_of(text: &str) -> AskKind {
    if text.contains("验证") {
        AskKind::Verify
    } else if text.contains("付") || text.contains("支付") {
        AskKind::Pay
    } else if text.contains("人脸") || text.contains("刷脸") {
        AskKind::Face
    } else {
        AskKind::Login
    }
}

#[allow(clippy::too_many_arguments)]
async fn work<P: Phone, A: Agent + ?Sized>(
    store: &Store,
    agent: &A,
    gw: &Gateway<P>,
    ctl: &Ctl,
    e: &mut Errand,
    log: &mut RunLog<'_>,
    opts: &Opts,
    map: &mut crate::pagemap::PageMap,
    changed: &(dyn Fn(&Errand) + Send + Sync),
) -> Result<Pause> {
    let act = |a: Action| async move { gw.act(&a).await };
    let explore = e.mode == "explore";
    // Apps whose playbook was looked for already (looking reads the files).
    let mut playbook_looked: std::collections::HashSet<String> = Default::default();
    if e.history.is_empty() {
        // Start in the app the task names, else on whatever the phone shows. An app that is already open is
        // used as it is: what is on its screen is where the task goes on from, not a reason to start over.
        // A dark screen shows nothing to work on: turn it on first (a lock screen without a password is cleared too).
        if gw.phone_ref().wake().await.unwrap_or(false) {
            e.history.push(json!({ "action": { "kind": "observe" }, "result": "ok；手机屏幕是灭的，已经点亮" }));
        }
        match &e.app {
            Some(app) => {
                // Asked of the phone itself, not through the gateway: a login screen in front would freeze the gateway here, and the task must meet it in its own loop (as 需要你).
                let open = gw.phone_ref().observe(ObserveMode::Tree).await.is_in_foreground(app);
                if open {
                    e.history.push(json!({ "action": { "kind": "launch", "package": app }, "result": "ok；这个 App 已经在前台，没有重新打开，在当前页面接着做" }));
                    e.steps.push(format!("已在{}", app_name(app)));
                } else {
                    let _ = act(Action::Stop { package: app.clone() }).await;
                    act(Action::Launch { package: app.clone() }).await.map_err(|x| anyhow!("{x}"))?;
                    e.history.push(json!({ "action": { "kind": "launch", "package": app }, "result": "ok" }));
                    e.steps.push(format!("打开{}", app_name(app)));
                    tokio::time::sleep(opts.launch_wait).await;
                }
            }
            None => {
                // No app named: start from what the phone shows. The user may have opened the very page the task is about,
                // and going home first threw that away. The model goes home itself when it needs to.
                e.history.push(json!({ "action": { "kind": "observe" }, "result": "ok；没有指定 App，从手机现在的屏幕开始，没有回桌面" }));
            }
        }
        save(store, e)?;
        changed(e);
    }

    let mut stall = Stall::default();
    let mut circles = Circles::default();
    let mut wander = Wander::default();
    let mut swipes = Swipes::default();
    // Steps at the last progress check; a swipe was refused and the next look should say what is read (so the model has
    // something to finish with).
    let mut checked_at = 0usize;
    let mut progress_now = false;
    // Where in the history the model was last told it was going round (by [`Circles`] or [`Wander`]): until it has searched
    // the web after that, the next step is the search (`mustSearch`).
    let mut stuck_at: Option<usize> = None;
    let mut calls = 0u32;
    // Calls in a row that added no step, and how many steps there were when the count began.
    let mut idle = 0u32;
    let mut steps_seen = e.steps.len();
    let mut blind = 0u32;
    // Popups closed by the rules (popup.rs) so far: a screen that keeps throwing them is left to the model.
    let mut popups = 0u32;
    let mut verifies = 0u32;
    // The screen the model last acted on.
    let mut prev: Option<loop_device::uitree::UiTree> = None;
    while opts.max_steps.is_none_or(|m| (e.steps.len() as u32) < m) {
        // Refused actions, looks and waits use a call but add no step: the task ends when that goes on too long.
        if e.steps.len() > steps_seen {
            steps_seen = e.steps.len();
            idle = 0;
        }
        if idle >= MAX_IDLE_CALLS {
            break;
        }
        if ctl.stop.load(Ordering::SeqCst) {
            return stopped(store, e);
        }
        let mut obs = match gw.observe(ObserveMode::Both).await {
            Ok(o) => o,
            Err(GateError::HumanOnly(h)) => {
                match need_you(store, gw, ctl, e, log, opts, h.kind, &format!("手机上出现了「{}」，要你本人处理：接管手机处理好，再交还给 Loop。", h.word), changed).await? {
                    Some(p) => return Ok(p),
                    None => continue,
                }
            }
            Err(GateError::TakenOver) => {
                match paused(store, gw, ctl, e, opts, changed).await? {
                    Some(p) => return Ok(p),
                    None => continue,
                }
            }
            Err(x) => bail!("看不到手机屏幕：{x}"),
        };
        let (mut tree, screen_only) = match obs.tree.clone() {
            Some(t) => {
                blind = 0;
                (t, false)
            }
            None => {
                // No steps are used up here, so without a limit a phone that never answers keeps this loop turning.
                blind += 1;
                // The structure failed but the screen came: a screenshot is enough to read the answer off it.
                let can_look = obs.screenshot.is_some();
                if if can_look { blind > BLIND_SHOT_LIMIT } else { blind >= BLIND_TRIES } {
                    let why = if crate::phone::observation_lost(&obs, ObserveMode::Both) {
                        "手机连不上了，等了一会儿也没有恢复".to_string()
                    } else {
                        format!("读不到手机界面：{}", obs.tree_error.as_deref().map(|x| clip(x, 80)).unwrap_or_else(|| "没有返回".into()))
                    };
                    e.status = "failed".into();
                    e.error = Some(why.clone());
                    say(store, e, &format!("没办成：{why}{}", last_seen_tail(e)), "failed", json!({}))?;
                    return Ok(Pause::Over);
                }
                if blind == 1 {
                    e.history.push(json!({ "action": { "kind": "observe" }, "result": "界面结构读取失败" }));
                    // The phone may have gone dark in the middle of the task: light it, then look again.
                    if gw.phone_ref().wake().await.unwrap_or(false) {
                        if let Some(h) = e.history.last_mut() {
                            h["result"] = json!("界面结构读取失败；手机屏幕灭了，已经点亮");
                        }
                        continue;
                    }
                }
                if !can_look {
                    tokio::time::sleep(opts.settle).await;
                    continue;
                }
                (loop_device::uitree::UiTree::default(), true)
            }
        };
        let mut lines = tree.to_lines();
        // The screen still shows what it showed before the action: look again a moment later before taking it for "nothing happened".
        let mut again = if screen_only { 0 } else { looks_again(prev.as_ref(), e.history.last(), &lines) };
        while again > 0 && !ctl.stop.load(Ordering::SeqCst) {
            again -= 1;
            tokio::time::sleep(opts.settle).await;
            // A look that fails here is not handled here: the next turn of the loop looks again and handles it.
            let Ok(next) = gw.observe(ObserveMode::Both).await else { break };
            let Some(t) = next.tree.clone() else { break };
            let l = t.to_lines();
            let moved = l != lines;
            (obs, tree, lines) = (next, t, l);
            if moved {
                break;
            }
        }
        // What the last action did, said plainly in its result (a switch now off, the text in a box). Not across a look
        // with no structure: there is nothing to compare with, and the screen before it is no longer the one before this.
        if let (Some(before), Some(last), false) = (prev.as_ref(), e.history.last_mut(), screen_only) {
            let acted = matches!(last["action"]["kind"].as_str(), Some("tap" | "tap_at" | "long_press" | "swipe" | "input" | "back" | "launch" | "home"));
            if acted && last["result"].as_str().is_some_and(|r| r.starts_with("ok")) && last.get("effect").is_none() {
                let fx = crate::effect::effect(before, &tree).or_else(|| {
                    // Something moved that the tree has no words for (a slider, a progress bar).
                    (before.to_lines() != lines).then(|| "有细微变化，但看不出具体是什么（可能是滑块、进度这类看不到数值的东西）".to_string())
                });
                if let Some(fx) = fx {
                    last["result"] = json!(format!("{}；屏幕变化：{fx}", last["result"].as_str().unwrap_or("ok")));
                    last["effect"] = json!(true);
                }
            }
        }
        prev = if screen_only { None } else { Some(tree.clone()) };
        if !screen_only {
            let done = e.history.last().filter(|h| h["result"].as_str().is_some_and(|r| r.starts_with("ok"))).and_then(|h| h["action"]["kind"].as_str());
            swipes.look(&tree, done);
        }
        if !screen_only && stall.see(&lines, &mut e.history) {
            let _ = act(Action::Back).await;
            tokio::time::sleep(opts.settle).await;
            continue;
        }
        // Exploring: the map of pages, and a word when the model walks back into a page it was in over and over.
        if explore && !screen_only {
            // What the model noted about the screen it last acted on is what the page it left was.
            if let Some(said) = e.history.last().and_then(|h| h["screenSummary"].as_str()) {
                map.describe_current(said);
            }
            let via = e.history.last().filter(|h| h["result"].as_str().is_some_and(|r| r.starts_with("ok"))).and_then(|_| e.steps.last().cloned());
            let seen = map.see(&tree, via.as_deref());
            if !seen.new && !seen.unchanged && seen.visits >= REVISITS {
                if let Some(last) = e.history.last_mut() {
                    let was = String::from(last["result"].as_str().unwrap_or("ok"));
                    last["result"] = json!(format!("{was}；这个页面已经是第 {} 次回来：前面都看过了，别再重复进入。去没看过的入口，或者这条路探完了就换一条；路径够了就 done", seen.visits));
                }
            }
        }
        // A popup every app throws (an update, a rating, the youth mode): closed by fixed rules, before the model spends a step on it.
        if !screen_only && popups < POPUPS_MAX {
            if let Some(p) = crate::popup::find(&tree, &e.goal) {
                if gw.act(&Action::Tap { x: p.x, y: p.y }).await.is_ok() {
                    popups += 1;
                    let said = format!("关掉了{}弹窗「{}」", p.kind, clip(&p.button, 12));
                    e.history.push(json!({ "action": { "kind": "popup", "text": p.button }, "result": format!("ok；{said}") }));
                    e.steps.push(said);
                    save(store, e)?;
                    changed(e);
                    tokio::time::sleep(opts.settle).await;
                    continue;
                }
            }
        }
        // First time in an app: what Loop learned about it before.
        if opts.learn {
            if let Some(pkg) = tree.package().filter(|p| !crate::teach::is_launcher(p)).map(String::from) {
                let shown = e.history.iter().any(|h| h["action"]["kind"] == "app_notes" && h["action"]["package"] == pkg.as_str());
                if !shown {
                    let notes = crate::appnotes::for_task(store, &pkg, &e.goal).unwrap_or_default();
                    if !notes.is_empty() {
                        let ids: Vec<String> = notes.iter().map(|m| m.id.clone()).collect();
                        let _ = crate::memory::touch(store, &ids);
                        e.history.push(json!({ "action": { "kind": "app_notes", "package": pkg }, "result": crate::appnotes::note_text(&pkg, &notes), "notes": ids }));
                    }
                }
            }
        }
        // First time in an app: the playbook for this kind of task, if there is one. Written out in full: the model follows it.
        if let Some(pkg) = tree.package().filter(|p| !crate::teach::is_launcher(p)) {
            let in_history = e.history.iter().any(|h| h["action"]["kind"] == "playbook" && h["action"]["package"] == pkg);
            if playbook_looked.insert(String::from(pkg)) && !in_history {
                if let Some(pb) = crate::playbook::for_errand(&opts.playbooks, pkg, &e.goal) {
                    let st = crate::playbook::state(&opts.playbooks, &pb.id);
                    e.history.push(json!({ "action": { "kind": "playbook", "package": pkg, "id": pb.id }, "result": crate::playbook::prompt_text(&pb, &st, opts.research) }));
                } else if opts.research && !e.history.iter().any(|h| h["action"]["kind"] == "app_notes" && h["action"]["package"] == pkg) {
                    // Nothing is known about doing this here: the model is told where it can learn, once, instead of guessing its way through.
                    e.history.push(json!({ "action": { "kind": "howto_hint", "package": pkg }, "result": "Loop 还没有记过在这个 App 里办这类事的做法。不会怎么走、或者走不通的时候，用 web_search 搜教程（关键词：App 名 + 要办的事），读一两篇，再回到屏幕上做；办成后会把走通的路记成做法。" }));
                }
            }
        }
        let (w, h) = png_size(obs.screenshot.as_deref()).unwrap_or((1080, 1920));
        let thin = wants_screenshot(&tree, stall.stuck(), w, h);
        let image = if thin { obs.screenshot.as_deref().and_then(|p| model_image(p).ok()) } else { None };
        let scale = image.as_ref().map(|(_, s)| *s).unwrap_or(1.0);
        // How far the task has got, said by something that is not doing it: a model that cannot tell it has read all there is
        // goes on swiping and opening the same page. Only a task that reads and that is checked (not an exploration).
        let due = e.steps.len() >= PROGRESS_FROM && e.steps.len() >= checked_at + PROGRESS_EVERY || progress_now && e.steps.len() >= checked_at + 3;
        progress_now = false;
        if opts.verify && !explore && !screen_only && due {
            checked_at = e.steps.len();
            let t1 = Instant::now();
            let preq = json!({ "goal": e.goal, "history": e.history, "tree": lines });
            match agent.call("errand_progress", preq).await.and_then(|v| serde_json::from_value::<Progress>(v).context("bad errand_progress reply")) {
                Ok(p) => {
                    e.cost_cny += p.cost_cny;
                    if !p.model.is_empty() {
                        log.ledger("errand", &p.model, p.usage.as_ref(), p.cost_cny, t1.elapsed().as_millis() as u64)?;
                    }
                    e.history.push(json!({ "action": { "kind": "progress" }, "result": p.note() }));
                }
                Err(x) => log::warn!("errand progress: {x:#}"),
            }
        }
        let must_search = opts.research && stuck_at.is_some_and(|i| !e.history.iter().skip(i + 1).any(is_web_search));
        let req = json!({
            "goal": e.goal,
            "app": e.app,
            "allow": e.allow,
            "apps": opts.apps,
            "history": e.history,
            "tree": lines,
            "screenOnly": screen_only,
            "screenshotB64": image.as_ref().map(|(j, _)| base64::engine::general_purpose::STANDARD.encode(j)),
            "screenshotMime": image.as_ref().map(|_| "image/jpeg"),
            "screenW": (w as f64 / scale).round() as u32,
            "screenH": (h as f64 / scale).round() as u32,
            "stepsLeft": opts.max_steps.map(|m| m.saturating_sub(e.steps.len() as u32)),
            // External tools (MCP) switched on for tasks on the phone, read fresh each step.
            "mcp": crate::settings::load(&crate::settings::path()).ok().map(|s| crate::ext_plugin::for_errand(&s, &crate::settings::path())).unwrap_or(Value::Null),
            "errandId": e.id,
            "phone": e.phone_id,
            "brief": e.brief,
            "mode": e.mode,
            "web": opts.research,
            "mustSearch": must_search,
        });
        let t0 = Instant::now();
        // A model answer that can't be read, or a hiccup on the way: try the step again before
        // giving up on the whole task.
        let mut tries = 0;
        let reply: StepReply = loop {
            tries += 1;
            match agent.call("errand_step", req.clone()).await.and_then(|v| serde_json::from_value(v).context("bad errand_step reply")) {
                Ok(r) => break r,
                Err(err) if tries < 3 && !ctl.stop.load(Ordering::SeqCst) => {
                    log::warn!("errand step, try {tries}: {err:#}");
                    tokio::time::sleep(opts.settle).await;
                }
                Err(err) => return Err(err),
            }
        };
        let model_ms = t0.elapsed().as_millis() as u64;
        calls += 1;
        idle += 1;
        e.cost_cny += reply.cost_cny;
        if !reply.model.is_empty() {
            log.ledger("errand", &reply.model, reply.usage.as_ref(), reply.cost_cny, model_ms)?;
        }
        let a = reply.action;
        let picked = a.node.and_then(|i| tree.nodes.get(i)).filter(|n| !n.bounds.is_empty());
        let selector = picked.and_then(|n| Selector::suggest_in(&tree, n));
        let target = a.node.and_then(|i| tap_target(&tree, i));
        let package = tree.package().map(String::from);
        // What was tapped, as the skill writer will need it: many list cards have no label or
        // usable id of their own (the title is inside), so a selector can't be suggested.
        let tapped = target.or(picked).map(|n| {
            let mut t = json!({ "class": n.short_class(), "clickable": n.clickable, "w": n.bounds.width(), "h": n.bounds.height(), "y": n.bounds.top, "inner": crate::selector::inner_text(&tree, n).map(|s| clip(&s, 30)) });
            // No selector of its own: one by kind and size, checked on this very screen.
            if selector.is_none() {
                if let Some((like, n)) = crate::selector::suggest_like(&tree, n) {
                    t["listSelector"] = json!(like);
                    t["listMatches"] = json!(n);
                }
            }
            t
        });
        let step_no = e.steps.len() + 1;
        let (cost, reason, intent) = (reply.cost_cny, a.reason.clone(), a.observation.clone());
        let rec = |log: &mut RunLog<'_>, action: Value, res: StepResult| {
            let r = StepRecord {
                step_path: format!("errand[{step_no}]"),
                intent: intent.clone(),
                method: Method::Ai,
                action,
                result: res,
                reason: reason.clone(),
                confidence: None,
                screenshot: None,
                ms: model_ms,
                cost_cny: cost,
            };
            if let Err(x) = log.step(&r) {
                log::warn!("errand log: {x:#}");
            }
        };
        // The page has shown everything it has: another swipe only bounces. Not done; the model is told there is no more.
        if !screen_only && a.kind == "swipe" && swipes.at_the_end() {
            swipes.told += 1;
            rec(log, json!({ "kind": "swipe", "blocked": "end" }), StepResult::Blocked);
            if swipes.told > SWIPE_WARNINGS {
                dead_end(store, e, opts, package.as_deref(), &a.observation, "反复往下滑，已经没有新内容");
                e.status = "failed".into();
                e.error = Some("反复做同一个动作，没有进展：页面已经到底还在滑".into());
                say(store, e, &format!("没办成：这一页已经到底了还在不停地滑，没有进展，先停下了。{}可以换个说法再交代一次。", last_seen_tail(e)), "failed", json!({}))?;
                return Ok(Pause::Over);
            }
            e.history.push(json!({ "action": a_json(&a), "result": format!("没有执行：这一页连着滑了 {SWIPES_DRY} 次都没有出现新内容，已经到底了（或者这一页本来就只有这些）。要读的就是屏幕上和已经读到的这些：用它们 done；读不到的项在 result 里写明「读不到」，别再滑，也别点进点出同一个东西想多读一点"), "screenSummary": a.observation }));
            progress_now = true;
            save(store, e)?;
            changed(e);
            continue;
        }
        // The same action on a screen that did not move, three times; or two taking turns: it is not done, the model is told, and
        // after it was told twice and still does it, the task ends instead of spending every step (and call) on it.
        // Not without the structure: the screen's text is empty then, every screen "the same"; the looks without it have their own limit.
        if !screen_only && !matches!(a.kind.as_str(), "done" | "give_up" | "ask" | "need_user" | "mcp_call" | "wait") {
            let at = target.or(picked).map(|n| n.bounds.center());
            let key = format!("{}|{:?}|{:?}|{:?}|{:?}", a.kind, at, a.text, a.dir, a.package);
            if circles.going_round(key, crate::explore::mask_clock(&lines)) {
                circles.told += 1;
                rec(log, json!({ "kind": a.kind, "blocked": "circles" }), StepResult::Blocked);
                if circles.told > CIRCLE_WARNINGS {
                    dead_end(store, e, opts, package.as_deref(), &a.observation, "反复做同一个动作，屏幕一直没变");
                    e.status = "failed".into();
                    e.error = Some("反复做同一个动作，没有进展".into());
                    say(store, e, &format!("没办成：反复做同一个动作，屏幕一直没有变化，先停下了。{}可以换个说法再交代一次。", last_seen_tail(e)), "failed", json!({}))?;
                    return Ok(Pause::Over);
                }
                e.history.push(json!({ "action": a_json(&a), "result": format!("没有执行：同一个动作在同一个界面上已经做了两次，屏幕没有变化（两个动作来回交替也算）。这条路走不通：换一个元素或入口、先返回上一级{}，确实办不到就 give_up", if opts.research { "，或者用 web_search 搜教程看别人怎么走" } else { "" }), "screenSummary": a.observation }));
                stuck_at = Some(e.history.len() - 1);
                save(store, e)?;
                changed(e);
                continue;
            }
        }
        // The same thing pressed on the same kind of page again and again, though the words on the screen differ each time (a
        // feed, a count): `Circles` does not see it. Not done; the model is told, and has to search for how it is done.
        if !screen_only && matches!(a.kind.as_str(), "tap" | "long_press" | "input") {
            let key = format!("{}|{}|{}", crate::pagemap::page_sig(&tree), a.kind, wander_key(&a, &tree, picked, target));
            if wander.going_round(key) {
                wander.told += 1;
                rec(log, json!({ "kind": a.kind, "blocked": "wander" }), StepResult::Blocked);
                if wander.told > WANDER_WARNINGS {
                    dead_end(store, e, opts, package.as_deref(), &a.observation, "反复点同一个入口，每次都回到原处");
                    e.status = "failed".into();
                    e.error = Some("反复做同一个动作，没有进展：在几个页面之间来回走".into());
                    say(store, e, &format!("没办成：一直在几个页面之间来回走（点同一个入口，返回，再点），没有进展，先停下了。{}可以换个说法再交代一次。", last_seen_tail(e)), "failed", json!({}))?;
                    return Ok(Pause::Over);
                }
                let search = if opts.research { "这一步先用 web_search 搜一次教程（关键词：App 名 + 要办的事 + 教程），照教程换一条路；" } else { "" };
                e.history.push(json!({ "action": a_json(&a), "result": format!("没有执行：同一种页面上你已经第 {WANDER_REPEATS} 次点同样的东西了，每次都回到原来的地方，没有进展。{search}不要再点它：换别的入口，或者用已经读到的内容 done；确实办不到就 give_up"), "screenSummary": a.observation }));
                stuck_at = Some(e.history.len() - 1);
                save(store, e)?;
                changed(e);
                continue;
            }
        }
        // Only the screenshot: whatever needs an element (tap, long press, drag, type into a box) cannot be aimed.
        // It costs a step, so a model that keeps asking runs out of them; the next look may have the structure again.
        if screen_only && matches!(a.kind.as_str(), "tap" | "tap_at" | "long_press" | "drag" | "input") {
            rec(log, json!({ "kind": a.kind }), StepResult::Blocked);
            e.history.push(json!({ "action": a_json(&a), "result": "现在读不出界面结构，只有截图：不能点、拖、输入（没有元素编号）。可以滑动、返回、回桌面；需要点什么就先按返回，回到列表这类不在播放视频的页面再读结构。读得到答案就 done", "screenSummary": a.observation }));
            e.steps.push("读不出界面，没法点".into());
            save(store, e)?;
            changed(e);
            continue;
        }
        let action = match a.kind.as_str() {
            "done" => {
                // Done with nothing to tell the user: that is not an answer.
                if a.result.as_deref().map(str::trim).unwrap_or("").is_empty() {
                    rec(log, json!({ "kind": "done" }), StepResult::Blocked);
                    e.history.push(json!({ "action": { "kind": "done" }, "result": "done 要给用户一个结果（result）：办成了什么，或者读到了什么。什么都没有写就别说办完了" }));
                    save(store, e)?;
                    changed(e);
                    continue;
                }
                let result = a.result.clone().unwrap_or_default();
                // A second look, by a checker that did not do the work: not done yet → go on.
                if opts.verify && !explore && verifies < VERIFY_TRIES {
                    verifies += 1;
                    let vreq = json!({ "goal": e.goal, "result": result, "history": e.history, "tree": lines, "screenshotB64": req["screenshotB64"], "screenshotMime": req["screenshotMime"] });
                    let t1 = Instant::now();
                    match agent.call("errand_verify", vreq).await.and_then(|v| serde_json::from_value::<Verdict>(v).context("bad errand_verify reply")) {
                        Ok(v) => {
                            e.cost_cny += v.cost_cny;
                            if !v.model.is_empty() {
                                log.ledger("errand", &v.model, v.usage.as_ref(), v.cost_cny, t1.elapsed().as_millis() as u64)?;
                            }
                            if v.verdict == "not_done" {
                                rec(log, json!({ "kind": "done", "verdict": v.verdict, "missing": v.missing }), StepResult::Blocked);
                                let missing = if v.missing.trim().is_empty() { "看不出已经办成".to_string() } else { v.missing.trim().to_string() };
                                e.history.push(json!({ "action": { "kind": "done", "result": clip(&result, 200) }, "result": format!("核验没通过：{missing}。接着把事情办完；确实办不到就 give_up") }));
                                // The user sees it in the steps too: Loop checked its own work.
                                e.steps.push(format!("核验：{}", clip(&missing, 16)));
                                save(store, e)?;
                                changed(e);
                                continue;
                            }
                        }
                        Err(x) => log::warn!("errand verify: {x:#}"),
                    }
                }
                rec(log, json!({ "kind": "done" }), StepResult::Ok);
                e.status = "done".into();
                e.result = Some(result.clone());
                e.question = None;
                let tail = if explore { "" } else { "\n\n要把这次的做法存成流程吗？以后一句话就能再做，也能定时做。" };
                say(store, e, &format!("{result}{tail}"), "done", json!({}))?;
                return Ok(Pause::Over);
            }
            "give_up" => {
                rec(log, json!({ "kind": "give_up" }), StepResult::Fail);
                // Kept in the history: this end is the model's own, which the notes it was shown answer for.
                e.history.push(json!({ "action": { "kind": "give_up" }, "result": a.reason }));
                e.status = "failed".into();
                e.error = Some(a.reason.clone());
                say(store, e, &format!("没办成：{}{}", a.reason, last_seen_tail(e)), "failed", json!({}))?;
                return Ok(Pause::Over);
            }
            "ask" => {
                rec(log, json!({ "kind": "ask", "text": a.text }), StepResult::Ok);
                let q = a.text.clone().filter(|t| !t.trim().is_empty()).unwrap_or_else(|| a.reason.clone());
                let options = a.options.clone().unwrap_or_default();
                match ask(store, ctl, gw, e, opts, json!({ "kind": "ask", "text": q, "options": options }), changed).await? {
                    Some(p) => return Ok(p),
                    None => continue,
                }
            }
            "need_user" => {
                rec(log, json!({ "kind": "need_user", "text": a.text }), StepResult::Ok);
                let what = a.text.clone().filter(|t| !t.trim().is_empty()).unwrap_or_else(|| a.reason.clone());
                match need_you(store, gw, ctl, e, log, opts, kind_of(&what), &format!("{what}\n接管手机处理好，再交还给 Loop；或者处理好了说一声。"), changed).await? {
                    Some(p) => return Ok(p),
                    None => continue,
                }
            }
            // A tap by the screenshot's pixels, for what the tree has no element for (the covers on a profile's grid have no
            // words). Only in a task that is read-only (nothing allowed that cannot be taken back; the model is offered the tool
            // under the same rule) and with a screenshot on this step. The gateway still holds a tap that lands on a known
            // submit button, by where it lands: without the structure it could not, which is why `screen_only` refuses it above.
            "tap_at" => {
                let (Some(px), Some(py)) = (a.x, a.y) else {
                    e.history.push(json!({ "action": a_json(&a), "result": "tap_at 要 x 和 y（截图里的像素）" }));
                    continue;
                };
                if !e.allow.is_empty() || image.is_none() {
                    e.history.push(json!({ "action": a_json(&a), "result": "这件事里不能按位置点：只有不涉及发送、关注这类动作的只读任务、并且这一步有截图时才行。有元素编号就用 tap" }));
                    continue;
                }
                let (x, y) = ((px * scale).round() as i32, (py * scale).round() as i32);
                if x < 0 || y < 0 || x >= w as i32 || y >= h as i32 {
                    e.history.push(json!({ "action": a_json(&a), "result": format!("位置在屏幕外：截图是 {}×{}，x、y 要在里面", (w as f64 / scale).round(), (h as f64 / scale).round()) }));
                    continue;
                }
                Action::Tap { x, y }
            }
            "tap" | "long_press" => match target {
                Some(n) => {
                    let (x, y) = n.bounds.center();
                    if a.kind == "tap" { Action::Tap { x, y } } else { Action::LongPress { x, y, ms: None } }
                }
                None => {
                    e.history.push(json!({ "action": a_json(&a), "result": "编号不存在或不可见，请从当前界面结构里选" }));
                    continue;
                }
            },
            // With the keyboard up (a text box has focus), a swipe through the middle of the
            // screen lands on it and swipe-types a word: keep it to the top part of the screen.
            // Hold an element and move it (a slider thumb): slow, and never into the screen
            // edges, where Android reads a swipe as back / home.
            "drag" => match picked.or(target) {
                Some(n) => {
                    let (cx, cy) = n.bounds.center();
                    let (ex, ey) = ((cx as f64 + a.dx.unwrap_or(0.0) / 100.0 * w as f64) as i32, (cy as f64 + a.dy.unwrap_or(0.0) / 100.0 * h as f64) as i32);
                    let edge = |v: i32, max: u32| v.clamp((max as f64 * 0.06) as i32, (max as f64 * 0.94) as i32);
                    Action::Swipe { x1: cx, y1: cy, x2: edge(ex, w), y2: edge(ey, h), ms: Some(1200) }
                }
                None => {
                    e.history.push(json!({ "action": a_json(&a), "result": "要拖哪个元素？给 node 编号" }));
                    continue;
                }
            },
            "swipe" if tree.nodes.iter().any(|n| n.focused && n.class.ends_with("EditText")) => swipe_above_keyboard(a.dir.as_deref(), w, h),
            "swipe" => swipe_for(a.dir.as_deref(), w, h),
            "input" => {
                // Exploring types into a search box and nowhere else: the other boxes take an address, a phone number, a message.
                if explore && !picked.is_some_and(|n| {
                    let l = format!("{} {} {}", n.text, n.desc, n.id).to_lowercase();
                    l.contains("搜索") || l.contains("search")
                }) {
                    e.history.push(json!({ "action": a_json(&a), "result": "摸索时只能在搜索框里输入；别的输入框（地址、手机号、留言）不动。" }));
                    continue;
                }
                if let Some(n) = picked {
                    let (x, y) = n.bounds.center();
                    if let Err(x) = gw.act(&Action::Tap { x, y }).await {
                        e.history.push(json!({ "action": a_json(&a), "result": format!("点不了输入框：{x}") }));
                        continue;
                    }
                    tokio::time::sleep(Duration::from_millis(500)).await;
                    // Typing replaces what the box held (else a retry ends up as「王五王五」), unless the model asked to add to it
                    // (a topic after the body: clearing would wipe the body it just wrote).
                    // When the box only shows its hint, the deletes do nothing.
                    let had = n.text.chars().count().min(CLEAR_MAX);
                    if a.append == Some(true) {
                        // The tap put the cursor where it landed; adding to the text means after its last character.
                        let _ = gw.act(&Action::Key { code: KEY_MOVE_END }).await;
                    } else if had > 0 && !n.password {
                        let _ = gw.act(&Action::Key { code: KEY_MOVE_END }).await;
                        for _ in 0..had {
                            let _ = gw.act(&Action::Key { code: KEY_DEL }).await;
                        }
                    }
                }
                Action::Text { text: a.text.clone().unwrap_or_default() }
            }
            "back" => Action::Back,
            "home" => Action::Home,
            "launch" => match a.package.clone().or_else(|| e.app.clone()) {
                // Already what the phone shows: no second start. It counts as a step, so a model that keeps asking for it runs out of steps instead of looping.
                Some(p) if obs.is_in_foreground(&p) => {
                    e.history.push(json!({ "action": a_json(&a), "result": "这个 App 已经在前台，不用再打开：直接在当前屏幕上操作" }));
                    e.steps.push(format!("已在{}", app_name(&p)));
                    save(store, e)?;
                    changed(e);
                    continue;
                }
                Some(p) => Action::Launch { package: p },
                None => {
                    e.history.push(json!({ "action": a_json(&a), "result": "没有包名：回桌面找 App 图标" }));
                    continue;
                }
            },
            // An external tool (MCP) the model used: it already ran in the model process, under the rules for
            // a task nobody watches. What it returned is the step's outcome; the phone is not touched.
            "mcp_call" => {
                let out = a.result.clone().unwrap_or_default();
                let failed = out.starts_with("出错：");
                let what = a.text.clone().unwrap_or_else(|| "用外部工具".into());
                rec(log, json!({ "kind": "mcp_call", "tool": a.tool, "text": what }), if failed { StepResult::Fail } else { StepResult::Ok });
                e.history.push(json!({ "action": { "kind": "mcp_call", "tool": a.tool, "args": a.args, "text": what }, "result": out, "screenSummary": a.observation }));
                e.steps.push(clip(&what, 24));
                save(store, e)?;
                changed(e);
                continue;
            }
            "wait" => {
                tokio::time::sleep(Duration::from_secs(2)).await;
                e.history.push(json!({ "action": a_json(&a), "result": "ok", "screenSummary": a.observation }));
                continue;
            }
            other => {
                e.history.push(json!({ "action": a_json(&a), "result": format!("不认识的动作 {other}") }));
                continue;
            }
        };
        // Submits the user allowed are granted when the gateway stops on them.
        let mut r = gw.act(&action).await;
        // A 公约 (the user's own rule, 设置 → 边界) comes before what the task was allowed: it is not asked about and not granted.
        // The model is told which one, so it does not try another way round and the user can find it.
        let mut chartered: Option<String> = None;
        // The button this action pressed that cannot be taken back (a granted one): recorded on the step, so what the
        // task really did (a note published) can be told later, not only that the task "ended".
        let mut committed: Option<String> = None;
        if let Err(GateError::CommitDenied { kind, .. }) = &r {
            match crate::charter::refuses_button(store, kind, package.as_deref()) {
                Ok(Some((_, why))) => chartered = Some(why),
                Ok(None) => {}
                Err(x) => log::warn!("charter: {x:#}"),
            }
            if chartered.is_none() && e.allow.contains(kind) {
                gw.grant(kind);
                let kind = kind.clone();
                r = gw.act(&action).await;
                if r.is_ok() {
                    committed = Some(kind);
                }
            }
        }
        let step_label = label(&a, &tree, picked, target);
        if let (Some(why), Err(GateError::CommitDenied { kind, .. })) = (&chartered, &r) {
            rec(log, serde_json::to_value(&action).unwrap_or_default(), StepResult::Blocked);
            let said = format!("没有点「{kind}」：你的公约不让（{why}）。这件事里别再点它，换个办法；办不成就告诉用户是这条公约挡住的。");
            e.history.push(json!({ "action": a_json(&a), "selector": selector, "result": said, "screenSummary": a.observation, "package": package }));
            e.steps.push(step_label);
            save(store, e)?;
            changed(e);
            tokio::time::sleep(opts.settle).await;
            continue;
        }
        let result = match r {
            Ok(_) => "ok".to_string(),
            Err(GateError::CommitDenied { kind, .. }) => {
                rec(log, serde_json::to_value(&action).unwrap_or_default(), StepResult::Blocked);
                if explore {
                    // Exploring does not press it: the button is noted as the gate of this page, and the model goes on from there.
                    map.gate(&kind);
                    let said = format!("探索里不点「{kind}」：这是收不回的一步，已记下它在这个页面。把页面上的内容（金额、收件信息、规格）读进 observation，然后换别的入口接着探；已经摸清了就 done");
                    e.history.push(json!({ "action": a_json(&a), "selector": selector, "result": said, "screenSummary": a.observation, "package": package }));
                    e.steps.push(step_label);
                    save(store, e)?;
                    changed(e);
                    tokio::time::sleep(opts.settle).await;
                    continue;
                }
                e.history.push(json!({ "action": a_json(&a), "selector": selector, "result": format!("系统拦下了：点「{kind}」要先问用户"), "screenSummary": a.observation }));
                // What the user is about to say yes to, read off the screen: an order's lines and amount, the text that goes out.
                let preview = commit_preview(&kind, &tree);
                let q = json!({ "kind": "commit", "word": kind, "text": format!("要点「{kind}」吗？（{}）{preview}", a.reason), "options": ["点", "不点"] });
                match ask(store, ctl, gw, e, opts, q, changed).await? {
                    Some(p) => return Ok(p),
                    None => continue,
                }
            }
            Err(GateError::HumanOnly(h)) => {
                match need_you(store, gw, ctl, e, log, opts, h.kind, &format!("手机上出现了「{}」，要你本人处理：接管手机处理好，再交还给 Loop。", h.word), changed).await? {
                    Some(p) => return Ok(p),
                    None => continue,
                }
            }
            Err(GateError::TakenOver) => {
                match paused(store, gw, ctl, e, opts, changed).await? {
                    Some(p) => return Ok(p),
                    None => continue,
                }
            }
            Err(x) => format!("失败：{x}"),
        };
        rec(log, serde_json::to_value(&action).unwrap_or_default(), if result == "ok" { StepResult::Ok } else { StepResult::Blocked });
        let mut item = json!({ "action": a_json(&a), "selector": selector, "result": result, "screenSummary": a.observation, "package": package });
        if matches!(a.kind.as_str(), "tap" | "long_press" | "input") {
            item["tapped"] = json!(tapped);
        }
        if let Some(k) = committed {
            item["committed"] = json!(k);
        }
        e.history.push(item);
        e.steps.push(step_label);
        save(store, e)?;
        changed(e);
        tokio::time::sleep(if a.kind == "launch" { opts.launch_wait } else { opts.settle }).await;
    }
    let steps_spent = opts.max_steps.is_some_and(|m| e.steps.len() as u32 >= m);
    e.status = "failed".into();
    if steps_spent {
        e.error = Some("步数用完了，还没办完".into());
        say(store, e, &format!("做了 {} 步还没办完，先停下了。{}可以换个说法再交代一次。", e.steps.len(), last_seen_tail(e)), "failed", json!({}))?;
    } else {
        e.error = Some("来回试了很多次，还没办成".into());
        say(store, e, &format!("试了 {calls} 次，最后连续 {MAX_IDLE_CALLS} 次没有进展，只做成 {} 步，还没办完，先停下了。{}可以换个说法再交代一次。", e.steps.len(), last_seen_tail(e)), "failed", json!({}))?;
    }
    Ok(Pause::Over)
}

/// What the task last knew about the screen, from the notes it made as it went (what each screen was, in a few words),
/// oldest first. A task that fails after it already found something should not take that with it.
pub fn last_seen(e: &Errand) -> Vec<String> {
    let mut out: Vec<String> = vec![];
    for h in e.history.iter().rev() {
        let Some(s) = h["screenSummary"].as_str().map(str::trim).filter(|s| !s.is_empty()) else { continue };
        let s = clip(s, 100);
        if out.last() != Some(&s) {
            out.push(s);
        }
        if out.len() >= 4 {
            break;
        }
    }
    out.reverse();
    out
}

/// `last_seen` as the tail of a failure message (nothing when there is nothing).
fn last_seen_tail(e: &Errand) -> String {
    let seen = last_seen(e);
    if seen.is_empty() { String::new() } else { format!("\n\n办到这里时屏幕上最后记下的：{}", seen.join("；")) }
}

/// The goal, short, for reasons and labels.
pub(crate) fn clip_goal(goal: &str) -> String {
    clip(goal, 20)
}

/// What the user needs to see before they say yes to a button that cannot be taken back, read off the screen as it is:
/// for a payment the lines with amounts, address and delivery; for a publish or a send the text that goes out. Empty when
/// nothing is found (or the button is something else, a like needs no preview).
fn commit_preview(kind: &str, tree: &loop_device::uitree::UiTree) -> String {
    const PAY: [&str; 10] = ["支付", "付款", "购买", "立即购买", "确认支付", "提交订单", "立即支付", "去支付", "确认下单", "提交"];
    const SEND: [&str; 7] = ["发送", "发布", "发表", "发笔记", "评论", "转发", "分享"];
    const MONEY: [&str; 10] = ["¥", "￥", "合计", "实付", "应付", "共", "送达", "配送", "地址", "店"];
    let mut lines: Vec<String> = vec![];
    fn add(lines: &mut Vec<String>, t: &str, max: usize) {
        let t = t.trim();
        if !t.is_empty() && !lines.iter().any(|l| l == t) {
            lines.push(clip(t, max));
        }
    }
    if PAY.contains(&kind) {
        for n in tree.interesting() {
            for t in [n.text.as_str(), n.desc.as_str()] {
                if t.chars().count() <= 40 && MONEY.iter().any(|m| t.contains(m)) {
                    add(&mut lines, t, 40);
                }
            }
            if lines.len() >= 8 {
                break;
            }
        }
    } else if SEND.contains(&kind) {
        for n in tree.interesting().filter(|n| n.class.ends_with("EditText") || n.text.chars().count() >= 8) {
            if !n.password {
                add(&mut lines, &n.text, 80);
            }
            if lines.len() >= 3 {
                break;
            }
        }
    }
    if lines.is_empty() { String::new() } else { format!("\n当前页面上：{}", lines.join(" ｜ ")) }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PlaybookReply {
    /// The whole playbook file: the head and the body.
    markdown: String,
    #[serde(default)]
    cost_cny: f64,
    #[serde(default)]
    model: String,
    usage: Option<Usage>,
}

/// Tools of the model process that only read the web: what they bring is information, not something a skill could replay.
const WEB_TOOLS: [&str; 2] = ["web_search", "fetch_page"];

fn is_web_call(h: &Value) -> bool {
    h["action"]["kind"] == "mcp_call" && h["action"]["tool"].as_str().is_some_and(|t| WEB_TOOLS.contains(&t))
}

/// Whether this step searched the web (reading a page is not searching).
fn is_web_search(h: &Value) -> bool {
    h["action"]["kind"] == "mcp_call" && h["action"]["tool"] == "web_search"
}

/// A task that went round and was stopped leaves a note for the next one in this app: where it went round. Written without
/// the model (the one that went round is not the one to say why) and counted like any note: shown to a task that fails the
/// same way, it is retired ([`crate::appnotes::outcome`]).
fn dead_end(store: &Store, e: &Errand, opts: &Opts, package: Option<&str>, page: &str, what: &str) {
    let Some(pkg) = package.filter(|p| opts.learn && !crate::teach::is_launcher(p)) else { return };
    let page = clip(page.trim(), 12);
    let page = if page.is_empty() { String::from("同一个页面") } else { page };
    let text = format!("办「{}」时，在「{page}」{what}，没有进展：别再走这条路，换别的入口，或先上网搜教程", clip_goal(&e.goal));
    let lesson = crate::appnotes::Lesson { app: String::from(pkg), text, topic: Some(String::from("走不通")), replaces: None, aliases: vec![] };
    if let Err(x) = crate::appnotes::learn(store, &e.id, &e.goal, &[String::from(pkg)], &[lesson]) {
        log::warn!("errand {}: dead-end note: {x:#}", e.id);
    }
}

/// Whether the task looked something up on the web.
fn researched(e: &Errand) -> bool {
    e.history.iter().any(is_web_call)
}

/// The pages the task opened, and the addresses its searches gave: the only places a playbook learned from the web may say
/// it read something.
fn web_pages(e: &Errand) -> Vec<String> {
    static URL: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| regex::Regex::new(r#"https?://[^\s"'<>）)\]】，,。]+"#).expect("a fixed pattern"));
    let re = &*URL;
    let mut out: Vec<String> = vec![];
    for h in e.history.iter().filter(|h| is_web_call(h)) {
        let opened = h["action"]["args"]["url"].as_str().into_iter().map(String::from);
        let seen = re.find_iter(h["result"].as_str().unwrap_or_default()).map(|m| String::from(m.as_str()));
        for u in opened.chain(seen) {
            if !out.contains(&u) {
                out.push(u);
            }
        }
    }
    out
}

/// After a task that explored, or that looked something up on the web and got it done: the model writes what worked as a
/// playbook (from the map of pages, the steps, what was read), kept for the next task of this kind. A task that did the thing
/// for real counts as one success for it at once; an exploration did not do anything. Best effort, like the notes: a failure
/// here does not change how the task ended, but the thread says so.
async fn write_playbook<A: Agent + ?Sized>(store: &Store, agent: &A, e: &mut Errand, log: &mut RunLog<'_>, opts: &Opts, map: &crate::pagemap::PageMap) {
    let web = researched(e);
    let origin = if web { crate::playbook::Origin::Web } else { crate::playbook::Origin::Explored };
    let what = if e.mode == "explore" { "摸索完了" } else { "办成了" };
    let apps = apps_used(e);
    if apps.is_empty() || (!web && map.is_empty()) {
        learn_step(log, Method::Auto, StepResult::Skip, json!({ "apps": apps, "pages": map.len() }), String::from("没有写做法：没进过 App，或没有读到界面"), 0);
        return;
    }
    let pages = web_pages(e);
    let known: Vec<Value> = crate::playbook::all(&opts.playbooks).iter().filter(|p| apps.contains(&p.app)).map(|p| json!({ "id": p.id, "title": p.title, "app": p.app, "keywords": p.keywords })).collect();
    let history: Vec<&Value> = e.history.iter().filter(|h| !matches!(h["action"]["kind"].as_str(), Some("app_notes" | "playbook" | "howto_hint"))).collect();
    let req = json!({ "goal": e.goal, "apps": apps, "result": e.result, "history": history, "map": map.to_json(), "known": known, "origin": if web { "web" } else { "explore" }, "sources": pages });
    let t0 = Instant::now();
    let got = agent.call("errand_playbook", req).await.and_then(|v| serde_json::from_value::<PlaybookReply>(v).context("bad errand_playbook reply"));
    let ms = t0.elapsed().as_millis() as u64;
    let r = match got {
        Ok(r) => r,
        Err(x) => {
            log::warn!("errand playbook: {x:#}");
            log.ai_failed(ms);
            learn_step(log, Method::Ai, StepResult::Fail, json!({ "apps": apps }), format!("写做法失败：{x:#}"), ms);
            let _ = say(store, e, &format!("{what}，但没能把走通的路写成做法：{x:#}"), "playbook", json!({}));
            return;
        }
    };
    e.cost_cny += r.cost_cny;
    if !r.model.is_empty() {
        let _ = log.ledger("errand", &r.model, r.usage.as_ref(), r.cost_cny, ms);
    }
    match crate::playbook::save_generated(&opts.playbooks, &r.markdown, origin, &pages) {
        Ok(pb) => {
            log::info!("errand {}: wrote playbook {}", e.id, pb.id);
            learn_step(log, Method::Ai, StepResult::Ok, json!({ "apps": apps, "playbook": pb.id, "pages": map.len(), "sources": pb.sources }), format!("存成做法「{}」", pb.title), ms);
            let note = if web {
                if let Err(x) = crate::playbook::record_outcome(&opts.playbooks, &pb.id, true) {
                    log::warn!("playbook outcome: {x:#}");
                }
                format!("这件事不是现成会的：查了网上的教程（{} 个网页），按它办成了。已把走通的路记成做法「{}」，下次直接照着走；不想留，对我说「忘掉这份做法」（id：{}）。", pb.sources.len(), pb.title, pb.id)
            } else {
                format!("摸索完了，把走通的路存成了做法「{}」。下次办这类事会照着它走；它还没在真机上办成过，办成一次以后才算验证过。", pb.title)
            };
            let _ = say(store, e, &note, "playbook", json!({ "playbookId": pb.id }));
            // The 对话 that started it reads this too: the next task can name the playbook.
            e.result = Some(format!("{}\n\n（已存成做法「{}」，id：{}）", e.result.as_deref().unwrap_or_default(), pb.title, pb.id));
        }
        Err(x) => {
            log::warn!("errand playbook not kept: {x:#}");
            learn_step(log, Method::Ai, StepResult::Fail, json!({ "apps": apps }), format!("做法不合要求，没有存：{x:#}"), ms);
            let _ = say(store, e, &format!("{what}，但模型写的做法不合要求，没有存下：{x:#}"), "playbook", json!({}));
        }
    }
}

/// Apps the errand worked in (not the home screen), in order of first use.
fn apps_used(e: &Errand) -> Vec<String> {
    let mut out: Vec<String> = vec![];
    for h in &e.history {
        if let Some(p) = h["package"].as_str().or_else(|| (h["action"]["kind"] == "launch").then(|| h["action"]["package"].as_str()).flatten()) {
            if !crate::teach::is_launcher(p) && !out.iter().any(|o| o == p) {
                out.push(p.to_string());
            }
        }
    }
    out
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LessonsReply {
    #[serde(default)]
    lessons: Vec<crate::appnotes::Lesson>,
    #[serde(default)]
    cost_cny: f64,
    #[serde(default)]
    model: String,
    usage: Option<Usage>,
    /// What the task found wrong or missing in the playbooks it was given: `(playbook id, note)`.
    #[serde(default)]
    playbook_notes: Vec<PlaybookNote>,
}

#[derive(Debug, Deserialize)]
struct PlaybookNote {
    id: String,
    text: String,
}

/// What happened to the App 经验库 after an errand, written to its run as a step (`learn`): a task that taught nothing
/// says why, instead of leaving it to a log line nobody reads.
fn learn_step(log: &mut RunLog<'_>, method: Method, result: StepResult, action: Value, reason: String, ms: u64) {
    let _ = log.step(&StepRecord { step_path: "learn".into(), intent: "记下 App 经验".into(), method, action, result, reason, confidence: None, screenshot: None, ms, cost_cny: 0.0 });
}

/// After an errand: count its outcome for the notes it was shown, and keep what it taught.
/// Best effort: a failure here never changes how the errand ended.
async fn learn_from<A: Agent + ?Sized>(store: &Store, agent: &A, e: &mut Errand, log: &mut RunLog<'_>, opts: &Opts) {
    let shown: Vec<String> = e
        .history
        .iter()
        .filter(|h| h["action"]["kind"] == "app_notes")
        .flat_map(|h| h["notes"].as_array().cloned().unwrap_or_default())
        .filter_map(|v| v.as_str().map(String::from))
        .collect();
    // Only an end that says something about the notes counts (not a phone that could not be read). The playbooks the task
    // was given answer for it the same way.
    let used: Vec<String> = e.history.iter().filter(|h| h["action"]["kind"] == "playbook").filter_map(|h| h["action"]["id"].as_str().map(String::from)).collect();
    if let Some(ok) = crate::appnotes::outcome(&e.status, e.error.as_deref(), &e.history) {
        if let Err(x) = crate::appnotes::record_outcome(store, &shown, ok) {
            log::warn!("app notes outcome: {x:#}");
        }
        // An exploration did not do the task, so what it ended with proves nothing about the way it was told.
        for id in used.iter().filter(|_| e.mode != "explore") {
            if let Err(x) = crate::playbook::record_outcome(&opts.playbooks, id, ok) {
                log::warn!("playbook outcome: {x:#}");
            }
        }
        // An errand that worked is kept as an example for the next one like it (an exploration only reads: no example).
        if ok && e.mode != "explore" {
            if let Err(x) = crate::trace::record(store, e, &apps_used(e)) {
                log::warn!("errand trace: {x:#}");
            }
        }
    }
    let apps = apps_used(e);
    let model_steps = e.history.iter().filter(|h| h.get("tapped").is_some() || matches!(h["action"]["kind"].as_str(), Some("swipe" | "back"))).count();
    if apps.is_empty() || model_steps < 2 {
        let why = if apps.is_empty() { "这次没进过 App".to_string() } else { format!("只走了 {model_steps} 步，太短") };
        learn_step(log, Method::Auto, StepResult::Skip, json!({ "apps": apps, "modelSteps": model_steps }), format!("没有提炼：{why}"), 0);
        return;
    }
    let known = crate::appnotes::known(store, &apps).unwrap_or_default();
    let history: Vec<&Value> = e.history.iter().filter(|h| !matches!(h["action"]["kind"].as_str(), Some("app_notes" | "playbook"))).collect();
    let playbooks: Vec<Value> = used.iter().filter_map(|id| crate::playbook::get(&opts.playbooks, id)).map(|p| json!({ "id": p.id, "title": p.title, "text": clip(&p.body, 1500) })).collect();
    let req = json!({ "goal": e.goal, "status": e.status, "result": e.result, "error": e.error, "apps": apps, "history": history, "known": known, "playbooks": playbooks });
    let t0 = Instant::now();
    match agent.call("errand_lessons", req).await.and_then(|v| serde_json::from_value::<LessonsReply>(v).context("bad errand_lessons reply")) {
        Ok(r) => {
            e.cost_cny += r.cost_cny;
            for n in r.playbook_notes.iter().take(2).filter(|n| used.contains(&n.id)) {
                match crate::playbook::add_review(&opts.playbooks, &n.id, &n.text) {
                    Ok(kept) => log::info!("errand {}: review of playbook {} {}", e.id, n.id, if kept { "kept" } else { "already known" }),
                    Err(x) => log::warn!("playbook review: {x:#}"),
                }
            }
            if !r.model.is_empty() {
                let _ = log.ledger("errand", &r.model, r.usage.as_ref(), r.cost_cny, t0.elapsed().as_millis() as u64);
            }
            let ms = t0.elapsed().as_millis() as u64;
            match crate::appnotes::learn(store, &e.id, &e.goal, &apps, &r.lessons) {
                Ok(ids) => {
                    log::info!("errand {}: learned {} app notes", e.id, ids.len());
                    let why = match (ids.len(), r.lessons.len()) {
                        (0, 0) => "模型认为没有值得记的".to_string(),
                        (0, n) => format!("模型给了 {n} 条，都已经有了或不合要求"),
                        (n, _) => format!("记下 {n} 条"),
                    };
                    let result = if ids.is_empty() { StepResult::Skip } else { StepResult::Ok };
                    learn_step(log, Method::Ai, result, json!({ "apps": apps, "known": known.len(), "proposed": r.lessons.len(), "written": ids }), why, ms);
                }
                Err(x) => {
                    log::warn!("app notes: {x:#}");
                    learn_step(log, Method::Ai, StepResult::Fail, json!({ "apps": apps, "known": known.len() }), format!("写入失败：{x:#}"), ms);
                }
            }
        }
        Err(x) => {
            let ms = t0.elapsed().as_millis() as u64;
            log::warn!("errand lessons: {x:#}");
            log.ai_failed(ms);
            learn_step(log, Method::Ai, StepResult::Fail, json!({ "apps": apps, "known": known.len() }), format!("提炼失败：{x:#}"), ms);
        }
    }
}

fn a_json(a: &ModelAction) -> Value {
    json!({ "kind": a.kind, "node": a.node, "dir": a.dir, "text": a.text, "package": a.package, "dx": a.dx, "dy": a.dy, "x": a.x, "y": a.y })
}

fn stopped(store: &Store, e: &mut Errand) -> Result<Pause> {
    close_asks(store, e)?;
    e.status = "stopped".into();
    e.question = None;
    say(store, e, &format!("好，停下了（做了 {} 步）。", e.steps.len()), "stopped", json!({}))?;
    Ok(Pause::Over)
}

/// Ask the user in the thread and wait. `None`: answered, go on. `Some`: stopped or let go.
async fn ask<P: Phone>(
    store: &Store,
    ctl: &Ctl,
    gw: &Gateway<P>,
    e: &mut Errand,
    opts: &Opts,
    q: Value,
    changed: &(dyn Fn(&Errand) + Send + Sync),
) -> Result<Option<Pause>> {
    e.status = "asking".into();
    e.question = Some(q.clone());
    say(store, e, q["text"].as_str().unwrap_or("？"), "ask", json!({ "options": q["options"] }))?;
    save(store, e)?;
    changed(e);
    match wait_user(ctl, gw.takeover(), opts.wait_user, false).await {
        Wait::Answered(a) => {
            take_answer(e, &a);
            save(store, e)?;
            changed(e);
            Ok(None)
        }
        Wait::Stopped => stopped(store, e).map(Some),
        Wait::TimedOut | Wait::Released => Ok(Some(Pause::LetGo)),
    }
}

/// Something only the user may do on the phone. Opens a「需要你」and waits for the phone to be
/// handed back, or the user saying it is done.
#[allow(clippy::too_many_arguments)]
async fn need_you<P: Phone>(
    store: &Store,
    gw: &Gateway<P>,
    ctl: &Ctl,
    e: &mut Errand,
    log: &RunLog<'_>,
    opts: &Opts,
    kind: AskKind,
    text: &str,
    changed: &(dyn Fn(&Errand) + Send + Sync),
) -> Result<Option<Pause>> {
    // What the phone shows right now, kept with the card: the user reads it later, with the phone showing something else.
    let shot = gw.phone_ref().observe(ObserveMode::Screen).await.screenshot;
    let ask_id = log.ask(&e.phone_id, kind, &format!("交代的事要你处理：{}", clip(&e.goal, 20)), text, shot.as_deref())?;
    e.status = "need_you".into();
    e.question = Some(json!({ "kind": "need_you", "text": text, "askKind": kind.as_str(), "askId": ask_id }));
    say(store, e, text, "need_you", json!({ "askKind": kind.as_str() }))?;
    save(store, e)?;
    changed(e);
    match wait_user(ctl, gw.takeover(), opts.wait_user, true).await {
        Wait::Answered(a) => {
            close_asks(store, e)?;
            take_answer(e, &a);
        }
        Wait::Released => {
            close_asks(store, e)?;
            take_answer(e, "交还了手机");
        }
        Wait::Stopped => return stopped(store, e).map(Some),
        Wait::TimedOut => return Ok(Some(Pause::LetGo)),
    }
    gw.resolve_human_only();
    save(store, e)?;
    changed(e);
    Ok(None)
}

/// The user took the phone over mid-way: wait for it to come back.
async fn paused<P: Phone>(
    store: &Store,
    gw: &Gateway<P>,
    ctl: &Ctl,
    e: &mut Errand,
    opts: &Opts,
    changed: &(dyn Fn(&Errand) + Send + Sync),
) -> Result<Option<Pause>> {
    e.status = "paused".into();
    save(store, e)?;
    changed(e);
    let deadline = Instant::now() + opts.wait_user;
    while gw.takeover().is_held() {
        if ctl.stop.load(Ordering::SeqCst) {
            return stopped(store, e).map(Some);
        }
        if Instant::now() >= deadline {
            return Ok(Some(Pause::LetGo));
        }
        let _ = tokio::time::timeout(Duration::from_millis(300), ctl.notify.notified()).await;
    }
    // Whatever the user did may have dealt with a login screen too.
    gw.resolve_human_only();
    e.status = "running".into();
    e.history.push(json!({ "action": { "kind": "takeover" }, "result": "用户接管过手机，现在交还了；屏幕可能变了，先看清楚" }));
    save(store, e)?;
    changed(e);
    Ok(None)
}

// ---- 存成流程 ----

/// The app most steps happened in (or the one the task named).
fn main_app(e: &Errand) -> Option<String> {
    let mut n: HashMap<String, usize> = HashMap::new();
    for h in &e.history {
        if let Some(p) = h["package"].as_str().filter(|p| !crate::teach::is_launcher(p)) {
            *n.entry(p.to_string()).or_default() += 1;
        }
    }
    n.into_iter().max_by_key(|(_, c)| *c).map(|(p, _)| p).or_else(|| e.app.clone())
}

/// Give a drafted skill its real id and title, and a first comment line saying what it does
/// (the skill list shows it).
pub(crate) fn finish_yaml(yaml: &str, id: &str, title: &str, goal: &str) -> String {
    let mut out = vec![format!("# {}（在对话里交代、Loop 自己做成后存下的）", clip(goal.lines().next().unwrap_or_default(), 60))];
    let mut has_id = false;
    for line in yaml.lines() {
        if line.starts_with('#') && out.len() == 1 && !has_id {
            continue;
        } else if line.starts_with("id:") {
            out.push(format!("id: {id}"));
            out.push(format!("title: {}", crate::teach::scalar(title)));
            has_id = true;
        } else if line.starts_with("title:") {
            continue;
        } else {
            out.push(line.to_string());
        }
    }
    if !has_id {
        out.insert(1, format!("title: {}", crate::teach::scalar(title)));
        out.insert(1, format!("id: {id}"));
    }
    out.join("\n") + "\n"
}

/// How many drafts (the first and its fixes) a skill gets before giving up.
const DRAFTS: usize = 3;

/// Write the way a finished errand was done as a skill (`mine.<name>`) and save it with the
/// user's own skills. The model drafts it from the steps that worked; a draft that does not
/// parse, or whose params don't hold together ([`check_params`]), goes back to the model with what
/// is wrong, up to [`DRAFTS`] times. It is not tried on the phone first: that took minutes, held
/// the phone, and a skill that is off shows it the first time it runs (and says where).
pub async fn draft_skill<A: Agent + ?Sized>(store: &Store, agent: &A, id: &str) -> Result<Skill> {
    let mut e = get(store, id)?;
    if e.status != "done" {
        bail!("这件事还没做完，存不了流程");
    }
    // Saved before: only again when that skill was deleted since.
    if let Some(s) = e.skill_id.as_ref().filter(|_| !e.skill_removed) {
        bail!("已经存成流程了（{s}）");
    }
    // A skill replays screen steps; an external tool's call can't be replayed from one.
    if e.history.iter().any(|h| h["action"]["kind"] == "mcp_call" && !is_web_call(h)) {
        bail!("这次用到了外部工具（MCP），流程里没法重放它们，存不了流程。想定期做的话，把用到外部工具的那部分去掉再交代一次");
    }
    let app = main_app(&e).ok_or_else(|| anyhow!("不知道这件事是在哪个 App 里做的"))?;
    let skill_id = format!("mine.{}", crate::teach::new_name());
    let mut previous: Option<(String, String)> = None;
    for attempt in 0..DRAFTS {
        let mut req = json!({ "goal": e.goal, "app": app, "history": e.history, "result": e.result.clone().unwrap_or_default() });
        if let Some((y, err)) = &previous {
            req["previous"] = json!(y);
            req["error"] = json!(err);
        }
        let t0 = Instant::now();
        // A draft the model fails to write (cut off, nothing parseable) is one failed draft,
        // not the end: the next one gets another try.
        let r = match agent.call("errand_skill", req).await {
            Ok(r) => r,
            Err(err) => {
                log::warn!("errand skill draft {attempt}: {err:#}");
                let kept = previous.as_ref().map(|(y, _)| y.clone()).unwrap_or_default();
                previous = Some((kept, format!("上一次没写出来：{err:#}")));
                continue;
            }
        };
        if let Some(model) = r["model"].as_str() {
            let usage: Option<Usage> = serde_json::from_value(r["usage"].clone()).ok();
            record_call(store, None, e.run_id.as_deref(), None, "errand_skill", model, usage.as_ref(), r["costCny"].as_f64().unwrap_or(0.0), t0.elapsed().as_millis() as u64)?;
        }
        let title = r["title"].as_str().map(str::trim).filter(|t| !t.is_empty()).map(String::from).unwrap_or_else(|| clip(&e.goal, 10));
        let yaml = finish_yaml(r["yaml"].as_str().unwrap_or_default(), &skill_id, &title, &e.goal);
        let skill = match Skill::parse(&yaml) {
            Ok(s) => s,
            Err(err) => {
                log::warn!("errand skill draft {attempt} does not parse: {err:#}");
                previous = Some((yaml, format!("脚本格式不对：{err:#}")));
                continue;
            }
        };
        if let Err(why) = check_params(&skill, &yaml) {
            log::warn!("errand skill draft {attempt}: params: {why}");
            previous = Some((yaml, why));
            continue;
        }
        let skill = crate::teach::save(&yaml)?;
        e.skill_id = Some(skill.id.clone());
        e.skill_title = Some(skill.title.clone());
        save(store, &e)?;
        return Ok(skill);
    }
    bail!("写了 {DRAFTS} 稿都不合格，先不存。最后一次：{}", previous.map(|(_, e)| clip(&e, 200)).unwrap_or_default())
}

/// A drafted skill's params make sense: each is used in the steps as `{name}`, can be tried
/// (has an example or a default), and this run's value isn't still written into the steps.
/// `Err` says what to fix, for the next draft.
pub(crate) fn check_params(skill: &Skill, yaml: &str) -> std::result::Result<(), String> {
    // The steps part only: the params block itself holds the examples.
    let steps = yaml.find("\nsteps:").map(|i| &yaml[i..]).unwrap_or(yaml);
    let mut why = vec![];
    for p in &skill.params {
        let used = format!("{{{}}}", p.name);
        if !steps.contains(&used) {
            why.push(format!("参数 {} 在步骤里没用到：要用的地方写 {used}，用不到就删掉这个参数", p.name));
        }
        if p.example.is_none() && p.default.is_none() {
            why.push(format!("参数 {} 没写 example：写上这次的值，试跑要用", p.name));
        }
        if let Some(x) = p.example.as_deref().filter(|x| x.chars().count() >= 2) {
            let bare = steps.replace(&used, "");
            if bare.contains(x) {
                why.push(format!("步骤里还直接写着这次的值「{x}」：换成 {used}"));
            }
        }
    }
    if why.is_empty() { Ok(()) } else { Err(why.join("；")) }
}

#[cfg(test)]
mod tests;
