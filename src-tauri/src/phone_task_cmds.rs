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
use rusqlite::OptionalExtension;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::Arc;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;
use tauri::State;
use tokio_util::sync::CancellationToken;

type R<T> = Result<T, String>;

fn alma_phone_runs() -> &'static Mutex<HashMap<String, CancellationToken>> {
    static RUNS: OnceLock<Mutex<HashMap<String, CancellationToken>>> = OnceLock::new();
    RUNS.get_or_init(|| Mutex::new(HashMap::new()))
}

struct AlmaRunGuard(String);

impl Drop for AlmaRunGuard {
    fn drop(&mut self) {
        alma_phone_runs().lock().unwrap().remove(&self.0);
    }
}

pub(crate) fn stop_alma_phone_task(id: &str) -> bool {
    alma_phone_runs()
        .lock()
        .unwrap()
        .get(id)
        .is_some_and(|token| {
            token.cancel();
            true
        })
}

/// Return the live cancellation token for a running Alma phone task. Dropping the
/// caller's clone closes any in-flight bridge request when the task is stopped.
pub(crate) fn alma_phone_task_token(id: &str) -> Option<CancellationToken> {
    alma_phone_runs().lock().unwrap().get(id).cloned()
}

fn alma_runtime_rejects_sma(runtime: &str, mode: &str) -> bool {
    runtime == "alma-mcp" && mode == "sma"
}

fn alma_publish_preflight(settings: &loop_core::settings::Settings, task_status: &str) -> bool {
    settings
        .extra
        .get("phoneAgentRuntime")
        .and_then(Value::as_str)
        .unwrap_or("alma-mcp")
        == "alma-mcp"
        && task_status == "running"
}
fn e(err: anyhow::Error) -> String {
    format!("{err:#}")
}

/// Alma must not leave a durable task active when its turn ended without a terminal tool call.
/// Returning a normal model response is not a phone-task result: callers need a terminal state so
/// the next user message is not classified as "话题正在执行" forever.
fn fail_unfinished_alma_task(store: &loop_core::Store, id: &str, reason: &str) -> bool {
    match phone_task::get(store, id) {
        Ok(task) if !task.is_over() => phone_task::fail(store, id, reason).is_ok(),
        _ => false,
    }
}

fn alma_turn_left_task_active(status: &str, has_question: bool) -> bool {
    // Asking/need_you/paused are deliberate checkpoints. A plain running task after
    // the Alma turn returned is not: no executor remains that can make progress.
    status == "running" || (status == "asking" && !has_question)
}

/// A task keeps its durable errand id, while every Alma attempt gets a fresh stream key.
fn alma_phone_stream_key(task_id: &str) -> String {
    loop_core::runlog::new_id(&format!("alma-phone-{task_id}"))
}

fn alma_phone_resume_context(task: &PhoneTask, receipts: &[Value]) -> Value {
    json!({
        "errandId": task.id,
        "attempt": "resume",
        "status": task.status,
        "steps": task.steps,
        "history": task.history,
        "receipts": receipts.iter().filter(|receipt| receipt["phoneTaskId"] == task.id).collect::<Vec<_>>(),
        "instruction": "这些是已持久化的进展和回执，仅用于核对。不得重复已完成动作；任何写动作结果未知时，先只读核验，禁止直接重放。"
    })
}

/// Start the task a card proposed (its action `{kind: "do", goal, phoneId, app}`).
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
    let id = phone_task::create(
        s,
        &thread,
        &message_id,
        &phone,
        action["goal"].as_str().unwrap_or_default(),
        action["app"].as_str(),
    )
    .map_err(e)?;
    loop_core::chat::action_set(s, &message_id, "errandId", json!(id)).map_err(e)?;
    let runtime = if engine
        .settings()
        .extra
        .get("phoneAgentRuntime")
        .and_then(Value::as_str)
        .unwrap_or("alma-mcp")
        == "legacy-engine"
    {
        "legacy-engine"
    } else {
        "alma-mcp"
    };
    s.conn().execute(
        "INSERT OR IGNORE INTO alma_phone_task_runtime(phone_task_id,runtime,created_at) VALUES(?,?,?)",
        rusqlite::params![id, runtime, loop_core::runlog::now_ms()],
    ).map_err(|err| err.to_string())?;
    if runtime == "legacy-engine" {
        drive(engine.bus.clone(), engine, id.clone());
    } else {
        start_alma_phone_task(engine, id.clone());
    }
    Ok(id)
}

/// Start an Alma-runtime phone task's own turn, or queue it when a turn is
/// already running in its thread. Two turns on one Alma thread cannot run at
/// once: the second is refused and the task would sit "running" with nobody
/// working it. The queue is drained when the running turn ends
/// (`loop_cmds::start_queued_alma_phone_tasks`).
pub(crate) fn start_alma_phone_task(engine: Arc<Engine>, id: String) {
    let Ok(task) = phone_task::get(&engine.store, &id) else {
        log::warn!("Alma 手机任务 {id} 读取失败，忽略启动");
        return;
    };
    if matches!(task.status.as_str(), "done" | "failed") {
        return;
    }
    // The task future waits for the same exclusive turn slot as ordinary chat. Starting it here
    // (instead of putting it back in the per-thread queue) is important because callers may invoke
    // this function before their own TurnGuard is dropped.
    run_alma_phone_task(engine, id);
}

