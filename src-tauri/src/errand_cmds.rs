//! 交代一件事 (loop-core `errand`): started from the task card Loop gives in 对话, worked on in
//! the background while the chat shows its progress (`loop://errand`), and talked to from the
//! thread: answers, 好了 / 接着做, 停止, 存成流程.

use crate::commands::AppState;
use crate::engine::Engine;
use loop_core::errand::{self, Errand, Opts};
use loop_core::gateway::Gateway;
use loop_device::device::{Action, ObserveMode};
use serde_json::{Value, json};
use std::sync::Arc;
use std::time::Duration;
use crate::bus::EventBus;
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
    let id = errand::create(s, &thread, &message_id, &phone, action["goal"].as_str().unwrap_or_default(), action["app"].as_str(), &allow).map_err(e)?;
    loop_core::chat::action_set(s, &message_id, "errandId", json!(id)).map_err(e)?;
    drive(engine.bus.clone(), engine, id.clone());
    Ok(id)
}

/// Can an errand use this phone now?
fn check_phone(engine: &Engine, phone: &str) -> R<()> {
    crate::phone_tools::check_phone_in(&engine.store, &engine.orch, phone).map_err(e)
}

/// Work on an errand in the background: take the phone (other runs wait), do it, let it go.
pub(crate) fn drive(bus: EventBus, engine: Arc<Engine>, id: String) {
    tauri::async_runtime::spawn(async move {
        let s = &engine.store;
        let Ok(start) = errand::get(s, &id) else { return };
        let phone = start.phone_id.clone();
        let notify = |x: &Errand| {
            bus.emit("errand", x);
        };
        let gw = match take_phone(&engine, &phone).await {
            Ok(g) => g,
            Err(why) => {
                let _ = errand::fail(s, &id, &why);
                refresh(&bus, s, &id);
                // A task that could not even start is still news for the 对话 that started it.
                return crate::wake_run::errand_over(engine.clone(), id.clone()).await;
            }
        };
        // 可选的引擎路径（settings extra: engine / engineRoutes）：交给独立 Node 引擎，结果写回同一条 errand。
        if drive_with_engine(&engine, &gw, &start, &id).await {
            engine.orch.unreserve(&phone);
            refresh(&bus, s, &id);
            return crate::wake_run::errand_over(engine.clone(), id.clone()).await;
        }
        let apps = installed_apps(&engine, &phone).await;
        let mut opts = Opts { apps, playbooks: loop_core::playbook::Dirs::standard(&engine.paths.skills), research: loop_core::settings::web_research_on(), runs_dir: Some(engine.paths.runs.clone()), ..Default::default() };
        // Exploring reads: it gets fewer steps, because it has to find the way and not walk all of it.
        if start.mode == "explore" {
            opts.max_steps = Some(errand::EXPLORE_STEPS);
        }
        if let Err(err) = errand::run(s, engine.agent.as_ref(), &gw, &id, &opts, &notify).await {
            log::warn!("errand {id}: {err:#}");
            bus.emit("errand-error", json!({ "id": id, "error": format!("{err:#}") }));
        }
        engine.orch.unreserve(&phone);
        refresh(&bus, s, &id);
        crate::wake_run::errand_over(engine.clone(), id.clone()).await;
    });
}

