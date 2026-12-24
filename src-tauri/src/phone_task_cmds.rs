//! 交代一件事 (loop-core `errand`): started from the task card Loop gives in 对话, worked on in
//! the background while the chat shows its progress (`loop://errand`), and talked to from the
//! thread: answers, 好了 / 接着做, 停止, 存成流程.

use crate::bus::EventBus;
use crate::commands::AppState;
use crate::engine::Engine;
use loop_core::gateway::Gateway;
use loop_core::phone::Phone;
use loop_core::phone_task::{self, PhoneTask};
use loop_device::device::{Device, ObserveMode};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::sync::Arc;
use std::time::Duration;
use tauri::State;

type R<T> = Result<T, String>;
fn e(err: anyhow::Error) -> String {
    format!("{err:#}")
}

/// Start the task a card proposed (its action `{kind: "do", goal, phoneId, app, allow}`).
#[tauri::command]
pub fn loop_errand_start(state: State<'_, AppState>, message_id: String) -> R<String> {
    errand_start_impl(&state, message_id)
}

/// `loop_errand_start` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn errand_start_impl(state: &AppState, message_id: String) -> R<String> {
    let engine = state.engine.clone();
    let s = &engine.store;
    let (thread, action) = loop_core::chat::message_action(s, &message_id).map_err(e)?;
    if action["kind"] != "do" {
        return Err("这条消息没有要做的事".into());
    }
    if let Some(id) = action["errandId"].as_str() {
        return Err(format!("已经开始了（{id}）"));
    }

    let phone = action["phoneId"].as_str().unwrap_or_default().to_string();
    check_phone(&engine, &phone)?;
    let allow: Vec<String> = serde_json::from_value(action["allow"].clone()).unwrap_or_default();
    let id = phone_task::create(
        s,
        &thread,
        &message_id,
        &phone,
        action["goal"].as_str().unwrap_or_default(),
        action["app"].as_str(),
        &allow,
    )
    .map_err(e)?;
    loop_core::chat::action_set(s, &message_id, "errandId", json!(id)).map_err(e)?;
    drive(engine.bus.clone(), engine, id.clone());
    Ok(id)
}

/// 全平台发帖只从本机桌面发起。先落库，再为每部手机启动一个串行队列。
#[tauri::command]
pub async fn loop_publish_post(
    state: State<'_, AppState>,
    post: loop_core::social::Post,
    fingerprint: String,
    origin: Option<String>,
) -> R<Vec<loop_core::social::Receipt>> {
    let (report, targets) = crate::publish_check::evaluate(&state, &post).await?;
    report.verify(&fingerprint)?;
    let jobs = loop_core::social::prepare(&state.engine.store, &post, &targets, origin.as_deref(),None,report.use_sma).map_err(e)?;
    Ok(start_posts(&state, &post, jobs))
}

fn start_posts(state:&AppState,post:&loop_core::social::Post,jobs:Vec<loop_core::social::Receipt>)-> Vec<loop_core::social::Receipt> {
    if post.browser_binding.is_some() {
        state.engine.bus.emit("changed", ());
        return jobs;
    }
    let mut queues = std::collections::HashMap::new();
    for job in &jobs {
        queues
            .entry(&job.phone)
            .or_insert_with(Vec::new)
            .push(job.clone());
    }
    for queue in queues.into_values() {
        let engine = state.engine.clone();
        let files = post.files.clone();
        tauri::async_runtime::spawn(async move {
            for job in queue {
                let id = &job.task_id;
                let s = &engine.store;
                if !phone_task::get(s, id).is_ok_and(|t| t.status == "running") {
                    continue;
                }
                let result = async {
                    check_phone(&engine, &job.phone)?;
                    let gw = take_phone(&engine, &job.phone).await?;
                    let ran = async {
                        if !job.still_bound(s).map_err(e)? {
                            return Err("账号已变更，请重新选择".to_owned());
                        }
                        if !files.is_empty() {
                            let device = Device::new(gw.serial(), engine.mirrors.clone());
                            device
                                .push_media(&format!("/sdcard/Pictures/LoopPost-{id}"), &files)
                                .await
                                .map_err(|err| format!("素材传输失败：{err}"))?;
                        }
                        let task = phone_task::get(s, id).map_err(e)?;
                        if task.status == "running" && job.still_bound(s).map_err(e)? {
                            if task.mode == "sma" {
                                crate::sma::drive(&engine, &task, gw.serial()).await.map_err(e)?;
                            } else {
                                drive_with_engine(&engine, &gw, &task, id).await;
                            }
                        } else {
                            return Err("账号或任务状态已变更".to_owned());
                        }
                        Ok(())
                    }
                    .await;
                    engine.orch.unreserve(&job.phone);
                    ran
                }
                .await;
                if let Err(why) = result {
                    if phone_task::get(s, id).is_ok_and(|t| !t.is_over()) {
                        let _ = phone_task::fail(s, id, &why);
                    }
                }
                refresh(&engine.bus, s, id);
            }
        });
    }
    jobs
}