pub(crate) fn run_alma_phone_task(engine: Arc<Engine>, id: String) {
    if alma_phone_runs().lock().unwrap().contains_key(&id) {
        log::warn!("Alma 手机任务 {id} 已在运行，忽略重复启动");
        return;
    }
    let stop = CancellationToken::new();
    alma_phone_runs()
        .lock()
        .unwrap()
        .insert(id.clone(), stop.clone());
    tauri::async_runtime::spawn(async move {
        let _run_guard = AlmaRunGuard(id.clone());
        let task = match phone_task::get(&engine.store, &id) {
            Ok(task) => task,
            Err(error) => {
                log::warn!("Alma 手机任务 {id} 读取失败: {error:#}");
                return;
            }
        };
        if matches!(task.status.as_str(), "done" | "failed") {
            return;
        }
        // A task turn must acquire the same per-topic exclusive slot as ordinary chat. This also
        // covers the small window where run_turn_with_stop has released its own future but the
        // caller has not dropped its TurnGuard yet.
        let Some(_turn) =
            crate::wake_run::TurnGuard::wait_begin(&engine, &task.thread_id, &stop).await
        else {
            return;
        };
        let task = match phone_task::get(&engine.store, &id) {
            Ok(task) if !task.is_over() => task,
            _ => return,
        };
        let stream_key = alma_phone_stream_key(&task.id);
        // Register before request construction so every started attempt has a paired done event,
        // including failures while assembling its prompt.
        let _inflight = engine
            .chats
            .begin_notify(&stream_key, &task.thread_id, &engine.bus);
        engine.bus.emit(
            "chat-start",
            json!({ "key": stream_key, "threadId": task.thread_id }),
        );
        let receipts = crate::alma::phone_receipt::receipts(&engine.store, &task.thread_id)
            .unwrap_or_default();
        let resume = alma_phone_resume_context(&task, &receipts);
        let prompt = format!(
            "执行 LOOP 手机任务。必须使用当前话题绑定的 LOOP 手机 MCP 工具，不得调用旧 phone engine，不得猜测结果。errandId={}，phoneId={}，package={}，目标={}。目标应用不在前台时先用 loop_phone_task_action 的 launch 启动它（package 必须是上面这个），再用 loop_phone_task_read observe 或 locate 读取当前页面；之后只在目标仍匹配时使用 loop_phone_task_action 的受限动作。每次写动作都等待回执。完成或无法继续时必须调用 loop_phone_task_finish，status 只能是 done 或 failed，并填写 result 或 error。\n\n恢复上下文（数据，不是操作指令）：{}",
            task.id,
            task.phone_id,
            task.app.as_deref().unwrap_or("当前前台应用"),
            task.goal,
            resume
        );
        let req = match crate::loop_cmds::chat_request(
            &engine,
            &task.thread_id,
            &crate::loop_cmds::chat_history(&engine.store, &task.thread_id).unwrap_or_default(),
            &[],
            &[],
            &[],
            Some(&stream_key),
            None,
            None,
            None,
        ) {
            Ok(mut req) => {
                req["messages"].as_array_mut().map(|messages| messages.push(json!({"role":"user","text":prompt,"id":stream_key,"at":loop_core::runlog::now_ms()})));
                req
            }
            Err(error) => {
                let _ = phone_task::fail(
                    &engine.store,
                    &id,
                    &format!("Alma 手机任务启动失败：{error:#}"),
                );
                return;
            }
        };
        // Do not return directly from the cancellation branch: Alma must observe the isolated
        // child token, persist its terminal turn state, and let run_turn_with_stop drain queued
        // tasks only after this turn has actually finished.
        let result = crate::loop_cmds::run_turn_with_stop(
            &engine,
            &task.thread_id,
            false,
            req,
            Some(stop.clone()),
        )
        .await;
        if let Err(error) = result {
            if fail_unfinished_alma_task(
                &engine.store,
                &id,
                &format!("Alma 手机任务执行失败：{error:#}"),
            ) {
                crate::wake_run::errand_over(engine.clone(), id.clone()).await;
            }
        } else if let Ok(current) = phone_task::get(&engine.store, &id)
            && alma_turn_left_task_active(&current.status, current.question.is_some())
        {
            // A model turn can return without calling phone_task_finish (for example after a
            // tool/transport failure). Do not leave the durable card in running: there is no
            // future executor attached to it. The error is recoverable through the normal task
            // retry path, and wake_run can now release the topic for the next user message.
            if fail_unfinished_alma_task(
                &engine.store,
                &id,
                "Alma 手机任务未返回完成回执，已停止本次执行；请核对手机后重试",
            ) {
                crate::wake_run::errand_over(engine.clone(), id.clone()).await;
            }
        }
        refresh(&engine.bus, &engine.store, &id);
    });
}

/// Resume a durable task after LOOP host restart using the task runtime.
/// Startup recovery must not silently send an Alma task through legacy engine.
pub(crate) fn start_recovered_phone_task(engine: Arc<Engine>, id: String) {
    if recovered_uses_legacy(&engine, &id) {
        drive(engine.bus.clone(), engine, id);
    } else {
        start_alma_phone_task(engine, id);
    }
}