/// 引擎路径：配置在 settings.extra（engine=loop 目录，engineRoutes=路由 JSON）；没配置就走原路径。
async fn drive_with_engine(engine: &Arc<Engine>, gw: &Gateway<Box<dyn loop_core::phone::Phone>>, start: &Errand, id: &str) -> bool {
    let cfg = loop_core::settings::load(&loop_core::settings::path()).ok();
    let (Some(root), Some(routes_path)) = (
        cfg.as_ref().and_then(|s| s.extra.get("engine")).and_then(Value::as_str),
        cfg.as_ref().and_then(|s| s.extra.get("engineRoutes")).and_then(Value::as_str),
    ) else {
        return false;
    };
    let Some(app) = start.app.clone().filter(|a| !a.is_empty()) else {
        let _ = errand::fail(&engine.store, id, "引擎路径需要任务指定 app");
        return true;
    };
    // 目标 app 不在前台就先打开；之后引擎从当前页面开始。
    if let Ok(obs) = gw.observe(ObserveMode::Tree).await {
        if obs.foreground_package() != Some(app.as_str()) {
            let _ = gw.act(&Action::Launch { package: app.clone() }).await;
            tokio::time::sleep(Duration::from_millis(1500)).await;
        }
    }
    let out = engine.paths.runs.join(format!("engine-{id}"));
    let ran: anyhow::Result<Value> = async {
        std::fs::create_dir_all(&out)?;
        let routes: Value = serde_json::from_slice(&std::fs::read(routes_path)?)?;
        let root = std::path::PathBuf::from(root).canonicalize()?;
        let policy = loop_core::engine_host::ShadowPolicy::batch(&app);
        let steps = if start.mode == "explore" { errand::EXPLORE_STEPS } else { 30 };
        loop_core::engine_host::run_task(gw.phone_ref(), gw.takeover().clone(), &root, &out, routes, &start.goal, &app, steps, "chat", policy, Duration::from_secs(15 * 60), false).await
    }
    .await;
    match ran {
        Ok(summary) => {
            let status = loop_core::engine_host::engine_status(summary["outcome"].as_str());
            let steps = loop_core::engine_host::action_steps(&summary);
            let claims = loop_core::engine_host::claims(&summary);
            let result = (!claims.is_empty()).then_some(claims);
            let error = if status == "done" { None } else { summary["result"].as_str().map(str::to_owned) };
            let cost = summary["cost"].as_f64().unwrap_or_default();
            let _ = errand::record_engine_run(&engine.store, id, &steps, status, result, error, cost);
        }
        Err(err) => {
            let _ = errand::fail(&engine.store, id, &format!("{err:#}"));
        }
    }
    true
}

/// Take a phone for an errand: no runs start on it, the one going (if any) steps aside. The
/// gateway guards every submit word and follows the user taking the phone over. The caller
/// gives it back with `orch.unreserve`.
async fn take_phone(engine: &Engine, phone: &str) -> Result<Gateway<Box<dyn loop_core::phone::Phone>>, String> {
    if !engine.orch.reserve(phone) {
        return Err("这部手机正在做另一件交代的事".into());
    }
    if !engine.orch.make_room(phone, Duration::from_secs(60)).await {
        engine.orch.unreserve(phone);
        return Err("手机上正在跑的任务一分钟内没停下来，稍后再试".into());
    }
    match engine.orch.phone_handle(phone) {
        Ok(h) => Ok(Gateway::new(h, engine.orch.takeover(phone), errand::commit_buttons(), vec![])),
        Err(err) => {
            engine.orch.unreserve(phone);
            Err(format!("{err:#}"))
        }
    }
}

fn refresh(bus: &EventBus, s: &loop_core::Store, id: &str) {
    if let Ok(x) = errand::get(s, id) {
        bus.emit("errand", &x);
    }
}

/// Packages of the apps that open from the home screen (the user's own first), so the model can
/// open them by name.
async fn installed_apps(engine: &Engine, phone: &str) -> Vec<String> {
    let Some(serial) = loop_core::view::phones(&engine.store).ok().and_then(|v| v.into_iter().find(|p| p.id == phone)).map(|p| p.serial) else {
        return vec![];
    };
    match loop_device::device::Device::new(serial, engine.mirrors.clone()).openable_apps().await {
        Ok(v) => v,
        Err(err) => {
            log::debug!("user apps: {err:#}");
            vec![]
        }
    }
}

/// The errands of a thread (their cards and progress).
#[tauri::command]
pub fn loop_errands(state: State<'_, AppState>, thread_id: String) -> R<Vec<Errand>> {
    errands_impl(&state, thread_id)
}

/// `loop_errands` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn errands_impl(state: &AppState, thread_id: String) -> R<Vec<Errand>> {
    errand::in_thread(&state.engine.store, &thread_id).map_err(e)
}

/// The 工作单 of a thread (what a bigger job was broken into, and how far it is).
#[tauri::command]
pub fn loop_thread_plan(state: State<'_, AppState>, thread_id: String) -> R<Vec<loop_core::plan::Step>> {
    thread_plan_impl(&state, thread_id)
}