use loop_core::social::queue;

#[tauri::command]
pub async fn loop_schedule_posts(state: State<'_, AppState>, copies: Vec<queue::CopyRequest>, origin:Option<String>) -> R<()> {
    for copy in &copies {
        let (report, _) = crate::publish_check::evaluate(&state, &copy.post).await?;
        report.verify(&copy.fingerprint)?;
    }
    queue::schedule(&state.engine.store,&copies,origin.as_deref()).map_err(e)?;
    state.engine.bus.emit("changed", ());
    Ok(())
}

#[tauri::command]
pub fn loop_scheduled_posts(state: State<'_, AppState>) -> R<Vec<queue::Scheduled>> {
    queue::list(&state.engine.store).map_err(e)
}

#[tauri::command]
pub fn loop_cancel_scheduled_post(state: State<'_, AppState>, id:String) -> R<()> {
    queue::cancel(&state.engine.store,&id).map_err(e)?;
    state.engine.bus.emit("changed", ());
    Ok(())
}

pub fn start_post_queue(state: AppState) {
    tauri::async_runtime::spawn(async move {
        let store=&state.engine.store;
        loop {
            match queue::next(store) {
                Ok(Some(due)) => {
                    let result=async {
                        if loop_core::runlog::now_ms()-due.planned_at > 15*60_000 {
                            return Err("已错过发布时间，请重新确认排期".to_string());
                        }
                        let post=&due.post;
                        let (report,targets)=crate::publish_check::evaluate(&state,post).await?;
                        report.verify(&due.fingerprint)?;
                        let jobs=queue::dispatch_with_executor(store,&due,&targets,report.use_sma).map_err(e)?;
                        start_posts(&state,post,jobs);
                        Ok::<(),String>(())
                    }.await;
                    if let Err(why)=result {
                        if let Err(err)=queue::fail(store,&due.id,&why) {
                            log::error!("无法记录排期异常: {err}");
                            tokio::time::sleep(Duration::from_secs(5)).await;
                        }
                    }
                    state.engine.bus.emit("changed", ());
                    continue;
                }
                Ok(None) => (),
                Err(err) => log::error!("读取发帖排期失败: {err}"),
            }
            tokio::time::sleep(Duration::from_secs(5)).await;
        }
    });
}

/// Can an errand use this phone now?
fn check_phone(engine: &Engine, phone: &str) -> R<()> {
    crate::phone_tools::check_phone_in(&engine.store, &engine.orch, phone).map_err(e)
}

