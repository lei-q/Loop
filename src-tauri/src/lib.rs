mod account;
mod aigc;
mod account_cmds;
mod adb_setup;
mod alma;
mod android_bridge;
mod app_knowledge;
mod browser;
mod bus;
mod business;
mod chat_queue;
mod cleanup;
mod codex_setup;
mod commands;
mod meeting;
mod migration;
mod computer_task_cmds;
mod core_worker;
mod creative;
mod cycle_cmds;
#[cfg(windows)]
mod desktop_drop;
mod desktop_voice;
mod device_link;
mod diagnose;
mod dispatch;
mod engine;
mod exchange;
mod experience;
mod ext_cmds;
mod idle;
mod idle_feedback;
mod keep_awake;
mod live;
mod live_prompts;
mod loop_cmds;
mod mcp_client;
mod memory_cmds;
#[cfg(target_os = "macos")]
mod native_mirror;
mod pair_cmds;
mod phone_decision;
mod phone_engine_settings;
mod phone_speech;
mod phone_task_cmds;
mod phone_tools;
mod publish_check;
mod recording;
mod relay_link;
mod settings_cmds;
mod sma;
mod sma_setup;
mod support;
mod takeover;
mod teach_cmds;
mod transfer;
mod tray;
mod updates;
mod wake_run;
mod window_frame;

use anyhow::Context;
use commands::AppState;
use loop_core::Store;
use loop_device::{adb, scrcpy::SessionManager, ws};
use rusqlite::OptionalExtension;
use tauri::Manager;

fn start_host_bridge(state: AppState) {
    if std::env::var_os("LOOP_HOST_TOKEN").is_none() {
        unsafe {
            std::env::set_var(
                "LOOP_HOST_TOKEN",
                format!("{:032x}", rand::random::<u128>()),
            );
        }
    }
    let Ok((address, token)) = loop_core::host_bridge::endpoint() else {
        return;
    };
    tauri::async_runtime::spawn(async move {
        let Ok(listener) = tokio::net::TcpListener::bind(address).await else {
            return;
        };
        while let Ok((stream, _)) = listener.accept().await {
            let state = state.clone();
            let token = token.clone();
            tauri::async_runtime::spawn(async move {
                let _ = loop_core::host_bridge::serve_one(stream, &token, |args| async move {
                    host_bridge_call(&state, args).await
                })
                .await;
            });
        }
    });
}

fn redact_sma_value(value: &serde_json::Value, key: Option<&str>) -> serde_json::Value {
    if let Some(key) = key {
        let key = key.to_ascii_lowercase();
        if [
            "token",
            "password",
            "cookie",
            "authorization",
            "secret",
            "hash",
            "path",
            "file",
            "localfiles",
        ]
        .iter()
        .any(|needle| key.contains(needle))
        {
            return serde_json::Value::String("[redacted]".into());
        }
    }
    match value {
        serde_json::Value::Object(map) => serde_json::Value::Object(
            map.iter()
                .map(|(name, child)| (name.clone(), redact_sma_value(child, Some(name))))
                .collect(),
        ),
        serde_json::Value::Array(items) => serde_json::Value::Array(
            items
                .iter()
                .map(|child| redact_sma_value(child, key))
                .collect(),
        ),
        _ => value.clone(),
    }
}

fn sma_checkpoint_summary(value: Option<&serde_json::Value>) -> serde_json::Value {
    let Some(value) = value else {
        return serde_json::Value::Null;
    };
    let mut summary = serde_json::Map::new();
    for key in [
        "kind",
        "status",
        "phase",
        "step",
        "label",
        "outcome",
        "outcomeUnknown",
        "verifyOnly",
        "submitted",
    ] {
        if let Some(child) = value.get(key) {
            summary.insert(key.into(), child.clone());
        }
    }
    serde_json::Value::Object(summary)
}

/// Whether a capability token carried with the request may act on `task`.
/// Without a token the legacy loopback path applies. `created_at` is the
/// task's creation time: a turn's token reaches the tasks it registers itself,
/// whose ids could not be known when it was issued.
fn capability_allows_task(
    args: &serde_json::Value,
    thread: &str,
    task: &str,
    created_at: i64,
) -> anyhow::Result<()> {
    if let Some(capability) = args.get("_capability") {
        let secret = std::env::var("LOOP_HOST_TOKEN").context("LOOP_HOST_TOKEN 未配置")?;
        loop_core::host_bridge::validate_signed_capability(
            capability,
            &secret,
            thread,
            loop_core::runlog::now_ms(),
        )?;
        anyhow::ensure!(
            loop_core::host_bridge::capability_covers_task(capability, task, created_at),
            "能力 token 与当前任务不匹配"
        );
    }
    Ok(())
}

fn validate_optional_capability(args: &serde_json::Value, thread: &str) -> anyhow::Result<()> {
    if let Some(capability) = args.get("_capability") {
        let secret = std::env::var("LOOP_HOST_TOKEN").context("LOOP_HOST_TOKEN 未配置")?;
        loop_core::host_bridge::validate_signed_capability(
            capability,
            &secret,
            thread,
            loop_core::runlog::now_ms(),
        )?;
    }
    Ok(())
}

#[cfg(test)]
mod sma_register_tests;

fn sma_register_request(
    args: &serde_json::Value,
    thread: &str,
) -> anyhow::Result<serde_json::Value> {
    let mut request = args.as_object().context("SMA 登记参数必须是对象")?.clone();
    // 仅剥离已处理的 Host 信封字段，其他未知字段仍交由 SMA 严格校验。
    request.remove("op");
    request.remove("_capability");
    request.remove("threadId");
    request.insert("_thread".into(), serde_json::json!(thread));
    Ok(serde_json::Value::Object(request))
}