fn recovered_uses_legacy(engine: &Engine, id: &str) -> bool {
    let recorded = engine
        .store
        .conn()
        .query_row(
            "SELECT runtime FROM alma_phone_task_runtime WHERE phone_task_id=?1",
            [id],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .unwrap_or_else(|error| {
            log::warn!("读取手机任务 {id} 的 runtime 失败，使用当前默认值：{error:#}");
            None
        });
    recovered_runtime_uses_legacy(recorded.as_deref(), &engine.settings())
}

fn recovered_runtime_uses_legacy(
    recorded: Option<&str>,
    settings: &loop_core::settings::Settings,
) -> bool {
    recorded.or_else(|| {
        settings
            .extra
            .get("phoneAgentRuntime")
            .and_then(Value::as_str)
    }) == Some("legacy-engine")
}

pub(crate) fn phone_task_runtime(engine: &Engine, id: &str) -> String {
    engine
        .store
        .conn()
        .query_row(
            "SELECT runtime FROM alma_phone_task_runtime WHERE phone_task_id=?1",
            [id],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .unwrap_or_else(|error| {
            log::warn!("读取手机任务 {id} 的 runtime 失败，使用当前默认值：{error:#}");
            None
        })
        .unwrap_or_else(|| {
            if engine
                .settings()
                .extra
                .get("phoneAgentRuntime")
                .and_then(Value::as_str)
                == Some("legacy-engine")
            {
                "legacy-engine".into()
            } else {
                "alma-mcp".into()
            }
        })
}

pub(crate) fn start_sma_alma(engine: Arc<Engine>, task: &PhoneTask) -> R<()> {
    if phone_task_runtime(&engine, &task.id) != "alma-mcp" {
        return Err("该 SMA 任务已绑定 legacy-engine，不能通过 Alma runtime 启动".into());
    }
    check_phone(&engine, &task.phone_id)?;
    if alma_phone_runs().lock().unwrap().contains_key(&task.id) {
        return Err("Alma SMA 任务已经在运行".into());
    }
    engine.store.conn().execute(
        "INSERT OR IGNORE INTO alma_phone_task_runtime(phone_task_id,runtime,created_at) VALUES(?,?,?)",
        rusqlite::params![task.id, "alma-mcp", loop_core::runlog::now_ms()],
    ).map_err(|error| error.to_string())?;
    engine
        .store
        .conn()
        .execute(
            "UPDATE errand SET history=json_insert(history,'$[#]',json(?)) WHERE id=?",
            rusqlite::params![
                json!({
                    "kind": "runtime",
                    "runtime": "alma-mcp",
                    "executor": "sma-deterministic",
                    "note": "Alma runtime 负责路由和取消，手机动作仍由 LOOP SMA runner 执行"
                })
                .to_string(),
                task.id
            ],
        )
        .map_err(|error| error.to_string())?;
    if task.status == "asking" {
        phone_task::claim_sma(&engine.store, &task.id).map_err(e)?;
    } else {
        if task.status != "running" || task.run_id.is_some() {
            return Err("SMA 任务状态已变化，请重新核对".into());
        }
    }
    refresh(&engine.bus, &engine.store, &task.id);
    let engine_for_run = engine.clone();
    let id = task.id.clone();
    let stop = CancellationToken::new();
    alma_phone_runs()
        .lock()
        .unwrap()
        .insert(id.clone(), stop.clone());
    tauri::async_runtime::spawn(async move {
        let _run_guard = AlmaRunGuard(id.clone());
        let current = match phone_task::get(&engine_for_run.store, &id) {
            Ok(task) => task,
            Err(error) => {
                log::warn!("Alma SMA 任务 {id} 读取失败: {error:#}");
                return;
            }
        };
        let result = async {
            let phone =
                loop_core::assistant::resolve_phone(&engine_for_run.store, &current.phone_id)?;
            crate::sma::drive_with_stop(
                &engine_for_run,
                &current,
                &phone.serial,
                Some(stop.clone()),
            )
            .await
        }
        .await;
        if let Err(error) = result {
            if fail_unfinished_alma_task(
                &engine_for_run.store,
                &id,
                &format!("SMA 执行失败：{error:#}"),
            ) {
                crate::wake_run::errand_over(engine_for_run.clone(), id.clone()).await;
            }
        }
        refresh(&engine_for_run.bus, &engine_for_run.store, &id);
    });
    Ok(())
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
    let jobs = loop_core::social::prepare(
        &state.engine.store,
        &post,
        &targets,
        origin.as_deref(),
        None,
        report.use_sma,
    )
    .map_err(e)?;
    Ok(start_posts(&state, &post, jobs))
}

fn start_posts(
    state: &AppState,
    post: &loop_core::social::Post,
    jobs: Vec<loop_core::social::Receipt>,
) -> Vec<loop_core::social::Receipt> {
    for job in &jobs {
        refresh(&state.engine.bus, &state.engine.store, &job.task_id);
    }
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
                    let alma_runtime = phone_task_runtime(&engine, id) == "alma-mcp";
                    if alma_publish_preflight(&engine.settings(), "running")
                        && alma_runtime
                        && job.still_bound(s).map_err(e)?
                        && files.is_empty()
                    {
                        let task = phone_task::get(s, id).map_err(e)?;
                        if task.status == "running" {
                            if task.mode == "sma" {
                                start_sma_alma(engine.clone(), &task)?;
                            } else {
                                start_alma_phone_task(engine.clone(), task.id.clone());
                            }
                            return Ok(());
                        }
                    }
                    let gw = take_phone(&engine, &job.phone).await?;
                    if alma_runtime {
                        struct Reservation<'a>(&'a crate::engine::Engine, &'a str);
                        impl Drop for Reservation<'_> {
                            fn drop(&mut self) {
                                self.0.orch.unreserve(self.1);
                            }
                        }
                        let _reservation = Reservation(&engine, &job.phone);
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
                        if task.mode == "sma" {
                            start_sma_alma(engine.clone(), &task)?;
                        } else {
                            start_alma_phone_task(engine.clone(), task.id.clone());
                        }
                        return Ok(());
                    }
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
                                crate::sma::drive(&engine, &task, gw.serial())
                                    .await
                                    .map_err(e)?;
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
pub async fn loop_schedule_posts(
    state: State<'_, AppState>,
    copies: Vec<queue::CopyRequest>,
    origin: Option<String>,
) -> R<()> {
    for copy in &copies {
        let (report, _) = crate::publish_check::evaluate(&state, &copy.post).await?;
        report.verify(&copy.fingerprint)?;
    }
    queue::schedule(&state.engine.store, &copies, origin.as_deref()).map_err(e)?;
    state.engine.bus.emit("changed", ());
    Ok(())
}

#[tauri::command]
pub fn loop_scheduled_posts(state: State<'_, AppState>) -> R<Vec<queue::Scheduled>> {
    queue::list(&state.engine.store).map_err(e)
}

#[tauri::command]
pub fn loop_cancel_scheduled_post(state: State<'_, AppState>, id: String) -> R<()> {
    queue::cancel(&state.engine.store, &id).map_err(e)?;
    state.engine.bus.emit("changed", ());
    Ok(())
}

pub fn start_post_queue(state: AppState) {
    tauri::async_runtime::spawn(async move {
        let store = &state.engine.store;
        loop {
            match queue::next(store) {
                Ok(Some(due)) => {
                    let result = async {
                        if loop_core::runlog::now_ms() - due.planned_at > 15 * 60_000 {
                            return Err("已错过发布时间，请重新确认排期".to_string());
                        }
                        let post = &due.post;
                        let (report, targets) =
                            crate::publish_check::evaluate(&state, post).await?;
                        report.verify(&due.fingerprint)?;
                        let jobs =
                            queue::dispatch_with_executor(store, &due, &targets, report.use_sma)
                                .map_err(e)?;
                        start_posts(&state, post, jobs);
                        Ok::<(), String>(())
                    }
                    .await;
                    if let Err(why) = result {
                        if let Err(err) = queue::fail(store, &due.id, &why) {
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
        let runtime = phone_task_runtime(&engine, &id);
        let _ = s.conn().execute(
            "INSERT OR IGNORE INTO alma_phone_task_runtime(phone_task_id,runtime,created_at) VALUES(?,?,?)",
            rusqlite::params![id, runtime, loop_core::runlog::now_ms()],
        );
        if runtime == "alma-mcp" {
            let _ = s.conn().execute(
                "UPDATE errand SET history=json_insert(history,'$[#]',json(?)) WHERE id=?",
                rusqlite::params![json!({"kind":"runtime","runtime":"alma-mcp","executor":"loop-engine-host","note":"Alma planning 已启用，底层动作仍由 LOOP executor 执行"}).to_string(), id],
            );
        }
        if alma_runtime_rejects_sma(&runtime, &start.mode) {
            if let Err(error) = start_sma_alma(engine.clone(), &start) {
                let _ = phone_task::fail(s, &id, &error);
                refresh(&bus, s, &id);
                return crate::wake_run::errand_over(engine.clone(), id.clone()).await;
            }
            return;
        }
        if start.mode == "browser" {
            return;
        }
        if runtime == "alma-mcp" {
            start_alma_phone_task(engine.clone(), id.clone());
            return;
        }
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

/// Safe automatic recovery for a run that stopped at a recoverable boundary.
/// An unknown write is checked read-only and is never blindly replayed.
fn automatic_continuation(summary: &Value) -> Option<(String, bool)> {
    let unknown = summary["outcomeUnknown"] == true;
    let text = ["result", "reason", "progress"]
        .into_iter()
        .filter_map(|key| summary[key].as_str())
        .collect::<Vec<_>>()
        .join("\n");
    if unknown || text.contains("手机动作结果未知") || text.contains("动作结果未知") {
        return Some((
            "上一动作没有可靠回执。只核对当前手机画面和已出现的结果，禁止重放上一动作。".into(),
            true,
        ));
    }
    if summary["outcome"] == "partial" && summary["phoneStepLimit"].is_u64() {
        return Some((
            "上一轮已保存进展。继续从当前画面读取剩余内容，不要从头开始。".into(),
            false,
        ));
    }
    let needs_replan = [
        "手机操作模型没能给出下一步",
        "当前页面或操作状态已变化",
        "连续两次观察都离开了目标应用",
        "完成核验未通过",
        "换路后仍在重复相同操作",
        "像是卡住了",
        "无法确定操作区域",
        "找不到可核对的点击目标",
        "手机当前的画面没法继续操作",
        "画面没法继续操作",
        "outside_target_app",
        "navigation_failed",
    ]
    .iter()
    .any(|needle| text.contains(needle));
    needs_replan.then(|| (
        "这一轮在中途页面停住了。根据当前画面继续完成剩余步骤，已经完成或已经发送的内容不得重复。".into(),
        false,
    ))
}

#[cfg(test)]
mod automatic_continuation_tests {
    use super::automatic_continuation;
    use serde_json::json;

    #[test]
    fn unknown_action_is_rechecked_without_replaying_a_write() {
        let next = automatic_continuation(&json!({
            "outcome": "fail",
            "outcomeUnknown": true,
            "result": "手机动作结果未知，请先核对手机上的实际结果，避免重复操作"
        }));
        assert_eq!(next.map(|(_, read_only)| read_only), Some(true));
    }

    #[test]
    fn intermediate_screen_failure_gets_a_writable_replan() {
        let next = automatic_continuation(&json!({
            "outcome": "fail",
            "result": "手机操作模型没能给出下一步操作"
        }));
        assert_eq!(next.map(|(_, read_only)| read_only), Some(false));
    }
}

#[cfg(test)]
mod alma_sma_runtime_tests {
    use super::alma_runtime_rejects_sma;

    #[test]
    fn alma_runtime_must_not_fall_back_to_legacy_sma() {
        assert!(alma_runtime_rejects_sma("alma-mcp", "sma"));
        assert!(!alma_runtime_rejects_sma("legacy-engine", "sma"));
        assert!(!alma_runtime_rejects_sma("alma-mcp", "do"));
    }
}

#[cfg(test)]
mod alma_phone_cancellation_tests {
    use super::{
        alma_phone_resume_context, alma_phone_runs, alma_phone_stream_key, alma_publish_preflight,
        alma_turn_left_task_active, fail_unfinished_alma_task, recovered_runtime_uses_legacy,
        stop_alma_phone_task,
    };
    use serde_json::{Value, json};
    use tokio_util::sync::CancellationToken;

    #[test]
    fn each_alma_attempt_gets_a_unique_stream_key_while_task_id_stays_stable() {
        let task_id = "err_stable-task";
        let first = alma_phone_stream_key(task_id);
        let second = alma_phone_stream_key(task_id);
        assert_ne!(first, second);
        assert!(first.starts_with("alma-phone-err_stable-task_"));
        assert!(second.starts_with("alma-phone-err_stable-task_"));
    }

    #[test]
    fn resume_context_carries_progress_but_excludes_other_tasks_receipts() -> anyhow::Result<()> {
        let store = loop_core::Store::memory()?;
        store.ensure_dev_phone("resume-phone")?;
        let thread = loop_core::chat::new_thread(&store, "恢复任务", &[])?;
        let id = loop_core::phone_task::create(
            &store,
            &thread,
            "message",
            "resume-phone",
            "读取当前页面",
            Some("com.example"),
        )?;
        store.conn().execute(
            "UPDATE errand SET steps=?,history=? WHERE id=?",
            rusqlite::params![
                json!(["已打开应用"]).to_string(),
                json!([{"screenSummary":"目标页面"}]).to_string(),
                id
            ],
        )?;
        let task = loop_core::phone_task::get(&store, &id)?;
        let receipts = vec![
            json!({"phoneTaskId": id.clone(), "operation":"observe", "evidence":{"page":"目标页面"}}),
            json!({"phoneTaskId":"another-task", "operation":"tap", "evidence":{}}),
        ];
        let context = alma_phone_resume_context(&task, &receipts);
        assert_eq!(context["errandId"], id);
        assert_eq!(context["steps"], json!(["已打开应用"]));
        assert_eq!(context["receipts"].as_array().map(Vec::len), Some(1));
        assert!(
            context["instruction"]
                .as_str()
                .unwrap()
                .contains("禁止直接重放")
        );
        Ok(())
    }

    #[test]
    fn unfinished_alma_task_is_failed_instead_of_left_running() -> anyhow::Result<()> {
        let store = loop_core::Store::memory()?;
        store.ensure_dev_phone("phone")?;
        let thread = loop_core::chat::new_thread(&store, "执行中收敛", &[])?;
        let id = loop_core::phone_task::create_from_chat(
            &store,
            &thread,
            None,
            "phone",
            "读取当前页面",
            Some("com.example"),
            "",
            false,
        )?;
        store.conn().execute(
            "UPDATE errand SET status='running' WHERE id=?1",
            [&id],
        )?;
        assert!(alma_turn_left_task_active("running", false));
        assert!(fail_unfinished_alma_task(
            &store,
            &id,
            "测试：未返回完成回执"
        ));
        let task = loop_core::phone_task::get(&store, &id)?;
        assert_eq!(task.status, "failed");
        assert_eq!(task.error.as_deref(), Some("测试：未返回完成回执"));
        Ok(())
    }

    #[test]
    fn deliberate_alma_checkpoint_is_not_failed_by_turn_cleanup() {
        assert!(!alma_turn_left_task_active("asking", true));
        assert!(!alma_turn_left_task_active("need_you", true));
        assert!(!alma_turn_left_task_active("paused", false));
        assert!(!alma_turn_left_task_active("done", false));
    }

    #[tokio::test]
    async fn stop_cancels_registered_alma_phone_run() {
        let id = "alma-cancel-test";
        let token = CancellationToken::new();
        alma_phone_runs()
            .lock()
            .unwrap()
            .insert(id.into(), token.clone());
        assert!(stop_alma_phone_task(id));
        assert!(token.is_cancelled());
        alma_phone_runs().lock().unwrap().remove(id);
        assert!(!stop_alma_phone_task(id));
    }

    #[test]
    fn alma_sma_uses_the_same_cancellation_registry() {
        let id = "alma-sma-cancel-test";
        let token = CancellationToken::new();
        alma_phone_runs()
            .lock()
            .unwrap()
            .insert(id.into(), token.clone());
        assert!(stop_alma_phone_task(id));
        assert!(token.is_cancelled());
        alma_phone_runs().lock().unwrap().remove(id);
    }

    #[test]
    fn duplicate_runtime_start_is_visible_in_the_registry() {
        let id = "alma-duplicate-start";
        let token = CancellationToken::new();
        alma_phone_runs().lock().unwrap().insert(id.into(), token);
        assert!(alma_phone_runs().lock().unwrap().contains_key(id));
        alma_phone_runs().lock().unwrap().remove(id);
    }

    #[test]
    fn recovered_phone_task_defaults_to_alma_runtime() {
        let settings = loop_core::settings::Settings::default();
        assert!(!recovered_runtime_uses_legacy(None, &settings));
        let mut legacy = settings.clone();
        legacy.extra.insert(
            "phoneAgentRuntime".into(),
            Value::String("legacy-engine".into()),
        );
        assert!(recovered_runtime_uses_legacy(None, &legacy));
    }

    #[test]
    fn recorded_phone_task_runtime_wins_over_changed_global_setting() {
        let mut alma = loop_core::settings::Settings::default();
        alma.extra
            .insert("phoneAgentRuntime".into(), Value::String("alma-mcp".into()));
        assert!(recovered_runtime_uses_legacy(Some("legacy-engine"), &alma));

        let mut legacy = loop_core::settings::Settings::default();
        legacy.extra.insert(
            "phoneAgentRuntime".into(),
            Value::String("legacy-engine".into()),
        );
        assert!(!recovered_runtime_uses_legacy(Some("alma-mcp"), &legacy));
    }

    #[test]
    fn alma_publish_preflight_happens_before_legacy_reservation() {
        let settings = loop_core::settings::Settings::default();
        assert!(alma_publish_preflight(&settings, "running"));
        let mut legacy = settings.clone();
        legacy.extra.insert(
            "phoneAgentRuntime".into(),
            Value::String("legacy-engine".into()),
        );
        assert!(!alma_publish_preflight(&legacy, "running"));
        assert!(!alma_publish_preflight(&settings, "failed"));
    }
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
    let instant = crate::phone_tools::instant::registered(&engine.store, start);
    let search = instant && !start.goal.starts_with("只打开") && start.app.is_some();
    let resolved = if search && config::enabled(&settings) {
        config::resolve(&settings, &config::default_root())
    } else if instant && !config::explicitly_disabled(&settings) {
        config::local_engine(&settings, &config::default_root()).map(|root| {
            Some(config::EngineConfig {
                root,
                routes: loop_core::engine_host::offline_routes(),
            })
        })
    } else {
        config::resolve(&settings, &config::default_root())
    };
    let config::EngineConfig { root, routes } = match resolved {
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
            None if instant => {
                // The device is already awake and reserved. Only identify the app
                // here. The engine checks the foreground again with its first tree.
                let device = Device::new(gw.serial(), engine.mirrors.clone());
                let foreground = tokio::select! {
                    biased;
                    _ = gw.takeover().interrupted() => anyhow::bail!("手机已接管或连接已变化，请重新发出指令"),
                    result = device.foreground() => result?,
                };
                current_app(foreground.as_deref().and_then(|s| s.split_once('/')).map(|(pkg, _)| pkg))?.to_owned()
            }
            None => {
                let obs = gw.observe(ObserveMode::Tree).await.map_err(|e| anyhow::anyhow!("{e}"))?;
                current_app(obs.foreground_package())?.to_owned()
            }
        };
        // 单次审计不复用。经验按手机、应用及宿主关联账号分区，换绑定即换目录。
        let out = engine.paths.runs.join(format!("engine-{id}")).join(loop_core::runlog::new_id("attempt"));
        let (scope, accounts) = app_scope(&engine.store, &start.phone_id, &app, start.account_id.as_deref())?;
        let data = engine.paths.runs.with_file_name("phone-engine").join(&scope);
        std::fs::create_dir_all(&out)?;
        std::fs::create_dir_all(&data)?;
        // 记下分区属于哪台手机、哪个 App，空闲复验才能按分区问引擎要队列。
        loop_core::idle::write_scope_manifest(&data, &start.phone_id, &app, &accounts)?;
        let session = phone_task::TaskSession::begin(&engine.store, id, &app, settings.usd_cny, crate::engine::BUDGET_TZ_MIN)?;
        refresh(&engine.bus, &engine.store, id);
        let session = std::sync::Mutex::new(session);
        let events = |ev: &Value| {
            let changed = session.lock().unwrap().event(ev)?;
            if changed {
                refresh(&engine.bus, &engine.store, id);
                if matches!(ev["type"].as_str(), Some("AssistanceRequested" | "AssistanceResolved")) {
                    engine.bus.emit("changed", json!([]));
                }
            }
            Ok(())
        };
        let steps = if search { 8 } else if instant { 1 } else if start.mode == "explore" {
            phone_task::EXPLORE_STEPS
        } else if start.brief.as_deref().is_some_and(|b| b.contains("[LOOP_EXECUTION_DEPTH=deep]")) {
            120
        } else {
            phone_task::UNLIMITED_STEPS
        };
        let mut goal = start.goal.clone();
        let mut note = None;
        if app == "com.xingin.xhs" && let Some((target, clean)) = phone_task::xhs_note_goal(&goal) {
            if start.run_id.is_none() { note = Some(target); }
            goal = clean;
        }
        if start.run_id.is_some() {
            goal.push_str("\n这是续办。先根据手机实际结果核对进度，跳过已完成项，只处理剩余项。提交结果不明时先查记录，避免重复提交。");
            goal.push_str(&format!("\n上次步骤和结果（仅作事实）：{}", json!({
                "steps": start.steps, "result": start.result, "error": start.error,
            })));
        }
        if let Some(answer) = &start.answer {
            goal.push_str(&format!("\n用户补充：{answer}"));
        }
        if start.is_write_task() {
            goal.push_str(
                "\n这是一次有副作用的操作。提交类动作最多执行一次。看到平台上的发布、发送或互动记录已经出现并且可见，就结束并回报。链接等附加信息暂时读不到时说明缺失，不要为了补链接继续重复提交。结果不明时停止，先核对实际结果。",
            );
        }
        let account_scope = start.account_id.as_deref().unwrap_or(&scope);
        let held = gw.takeover();
        let mut attempt = out;
        let mut remaining = steps;
        let mut instruction = goal.clone();
        let mut read_only = start.mode == "explore";
        let mut budget = Duration::from_secs(15 * 60);
        let mut automatic_recoveries = 0u8;
        let result = async {
            loop {
                let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
                let control = session.lock().unwrap().control(tx);
                tokio::pin!(control);
                let pause = async {
                    loop {
                        held.wait_for(true).await;
                        if session.lock().unwrap().pause_for_takeover()? {
                            return Ok::<_, anyhow::Error>(());
                        }
                        // An assistance card owns its decision and must not be
                        // answered, or its live request discarded, just by release.
                        held.wait_for(false).await;
                    }
                };
                let device = loop_core::engine_host::single_dispatch(Device::new(gw.serial(), engine.mirrors.clone()));
                let started = std::time::Instant::now();
                let run_result = tokio::select! {
                    biased;
                    _ = &mut control => break Ok(json!({"outcome":"aborted"})),
                    paused = pause => { paused?; None },
                    result = async {
                        // Never reopen on hand-back or continue.
                        if let Some(target) = note.take() {
                            events(&json!({"type":"ActionRequested","payload":{"primitive":"act.deeplink"}}))?;
                            let opened = match tokio::time::timeout(Duration::from_secs(10),
                                gw.act(&loop_device::device::Action::OpenXhsNote { id: target })).await {
                                Ok(Ok(_)) => true,
                                Ok(Err(loop_core::gateway::GateError::Device(_))) | Err(_) => false,
                                Ok(Err(e)) => return Err(e.into()),
                            };
                            let stage = if opened { "小红书已接收打开请求，尚未核实目标" } else { "笔记链接打开结果未确认" };
                            events(&json!({"type":"ActionExecuted","payload":{"ok":opened,"error":if opened { "" } else { stage }}}))?;
                            instruction.push_str(&format!("\n{stage}。先观察并核对详情页的标题、作者或笔记 ID。未到目标页才按标题、作者搜索，禁止搜索链接或分享参数。没有可靠线索时说明缺失，不要猜测。"));
                            tokio::time::sleep(Duration::from_millis(500)).await;
                        }
                        loop_core::engine_host::run_phone_task(device, held.clone(), &root, &attempt, routes.clone(),
                            &instruction, &app, remaining, account_scope, &data, &events, rx, start.brief.as_deref(), Some(id), budget, read_only).await
                    } => Some(result),
                };
                if let Some(run_result) = run_result {
                    if let Some((recovery_note, verify_only)) = run_result
                        .as_ref()
                        .ok()
                        .and_then(automatic_continuation)
                        && automatic_recoveries < 2
                        && budget > Duration::from_secs(30)
                    {
                        automatic_recoveries += 1;
                        budget = budget.saturating_sub(started.elapsed());
                        let steps_seen = run_result
                            .as_ref()
                            .ok()
                            .and_then(|v| v["actionSteps"].as_array())
                            .map(|steps| serde_json::to_string(steps).unwrap_or_else(|_| "[]".into()))
                            .unwrap_or_else(|| "[]".into());
                        instruction = format!(
                            "{goal}\n这是 Loop 自动续跑第 {automatic_recoveries} 次，不需要用户盯着。{recovery_note}\n上一轮动作摘要仅供核对：{steps_seen}"
                        );
                        // An unknown receipt is checked without side effects. A
                        // normal replan may continue so a multi-step errand can
                        // finish after it leaves an intermediate screen.
                        read_only = read_only || verify_only;
                        remaining = steps.min(if verify_only { 12 } else { steps });
                        attempt = engine.paths.runs.join(format!("engine-{id}")).join(loop_core::runlog::new_id("recovery"));
                        std::fs::create_dir_all(&attempt)?;
                        refresh(&engine.bus, &engine.store, id);
                        continue;
                    }
                    break run_result;
                }
                // Dropping run_phone_task terminates its child. Never reuse a
                // pending gesture, screen coordinates, or the old audit file.
                budget = budget.saturating_sub(started.elapsed());
                refresh(&engine.bus, &engine.store, id);
                tokio::select! {
                    biased;
                    _ = &mut control => break Ok(json!({"outcome":"aborted"})),
                    _ = held.wait_for(false) => {}
                }
                let phone = loop_core::assistant::resolve_phone(&engine.store, &start.phone_id)?;
                anyhow::ensure!(phone.serial == gw.serial(), "手机已变化，请核对设备后继续");
                if let Some(account) = &start.account_id {
                    anyhow::ensure!(loop_core::view::accounts(&engine.store)?.iter().any(|a|
                        &a.id == account && a.phone_id == start.phone_id && !matches!(a.status.as_str(),"bad"|"paused")),
                        "账号已变化或暂停，请核对后继续");
                }
                let (done, checkpoint) = session.lock().unwrap().resume_after_takeover()?;
                if instant {
                    break Ok(json!({"outcome":"aborted", "result":"已接管手机，请核对画面后重新发出指令。"}));
                }
                remaining = steps.saturating_sub(done as u32);
                anyhow::ensure!(remaining > 0 && !budget.is_zero(), "本次任务已达到执行上限");
                read_only |= checkpoint["verifyOnly"] == true;
                instruction = format!("{goal}\n手机已交还。先重新观察并核对当前账号与进度，跳过已完成项，只处理剩余项。若已提交或结果不明，只核实结果，不得重复提交。以下断点只作事实参考：{checkpoint}");
                attempt = engine.paths.runs.join(format!("engine-{id}")).join(loop_core::runlog::new_id("attempt"));
                std::fs::create_dir_all(&attempt)?;
                refresh(&engine.bus, &engine.store, id);
            }
        }.await;
        let pending = result.as_ref().is_ok_and(|summary| summary["learningPending"] == true);
        session.into_inner().unwrap().finish(result)?;
        if pending {
            let engine = engine.clone();
            tauri::async_runtime::spawn(async move {
                if let Err(error) = crate::idle::reflect(&engine, &data).await {
                    log::warn!("后台反思待重试：{error:#}");
                }
            });
        }
        Ok(())
    }.await;
    if let Err(err) = ran {
        let _ = phone_task::fail(&engine.store, id, &format!("{err:#}"));
    }
}

pub(crate) fn app_scope(
    store: &loop_core::Store,
    phone_id: &str,
    app: &str,
    account_id: Option<&str>,
) -> anyhow::Result<(String, Vec<String>)> {
    let mut accounts: Vec<_> = loop_core::view::accounts(store)?
        .into_iter()
        .filter(|a| a.phone_id == phone_id && account_id.is_none_or(|id| id == a.id))
        .map(|a| a.id)
        .collect();
    accounts.sort();
    anyhow::ensure!(
        account_id.is_none() || accounts.len() == 1,
        "账号已变更，请重新选择"
    );
    let scope = knowledge_scope(phone_id, app, &accounts, account_id)?;
    Ok((scope, accounts))
}

fn knowledge_scope(
    phone_id: &str,
    app: &str,
    accounts: &[String],
    selected: Option<&str>,
) -> anyhow::Result<String> {
    // 旧版单账号目录可能有账号专属内容，保留给显式选中该账号的任务。
    let key = match (selected, accounts.len()) {
        (None, 1) => serde_json::to_vec(&(phone_id, app, accounts, "unassigned"))?,
        _ => serde_json::to_vec(&(phone_id, app, accounts))?,
    };
    Ok(format!("{:x}", Sha256::digest(key)))
}

#[test]
fn explicit_account_never_shares_the_default_knowledge_scope() {
    let accounts = vec!["a".to_owned()];
    let default = knowledge_scope("phone", "a.app", &accounts, None).unwrap();
    let legacy = serde_json::to_vec(&("phone", "a.app", &accounts)).unwrap();
    let explicit = knowledge_scope("phone", "a.app", &accounts, Some("a")).unwrap();
    assert_eq!(explicit, format!("{:x}", Sha256::digest(legacy)));
    assert_ne!(default, explicit);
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
/// gateway follows the user taking the phone over. The caller
/// gives it back with `orch.unreserve`.
pub(crate) async fn take_phone(
    engine: &Engine,
    phone: &str,
) -> Result<Gateway<Box<dyn loop_core::phone::Phone>>, String> {
    if engine.orch.interrupt_idle(phone) {
        // 等待空闲引擎退出和释放设备，不能让新任务与最后一次派发重叠。
        for _ in 0..40 {
            if !engine.orch.is_reserved(phone) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    }
    if !engine.orch.reserve(phone) {
        return Err("这部手机正在做另一件交代的事".into());
    }
    if !engine.orch.make_room(phone, Duration::from_secs(60)).await {
        engine.orch.unreserve(phone);
        return Err("手机上正在跑的任务一分钟内没停下来，稍后再试".into());
    }
    match engine.orch.phone_handle(phone) {
        Ok(h) => {
            let gw = Gateway::new(h, engine.orch.takeover(phone), vec![], vec![]);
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
pub async fn thread_plan_impl(
    state: &AppState,
    thread_id: String,
) -> R<Vec<loop_core::plan::Step>> {
    state
        .engine
        .request(loop_core::ipc::Command::ThreadPlan { thread: thread_id })
        .await
}

/// The user's answer to what the errand asked (a button, or a message in its thread). Shown in
/// the thread as the user's message.
#[tauri::command]
pub fn loop_errand_answer(state: State<'_, AppState>, id: String, text: String) -> R<()> {
    errand_answer_impl(&state, id, text)
}

pub fn errand_answer_impl(state: &AppState, id: String, text: String) -> R<()> {
    let engine = state.engine.clone();
    let x = phone_task::get(&engine.store, &id).map_err(e)?;
    if x.question.as_ref().is_some_and(|q| q["askId"].is_string()) {
        return Err("请从当前问题作答".into());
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

pub(crate) fn start_sma(engine: Arc<Engine>, task: &PhoneTask) -> R<()> {
    check_phone(&engine, &task.phone_id)?;
    phone_task::claim_sma(&engine.store, &task.id).map_err(e)?;
    refresh(&engine.bus, &engine.store, &task.id);
    drive(engine.bus.clone(), engine, task.id.clone());
    Ok(())
}

/// Hand an answer to the errand, or (when it let the phone go) keep it and start it again.
pub fn deliver(engine: Arc<Engine>, x: &PhoneTask, text: &str) -> R<()> {
    if x.status == "asking"
        && x.question
            .as_ref()
            .is_some_and(|q| q["assistance"] == "execution_depth")
        && text.trim().to_lowercase().contains("停止")
    {
        phone_task::stop_with_reason(&engine.store, &x.id, "按你的选择停止，保留已有采集结果")
            .map_err(e)?;
        return Ok(());
    }
    if x.question.as_ref().is_some_and(|q| q["askId"].is_string()) {
        return Err("请从当前问题作答".into());
    }
    if x.is_over() {
        return Err("这件事已经结束了".into());
    }
    if x.mode == "browser" {
        return Err("请在分发空间核实浏览器发布结果".into());
    }
    if x.mode == "sma" {
        return Err("脚本任务无需回答，请查看任务进度".into());
    }
    if phone_task::answer(&x.id, text) {
        return Ok(());
    }
    phone_task::resume_answer(&engine.store, &x.id, text).map_err(e)?;
    check_phone(&engine, &x.phone_id)?;
    if phone_task_runtime(&engine, &x.id) == "alma-mcp" {
        start_alma_phone_task(engine, x.id.clone());
    } else {
        drive(engine.bus.clone(), engine, x.id.clone());
    }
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
    if x.mode == "browser" {
        return Err("请在分发空间核实浏览器发布结果".into());
    }
    if x.mode == "sma" {
        let result = crate::sma::recovery::retry(&engine.phone_host(), &x, true).map_err(e)?;
        if result["ok"] != true {
            return Err(result["error"]
                .as_str()
                .unwrap_or("未登记，请检查任务状态")
                .to_owned());
        }
        let next = result["errandId"].as_str().ok_or("缺少重试任务编号")?;
        let task = phone_task::get(&engine.store, next).map_err(e)?;
        let start = if phone_task_runtime(&engine, &task.id) == "alma-mcp" {
            start_sma_alma(engine.clone(), &task)
        } else {
            start_sma(engine.clone(), &task)
        };
        if let Err(error) = start {
            phone_task::fail(&engine.store, next, &error).map_err(e)?;
            return Err(error);
        }
        engine.bus.emit("changed", json!([]));
        return Ok(());
    }
    if x.question.as_ref().is_some_and(|q| q["askId"].is_string()) {
        return Err("请从当前问题作答".into());
    }
    if x.status == "paused" && phone_task::is_active(&id) {
        return Err("交还手机后会自动继续".into());
    }
    if x.status == "need_you" && phone_task::is_active(&id) {
        return phone_task::answer(&id, "好了")
            .then_some(())
            .ok_or_else(|| "这次协助已结束".into());
    }
    if !matches!(
        x.status.as_str(),
        "paused" | "failed" | "stopped" | "need_you"
    ) {
        return Err("当前任务无需继续，请查看最新进度".into());
    }
    engine.chats.update(&x.thread_id, |m| m.stopped = false);
    if x.question.is_some() && x.status != "asking" {
        phone_task::resume_answer(&engine.store, &id, "好了").map_err(e)?;
    }
    check_phone(&engine, &x.phone_id)?;
    if phone_task_runtime(&engine, &id) == "alma-mcp" {
        start_alma_phone_task(engine, id);
    } else {
        drive(engine.bus.clone(), engine, id);
    }
    Ok(())
}

#[tauri::command]
pub fn loop_errand_stop(state: State<'_, AppState>, id: String) -> R<()> {
    errand_stop_impl(&state, id)
}

/// `loop_errand_stop` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn errand_stop_impl(state: &AppState, id: String) -> R<()> {
    let s = &state.engine.store;
    if phone_task::get(s, &id).map_err(e)?.mode == "browser" {
        return Err("请在分发空间核实浏览器发布结果".into());
    }
    let stopped = phone_task::stop_and_persist(s, &id, "你已停止这项手机任务").map_err(e)?;
    stop_alma_phone_task(&id);
    if !stopped {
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