/// Work on an errand in the background: take the phone (other runs wait), do it, let it go.
pub(crate) fn drive(bus: EventBus, engine: Arc<Engine>, id: String) {
    tauri::async_runtime::spawn(async move {
        let s = &engine.store;
        let Ok(start) = phone_task::get(s, &id) else {
            return;
        };
        if start.mode == "browser" { return; }
        let phone = start.phone_id.clone();
        let gw = match take_phone(&engine, &phone).await {
            Ok(g) => g,
            Err(why) => {
                let _ = phone_task::fail(s, &id, &why);
                refresh(&bus, s, &id);
                // A task that could not even start is still news for the 对话 that started it.
                return crate::wake_run::errand_over(engine.clone(), id.clone()).await;
            }
        };
        // 在排队等待设备时用户可能已取消。不要把已取消的任务重新启动。
        if start.status == "running" && phone_task::get(s, &id).is_ok_and(|x| x.status == "stopped")
        {
            engine.orch.unreserve(&phone);
            return;
        }
        if start.mode == "sma" {
            if let Err(why) = crate::sma::drive(&engine, &start, gw.serial()).await
                && phone_task::get(s, &id).is_ok_and(|t| !t.is_over())
            {
                let _ = phone_task::fail(s, &id, &why.to_string());
            }
        } else {
            drive_with_engine(&engine, &gw, &start, &id).await;
        }
        engine.orch.unreserve(&phone);
        refresh(&bus, s, &id);
        crate::wake_run::errand_over(engine.clone(), id.clone()).await;
    });
}

/// Light the phone before the first observation. A sleeping phone otherwise looks like a
/// broken reader and the task ends before the engine can make any progress.
async fn wake_phone(gw: &Gateway<Box<dyn Phone>>) -> Result<(), String> {
    gw.phone_ref()
        .wake()
        .await
        .map(|_| ())
        .map_err(|err| format!("手机 {} 自动点亮失败：{err:#}", gw.serial()))
}

/// 只有一条执行内核：新引擎。没配置就在任务里如实说明，不再静默退回旧循环。
async fn drive_with_engine(
    engine: &Arc<Engine>,
    gw: &Gateway<Box<dyn loop_core::phone::Phone>>,
    start: &PhoneTask,
    id: &str,
) {

    use crate::phone_engine_settings as config;
    let settings = match config::load(&engine.paths.settings) {
        Ok(s) => s,
        Err(why) => {
            let _ = phone_task::fail(&engine.store, id, &why);
            return;
        }
    };
    let config::EngineConfig { root, routes } =
        match config::resolve(&settings, &config::default_root()) {
            Ok(Some(config)) => config,
            Ok(None) => {
                let _ = phone_task::fail(
                    &engine.store,
                    id,
                    "手机操作用的模型还没配置（设置 → 用哪个模型 → 手机操作）",
                );
                return;
            }
            Err(why) => {
                let _ = phone_task::fail(&engine.store, id, &why);
                return;
            }
        };
    let ran: anyhow::Result<()> = async {
        let app = match start.app.as_deref().filter(|p| !p.is_empty()) {
            Some(package) => package.to_owned(),
            None => {
                let obs = gw.observe(ObserveMode::Tree).await.map_err(|e| anyhow::anyhow!("{e}"))?;
                current_app(obs.foreground_package())?.to_owned()
            }
        };
        // 单次审计不复用。经验按手机、应用及宿主关联账号分区，换绑定即换目录。
        let out = engine.paths.runs.join(format!("engine-{id}")).join(loop_core::runlog::new_id("attempt"));
        let mut accounts: Vec<_> = loop_core::view::accounts(&engine.store)?.into_iter()
            .filter(|a| a.phone_id == start.phone_id && start.account_id.as_deref().is_none_or(|id| id == a.id))
            .map(|a| a.id).collect();
        accounts.sort();
        let scope = format!("{:x}", Sha256::digest(serde_json::to_vec(&(&start.phone_id, &app, &accounts))?));
        let data = engine.paths.runs.with_file_name("phone-engine").join(&scope);
        std::fs::create_dir_all(&out)?;
        std::fs::create_dir_all(&data)?;
        // 记下分区属于哪台手机、哪个 App，空闲复验才能按分区问引擎要队列。
        loop_core::idle::write_scope_manifest(&data, &start.phone_id, &app, &accounts)?;
        let session = phone_task::TaskSession::begin(&engine.store, id, &app, settings.usd_cny, crate::engine::BUDGET_TZ_MIN)?;
        refresh(&engine.bus, &engine.store, id);
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        let control = session.control(tx);
        let session = std::sync::Mutex::new(session);
        let events = |ev: &Value| {
            let changed = session.lock().unwrap().event(ev)?;
            if changed {
                let modes = engine.chats.modes(&start.thread_id);
                if ev["type"] == "AwaitingConfirmation" && modes.full_access && !modes.stopped {
                    if let Some(pending) = ev["payload"]["pendingActionId"].as_str() {
                        let _ = phone_task::answer_commit(id, pending, "点");
                    }
                } else {
                    refresh(&engine.bus, &engine.store, id);
                    if matches!(ev["type"].as_str(), Some("AssistanceRequested" | "AssistanceResolved" | "AwaitingConfirmation")) {
                        engine.bus.emit("changed", json!([]));
                    }
                }
            }
            Ok(())
        };
        let steps = if start.mode == "explore" { phone_task::EXPLORE_STEPS } else { 30 };
        let goal = match start.brief.as_deref().filter(|b| !b.trim().is_empty()) {
            Some(brief) => format!("{}\n背景和限制（不是额外授权）：{}", start.goal, brief),
            None => start.goal.clone(),
        };
        let device = loop_core::engine_host::single_dispatch(Device::new(gw.serial(), engine.mirrors.clone()));
            let account_scope = start.account_id.as_deref().unwrap_or(&scope);
            let result = tokio::select! {
            biased;
            _ = control => Ok(json!({"outcome":"aborted"})),
            result = loop_core::engine_host::run_phone_task(device, gw.takeover().clone(), &root, &out, routes,
                &goal, &app, steps, account_scope, &data, &events, rx, Duration::from_secs(15 * 60), start.mode == "explore", &start.allow) => result,
        };
        session.into_inner().unwrap().finish(result)
    }.await;
    if let Err(err) = ran {
        let _ = phone_task::fail(&engine.store, id, &format!("{err:#}"));
    }
}