async fn host_bridge_call(
    state: &AppState,
    args: serde_json::Value,
) -> anyhow::Result<serde_json::Value> {
    let op = args["op"].as_str().unwrap_or_default();
    match op {
        "capabilities" => {
            let thread = args["threadId"].as_str().context("threadId 缺失")?;
            if let Some(capability) = args.get("_capability") {
                let secret = std::env::var("LOOP_HOST_TOKEN").context("LOOP_HOST_TOKEN 未配置")?;
                loop_core::host_bridge::validate_signed_capability(
                    capability,
                    &secret,
                    thread,
                    loop_core::runlog::now_ms(),
                )?;
            }
            Ok(serde_json::json!({
            "scope": {"threadId": args["threadId"], "taskId": args["taskId"]},
            "expiresInMs": 15 * 60 * 1000,
            "runtime": "alma",
            "levels": ["loop-read", "loop-host-actions", "computer-workspace", "skills", "mcp-discovery", "task-subagents"],
            "shellBroker": "computer-task-host",
            "databaseWrite": false,
            "deviceExecutor": "loop-host"
            }))
        }
        "computer_capabilities" => computer_task_cmds::readiness(&state.engine.paths.settings),
        "computer_tasks" => {
            let thread = args["threadId"].as_str().context("threadId 缺失")?;
            Ok(serde_json::to_value(loop_core::computer_task::in_thread(
                &state.store,
                thread,
            )?)?)
        }
        "computer_stop" => {
            let thread = args["threadId"].as_str().context("threadId 缺失")?;
            let id = args["id"].as_str().context("id 缺失")?;
            let task = loop_core::computer_task::get(&state.store, id)?;
            anyhow::ensure!(task.thread_id == thread, "电脑任务不属于当前话题");
            capability_allows_task(&args, thread, id, task.created_at)?;
            computer_task_cmds::stop(
                state.engine.agent.clone(),
                state.store.clone(),
                state.engine.bus.clone(),
                id,
            )
            .await?;
            Ok(serde_json::json!({"ok":true}))
        }
        "computer_start" => {
            let thread = args["threadId"].as_str().context("threadId 缺失")?;
            validate_optional_capability(&args, thread)?;
            let goal = args["goal"].as_str().context("goal 缺失")?;
            anyhow::ensure!(!goal.trim().is_empty(), "goal 不能为空");
            anyhow::ensure!(!state.engine.chats.modes(thread).stopped, "当前话题已停止");
            let active = state.store.conn().query_row(
                "SELECT EXISTS(SELECT 1 FROM computer_task WHERE thread_id=? AND status IN ('queued','running','waiting'))",
                [thread], |row| row.get::<_, bool>(0),
            )?;
            anyhow::ensure!(!active, "当前话题已有电脑任务，请先等待或停止原任务");
            let workdir = args["folder"].as_str();
            let result = computer_task_cmds::create_and_start(
                state.engine.agent.clone(),
                state.store.clone(),
                state.engine.paths.settings.clone(),
                &state.engine.paths.skills,
                thread,
                goal,
                workdir,
                args["readOnly"].as_bool().unwrap_or(false),
                args["network"].as_bool().unwrap_or(false),
                args["video"].as_bool().unwrap_or(false),
                args.get("deliverables")
                    .cloned()
                    .unwrap_or(serde_json::Value::Null),
                state.engine.bus.clone(),
            )?;
            Ok(result)
        }
        "phone_task_target" | "phone_task_register" => {
            let thread = args["threadId"].as_str().context("threadId 缺失")?;
            validate_optional_capability(&args, thread)?;
            let phone = args["phoneId"].as_str().context("phoneId 缺失")?;
            let package = args["package"].as_str().context("package 缺失")?;
            anyhow::ensure!(!state.engine.chats.modes(thread).stopped, "当前话题已停止");
            let runtime = phone_task_runtime(&state.engine.settings());
            let account = args["accountId"].as_str();
            if op == "phone_task_target" {
                // 旧 loop_run 直接调用引擎，先在宿主只读核对账号和真实设备，不登记第二条任务。
                anyhow::ensure!(
                    runtime == "legacy-engine",
                    "请使用 loop_phone_task 登记手机任务"
                );
                let device = loop_core::view::phones(&state.store)?
                    .into_iter()
                    .find(|item| item.id == phone)
                    .context("手机不属于 LOOP，请使用绑定的手机 ID")?;
                let account = loop_core::phone_task::chat_target(
                    &state.store.conn(),
                    thread,
                    account,
                    phone,
                    Some(package),
                )?;
                return Ok(serde_json::json!({"accountId":account, "serial":device.serial}));
            }
            let goal = args["goal"].as_str().context("goal 缺失")?;
            anyhow::ensure!(!goal.trim().is_empty(), "goal 不能为空");
            if runtime == "alma-mcp" {
                let client = state
                    .engine
                    .agent
                    .alma
                    .client_for_health(&state.engine)
                    .await?;
                let capabilities = client.capabilities().await?;
                anyhow::ensure!(
                    capabilities.missing().is_empty(),
                    "Alma harness 能力未就绪: {}",
                    capabilities.missing().join(", ")
                );
            }
            anyhow::ensure!(
                loop_core::view::phones(&state.store)?
                    .iter()
                    .any(|item| item.id == phone),
                "手机不属于 LOOP"
            );
            let active: bool = state.store.conn().query_row(
                "SELECT EXISTS(SELECT 1 FROM errand WHERE thread_id=? AND phone_id=? AND status IN ('running','asking','need_you','paused'))",
                rusqlite::params![thread, phone], |row| row.get(0),
            )?;
            anyhow::ensure!(
                !active,
                "当前话题已有这部手机的活跃任务，请先等待或停止原任务"
            );
            let id = loop_core::phone_task::create_from_chat_with_runtime(
                &state.store,
                thread,
                account,
                phone,
                goal,
                Some(package),
                "",
                false,
                runtime,
            )?;
            if should_start_legacy_phone_executor(runtime) {
                crate::phone_task_cmds::drive(
                    state.engine.bus.clone(),
                    state.engine.clone(),
                    id.clone(),
                );
            } else {
                // The registering turn is still running on this Alma thread, so the task's own
                // turn waits in the thread's queue and starts when that turn ends.
                crate::phone_task_cmds::start_alma_phone_task(state.engine.clone(), id.clone());
            }
            Ok(
                serde_json::json!({"ok":true,"errandId":id,"status":"queued","runtime":runtime,"threadId":thread,"note":"已登记 LOOP 手机任务，当前回合结束后由 LOOP Host 启动执行；本回合不要再登记同一部手机的任务"}),
            )
        }
        "phone_task_status" => {
            let thread = args["threadId"].as_str().context("threadId 缺失")?;
            let id = args["errandId"].as_str().context("errandId 缺失")?;
            let task = loop_core::phone_task::get(&state.store, id)?;
            anyhow::ensure!(task.thread_id == thread, "手机任务不属于当前话题");
            let receipts = crate::alma::phone_receipt::receipts(&state.store, thread)?;
            let receipts: Vec<_> = receipts
                .into_iter()
                .filter(|receipt| receipt["phoneTaskId"] == id)
                .collect();
            let runtime: Option<String> = state
                .store
                .conn()
                .query_row(
                    "SELECT runtime FROM alma_phone_task_runtime WHERE phone_task_id=?",
                    [id],
                    |row| row.get(0),
                )
                .optional()?;
            Ok(
                serde_json::json!({"errandId":id,"runtime":runtime,"status":task.status,"phoneId":task.phone_id,"package":task.app,"goal":task.goal,"steps":task.steps,"question":task.question,"result":task.result,"error":task.error,"receipts":receipts}),
            )
        }
        "sma_search" | "sma_describe" => {
            let thread = args["threadId"].as_str().context("threadId 缺失")?;
            validate_optional_capability(&args, thread)?;
            let mut request = args.clone();
            request.as_object_mut().map(|object| {
                object.remove("threadId");
            });
            request["_thread"] = serde_json::json!(thread);
            crate::phone_tools::call(&state.engine.phone_host(), op, &request).await
        }
        "sma_register" => {
            let thread = args["threadId"].as_str().context("threadId 缺失")?;
            validate_optional_capability(&args, thread)?;
            anyhow::ensure!(!state.engine.chats.modes(thread).stopped, "当前话题已停止");
            let request = sma_register_request(&args, thread)?;
            let _plugin = crate::sma_setup::lease().await;
            let host = state.engine.phone_host();
            let result = crate::sma::routes::dispatch_standalone(&host, &request)?
                .context("SMA 登记入口未返回结果")?;
            if result["ok"] == true {
                if let Some(id) = result["errandId"].as_str() {
                    state.store.conn().execute(
                        "INSERT OR IGNORE INTO alma_phone_task_runtime(phone_task_id,runtime,created_at) VALUES(?,?,?)",
                        rusqlite::params![id, "alma-mcp", loop_core::runlog::now_ms()],
                    )?;
                }
            }
            Ok(result)
        }
        "sma_task_status" => {
            let thread = args["threadId"].as_str().context("threadId 缺失")?;
            let id = args["errandId"].as_str().context("errandId 缺失")?;
            let task = loop_core::phone_task::get(&state.store, id)?;
            anyhow::ensure!(task.thread_id == thread, "SMA 任务不属于当前话题");
            anyhow::ensure!(task.mode == "sma", "当前任务不是 SMA");
            let runtime: Option<String> = state
                .store
                .conn()
                .query_row(
                    "SELECT runtime FROM alma_phone_task_runtime WHERE phone_task_id=?",
                    [id],
                    |row| row.get(0),
                )
                .optional()?;
            let brief: serde_json::Value = task
                .brief
                .as_deref()
                .and_then(|raw| serde_json::from_str(raw).ok())
                .unwrap_or_default();
            let job = brief.get("job").cloned().unwrap_or_default();
            let checkpoint = sma_checkpoint_summary(task.history.last());
            let params = redact_sma_value(&job["params"], None);
            let allow = job["allow"].as_array().cloned().unwrap_or_default();
            Ok(serde_json::json!({
                "errandId":id, "runtime":runtime, "status":task.status,
                "phoneId":task.phone_id, "package":task.app, "goal":task.goal,
                "accountId":job["account"], "script":job["script"],
                "params":params, "allow":allow, "executor":if runtime.as_deref() == Some("alma-mcp") { "sma-deterministic" } else { "legacy-engine" },
                "steps":task.steps, "checkpoint":checkpoint,
                "result":task.result, "error":task.error
            }))
        }
        "phone_task_answer" => {
            let thread = args["threadId"].as_str().context("threadId 缺失")?;
            let id = args["errandId"].as_str().context("errandId 缺失")?;
            let answer = args["answer"].as_str().context("answer 缺失")?;
            let task = loop_core::phone_task::get(&state.store, id)?;
            anyhow::ensure!(task.thread_id == thread, "手机任务不属于当前话题");
            crate::phone_task_cmds::errand_answer_impl(state, id.to_owned(), answer.to_owned())
                .map_err(anyhow::Error::msg)?;
            Ok(serde_json::json!({"ok":true,"errandId":id,"accepted":true}))
        }
        "phone_task_continue" => {
            let thread = args["threadId"].as_str().context("threadId 缺失")?;
            let id = args["errandId"].as_str().context("errandId 缺失")?;
            let task = loop_core::phone_task::get(&state.store, id)?;
            anyhow::ensure!(task.thread_id == thread, "手机任务不属于当前话题");
            crate::phone_task_cmds::errand_continue_impl(state, id.to_owned())
                .map_err(anyhow::Error::msg)?;
            Ok(serde_json::json!({"ok":true,"errandId":id,"accepted":true}))
        }
        "phone_task_finish" => {
            let thread = args["threadId"].as_str().context("threadId 缺失")?;
            let id = args["errandId"].as_str().context("errandId 缺失")?;
            let status = args["status"].as_str().context("status 缺失")?;
            anyhow::ensure!(matches!(status, "done" | "failed"), "不支持的终态");
            let task = loop_core::phone_task::get(&state.store, id)?;
            anyhow::ensure!(task.thread_id == thread, "手机任务不属于当前话题");
            anyhow::ensure!(
                !task.is_over() && !state.engine.chats.modes(&thread).stopped,
                "手机任务已停止"
            );
            capability_allows_task(&args, thread, id, task.created_at)?;
            let runtime: Option<String> = state
                .store
                .conn()
                .query_row(
                    "SELECT runtime FROM alma_phone_task_runtime WHERE phone_task_id=?",
                    [id],
                    |row| row.get(0),
                )
                .optional()?;
            anyhow::ensure!(
                runtime.as_deref() == Some("alma-mcp"),
                "只有 Alma MCP runtime 任务可使用此入口"
            );
            let receipts = crate::alma::phone_receipt::receipts(&state.store, thread)?;
            anyhow::ensure!(
                receipts.iter().any(|receipt| receipt["phoneTaskId"] == id),
                "缺少绑定手机回执，不能结束任务"
            );
            loop_core::phone_task::record_engine_run(
                &state.store,
                id,
                &task.steps,
                status,
                args["result"].as_str().map(str::to_owned),
                args["error"].as_str().map(str::to_owned),
                task.cost_cny,
            )?;
            Ok(serde_json::json!({"ok":true,"errandId":id,"status":status}))
        }
        "phone_task_sma_start" => {
            let thread = args["threadId"].as_str().context("threadId 缺失")?;
            let id = args["errandId"].as_str().context("errandId 缺失")?;
            let task = loop_core::phone_task::get(&state.store, id)?;
            anyhow::ensure!(task.thread_id == thread, "手机任务不属于当前话题");
            capability_allows_task(&args, thread, id, task.created_at)?;
            anyhow::ensure!(task.mode == "sma", "当前任务不是 SMA");
            let runtime: Option<String> = state
                .store
                .conn()
                .query_row(
                    "SELECT runtime FROM alma_phone_task_runtime WHERE phone_task_id=?",
                    [id],
                    |row| row.get(0),
                )
                .optional()?;
            anyhow::ensure!(
                runtime
                    .as_deref()
                    .unwrap_or(phone_task_runtime(&state.engine.settings()))
                    == "alma-mcp",
                "只有 Alma MCP runtime 任务可使用此入口"
            );
            crate::phone_task_cmds::start_sma_alma(state.engine.clone(), &task)
                .map_err(anyhow::Error::msg)?;
            Ok(serde_json::json!({"ok":true,"errandId":id,"status":"running","runtime":"alma-mcp"}))
        }
        "phone_task_action" => {
            let thread = args["threadId"].as_str().context("threadId 缺失")?;
            let id = args["errandId"].as_str().context("errandId 缺失")?;
            let operation = args["operation"].as_str().context("operation 缺失")?;
            anyhow::ensure!(
                matches!(
                    operation,
                    "scroll" | "navigate" | "tap" | "text" | "key" | "home" | "launch"
                ),
                "不支持该手机动作"
            );
            let task = loop_core::phone_task::get(&state.store, id)?;
            anyhow::ensure!(task.thread_id == thread, "手机任务不属于当前话题");
            anyhow::ensure!(
                !task.is_over() && !state.engine.chats.modes(&thread).stopped,
                "手机任务已停止"
            );
            capability_allows_task(&args, thread, id, task.created_at)?;
            let runtime: Option<String> = state
                .store
                .conn()
                .query_row(
                    "SELECT runtime FROM alma_phone_task_runtime WHERE phone_task_id=?",
                    [id],
                    |row| row.get(0),
                )
                .optional()?;
            anyhow::ensure!(
                runtime.as_deref() == Some("alma-mcp"),
                "只有 Alma MCP runtime 任务可使用受限动作"
            );
            anyhow::ensure!(
                task.phone_id == args["phoneId"].as_str().unwrap_or_default()
                    && task
                        .app
                        .as_deref()
                        .is_none_or(|app| app == args["package"].as_str().unwrap_or_default()),
                "手机任务设备或应用不匹配"
            );
            let mut request = serde_json::json!({"tool":operation,"phoneId":args["phoneId"],"package":args["package"]});
            for key in [
                "bounds",
                "direction",
                "keyword",
                "category",
                "x",
                "y",
                "text",
                "code",
            ] {
                if !args[key].is_null() {
                    request[key] = args[key].clone();
                }
            }
            let result = if let Some(stop) = crate::phone_task_cmds::alma_phone_task_token(id) {
                tokio::select! {
                    _ = stop.cancelled() => anyhow::bail!("手机任务已停止"),
                    result = loop_core::android_bridge::request(request) => result?,
                }
            } else {
                loop_core::android_bridge::request(request).await?
            };
            let receipt = serde_json::json!({"tool":"android","operation":operation,"readOnly":false,"evidence":result});
            crate::alma::phone_receipt::save_receipt_for_task(
                &state.store,
                thread,
                Some(id),
                &receipt,
            )?;
            record_alma_phone_task_evidence(&state.store, id, operation, &result)?;
            Ok(serde_json::json!({"ok":true,"errandId":id,"operation":operation,"result":result}))
        }
        "phone_task_read" => {
            let thread = args["threadId"].as_str().context("threadId 缺失")?;
            let id = args["errandId"].as_str().context("errandId 缺失")?;
            let operation = args["operation"].as_str().context("operation 缺失")?;
            anyhow::ensure!(
                matches!(operation, "observe" | "locate" | "wait" | "diagnose"),
                "只允许只读手机操作"
            );
            let task = loop_core::phone_task::get(&state.store, id)?;
            anyhow::ensure!(task.thread_id == thread, "手机任务不属于当前话题");
            anyhow::ensure!(
                !task.is_over() && !state.engine.chats.modes(&thread).stopped,
                "手机任务已停止"
            );
            anyhow::ensure!(
                task.phone_id == args["phoneId"].as_str().unwrap_or_default()
                    && task
                        .app
                        .as_deref()
                        .is_none_or(|app| app == args["package"].as_str().unwrap_or_default()),
                "手机任务设备或应用不匹配"
            );
            let request = serde_json::json!({"tool":operation,"phoneId":args["phoneId"],"package":args["package"],"selector":args["selector"],"condition":args["condition"],"timeoutMs":args["timeoutMs"]});
            let result = if let Some(stop) = crate::phone_task_cmds::alma_phone_task_token(id) {
                tokio::select! {
                    _ = stop.cancelled() => anyhow::bail!("手机任务已停止"),
                    result = loop_core::android_bridge::request(request) => result?,
                }
            } else {
                loop_core::android_bridge::request(request).await?
            };
            let receipt = serde_json::json!({"tool":"android","operation":operation,"readOnly":true,"evidence":result});
            crate::alma::phone_receipt::save_receipt_for_task(
                &state.store,
                thread,
                Some(id),
                &receipt,
            )?;
            record_alma_phone_task_evidence(&state.store, id, operation, &result)?;
            Ok(serde_json::json!({"ok":true,"errandId":id,"operation":operation,"result":result}))
        }
        "alma_attachment_sync_status" => {
            let thread = args["threadId"].as_str().context("threadId 缺失")?;
            Ok(serde_json::to_value(
                crate::alma::Harness::attachment_sync_status(&state.engine, thread)?,
            )?)
        }
        "alma_task_status" | "alma_task_resume" | "alma_task_stop" => {
            let thread = args["threadId"].as_str().context("threadId 缺失")?;
            let task_id = args["taskId"].as_str().context("taskId 缺失")?;
            anyhow::ensure!(!task_id.is_empty(), "taskId 不能为空");
            let client = state
                .engine
                .agent
                .alma
                .client_for_health(&state.engine)
                .await?;
            let detail = client.task_status(task_id).await?;
            let parent = detail["task"]["parentThreadId"]
                .as_str()
                .or_else(|| detail["parentThreadId"].as_str());
            anyhow::ensure!(parent == Some(thread), "Alma Task 不属于当前话题");
            let result = match op {
                "alma_task_status" => detail,
                "alma_task_resume" => client.resume_task(task_id, args["prompt"].as_str()).await?,
                "alma_task_stop" => client.stop_task(task_id).await?,
                _ => unreachable!(),
            };
            Ok(
                serde_json::json!({"threadId":thread,"taskId":task_id,"operation":op,"result":result}),
            )
        }
        "browser_control" => {
            let thread = args["threadId"].as_str().context("threadId 缺失")?;
            let work_id = args["workId"].as_str().context("workId 缺失")?;
            let revision = args["revision"].as_i64().context("revision 缺失")?;
            let control: crate::browser::work::Control =
                serde_json::from_value(args["control"].clone())?;
            let user = crate::browser::owner(state);
            anyhow::ensure!(
                crate::browser::work::thread_matches(&state.store, &user, work_id, thread)?,
                "浏览器任务不属于当前话题"
            );
            let created: i64 = state.store.conn().query_row(
                "SELECT created FROM web_work WHERE id=?1 AND owner=?2",
                rusqlite::params![work_id, user],
                |row| row.get(0),
            )?;
            capability_allows_task(&args, thread, work_id, created)?;
            crate::browser::work::control(state, &user, work_id, revision, control).await
        }
        _ => anyhow::bail!("Host computer op 不支持: {op}"),
    }
}