/// `loop_thread_plan` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn thread_plan_impl(state: &AppState, thread_id: String) -> R<Vec<loop_core::plan::Step>> {
    loop_core::plan::get(&state.engine.store, &thread_id).map_err(e)
}

/// The user's answer to what the errand asked (a button, or a message in its thread). Shown in
/// the thread as the user's message.
#[tauri::command]
pub fn loop_errand_answer(state: State<'_, AppState>, id: String, text: String) -> R<()> {
    errand_answer_impl(&state, id, text)
}

/// `loop_errand_answer` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn errand_answer_impl(state: &AppState, id: String, text: String) -> R<()> {
    let engine = state.engine.clone();
    let x = errand::get(&engine.store, &id).map_err(e)?;
    loop_core::chat::add_message(&engine.store, &x.thread_id, "user", text.trim(), &Value::Null).map_err(e)?;
    deliver(engine, &x, text.trim())
}

/// Hand an answer to the errand, or (when it let the phone go) keep it and start it again.
pub fn deliver(engine: Arc<Engine>, x: &Errand, text: &str) -> R<()> {
    if x.is_over() {
        return Err("这件事已经结束了".into());
    }
    if errand::answer(&x.id, text) {
        return Ok(());
    }
    errand::resume_answer(&engine.store, &x.id, text).map_err(e)?;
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
    let x = errand::get(&engine.store, &id).map_err(e)?;
    if x.status == "done" {
        return Err("这件事已经做完了".into());
    }
    if errand::answer(&id, "好了") {
        return Ok(());
    }
    if x.question.is_some() && x.status != "asking" {
        errand::resume_answer(&engine.store, &id, "好了").map_err(e)?;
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
    if !errand::stop(s, &id).map_err(e)? {
        refresh(&state.engine.bus, s, &id);
    }
    Ok(())
}

/// 存成流程: write the way it was done as the user's own skill, then offer to hand it to an
/// account on that phone. No trial run on the phone: it takes the model a few seconds, the page
/// can be left meanwhile (the card says 正在存 from the errand's `saving`), and a failure is told
/// in the thread, not only to whoever is still looking.
#[tauri::command]
pub async fn loop_errand_save_skill(state: State<'_, AppState>, id: String, message_id: Option<String>) -> R<Value> {
    errand_save_skill_impl(&state, id, message_id).await
}

/// `loop_errand_save_skill` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub async fn errand_save_skill_impl(state: &AppState, id: String, message_id: Option<String>) -> R<Value> {
    let engine = state.engine.clone();
    let s = &engine.store;
    let thread = errand::get(s, &id).map_err(e)?.thread_id;
    let saving = errand::begin_saving(&id).map_err(e)?;
    refresh(&engine.bus, s, &id);
    let r = errand::draft_skill(s, engine.agent.as_ref(), &id).await;
    drop(saving);
    let skill = match r {
        Ok(k) => k,
        Err(err) => {
            let _ = loop_core::chat::add_message(s, &thread, "loop", &format!("没能存成流程：{err:#}\n可以再点一次「存成流程」。"), &Value::Null);
            refresh(&engine.bus, s, &id);
            return Err(e(err));
        }
    };
    engine.orch.forget_skill(&skill.id);
    if let Some(m) = &message_id {
        let _ = loop_core::chat::action_set(s, m, "done", json!(true));
    }
    let x = errand::get(s, &id).map_err(e)?;
    let account = loop_core::view::accounts(s).map_err(e)?.into_iter().find(|a| a.phone_id == x.phone_id);
    let text = format!("存好了：「{}」。没有在手机上试跑；第一次用的时候哪一步对不上，Loop 会看屏幕去找，实在不行会告诉你卡在哪一步。以后在对话里说一句就能再做；要定时做，交给一个账号就行。在「手机 / 账号 → 交代的事」里能看到、也能删掉它。", skill.title);
    let action = match &account {
        Some(a) => json!({ "kind": "assign", "skillId": skill.id, "accountId": a.id, "schedule": null, "page": null, "label": format!("交给 Loop · {}", skill.title) }),
        None => Value::Null,
    };
    loop_core::chat::add_message(s, &x.thread_id, "loop", &text, &action).map_err(e)?;
    refresh(&engine.bus, s, &id);
    Ok(json!({ "id": skill.id, "title": skill.title }))
}