fn current_app(package: Option<&str>) -> anyhow::Result<&str> {
    package
        .filter(|p| {
            !p.is_empty()
                && !loop_core::teach::is_launcher(p)
                && !loop_core::popups::is_system_package(p)
        })
        .ok_or_else(|| anyhow::anyhow!("请指定要操作的 App，或先在手机上打开它"))
}

#[test]
fn implicit_target_is_an_app_not_the_launcher() {
    assert_eq!(current_app(Some("example.app")).unwrap(), "example.app");
    assert!(current_app(Some("com.android.launcher3")).is_err());
    assert!(current_app(None).is_err());
}

/// Take a phone for an errand: no runs start on it, the one going (if any) steps aside. The
/// gateway guards every submit word and follows the user taking the phone over. The caller
/// gives it back with `orch.unreserve`.
pub(crate) async fn take_phone(
    engine: &Engine,
    phone: &str,
) -> Result<Gateway<Box<dyn loop_core::phone::Phone>>, String> {
    if !engine.orch.reserve(phone) {
        return Err("这部手机正在做另一件交代的事".into());
    }
    if !engine.orch.make_room(phone, Duration::from_secs(60)).await {
        engine.orch.unreserve(phone);
        return Err("手机上正在跑的任务一分钟内没停下来，稍后再试".into());
    }
    match engine.orch.phone_handle(phone) {
        Ok(h) => {
            let gw = Gateway::new(
                h,
                engine.orch.takeover(phone),
                phone_task::commit_buttons(),
                vec![],
            );
            if let Err(err) = wake_phone(&gw).await {
                engine.orch.unreserve(phone);
                return Err(err);
            }
            Ok(gw)
        }
        Err(err) => {
            engine.orch.unreserve(phone);
            Err(format!("{err:#}"))
        }
    }
}

pub(crate) fn refresh(bus: &EventBus, s: &loop_core::Store, id: &str) {
    if let Ok(x) = phone_task::get(s, id) {
        bus.emit("errand", &x);
    }
}

/// The errands of a thread (their cards and progress).
#[tauri::command]
pub fn loop_errands(state: State<'_, AppState>, thread_id: String) -> R<Vec<PhoneTask>> {
    errands_impl(&state, thread_id)
}

/// `loop_errands` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn errands_impl(state: &AppState, thread_id: String) -> R<Vec<PhoneTask>> {
    phone_task::in_thread(&state.engine.store, &thread_id).map_err(e)
}