fn record_alma_phone_task_evidence(
    store: &loop_core::Store,
    task_id: &str,
    operation: &str,
    result: &serde_json::Value,
) -> anyhow::Result<()> {
    let task = loop_core::phone_task::get(store, task_id)?;
    let unknown = result["outcome_unknown"] == true
        || result["outcomeUnknown"] == true
        || result["error_code"]
            .as_str()
            .is_some_and(|code| code == "device_offline" || code.ends_with("_unknown"));
    let label = if unknown {
        format!("{operation} 结果未知，请先核对手机")
    } else if matches!(operation, "scroll" | "navigate") {
        format!("已执行 {operation}，结果待核验")
    } else {
        format!("已读取 {operation}")
    };
    let mut steps = task.steps;
    steps.push(label.clone());
    let mut history = task.history;
    history.push(serde_json::json!({"package":task.app,"action":{"kind":operation,"source":"alma-mcp-host","outcomeUnknown":unknown},"result":label,"evidence":result}));
    store.conn().execute("UPDATE errand SET steps=?,history=? WHERE id=? AND status IN ('running','asking','need_you','paused')", rusqlite::params![serde_json::to_string(&steps)?, serde_json::to_string(&history)?, task_id])?;
    Ok(())
}

fn phone_task_runtime(settings: &loop_core::settings::Settings) -> &'static str {
    if settings
        .extra
        .get("phoneAgentRuntime")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("alma-mcp")
        == "legacy-engine"
    {
        "legacy-engine"
    } else {
        "alma-mcp"
    }
}