/// The 工作单 of a thread (what a bigger job was broken into, and how far it is).
#[tauri::command]
pub async fn loop_thread_plan(
    state: State<'_, AppState>,
    thread_id: String,
) -> R<Vec<loop_core::plan::Step>> {
    thread_plan_impl(&state, thread_id).await
}

/// `loop_thread_plan` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub async fn thread_plan_impl(state: &AppState, thread_id: String) -> R<Vec<loop_core::plan::Step>> {
    state.engine.request(loop_core::ipc::Command::ThreadPlan { thread: thread_id }).await
}

/// The user's answer to what the errand asked (a button, or a message in its thread). Shown in
/// the thread as the user's message.
#[tauri::command]
pub fn loop_errand_answer(state: State<'_, AppState>, id: String, text: String, pending_action_id: Option<String>) -> R<()> {
    errand_answer_impl(&state, id, text, pending_action_id)
}

pub fn errand_answer_impl(state: &AppState, id: String, text: String, pending_action_id: Option<String>) -> R<()> {
    let engine = state.engine.clone();
    let x = phone_task::get(&engine.store, &id).map_err(e)?;
    if let Some(pending) = pending_action_id
        && !x.question.as_ref().is_some_and(|q| q["pendingActionId"] == pending)
    {
        return Err("这次确认已结束，请核对当前提交内容".into());
    }
    loop_core::chat::add_message(
        &engine.store,
        &x.thread_id,
        "user",
        text.trim(),
        &Value::Null,
    )
    .map_err(e)?;
    deliver(engine, &x, text.trim())
}

/// Hand an answer to the errand, or (when it let the phone go) keep it and start it again.
pub fn deliver(engine: Arc<Engine>, x: &PhoneTask, text: &str) -> R<()> {
    if x.is_over() {
        return Err("这件事已经结束了".into());
    }
    if x.mode == "browser" { return Err("请在分发空间核实浏览器发布结果".into()); }
    if x.mode == "sma" {
        if x.status != "asking" {
            return Err("SMA 已在执行，请使用停止按钮".into());
        }
        if text != "确认执行" {
            phone_task::stop(&engine.store, &x.id).map_err(e)?;
            refresh(&engine.bus, &engine.store, &x.id);
            return Ok(());
        }
        check_phone(&engine, &x.phone_id)?;
        phone_task::confirm_sma(&engine.store, &x.id).map_err(e)?;
        refresh(&engine.bus, &engine.store, &x.id);
        drive(engine.bus.clone(), engine, x.id.clone());
        return Ok(());
    }
    if let Some(pending) = x.question.as_ref().and_then(|q| q["pendingActionId"].as_str()) {
        return phone_task::answer_commit(&x.id, pending, text).map_err(e);
    }
    if phone_task::answer(&x.id, text) {
        return Ok(());
    }
    phone_task::resume_answer(&engine.store, &x.id, text).map_err(e)?;
    check_phone(&engine, &x.phone_id)?;
    drive(engine.bus.clone(), engine, x.id.clone());
    Ok(())
}

/// 好了，继续 (after the user dealt with a login screen) or 接着做 (after it stopped, failed or let
/// the phone go).
#[tauri::command]
pub fn loop_errand_continue(state: State<'_, AppState>, id: String) -> R<()> {
    errand_continue_impl(&state, id)
}