fn should_start_legacy_phone_executor(runtime: &str) -> bool {
    runtime == "legacy-engine"
}

#[cfg(test)]
mod phone_runtime_tests {
    use super::should_start_legacy_phone_executor;
    #[test]
    fn alma_runtime_does_not_start_legacy_executor() {
        assert!(!should_start_legacy_phone_executor("alma-mcp"));
        assert!(should_start_legacy_phone_executor("legacy-engine"));
    }
}

#[tauri::command]
async fn alma_approve(
    state: tauri::State<'_, AppState>,
    id: String,
    action: String,
    reason: Option<String>,
) -> Result<serde_json::Value, String> {
    alma_approve_impl(&state, id, action, reason).await
}

pub(crate) async fn alma_approve_impl(
    state: &AppState,
    id: String,
    action: String,
    reason: Option<String>,
) -> Result<serde_json::Value, String> {
    state
        .engine
        .agent
        .alma
        .approve(&state.engine, &id, &action, reason.as_deref())
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
async fn alma_question_answer(
    state: tauri::State<'_, AppState>,
    id: String,
    action: String,
    answers: Option<Vec<serde_json::Value>>,
) -> Result<serde_json::Value, String> {
    alma_question_answer_impl(&state, id, action, answers).await
}

pub(crate) async fn alma_question_answer_impl(
    state: &AppState,
    id: String,
    action: String,
    answers: Option<Vec<serde_json::Value>>,
) -> Result<serde_json::Value, String> {
    state
        .engine
        .agent
        .alma
        .answer_question(&state.engine, &id, &action, answers.as_deref())
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
async fn loop_alma_import_thread_history(
    state: tauri::State<'_, AppState>,
    thread_id: String,
) -> Result<serde_json::Value, String> {
    state
        .engine
        .agent
        .alma
        .import_thread_history(&state.engine, &thread_id)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
async fn loop_alma_import_thread_histories(
    state: tauri::State<'_, AppState>,
    thread_ids: Vec<String>,
) -> Result<Vec<serde_json::Value>, String> {
    state
        .engine
        .agent
        .alma
        .import_thread_histories(&state.engine, &thread_ids)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
async fn loop_alma_import_thread_memories(
    state: tauri::State<'_, AppState>,
    thread_id: String,
) -> Result<serde_json::Value, String> {
    state
        .engine
        .agent
        .alma
        .import_thread_memories(&state.engine, &thread_id)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
async fn loop_alma_import_thread_attachments(
    state: tauri::State<'_, AppState>,
    thread_id: String,
) -> Result<serde_json::Value, String> {
    state
        .engine
        .agent
        .alma
        .import_thread_attachments(&state.engine, &thread_id)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
fn loop_alma_attachment_sync_status(
    state: tauri::State<'_, AppState>,
    thread_id: String,
) -> Result<Vec<serde_json::Value>, String> {
    let conn = state.engine.store.conn();
    let mut stmt = conn.prepare("SELECT message_id,local_path,alma_filename,alma_file_path,size,status,error,synced_at FROM alma_attachment_sync WHERE thread_id=? ORDER BY synced_at,local_path").map_err(|e| e.to_string())?;
    let rows = stmt.query_map([thread_id], |row| Ok(serde_json::json!({"messageId":row.get::<_,String>(0)?,"localPath":row.get::<_,String>(1)?,"almaFilename":row.get::<_,Option<String>>(2)?,"almaFilePath":row.get::<_,Option<String>>(3)?,"size":row.get::<_,Option<i64>>(4)?,"status":row.get::<_,String>(5)?,"error":row.get::<_,Option<String>>(6)?,"syncedAt":row.get::<_,i64>(7)?}))).map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn loop_alma_history_migration_plan(
    state: tauri::State<'_, AppState>,
) -> Result<Vec<serde_json::Value>, String> {
    crate::alma::history_migration_plan(&state.engine.store).map_err(|e| format!("{e:#}"))
}

#[tauri::command]
fn loop_alma_history_migration_progress(
    state: tauri::State<'_, AppState>,
    batch_id: String,
) -> Result<Vec<serde_json::Value>, String> {
    crate::alma::Harness::history_migration_progress(&state.engine, &batch_id)
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
fn loop_alma_history_migration_recovery(
    state: tauri::State<'_, AppState>,
    batch_id: String,
) -> Result<serde_json::Value, String> {
    crate::alma::Harness::history_migration_recovery(&state.engine, &batch_id)
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
async fn loop_alma_history_migration_retry(
    state: tauri::State<'_, AppState>,
    batch_id: String,
) -> Result<Vec<serde_json::Value>, String> {
    state
        .engine
        .agent
        .alma
        .retry_history_migration(&state.engine, &batch_id)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
fn loop_alma_phone_receipts(
    state: tauri::State<'_, AppState>,
    thread_id: String,
) -> Result<Vec<serde_json::Value>, String> {
    crate::alma::phone_receipt::receipts(&state.engine.store, &thread_id)
        .map_err(|e| format!("{e:#}"))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    if std::env::args_os()
        .nth(1)
        .is_some_and(|arg| arg == loop_core::worker::FLAG)
    {
        if let Err(error) = loop_core::worker::run() {
            eprintln!("Loop Core: {error:#}");
            std::process::exit(1);
        }
        return;
    }
    // Logs go to the terminal and to ~/.loop/logs/loop.log (the 连接排查 guide points there).
    let mut logger = env_logger::Builder::from_env(
        env_logger::Env::default().default_filter_or("info,tungstenite=warn"),
    );
    if let Some(f) = log_file() {
        logger.target(env_logger::Target::Pipe(Box::new(Tee(f))));
    }
    logger.init();

    let mut context = tauri::generate_context!();
    window_frame::configure(context.config_mut());

    tauri::Builder::default()
        .manage(desktop_voice::Dictation::default())
        .manage(recording::RecordingSave::default())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .setup(|app| {
            let jar = app.path().resolve(
                "resources/scrcpy-server",
                tauri::path::BaseDirectory::Resource,
            )?;
            let audio = loop_device::audio::AudioPlayer::new(jar.clone());
            let mgr = SessionManager::new(jar);
            // One stream per phone, shared by the dock, picture-in-picture and every page.
            // Default 高清; each phone can be set to 标清 / 流畅 (手机 · 设备).
            *mgr.options.lock().unwrap() = loop_device::scrcpy::MirrorOptions::quality("hd");
            let db = std::env::var("LOOP_DB")
                .map(std::path::PathBuf::from)
                .unwrap_or(app.path().app_data_dir()?.join("loop.db"));
            log::info!("database {}", db.display());
            let store = std::sync::Arc::new(Store::open(&db)?);

            if let Some(executor) = store.executor_lock()? {
                app.manage(executor);
            }
            if std::env::var_os("LOOP_DB").is_none() {
                let source = loop_core::settings::path().with_file_name("workspace.db");
                match loop_core::workspace_import::import(&store, &source) {
                    Ok(n) if n > 0 => log::info!("已接入 {n} 条本机工作台消息"),
                    Err(error) => log::warn!("工作台导入失败，下次启动重试：{error:#}"),
                    _ => {}
                }
            }

            // Settings first: they may say where adb is.
            let data_dir = app.path().app_data_dir()?;
            // Saved workflows are the user's: kept with their data, never in the app bundle.
            loop_core::teach::set_user_dir(data_dir.join("skills"));
            let paths = engine::Paths::resolve(app.path().resource_dir().ok(), data_dir.clone());

            let mut remotes = store.remote_addrs().unwrap_or_default();
            // Registered phones have a single reconnect owner, including paused ones.
            if let Ok(phones) = loop_core::view::phones(&store) {
                remotes.retain(|s| !phones.iter().any(|p| p.serial == *s || p.id == *s));
            }
            let info = tauri::async_runtime::block_on(ws::start(mgr.clone()))?;
            log::info!("ws server on 127.0.0.1:{}", info.port);

            // Reconnect remembered WiFi / cloud phones in the background.
            tauri::async_runtime::spawn(async move {
                for addr in remotes {
                    match adb::connect(&addr).await {
                        Ok(m) => log::info!("{m}"),
                        Err(e) => log::warn!("reconnect {addr}: {e}"),
                    }
                }
            });

            if let Err(e) = sma_setup::resume(app.handle().clone()) {
                log::warn!("SMA 环境检查：{e}");
            }
            let engine = tauri::async_runtime::block_on(engine::Engine::start(
                store.clone(),
                mgr.clone(),
                paths,
                db.clone(),
            ))?;
            tauri::async_runtime::spawn(sma_setup::phones::watch(
                app.handle().clone(),
                engine.clone(),
            ));
            exchange::init(db.with_added_extension("exchange"))?;
            exchange::connect_events(store.clone());
            app.manage(creative::videos::Queue::open(
                db.with_added_extension("videos"),
            ));
            app.manage(meeting::Meetings::new(data_dir.join("meetings")));
            app.manage(creative::Inboxes::start(
                db.with_added_extension("feishu.json"),
                engine.core.clone().context("核心进程未启动")?,
                store.clone(),
                engine.bus.clone(),
            ));
            app.manage(experience::start(store.clone()));
            app.manage(support::start(
                store.clone(),
                &db.with_added_extension("diagnostic"),
            ));
            idle::start(engine.clone());
            // Loop 官方 routes follow what the platform charges (its discounts change over time).
            {
                let path = engine.paths.settings.clone();
                tauri::async_runtime::spawn(async move {
                    loop {
                        match settings_cmds::refresh_loop_prices(&path).await {
                            Ok(c) if !c.is_empty() => {
                                log::info!("Loop 官方 prices updated for {}", c.join(", "))
                            }
                            Ok(_) => {}
                            Err(e) => log::warn!("Loop 官方 prices: {e:#}"),
                        }
                        tokio::time::sleep(std::time::Duration::from_secs(6 * 3600)).await;
                    }
                });
            }
            transfer::init(app.handle().clone(), &engine.store);
            // Tell the UI when the orchestrator reports something, so pages refresh.
            {
                let bus = engine.bus.clone();
                let orch = engine.orch.clone();
                let engine = engine.clone();
                tauri::async_runtime::spawn(async move {
                    // Which phones work is waiting for (they dropped): the pages show it, so they
                    // are told the moment it starts or ends.
                    let mut waiting = loop_device::adb::waiting_serials();
                    loop {
                        let events = orch.drain_events();
                        // A skill the 对话 ran is over: the 对话 may take a turn to check what it left on the phone.
                        for run_id in events
                            .iter()
                            .filter(|ev| ev.kind == "run_over")
                            .filter_map(|ev| ev.run_id.clone())
                        {
                            tauri::async_runtime::spawn(wake_run::run_over(engine.clone(), run_id));
                        }
                        let now = loop_device::adb::waiting_serials();
                        if !events.is_empty() || now != waiting {
                            waiting = now;
                            bus.emit("changed", &events);
                        }
                        tokio::time::sleep(std::time::Duration::from_millis(700)).await;
                    }
                });
            }
            // This window listens to the bus like any phone would: each event goes out as `loop://<name>`
            // (`changed`, `chat-delta`, `approval`, `errand`…). Subscribed here, before anything can emit:
            // a question for the user with no listener counts as a no.
            {
                use tauri::Emitter;
                let handle = app.handle().clone();
                let wake_engine = std::sync::Arc::downgrade(&engine);
                let mut rx = engine.bus.subscribe();
                tauri::async_runtime::spawn(async move {
                    loop {
                        match rx.recv().await {
                            Ok(ev) => {
                                if ev.name == "computer-task-finished"
                                    && let Some(id) = ev.payload["id"].as_str()
                                    && let Some(engine) = wake_engine.upgrade()
                                {
                                    tauri::async_runtime::spawn(crate::wake_run::computer_over(
                                        engine,
                                        id.to_owned(),
                                    ));
                                }
                                let _ = handle.emit(&format!("loop://{}", ev.name), &ev.payload);
                            }
                            Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                            Err(_) => break,
                        }
                    }
                });
            }
            // 投屏清晰度 per phone (default 高清).
            for p in loop_core::view::phones(&store).unwrap_or_default() {
                if p.cloud.is_none() {
                    mgr.set_device_options(
                        &p.serial,
                        loop_device::scrcpy::MirrorOptions::quality(&p.quality),
                    );
                }
            }
            tray::install(app.handle(), engine.clone())?;
            updates::start(app.handle().clone(), engine.clone());
            let home = engine
                .paths
                .settings
                .parent()
                .map(std::path::PathBuf::from)
                .unwrap_or_default();
            let account =
                std::sync::Arc::new(account::Account::new(home, engine.paths.settings.clone()));
            let state = AppState {
                mgr,
                store,
                engine,
                ws_port: info.port,
                ws_token: info.token,
                audio,
                account,
            };
            // Phones reach this computer through the relay, when one is configured (relay_link.rs).
            relay_link::start(state.clone());
            android_bridge::start(state.clone());
            phone_task_cmds::start_post_queue(state.clone());
            browser::start(state.clone());
            start_host_bridge(state.clone());
            #[cfg(target_os = "macos")]
            app.manage(native_mirror::Wall::default());
            app.manage(state);
            account_cmds::start(app.handle());
            Ok(())
        })
        .on_page_load(|webview, payload| {
            // A reload replaces the controller and its event listeners.
            if webview.label() == "main"
                && matches!(payload.event(), tauri::webview::PageLoadEvent::Started)
            {
                webview.state::<desktop_voice::Dictation>().cancel(None);
                for (label, pip) in webview.webview_windows() {
                    if label.starts_with("canvas-") {
                        let _ = webview.window().show();
                    }
                    if label.starts_with("phone-pip-") || label.starts_with("canvas-") {
                        let _ = pip.destroy();
                    }
                }
                #[cfg(target_os = "macos")]
                if let Some(wall) = webview.try_state::<native_mirror::Wall>() {
                    wall.clear();
                }
            }
        })
        .on_window_event(|window, event| {
            // Only the main window owns tray behaviour and shared services.
            if window.label() != "main" {
                return;
            }
            // Closing the window keeps Loop working in the tray; 退出 is in the tray menu.
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
                return;
            }
            if let tauri::WindowEvent::Destroyed = event {
                let st = window.state::<AppState>();
                st.engine
                    .stop
                    .store(true, std::sync::atomic::Ordering::SeqCst);
                #[cfg(target_os = "macos")]
                window.state::<native_mirror::Wall>().clear();
                st.mgr.stop_all();
                st.audio.stop();
            }
        })
        .invoke_handler(tauri::generate_handler![
            #[cfg(windows)]
            desktop_drop::desktop_drop_target,
            desktop_voice::desktop_listen,
            desktop_voice::desktop_prepare_phone,
            desktop_voice::desktop_stop_listening,
            dispatch::loop_rpc,
            creative::videos::creative_video,
            creative::creative_items,
            creative::creative_read,
            creative::creative_photo,
            creative::creative_stage,
            aigc::aigc_models,
            aigc::aigc_generate,
            aigc::aigc_video,
            creative::creative_translate,
            creative::creative_feishu,
            loop_cmds::loop_chat_inflight,
            loop_cmds::loop_takeover_steal,
            loop_cmds::loop_takeover_holders,
            pair_cmds::loop_mobile_status,
            pair_cmds::loop_relay_config,
            pair_cmds::loop_relay_save,
            pair_cmds::loop_relay_reset,
            pair_cmds::loop_pair_start,
            pair_cmds::loop_pair_cancel,
            pair_cmds::loop_pair_pending,
            pair_cmds::loop_pair_answer,
            pair_cmds::loop_paired_devices,
            pair_cmds::loop_pair_revoke,
            #[cfg(target_os = "macos")]
            native_mirror::native_mirror_start,
            #[cfg(target_os = "macos")]
            native_mirror::native_mirror_layout,
            #[cfg(target_os = "macos")]
            native_mirror::native_mirror_stop,
            commands::server_config,
            meeting::meeting_call,
            recording::recording_save,
            recording::recording_chunk,
            recording::recording_finish,
            commands::list_devices,
            commands::save_device_meta,
            commands::forget_device,
            commands::connect_remote,
            commands::disconnect_remote,
            commands::enable_wifi,
            commands::stop_mirror,
            commands::set_mirror_options,
            commands::batch_shell,
            commands::batch_install,
            commands::batch_push,
            commands::batch_reboot,
            commands::batch_launch,
            commands::adb_location,
            commands::observe,
            commands::act,
            commands::device_info,
            commands::run_skill,
            cycle_cmds::loop_broadcast_rewrite,
            cycle_cmds::loop_broadcast_drafts,
            cycle_cmds::loop_save_broadcast_drafts,
            publish_check::loop_check_post,
            browser::loop_browser,
            phone_task_cmds::loop_publish_post,
            phone_task_cmds::loop_schedule_posts,
            phone_task_cmds::loop_scheduled_posts,
            phone_task_cmds::loop_cancel_scheduled_post,
            phone_task_cmds::loop_errand_start,
            phone_task_cmds::loop_errands,
            phone_task_cmds::loop_thread_plan,
            phone_task_cmds::loop_errand_answer,
            phone_decision::loop_decide,
            phone_task_cmds::loop_errand_continue,
            phone_task_cmds::loop_errand_stop,
            phone_task_cmds::loop_errand_save_skill,
            loop_cmds::loop_today,
            loop_cmds::loop_weekly_review,
            loop_cmds::loop_desktop_bookmark,
            loop_cmds::loop_phones,
            loop_cmds::loop_sma_specs,
            loop_cmds::loop_accounts,
            loop_cmds::loop_account,
            loop_cmds::loop_phone_runs,
            loop_cmds::loop_trace,
            loop_cmds::loop_step_shot,
            loop_cmds::loop_patch_set,
            loop_cmds::loop_test_vision,
            loop_cmds::loop_send_draft,
            loop_cmds::loop_drop_draft,
            loop_cmds::loop_close_ask,
            loop_cmds::loop_takeover,
            loop_cmds::loop_takeover_state,
            loop_cmds::loop_set_reply_rules,
            loop_cmds::loop_set_trust,
            loop_cmds::loop_run_job,
            loop_cmds::loop_delete_memory,
            loop_cmds::loop_add_memory,
            loop_cmds::loop_open_skills_dir,
            ext_cmds::loop_skills_all,
            ext_cmds::loop_skill_set_enabled,
            ext_cmds::loop_skill_delete,
            ext_cmds::loop_skill_install_preview,
            ext_cmds::loop_skill_install_commit,
            ext_cmds::loop_skill_install_cancel,
            ext_cmds::loop_mcp_list,
            ext_cmds::loop_mcp_parse,
            ext_cmds::loop_mcp_save,
            ext_cmds::loop_mcp_remove,
            ext_cmds::loop_mcp_set_enabled,
            ext_cmds::loop_mcp_set_scope,
            ext_cmds::loop_mcp_approve,
            ext_cmds::loop_mcp_set_tool_level,
            ext_cmds::loop_mcp_test,
            ext_cmds::loop_mcp_restart,
            ext_cmds::loop_ext_approve,
            alma_approve,
            alma_question_answer,
            loop_alma_import_thread_history,
            loop_alma_import_thread_histories,
            loop_alma_import_thread_memories,
            loop_alma_import_thread_attachments,
            loop_alma_attachment_sync_status,
            loop_alma_history_migration_plan,
            loop_alma_history_migration_progress,
            loop_alma_history_migration_recovery,
            loop_alma_history_migration_retry,
            loop_alma_phone_receipts,
            ext_cmds::loop_permission_remove,
            ext_cmds::loop_audit_tail,
            ext_cmds::loop_audit_clear,
            ext_cmds::loop_plugins_list,
            ext_cmds::loop_plugin_install_commit,
            ext_cmds::loop_plugin_set_enabled,
            ext_cmds::loop_plugin_set_chat,
            ext_cmds::loop_plugin_set_errand,
            ext_cmds::loop_plugin_approve,
            ext_cmds::loop_plugin_remove,
            ext_cmds::loop_hooks_list,
            ext_cmds::loop_hook_save,
            ext_cmds::loop_hook_remove,
            ext_cmds::loop_hook_set_enabled,
            ext_cmds::loop_hook_approve,
            ext_cmds::loop_import_scan,
            ext_cmds::loop_import_commit,
            settings_cmds::loop_set_harness,
            settings_cmds::loop_set_web_research,
            settings_cmds::loop_phone_engine_settings,
            settings_cmds::loop_set_phone_engine,
            settings_cmds::loop_set_phone_agent_runtime,
            settings_cmds::loop_save_phone_model,
            settings_cmds::loop_reset_locate,
            settings_cmds::loop_idle_learning,
            idle::exploration::loop_idle_explore,
            settings_cmds::loop_set_idle_learning,
            memory_cmds::loop_references,
            memory_cmds::loop_reference_save,
            memory_cmds::loop_reference_original,
            memory_cmds::loop_reference_remove,
            memory_cmds::loop_reference_extract,
            memory_cmds::loop_memory_policy,
            memory_cmds::loop_memories,
            memory_cmds::loop_memory_add,
            memory_cmds::loop_memory_update,
            memory_cmds::loop_memory_confirm,
            memory_cmds::loop_memory_reject,
            memory_cmds::loop_memory_history,
            memory_cmds::loop_dream_latest,
            memory_cmds::loop_dream_undo,
            memory_cmds::loop_dream_now,
            loop_cmds::loop_flag_step,
            loop_cmds::loop_set_account_goal,
            loop_cmds::loop_set_persona,
            loop_cmds::loop_assign_persona,
            loop_cmds::loop_change_persona_links,
            loop_cmds::loop_set_account_topic,
            loop_cmds::loop_set_publish_zone,
            loop_cmds::loop_add_account,
            loop_cmds::loop_refresh_account_profile,
            cycle_cmds::loop_cycle_plan,
            cycle_cmds::loop_cycle_act,
            cycle_cmds::loop_cycle_preview,
            cycle_cmds::loop_local_media_preview,
            cycle_cmds::loop_workspace_media,
            cycle_cmds::loop_output_text,
            cycle_cmds::loop_cycle_upload,
            cycle_cmds::loop_cycle_history,
            cycle_cmds::loop_cycle_signal,
            cycle_cmds::loop_cycle_seed,
            cycle_cmds::loop_cycle_generate,
            cycle_cmds::loop_cycle_schedule,
            loop_cmds::loop_new_post,
            loop_cmds::loop_confirm_post,
            loop_cmds::loop_cancel_post,
            loop_cmds::loop_usage,
            loop_cmds::loop_restart_agent,
            loop_cmds::loop_health,
            loop_cmds::loop_spaces,
            loop_cmds::loop_set_space,
            loop_cmds::loop_skills,
            loop_cmds::loop_assign,
            loop_cmds::loop_routines,
            loop_cmds::loop_apply_routines,
            loop_cmds::loop_add_phone,
            loop_cmds::loop_pair_wireless,
            loop_cmds::loop_live,
            loop_cmds::loop_posts,
            loop_cmds::loop_calendar,
            loop_cmds::loop_threads,
            loop_cmds::loop_projects,
            loop_cmds::loop_project_create,
            loop_cmds::loop_project_update,
            loop_cmds::loop_project_delete,
            loop_cmds::loop_thread_project,
            loop_cmds::loop_thread_flag,
            loop_cmds::loop_resolve_goal,
            loop_cmds::loop_messages,
            loop_cmds::loop_new_thread,
            loop_cmds::loop_merge_threads,
            loop_cmds::loop_delete_thread,
            loop_cmds::loop_evolution,
            loop_cmds::loop_experiment,
            loop_cmds::loop_correct_research,
            loop_cmds::loop_confirm_plan,
            loop_cmds::loop_action_done,
            loop_cmds::loop_chat,
            chat_queue::loop_chat_queue_action,
            loop_cmds::loop_chat_modes,
            loop_cmds::loop_chat_runs,
            loop_cmds::loop_chat_stop,
            loop_cmds::loop_chat_skills,
            loop_cmds::loop_clip_to_phone,
            loop_cmds::loop_clip_from_phone,
            loop_cmds::loop_files_to_phone,
            loop_cmds::loop_phone_files,
            loop_cmds::loop_phone_file_preview,
            loop_cmds::loop_files_from_phone,
            experience::loop_experience,
            idle_feedback::loop_learning_feedback,
            idle_feedback::loop_erase_feedback,
            idle_feedback::task_reports::loop_task_diagnostic,
            support::loop_diagnostic,
            cleanup::history::loop_cleanup_history,
            cleanup::loop_cleanup_scan,
            cleanup::loop_cleanup_open,
            cleanup::loop_cleanup_delete,
            settings_cmds::loop_cloud_status,
            settings_cmds::loop_set_cloud_keys,
            settings_cmds::loop_settings,
            settings_cmds::loop_alma_mcp_catalog,
            settings_cmds::loop_alma_mcp_save,
            settings_cmds::loop_alma_import_plugin_mcps,
            settings_cmds::loop_alma_runtime_catalog,
            settings_cmds::loop_alma_sync_skills,
            settings_cmds::loop_alma_install_builtin_skills,
            settings_cmds::loop_alma_import_plugins,
            settings_cmds::loop_save_model,
            settings_cmds::loop_list_models,
            migration::loop_migration_export,
            migration::loop_migration_preview,
            migration::loop_migration_apply,
            computer_task_cmds::loop_computer_tasks,
            computer_task_cmds::loop_computer_task_stop,
            computer_task_cmds::loop_computer_question_answer,
            codex_setup::loop_codex_status,
            codex_setup::loop_codex_probe,
            codex_setup::loop_codex_install,
            codex_setup::loop_codex_cancel,
            sma_setup::loop_sma_env_state,
            sma_setup::loop_sma_env_check,
            sma_setup::loop_sma_env_install,
            sma_setup::loop_sma_env_cancel,
            sma_setup::loop_sma_env_use,
            adb_setup::loop_adb_state,
            adb_setup::loop_adb_check,
            adb_setup::loop_adb_install,
            adb_setup::loop_adb_cancel,
            adb_setup::loop_adb_use,
            adb_setup::loop_adb_dismiss,
            adb_setup::loop_adb_open_dir,
            loop_cmds::loop_add_cloud_phone,
            loop_cmds::loop_cloud_ticket,
            loop_cmds::loop_close_cloud_phone,
            loop_cmds::loop_set_quality,
            loop_cmds::loop_rename_phone,
            loop_cmds::loop_rename_account,
            loop_cmds::loop_footprint,
            loop_cmds::loop_remove_account,
            loop_cmds::loop_remove_phone,
            exchange::loop_exchange,
            loop_cmds::loop_transfer_send,
            loop_cmds::loop_transfer_pull,
            loop_cmds::loop_transfers,
            loop_cmds::loop_transfer_retry,
            loop_cmds::loop_transfer_cancel,
            loop_cmds::loop_transfer_clear,
            loop_cmds::loop_phone_ls,
            loop_cmds::loop_chat_undo,
            loop_cmds::loop_phone_apps,
            loop_cmds::loop_login_apps,
            loop_cmds::loop_social_app,
            loop_cmds::loop_install_apk,
            loop_cmds::loop_uninstall_app,
            loop_cmds::loop_set_phone_proxy,
            loop_cmds::loop_phone_power,
            loop_cmds::loop_save_text,
            loop_cmds::loop_chat_thinking,
            loop_cmds::loop_save_docx,
            loop_cmds::loop_audio,
            loop_cmds::loop_audio_state,
            phone_speech::loop_phone_speech,
            business::loop_business_read,
            business::loop_business_open,
            business::loop_business_draft,
            business::loop_business_host,
            business::loop_business_stop_hosting,
            business::loop_business_write,
            teach_cmds::loop_teach_start,
            teach_cmds::loop_teach_event,
            teach_cmds::loop_teach_undo,
            teach_cmds::loop_teach_state,
            teach_cmds::loop_teach_finish,
            teach_cmds::loop_teach_save,
            teach_cmds::loop_teach_search,
            teach_cmds::loop_teach_cancel,
            loop_cmds::loop_billing,
            loop_cmds::loop_set_budget,
            account_cmds::loop_me,
            account_cmds::loop_account_documents,
            account_cmds::loop_register_start,
            account_cmds::loop_register_complete,
            account_cmds::loop_login,
            account_cmds::loop_remember_login_credentials,
            account_cmds::loop_login_window,
            account_cmds::loop_logout,
            account_cmds::loop_forgot_start,
            account_cmds::loop_forgot_reset,
            account_cmds::loop_credits,
            account_cmds::loop_credit_ledger,
            account_cmds::loop_checkin,
            account_cmds::loop_checkin_enabled,
            account_cmds::loop_recharge_options,
            account_cmds::loop_recharge,
            account_cmds::loop_recharge_order,
            account_cmds::loop_recharge_close,
            account_cmds::loop_recharge_orders,
            account_cmds::loop_account_key,
            loop_cmds::loop_phone_info,
            loop_cmds::loop_diagnose,
            diagnose::loop_diagnose_app,
            diagnose::loop_stop_diagnosis,
            diagnose::loop_watch_app,
            app_knowledge::loop_app_knowledge,
            app_knowledge::loop_verify_navigation,
            device_link::loop_device_health,
            device_link::loop_device_events,
            device_link::loop_review_submit,
            loop_cmds::loop_reboot_phone,
            loop_cmds::loop_open_logs,
            loop_cmds::loop_usb_to_wifi,
            loop_cmds::loop_assigned,
            loop_cmds::loop_hold_run,
            loop_cmds::loop_cancel_run,
            loop_cmds::loop_delay_run,
            loop_cmds::loop_plan_run,
            loop_cmds::loop_set_job_enabled,
            loop_cmds::loop_set_job_schedule,
            loop_cmds::loop_delete_job,
            loop_cmds::loop_skill_titles,
            loop_cmds::loop_delete_skill,
            loop_cmds::loop_run_skill_now,
            loop_cmds::loop_resume_account,
            updates::loop_update_check,
            updates::loop_update_confirm,
            updates::loop_update_cancel,
            updates::loop_update_now,
            updates::loop_update_state,
        ])
        .build(context)
        .expect("error while building tauri application")
        .run(|app, event| {
            if matches!(event, tauri::RunEvent::Exit) {
                if let Some(meetings) = app.try_state::<meeting::Meetings>() {
                    tauri::async_runtime::block_on(meetings.shutdown());
                }
                if let Some(state) = app.try_state::<AppState>() {
                    tauri::async_runtime::block_on(state.engine.agent.alma.shutdown());
                }
                tauri::async_runtime::block_on(browser::shutdown());
            }
        });
}

/// ~/.loop/logs/loop.log, started fresh when it passes 5 MB (the previous one kept as loop.1.log).
pub fn log_dir() -> Option<std::path::PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(|h| std::path::PathBuf::from(h).join(".loop").join("logs"))
}

fn log_file() -> Option<std::fs::File> {
    let dir = log_dir()?;
    std::fs::create_dir_all(&dir).ok()?;
    let path = dir.join("loop.log");
    if std::fs::metadata(&path)
        .map(|m| m.len() > 5 << 20)
        .unwrap_or(false)
    {
        let _ = std::fs::rename(&path, dir.join("loop.1.log"));
    }
    std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .ok()
}

/// Every log line to stderr and to the log file.
struct Tee(std::fs::File);
impl std::io::Write for Tee {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        let _ = std::io::stderr().write_all(buf);
        self.0.write(buf)
    }
    fn flush(&mut self) -> std::io::Result<()> {
        let _ = std::io::stderr().flush();
        self.0.flush()
    }
}

#[cfg(test)]
mod sma_status_tests {
    use super::{redact_sma_value, sma_checkpoint_summary};
    use serde_json::json;

    #[test]
    fn redacts_sma_paths_hashes_and_tokens_recursively() {
        let value = redact_sma_value(
            &json!({
                "folder_name": "LoopPost",
                "filePath": "/tmp/private.png",
                "hashes": ["abc"],
                "comment_list": "公开内容",
                "authToken": "secret"
            }),
            None,
        );
        assert_eq!(value["filePath"], "[redacted]");
        assert_eq!(value["hashes"], "[redacted]");
        assert_eq!(value["authToken"], "[redacted]");
        assert_eq!(value["comment_list"], "公开内容");
    }

    #[test]
    fn checkpoint_summary_keeps_phase_fields_only() {
        let summary = sma_checkpoint_summary(Some(&json!({
            "phase": "observe", "status": "running", "label": "读取页面",
            "comment": "不应输出", "path": "/tmp/private"
        })));
        assert_eq!(summary["phase"], "observe");
        assert!(summary.get("comment").is_none());
        assert!(summary.get("path").is_none());
    }
}