/// `loop_errand_continue` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn errand_continue_impl(state: &AppState, id: String) -> R<()> {
    let engine = state.engine.clone();
    let x = phone_task::get(&engine.store, &id).map_err(e)?;
    if x.mode == "browser" { return Err("请在分发空间核实浏览器发布结果".into()); }
    if x.mode == "sma" {
        let result = crate::sma::recovery::retry(&engine.phone_host(), &x, true).map_err(e)?;
        if result["ok"] != true {
            return Err(result["error"]
                .as_str()
                .unwrap_or("未登记，请检查任务状态")
                .to_owned());
        }
        engine.bus.emit("changed", json!([]));
        return Ok(());
    }
    if x.status == "need_you" && phone_task::is_active(&id) {
        return phone_task::answer(&id, "好了").then_some(()).ok_or_else(|| "这次协助已结束".into());
    }
    if !matches!(x.status.as_str(), "paused" | "failed" | "stopped" | "need_you") {
        return Err("当前任务无需继续，请查看最新进度".into());
    }
    if x.error.as_deref().is_some_and(|e| e.starts_with("已点击提交") || e.starts_with("提交结果未确认") || e.contains("引擎没有提供可核验")) {
        return Err("请先核对手机上的提交结果，避免重复执行".into());
    }
    engine.chats.update(&x.thread_id, |m| m.stopped = false);
    if x.question.is_some() && x.status != "asking" {
        phone_task::resume_answer(&engine.store, &id, "好了").map_err(e)?;
    }
    check_phone(&engine, &x.phone_id)?;
    drive(engine.bus.clone(), engine, id);
    Ok(())
}

#[tauri::command]
pub fn loop_errand_stop(state: State<'_, AppState>, id: String) -> R<()> {
    errand_stop_impl(&state, id)
}

/// `loop_errand_stop` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn errand_stop_impl(state: &AppState, id: String) -> R<()> {
    let s = &state.engine.store;
    if phone_task::get(s,&id).map_err(e)?.mode == "browser" { return Err("请在分发空间核实浏览器发布结果".into()); }
    if !phone_task::stop(s, &id).map_err(e)? {
        refresh(&state.engine.bus, s, &id);
    }
    Ok(())
}

/// 存成流程: write the way it was done as the user's own skill, then offer to hand it to an
/// account on that phone. No trial run on the phone: it takes the model a few seconds, the page
/// can be left meanwhile (the card says 正在存 from the errand's `saving`), and a failure is told
/// in the thread, not only to whoever is still looking.
#[tauri::command]
pub async fn loop_errand_save_skill(
    state: State<'_, AppState>,
    id: String,
    message_id: Option<String>,
) -> R<Value> {
    errand_save_skill_impl(&state, id, message_id).await
}

/// `loop_errand_save_skill` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub async fn errand_save_skill_impl(
    state: &AppState,
    id: String,
    message_id: Option<String>,
) -> R<Value> {
    let engine = state.engine.clone();
    let s = &engine.store;
    let thread = phone_task::get(s, &id).map_err(e)?.thread_id;
    let saving = phone_task::begin_saving(&id).map_err(e)?;
    refresh(&engine.bus, s, &id);
    let r = phone_task::draft_skill(s, engine.agent.as_ref(), &id).await;
    drop(saving);
    let skill = match r {
        Ok(k) => k,
        Err(err) => {
            let _ = loop_core::chat::add_message(
                s,
                &thread,
                "loop",
                &format!("没能存成流程：{err:#}\n可以再点一次「存成流程」。"),
                &Value::Null,
            );
            refresh(&engine.bus, s, &id);
            return Err(e(err));
        }
    };
    engine.orch.forget_skill(&skill.id);
    if let Some(m) = &message_id {
        let _ = loop_core::chat::action_set(s, m, "done", json!(true));
    }
    let x = phone_task::get(s, &id).map_err(e)?;
    let account = loop_core::view::accounts(s)
        .map_err(e)?
        .into_iter()
        .find(|a| a.phone_id == x.phone_id);
    let text = format!(
        "存好了：「{}」。没有在手机上试跑；第一次用的时候哪一步对不上，Loop 会看屏幕去找，实在不行会告诉你卡在哪一步。以后在对话里说一句就能再做；要定时做，交给一个账号就行。在「手机 / 账号 → 交代的事」里能看到、也能删掉它。",
        skill.title
    );
    let action = match &account {
        Some(a) => {
            json!({ "kind": "assign", "skillId": skill.id, "accountId": a.id, "schedule": null, "page": null, "label": format!("交给 Loop · {}", skill.title) })
        }
        None => Value::Null,
    };
    loop_core::chat::add_message(s, &x.thread_id, "loop", &text, &action).map_err(e)?;
    refresh(&engine.bus, s, &id);
    Ok(json!({ "id": skill.id, "title": skill.title }))
}
