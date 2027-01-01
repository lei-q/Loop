//! High-level MCP bridge for IDE agents.
//!
//! Alma registers the computer tools separately from phone and browser tools.
//! Standalone IDE clients keep the full catalog. The legacy `loop_run` surface
//! remains for explicit legacy-engine clients and is rejected in Alma mode.

use anyhow::{Context, Result, bail, ensure};
use loop_core::{engine_host, phone_model, settings};
use loop_device::device::{Device, ObserveMode};
use loop_device::scrcpy::SessionManager;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    env,
    path::{Path, PathBuf},
    sync::Arc,
    time::Instant,
};
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    sync::{Mutex, mpsc::UnboundedSender},
    task::JoinHandle,
};

const PROTOCOL_VERSION: &str = "2025-06-18";
const MAX_EVENTS: usize = 200;

#[derive(Clone)]
struct Config {
    mirrors: Arc<SessionManager>,
    engine_root: PathBuf,
    data_root: PathBuf,
    output_root: PathBuf,
    max_steps: u32,
}

struct RunState {
    id: String,
    device_id: String,
    package: String,
    goal: String,
    started_at: Instant,
    output_dir: PathBuf,
    events: Mutex<Vec<Value>>,
    pending_action_id: Mutex<Option<String>>,
    engine_run_id: Mutex<Option<String>>,
    summary: Mutex<Option<Value>>,
    error: Mutex<Option<String>>,
    control: Mutex<Option<UnboundedSender<String>>>,
    handle: Mutex<Option<JoinHandle<()>>>,
}

#[derive(Clone)]
struct State {
    config: Config,
    tools: Vec<Value>,
    runs: Arc<Mutex<HashMap<String, Arc<RunState>>>>,
}

fn home_dir() -> PathBuf {
    env::var_os("HOME")
        .or_else(|| env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .unwrap_or_else(env::temp_dir)
}

fn safe_component(value: &str) -> String {
    value
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.') {
                c
            } else {
                '_'
            }
        })
        .collect()
}

// 每次接单重新解析，确保切换模型、更新密钥和撤销共享在下一次任务生效。
fn read_routes() -> Result<Value> {
    if let Some(raw) = env::var_os("LOOP_MODEL_ROUTES_JSON") {
        let raw = raw.to_string_lossy();
        return serde_json::from_str(&raw).context("LOOP_MODEL_ROUTES_JSON 不是 JSON");
    }
    if let Some(path) = env::var_os("LOOP_MODEL_ROUTES") {
        let path = PathBuf::from(path);
        return serde_json::from_slice(
            &std::fs::read(&path)
                .with_context(|| format!("读不到模型路由文件 {}", path.display()))?,
        )
        .context("LOOP_MODEL_ROUTES 指向的文件不是有效的 JSON");
    }
    saved_routes(&settings::path())
}

fn saved_routes(path: &Path) -> Result<Value> {
    let saved = settings::load(path).context("无法读取 Loop 设置，请检查手机操作模型配置")?;
    phone_model::resolve(&saved)
        .map_err(anyhow::Error::msg)?
        .context("请在 Loop 的「设置 → 用哪个模型 → 手机操作」中启用手机引擎并确认共享选项")
}

fn legacy_run_allowed(saved: &settings::Settings, thread_bound: bool) -> bool {
    match saved.extra.get("phoneAgentRuntime").and_then(Value::as_str) {
        Some("legacy-engine") => true,
        Some("alma-mcp") => false,
        // 独立 IDE 没有宿主话题。对话模式则与宿主一致，未指定时默认走 Alma。
        _ => !thread_bound,
    }
}

fn alma_phone_runtime_enabled() -> bool {
    let thread_bound = env::var_os("LOOP_HOST_THREAD").is_some();
    settings::load(&settings::path())
        .map(|saved| !legacy_run_allowed(&saved, thread_bound))
        .unwrap_or(thread_bound)
}

fn config(mirrors: Arc<SessionManager>) -> Result<Config> {
    let cwd = env::current_dir()?;
    // IDE 的当前目录可能是任意项目，不能把用户保存的密钥发给该目录下的 engine。
    let engine_root = match env::var_os("LOOP_ENGINE_DIR") {
        Some(path) if !path.is_empty() => cwd.join(path),
        _ => {
            let source = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../engine");
            if cfg!(debug_assertions) && source.join("scripts/host/engine-main.ts").is_file() {
                source
            } else {
                env::current_exe()?
                    .parent()
                    .context("找不到 loopd 所在目录")?
                    .to_owned()
            }
        }
    };
    let data_root = env::var_os("LOOP_MCP_DATA_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| home_dir().join(".loop").join("phone-engine").join("mcp"));
    let output_root = env::var_os("LOOP_MCP_RUNS_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| home_dir().join(".loop").join("runs").join("mcp"));
    let max_steps = env::var("LOOP_MCP_MAX_STEPS")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(40)
        .clamp(1, 200);
    Ok(Config {
        mirrors,
        engine_root,
        data_root,
        output_root,
        max_steps,
    })
}

// A client can call a tool by name without asking for tools/list first.
// Keep the same catalog for discovery and dispatch.
fn scoped_tools(scope: &str) -> Result<Vec<Value>> {
    let mut catalog = tools();
    let computer = match scope {
        "" => return Ok(catalog),
        "computer" => true,
        "domain" | "browser" => false,
        _ => bail!("未知的 LOOP_MCP_SCOPE: {scope}"),
    };
    catalog.retain(|tool| {
        let name = tool["name"].as_str().expect("MCP tool name");
        name.starts_with("loop_computer_") == computer
    });
    Ok(catalog)
}

fn tools() -> Vec<Value> {
    let text = json!({"type":"string","minLength":1});
    let integer = json!({"type":"integer","minimum":1});
    vec![
        json!({"name":"loop_capabilities","description":"Discover LOOP Host capability levels and execution boundaries for this Alma thread. Read-only.","annotations":{"readOnlyHint":true},"inputSchema":{"type":"object","additionalProperties":false,"properties":{}}}),
        json!({"name":"loop_list_devices","description":"List connected Android devices.","annotations":{"readOnlyHint":true},"inputSchema":{"type":"object","additionalProperties":false,"properties":{}}}),
        json!({"name":"loop_observe","description":"Observe a phone through Loop and return the foreground app, UI tree and optional screenshot.","annotations":{"readOnlyHint":true},"inputSchema":{"type":"object","additionalProperties":false,"properties":{"phoneId":text,"mode":{"enum":["both","tree","screen"]},"includeScreenshot":{"type":"boolean"}},"required":["phoneId"]}}),
        json!({"name":"loop_diagnose","description":"Run a bounded health diagnosis for an app on a phone.","annotations":{"readOnlyHint":true},"inputSchema":{"type":"object","additionalProperties":false,"properties":{"phoneId":text,"package":text},"required":["phoneId","package"]}}),
        json!({"name":"loop_phone_task","description":"Generic fallback and exploration entry for phone operations. Use when the user has vetoed SMA, no suitable SMA is found, or the task needs direct exploratory interaction. For platformized phone operations when the user has not vetoed SMA, prefer loop_sma_search -> loop_sma_describe -> loop_sma_register -> loop_sma_task.","annotations":{"destructiveHint":true},"inputSchema":{"type":"object","additionalProperties":false,"properties":{"phoneId":text,"package":text,"goal":text,"accountId":{"type":"string","description":"LOOP 账号 ID；使用本轮点名账号及其绑定手机和平台，多账号时必须逐个指定。"}},"required":["phoneId","package","goal"]}}),
        json!({"name":"loop_phone_task_status","description":"Read a generic LOOP phone task and its evidence for the current chat thread. Read-only.","annotations":{"readOnlyHint":true},"inputSchema":{"type":"object","additionalProperties":false,"properties":{"errandId":text},"required":["errandId"]}}),
        json!({"name":"loop_sma_search","description":"Read-only discovery for platformized phone operations. When the user has not vetoed SMA, call this first, then loop_sma_describe -> loop_sma_register -> loop_sma_task. It only searches installed and approved SMA scripts; it never registers or starts a task.","annotations":{"readOnlyHint":true},"inputSchema":{"type":"object","additionalProperties":false,"properties":{"platform":{"type":"string"},"intent":{"type":"string"}}}}),
        json!({"name":"loop_sma_describe","description":"Read-only validation and detail lookup for one installed SMA script. After loop_sma_search, read its ready state, needs, fields, gates and notes; it never registers or starts a task.","annotations":{"readOnlyHint":true},"inputSchema":{"type":"object","additionalProperties":false,"properties":{"script":text},"required":["script"]}}),
        json!({"name":"loop_sma_register","description":"Register one validated SMA task for this chat thread, after loop_sma_search and loop_sma_describe. This step only records the task and returns its errandId; it does not start execution. Call loop_sma_task separately to start it.","annotations":{"destructiveHint":true},"inputSchema":{"type":"object","additionalProperties":false,"properties":{"script":text,"account":text,"phone":{"type":"string"},"params":{"type":"object"}},"required":["script","account","params"]}}),
        json!({"name":"loop_sma_status","description":"Read-only status for a registered LOOP SMA task: script, account binding, progress and checkpoint for the current chat thread. It does not start, resume or modify the task.","annotations":{"readOnlyHint":true},"inputSchema":{"type":"object","additionalProperties":false,"properties":{"errandId":text},"required":["errandId"]}}),
        json!({"name":"loop_phone_task_answer","description":"Send a user's assistance answer to a LOOP phone task in the current chat thread.","annotations":{"destructiveHint":true},"inputSchema":{"type":"object","additionalProperties":false,"properties":{"errandId":text,"answer":text},"required":["errandId","answer"]}}),
        json!({"name":"loop_phone_task_continue","description":"Continue a stopped, paused or checkpointed LOOP phone task in the current chat thread. LOOP revalidates the task before restarting it.","annotations":{"destructiveHint":true},"inputSchema":{"type":"object","additionalProperties":false,"properties":{"errandId":text},"required":["errandId"]}}),
        json!({"name":"loop_phone_task_finish","description":"Finish an Alma MCP phone task with an evidence-backed result. LOOP requires a bound phone receipt before changing the task terminal state.","annotations":{"destructiveHint":true},"inputSchema":{"type":"object","additionalProperties":false,"properties":{"errandId":text,"status":{"enum":["done","failed"]},"result":{"type":"string"},"error":{"type":"string"}},"required":["errandId","status"]}}),
        json!({"name":"loop_sma_task","description":"Start execution of an already registered LOOP SMA task. In the platformized phone-operation path, call this only after loop_sma_search -> loop_sma_describe -> loop_sma_register; it is the separate execution step after registration.","annotations":{"destructiveHint":true},"inputSchema":{"type":"object","additionalProperties":false,"properties":{"errandId":text},"required":["errandId"]}}),
        json!({"name":"loop_phone_task_action","description":"Execute a fresh-observation-bound phone action through LOOP Host. Supports scroll, navigate, tap, text, limited keys, home and launch.","annotations":{"destructiveHint":true},"inputSchema":{"type":"object","additionalProperties":false,"properties":{"errandId":text,"operation":{"enum":["scroll","navigate","tap","text","key","home","launch"]},"phoneId":text,"package":text,"bounds":{"type":"array","items":{"type":"integer"},"minItems":4,"maxItems":4},"direction":{"enum":["up","down","left","right"]},"x":{"type":"integer"},"y":{"type":"integer"},"text":{"type":"string"},"code":{"type":"integer"},"keyword":{"type":"string"},"category":{"enum":["综合","视频","用户","直播"]}},"required":["errandId","operation","phoneId","package"]}}),
        json!({"name":"loop_phone_task_read","description":"Read a phone through LOOP Host and bind the evidence to a task.","annotations":{"readOnlyHint":true},"inputSchema":{"type":"object","additionalProperties":false,"properties":{"errandId":text,"operation":{"enum":["observe","locate","wait","diagnose"]},"phoneId":text,"package":text,"selector":{"type":"object"},"condition":{"type":"object"},"timeoutMs":{"type":"integer"}},"required":["errandId","operation","phoneId","package"]}}),
        json!({"name":"loop_alma_task_status","description":"Read the underlying Alma Task subagent status through LOOP Host.","annotations":{"readOnlyHint":true},"inputSchema":{"type":"object","additionalProperties":false,"properties":{"taskId":text},"required":["taskId"]}}),
        json!({"name":"loop_alma_task_resume","description":"Resume an Alma Task subagent through LOOP Host after a stopped or interrupted generation.","annotations":{"destructiveHint":true},"inputSchema":{"type":"object","additionalProperties":false,"properties":{"taskId":text,"prompt":{"type":"string"}},"required":["taskId"]}}),
        json!({"name":"loop_alma_task_stop","description":"Stop an Alma Task subagent through LOOP Host.","annotations":{"destructiveHint":true},"inputSchema":{"type":"object","additionalProperties":false,"properties":{"taskId":text},"required":["taskId"]}}),
        json!({"name":"loop_run","description":"Start a high-level phone task in the background. Matching current-page SMA tasks are handed to SMA with Loop's selected phone model. Other tasks pass through Loop's engine host and safety gateway.","annotations":{"destructiveHint":true},"inputSchema":{"type":"object","additionalProperties":false,"properties":{"phoneId":text,"package":text,"task":text,"accountId":text,"maxSteps":integer,"readOnly":{"type":"boolean"}},"required":["phoneId","package","task"]}}),
        json!({"name":"loop_get_run","description":"Get the current status, recent events and result of a Loop task.","annotations":{"readOnlyHint":true},"inputSchema":{"type":"object","additionalProperties":false,"properties":{"runId":text},"required":["runId"]}}),
        json!({"name":"loop_get_trace","description":"Read bounded diagnostic artifacts for a Loop task, including host audit and engine trajectory files.","annotations":{"readOnlyHint":true},"inputSchema":{"type":"object","additionalProperties":false,"properties":{"runId":text,"maxBytes":{"type":"integer","minimum":1024,"maximum":1048576}},"required":["runId"]}}),
        json!({"name":"loop_cancel","description":"Stop a running Loop task. A stopped task is not automatically retried.","annotations":{"destructiveHint":true},"inputSchema":{"type":"object","additionalProperties":false,"properties":{"runId":text},"required":["runId"]}}),
        json!({"name":"loop_answer","description":"Answer a human assistance request raised by a running Loop task.","annotations":{"readOnlyHint":false},"inputSchema":{"type":"object","additionalProperties":false,"properties":{"runId":text,"answer":text},"required":["runId","answer"]}}),
        json!({"name":"loop_confirm","description":"Confirm a pending submission raised by a Loop task. The engine rechecks the original intent and submits once.","annotations":{"destructiveHint":true},"inputSchema":{"type":"object","additionalProperties":false,"properties":{"runId":text,"pendingActionId":text,"editedText":{"type":"string"}},"required":["runId","pendingActionId"]}}),
        json!({"name":"loop_reject","description":"Reject a pending submission. No phone action is sent.","annotations":{"destructiveHint":true},"inputSchema":{"type":"object","additionalProperties":false,"properties":{"runId":text,"pendingActionId":text},"required":["runId","pendingActionId"]}}),
        json!({"name":"loop_browser_state","description":"Read LOOP browser bindings and verified login state for the current account scope. Read-only.","annotations":{"readOnlyHint":true},"inputSchema":{"type":"object","additionalProperties":false,"properties":{}}}),
        json!({"name":"loop_browser_work","description":"Read LOOP browser task status for the current account scope. Read-only.","annotations":{"readOnlyHint":true},"inputSchema":{"type":"object","additionalProperties":false,"properties":{"workId":{"type":"string","minLength":1}}}}),
        json!({"name":"loop_browser_control","description":"Pause, stop, resume, hold or view a LOOP browser task in this chat thread. Host rechecks owner, thread and revision.","annotations":{"destructiveHint":true},"inputSchema":{"type":"object","additionalProperties":false,"properties":{"workId":{"type":"string","minLength":1},"revision":{"type":"integer","minimum":0},"control":{"enum":["pause","stop","resume","hold","view"]}},"required":["workId","revision","control"]}}),
        json!({"name":"loop_computer_capabilities","description":"只读检查 LOOP 托管的 Codex 是否已安装、电脑任务模型是否已配置。","annotations":{"readOnlyHint":true},"inputSchema":{"type":"object","additionalProperties":false,"properties":{}}}),
        json!({"name":"loop_computer_tasks","description":"只读查询当前话题的 Codex 电脑任务、进度、交付文件和失败原因。启动回执不明确时先查任务，避免重复提交。","annotations":{"readOnlyHint":true},"inputSchema":{"type":"object","additionalProperties":false,"properties":{}}}),
        json!({"name":"loop_computer_stop","description":"按任务 ID 停止当前话题的 Codex 电脑任务。","annotations":{"destructiveHint":true},"inputSchema":{"type":"object","additionalProperties":false,"properties":{"id":text},"required":["id"]}}),
        json!({
            "name":"loop_computer_start",
            "description":"交给 LOOP 托管的 Codex 制作或剪辑视频、添加特效和包装动画、处理本地文件、生成表格或运行脚本。交付成片设 video=true，只读检查设 readOnly=true。返回 computerTaskId 表示已排队，等待完成回执后再交付。",
            "annotations":{"destructiveHint":true},
            "inputSchema":{
                "type":"object", "additionalProperties":false, "required":["goal"],
                "properties":{
                    "goal":{"type":"string","minLength":1,"description":"最终目标、授权素材路径、输出要求和验收标准。"},
                    "folder":{"type":"string","description":"用户指定的工作目录，默认使用 LOOP 独立工作区。"},
                    "readOnly":{"type":"boolean","description":"只读时省略 deliverables 和 video。"},
                    "network":{"type":"boolean","description":"任务需要联网时设为 true。"},
                    "video":{"type":"boolean","description":"制作视频或动画成片时设为 true，仅编写文案、脚本或分镜时省略。"},
                    "deliverables":{
                        "type":"array","minItems":1,"maxItems":24,"description":"创建或修改的文件，视频成片和只读任务省略。",
                        "items":{
                            "type":"object","required":["path"],
                            "properties":{
                                "path":{"type":"string","minLength":1,"description":"工作区内的相对路径。"},
                                "fields":{"type":"array","items":text},
                                "minRows":integer,
                                "sourceTaskId":{"type":"string","minLength":1,"description":"从手机清单导出时填写已完成的手机任务 ID。"}
                            }
                        }
                    }
                }
            }
        }),
    ]
}

fn check_args(name: &str, args: &mut Value) -> Result<()> {
    let obj = args.as_object_mut().context("工具参数需要是 JSON 对象")?;
    let required: &[&str] = match name {
        "loop_capabilities" | "loop_list_devices" => &[],
        "loop_observe" => &["phoneId"],
        "loop_diagnose" => &["phoneId", "package"],
        "loop_phone_task" => &["phoneId", "package", "goal"],
        "loop_phone_task_status" => &["errandId"],
        "loop_sma_search" => &[],
        "loop_sma_describe" => &["script"],
        "loop_sma_register" => &["script", "account", "params"],
        "loop_sma_status" => &["errandId"],
        "loop_phone_task_answer" => &["errandId", "answer"],
        "loop_phone_task_continue" => &["errandId"],
        "loop_phone_task_finish" => &["errandId", "status"],
        "loop_sma_task" => &["errandId"],
        "loop_phone_task_action" => &["errandId", "operation", "phoneId", "package"],
        "loop_phone_task_read" => &["errandId", "operation", "phoneId", "package"],
        "loop_alma_task_status" | "loop_alma_task_resume" | "loop_alma_task_stop" => &["taskId"],
        "loop_run" => &["phoneId", "package", "task"],
        "loop_get_run" | "loop_get_trace" | "loop_cancel" => &["runId"],
        "loop_answer" => &["runId", "answer"],
        "loop_confirm" | "loop_reject" => &["runId", "pendingActionId"],
        "loop_browser_state" | "loop_browser_work" => &[],
        "loop_browser_control" => &["workId", "revision", "control"],
        "loop_computer_capabilities" | "loop_computer_tasks" => &[],
        "loop_computer_stop" => &["id"],
        "loop_computer_start" => &["goal"],
        _ => bail!("未知工具 {name}"),
    };
    for key in required {
        ensure!(obj.get(*key).is_some(), "缺少参数 {key}");
    }
    Ok(())
}

fn computer_start_request(mut args: Value, thread: &str) -> Result<Value> {
    let object = args.as_object_mut().context("工具参数需要是 JSON 对象")?;
    ensure!(
        !object.contains_key("threadId"),
        "threadId 由 LOOP Host 绑定，模型不能传入"
    );
    object.insert("op".into(), json!("computer_start"));
    object.insert("threadId".into(), json!(thread));
    Ok(args)
}

fn device(config: &Config, phone_id: &str) -> Device {
    Device::new(phone_id.to_owned(), config.mirrors.clone())
}

fn text_result(value: Value) -> Value {
    json!({"content":[{"type":"text","text":value.to_string()}],"structuredContent":value})
}

async fn list_devices() -> Result<Value> {
    let devices = loop_device::adb::list_devices().await?;
    Ok(json!({"devices":devices.into_iter().map(|d| json!({
        "phoneId":d.serial,"state":d.state,"transport":d.transport,"model":d.model
    })).collect::<Vec<_>>() }))
}

fn browser_conn() -> Result<rusqlite::Connection> {
    let path = env::var_os("LOOP_DB")
        .map(PathBuf::from)
        .context("LOOP_DB 未配置")?;
    rusqlite::Connection::open_with_flags(&path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
        .context("无法以只读模式打开 LOOP_DB")
}

fn browser_owner() -> Result<String> {
    env::var("LOOP_BROWSER_OWNER").context("LOOP_BROWSER_OWNER 未配置")
}

fn browser_state() -> Result<Value> {
    let conn = browser_conn()?;
    let owner = browser_owner()?;
    let mut stmt = conn.prepare("SELECT id,platform,account_id,handle,identity,health,detail,interval_min,next_check,profile FROM browser_binding WHERE owner=? ORDER BY platform,profile")?;
    let rows = stmt.query_map([owner.clone()], |r| Ok(json!({
        "id":r.get::<_,String>(0)?, "platform":r.get::<_,String>(1)?, "accountId":r.get::<_,Option<String>>(2)?,
        "handle":r.get::<_,String>(3)?, "identity":r.get::<_,String>(4)?, "health":r.get::<_,String>(5)?,
        "detail":r.get::<_,String>(6)?, "intervalMin":r.get::<_,i64>(7)?, "nextCheck":r.get::<_,i64>(8)?, "profile":r.get::<_,i64>(9)?
    })))?.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(json!({"owner":owner,"bindings":rows}))
}

fn browser_work(args: &Value) -> Result<Value> {
    let conn = browser_conn()?;
    let owner = browser_owner()?;
    let id = args["workId"].as_str();
    let mut stmt = if id.is_some() {
        conn.prepare("SELECT id,account,goal,purpose,state,revision,created,updated,summary,thread FROM web_work WHERE owner=? AND id=?")?
    } else {
        conn.prepare("SELECT id,account,goal,purpose,state,revision,created,updated,summary,thread FROM web_work WHERE owner=? ORDER BY updated DESC LIMIT 100")?
    };
    let map_row = |r: &rusqlite::Row<'_>| {
        Ok(
            json!({"id":r.get::<_,String>(0)?,"account":r.get::<_,String>(1)?,"goal":r.get::<_,String>(2)?,"purpose":r.get::<_,String>(3)?,"state":r.get::<_,String>(4)?,"revision":r.get::<_,i64>(5)?,"created":r.get::<_,i64>(6)?,"updated":r.get::<_,i64>(7)?,"summary":r.get::<_,String>(8)?,"thread":r.get::<_,Option<String>>(9)?}),
        )
    };
    let rows = if let Some(id) = id {
        stmt.query_map(rusqlite::params![owner, id], map_row)?
            .collect::<rusqlite::Result<Vec<_>>>()?
    } else {
        stmt.query_map([owner], map_row)?
            .collect::<rusqlite::Result<Vec<_>>>()?
    };
    Ok(json!({"work":rows}))
}

async fn observe(state: &State, args: &Value) -> Result<Value> {
    let phone_id = args["phoneId"].as_str().context("phoneId 需要是字符串")?;
    let mode = match args["mode"].as_str().unwrap_or("both") {
        "both" => ObserveMode::Both,
        "tree" => ObserveMode::Tree,
        "screen" => ObserveMode::Screen,
        other => bail!("不支持的观察模式 {other}"),
    };
    let obs = device(&state.config, phone_id).observe(mode).await;
    let tree = obs.tree.as_ref().map(|t| t.to_lines());
    let mut result = json!({
        "phoneId": phone_id,
        "at": obs.at.to_string(),
        "package": obs.foreground_package(),
        "foreground": obs.foreground,
        "tree": tree,
        "treeError": obs.tree_error,
        "screenError": obs.screenshot_error,
        "timings": {"totalMs":obs.timings.total_ms,"screencapMs":obs.timings.screencap_ms,"dumpMs":obs.timings.dump_ms,"foregroundMs":obs.timings.foreground_ms},
    });
    if args["includeScreenshot"].as_bool().unwrap_or(true) {
        if let Some(png) = obs.screenshot {
            result["screenshotBytes"] = json!(png.len());
            result["screenshotB64"] = json!(base64::Engine::encode(
                &base64::engine::general_purpose::STANDARD,
                png
            ));
        }
    }
    Ok(result)
}

async fn computer_host(args: &Value) -> Result<Value> {
    loop_core::host_bridge::request(args.clone()).await
}

async fn phone_task_host(args: &Value) -> Result<Value> {
    let thread = env::var("LOOP_HOST_THREAD").context("LOOP_HOST_THREAD 未配置")?;
    let mut request = args.clone();
    request["op"] = json!("phone_task_register");
    request["threadId"] = json!(thread);
    computer_host(&request).await
}

async fn phone_task_status_host(args: &Value) -> Result<Value> {
    let thread = env::var("LOOP_HOST_THREAD").context("LOOP_HOST_THREAD 未配置")?;
    computer_host(&json!({"op":"phone_task_status","threadId":thread,"errandId":args["errandId"]}))
        .await
}

async fn capabilities_host() -> Result<Value> {
    let thread = env::var("LOOP_HOST_THREAD").context("LOOP_HOST_THREAD 未配置")?;
    computer_host(&json!({"op":"capabilities","threadId":thread})).await
}

async fn sma_search_host(args: &Value) -> Result<Value> {
    let thread = env::var("LOOP_HOST_THREAD").context("LOOP_HOST_THREAD 未配置")?;
    computer_host(&json!({"op":"sma_search","threadId":thread,"platform":args["platform"],"intent":args["intent"]})).await
}

async fn sma_describe_host(args: &Value) -> Result<Value> {
    let thread = env::var("LOOP_HOST_THREAD").context("LOOP_HOST_THREAD 未配置")?;
    computer_host(&json!({"op":"sma_describe","threadId":thread,"script":args["script"]})).await
}

async fn sma_register_host(args: &Value) -> Result<Value> {
    let thread = env::var("LOOP_HOST_THREAD").context("LOOP_HOST_THREAD 未配置")?;
    computer_host(&json!({"op":"sma_register","threadId":thread,"script":args["script"],"account":args["account"],"phone":args["phone"],"params":args["params"]})).await
}

async fn sma_status_host(args: &Value) -> Result<Value> {
    let thread = env::var("LOOP_HOST_THREAD").context("LOOP_HOST_THREAD 未配置")?;
    computer_host(&json!({"op":"sma_task_status","threadId":thread,"errandId":args["errandId"]}))
        .await
}

async fn phone_task_answer_host(args: &Value) -> Result<Value> {
    let thread = env::var("LOOP_HOST_THREAD").context("LOOP_HOST_THREAD 未配置")?;
    computer_host(&json!({"op":"phone_task_answer","threadId":thread,"errandId":args["errandId"],"answer":args["answer"]})).await
}

async fn phone_task_continue_host(args: &Value) -> Result<Value> {
    let thread = env::var("LOOP_HOST_THREAD").context("LOOP_HOST_THREAD 未配置")?;
    computer_host(
        &json!({"op":"phone_task_continue","threadId":thread,"errandId":args["errandId"]}),
    )
    .await
}

async fn phone_task_finish_host(args: &Value) -> Result<Value> {
    let thread = env::var("LOOP_HOST_THREAD").context("LOOP_HOST_THREAD 未配置")?;
    computer_host(&json!({"op":"phone_task_finish","threadId":thread,"errandId":args["errandId"],"status":args["status"],"result":args["result"],"error":args["error"]})).await
}

async fn sma_task_host(args: &Value) -> Result<Value> {
    let thread = env::var("LOOP_HOST_THREAD").context("LOOP_HOST_THREAD 未配置")?;
    computer_host(
        &json!({"op":"phone_task_sma_start","threadId":thread,"errandId":args["errandId"]}),
    )
    .await
}

async fn phone_task_action_host(args: &Value) -> Result<Value> {
    let thread = env::var("LOOP_HOST_THREAD").context("LOOP_HOST_THREAD 未配置")?;
    computer_host(&json!({"op":"phone_task_action","threadId":thread,"errandId":args["errandId"],"operation":args["operation"],"phoneId":args["phoneId"],"package":args["package"],"bounds":args["bounds"],"direction":args["direction"],"x":args["x"],"y":args["y"],"text":args["text"],"code":args["code"],"keyword":args["keyword"],"category":args["category"]})).await
}

async fn phone_task_read_host(args: &Value) -> Result<Value> {
    let thread = env::var("LOOP_HOST_THREAD").context("LOOP_HOST_THREAD 未配置")?;
    computer_host(&json!({"op":"phone_task_read","threadId":thread,"errandId":args["errandId"],"operation":args["operation"],"phoneId":args["phoneId"],"package":args["package"],"selector":args["selector"],"condition":args["condition"],"timeoutMs":args["timeoutMs"]})).await
}

async fn alma_task_host(args: &Value, operation: &str) -> Result<Value> {
    let thread = env::var("LOOP_HOST_THREAD").context("LOOP_HOST_THREAD 未配置")?;
    let mut request = json!({"op":operation,"threadId":thread,"taskId":args["taskId"]});
    if operation == "alma_task_resume" {
        request["prompt"] = args["prompt"].clone();
    }
    computer_host(&request).await
}

async fn diagnose(state: &State, args: &Value) -> Result<Value> {
    let phone_id = args["phoneId"].as_str().context("phoneId 需要是字符串")?;
    let package = args["package"].as_str().context("package 需要是字符串")?;
    let cancel = Default::default();
    Ok(serde_json::to_value(
        loop_device::diagnostics::diagnose(&device(&state.config, phone_id), package, &cancel)
            .await?,
    )?)
}

async fn run_task(state: &State, args: &Value) -> Result<Value> {
    ensure!(
        !alma_phone_runtime_enabled(),
        "当前已启用 Alma MCP 手机 runtime，请使用 loop_phone_task、loop_phone_task_read 和 loop_phone_task_action；loop_run 仍是 legacy-engine 入口"
    );
    let phone_id = args["phoneId"]
        .as_str()
        .context("phoneId 需要是字符串")?
        .to_owned();
    let package = args["package"]
        .as_str()
        .context("package 需要是字符串")?
        .to_owned();
    let goal = args["task"]
        .as_str()
        .context("task 需要是字符串")?
        .to_owned();
    ensure!(!goal.trim().is_empty(), "task 不能为空");
    // 独立 MCP 仍直接使用设备序列号；对话里的旧引擎必须先核对 LOOP 的话题绑定。
    let (phone_id, account) = if let Ok(thread) = env::var("LOOP_HOST_THREAD") {
        let target = computer_host(&json!({
            "op":"phone_task_target", "threadId":thread, "phoneId":phone_id,
            "package":package, "accountId":args["accountId"]
        }))
        .await?;
        let serial = target["serial"]
            .as_str()
            .filter(|s| !s.is_empty())
            .context("手机未连接")?;
        (
            serial.to_owned(),
            target["accountId"].as_str().unwrap_or("mcp").to_owned(),
        )
    } else {
        (
            phone_id,
            args["accountId"].as_str().unwrap_or("mcp").to_owned(),
        )
    };
    if let Some(script) = loop_core::sma::goal(&goal, Some(&package))
        .filter(|script| script.spec().flow == "XHSPublicOpinion" && resume_current_goal(&goal))
    {
        return run_sma_task(state, account, &phone_id, &package, &goal, script).await;
    }
    let routes = read_routes()?;
    ensure!(
        state.config.engine_root.is_dir(),
        "找不到引擎目录 {}，请设置 LOOP_ENGINE_DIR",
        state.config.engine_root.display()
    );
    let max_steps = args["maxSteps"]
        .as_u64()
        .unwrap_or(state.config.max_steps as u64)
        .clamp(1, state.config.max_steps as u64) as u32;
    let read_only = args["readOnly"].as_bool().unwrap_or(false);
    let run_id = loop_core::runlog::new_id("mcp");
    let output_dir = state.config.output_root.join(&run_id);
    let data_dir = state
        .config
        .data_root
        .join(safe_component(&phone_id))
        .join(safe_component(&account))
        .join(safe_component(&package));
    std::fs::create_dir_all(&output_dir)?;
    std::fs::create_dir_all(&data_dir)?;
    let run = Arc::new(RunState {
        id: run_id.clone(),
        device_id: phone_id.clone(),
        package: package.clone(),
        goal: goal.clone(),
        started_at: Instant::now(),
        output_dir: output_dir.clone(),
        events: Mutex::new(Vec::new()),
        pending_action_id: Mutex::new(None),
        engine_run_id: Mutex::new(None),
        summary: Mutex::new(None),
        error: Mutex::new(None),
        control: Mutex::new(None),
        handle: Mutex::new(None),
    });
    state.runs.lock().await.insert(run_id.clone(), run.clone());
    let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
    *run.control.lock().await = Some(tx);
    let config = state.config.clone();
    let run_for_task = run.clone();
    let response_phone_id = phone_id.clone();
    let response_package = package.clone();
    let handle = tokio::spawn(async move {
        let event_run = run_for_task.clone();
        let events = move |event: &Value| -> Result<()> {
            if let Some(id) = event["run_id"].as_str() {
                if let Ok(mut current) = event_run.engine_run_id.try_lock() {
                    *current = Some(id.to_owned());
                }
            }
            if let Ok(mut list) = event_run.events.try_lock() {
                if list.len() >= MAX_EVENTS {
                    list.remove(0);
                }
                list.push(event.clone());
            }
            if let Some(id) = event["payload"]["pending_action_id"]
                .as_str()
                .or_else(|| event["payload"]["pendingActionId"].as_str())
                && let Ok(mut pending) = event_run.pending_action_id.try_lock()
            {
                *pending = Some(id.to_owned());
            }
            Ok(())
        };
        let result = engine_host::run_phone_task(
            engine_host::single_dispatch(device(&config, &phone_id)),
            loop_core::gateway::Takeover::default(),
            &config.engine_root,
            &output_dir,
            routes,
            &goal,
            &package,
            max_steps,
            &account,
            &data_dir,
            &events,
            rx,
            None,
            None,
            std::time::Duration::from_secs(15 * 60),
            read_only,
        )
        .await;
        match result {
            Ok(summary) => *run_for_task.summary.lock().await = Some(summary),
            Err(error) => *run_for_task.error.lock().await = Some(format!("{error:#}")),
        }
        *run_for_task.control.lock().await = None;
    });
    *run.handle.lock().await = Some(handle);
    Ok(
        json!({"runId":run_id,"status":"running","phoneId":response_phone_id,"package":response_package,"maxSteps":max_steps,"readOnly":read_only}),
    )
}

fn resume_current_goal(goal: &str) -> bool {
    let current = [
        "当前",
        "已经打开",
        "已打开",
        "现在打开",
        "这个帖子",
        "当前帖子",
        "当前笔记",
    ];
    let target = ["帖子", "笔记", "评论区", "评论"];
    current.iter().any(|word| goal.contains(word)) && target.iter().any(|word| goal.contains(word))
}

async fn run_sma_task(
    state: &State,
    account: String,
    phone_id: &str,
    package: &str,
    goal: &str,
    script: loop_core::sma::Script,
) -> Result<Value> {
    let run_id = loop_core::runlog::new_id("mcp-sma");
    let output_dir = state.config.output_root.join(&run_id);
    std::fs::create_dir_all(&output_dir)?;
    let run = Arc::new(RunState {
        id: run_id.clone(),
        device_id: phone_id.to_owned(),
        package: package.to_owned(),
        goal: goal.to_owned(),
        started_at: Instant::now(),
        output_dir,
        events: Mutex::new(Vec::new()),
        pending_action_id: Mutex::new(None),
        engine_run_id: Mutex::new(None),
        summary: Mutex::new(None),
        error: Mutex::new(None),
        control: Mutex::new(None),
        handle: Mutex::new(None),
    });
    state.runs.lock().await.insert(run_id.clone(), run.clone());
    let routes = read_routes()?;
    let run_for_task = run.clone();
    let phone = phone_id.to_owned();
    let account_for_task = account.clone();
    let task_id = run_id.clone();
    let script_id = script.id().to_owned();
    let handle = tokio::spawn(async move {
        let progress_run = run_for_task.clone();
        let result = crate::sma_bridge::run(
            &task_id,
            &phone,
            &account_for_task,
            &script_id,
            json!({"resume_current":true}),
            routes,
            |message| {
                if let Ok(mut events) = progress_run.events.try_lock() {
                    events.push(json!({"source":"sma","message":message}));
                    if events.len() > MAX_EVENTS {
                        events.remove(0);
                    }
                }
                Ok(())
            },
        )
        .await;
        match result {
            Ok(summary) => *run_for_task.summary.lock().await = Some(summary),
            Err(error) => *run_for_task.error.lock().await = Some(format!("{error:#}")),
        }
    });
    *run.handle.lock().await = Some(handle);
    Ok(
        json!({"runId":run_id,"status":"running","execution":"sma","script":script.id(),"phoneId":phone_id,"package":package}),
    )
}

async fn get_run(state: &State, args: &Value) -> Result<Value> {
    let id = args["runId"].as_str().context("runId 需要是字符串")?;
    let run = state
        .runs
        .lock()
        .await
        .get(id)
        .cloned()
        .context("找不到运行")?;
    let summary = run.summary.lock().await.clone();
    let error = run.error.lock().await.clone();
    let pending_action_id = run.pending_action_id.lock().await.clone();
    let events = run.events.lock().await.clone();
    let status = if summary.is_some() {
        "finished"
    } else if error.is_some() {
        "failed"
    } else {
        "running"
    };
    Ok(
        json!({"runId":run.id,"status":status,"phoneId":run.device_id,"package":run.package,"task":run.goal,
        "elapsedMs":run.started_at.elapsed().as_millis(),"engineRunId":run.engine_run_id.lock().await.clone(),
        "pendingActionId":pending_action_id,
        "events":events,"summary":summary,"error":error,"outputDir":run.output_dir}),
    )
}

fn read_tail(path: &Path, max_bytes: usize) -> Value {
    let Ok(data) = std::fs::read(path) else {
        return Value::Null;
    };
    let start = data.len().saturating_sub(max_bytes);
    json!({"path":path,"truncated":start>0,"content":String::from_utf8_lossy(&data[start..])})
}

async fn trace(state: &State, args: &Value) -> Result<Value> {
    let id = args["runId"].as_str().context("runId 需要是字符串")?;
    let run = state
        .runs
        .lock()
        .await
        .get(id)
        .cloned()
        .context("找不到运行")?;
    let max = args["maxBytes"]
        .as_u64()
        .unwrap_or(256 * 1024)
        .clamp(1024, 1024 * 1024) as usize;
    let mut artifacts = Vec::new();
    for name in ["host-audit.jsonl", "reset.json"] {
        let path = run.output_dir.join(name);
        if path.is_file() {
            artifacts.push(read_tail(&path, max));
        }
    }
    let engine_dir = run.output_dir.join("engine");
    if engine_dir.is_dir() {
        for entry in walk_files(&engine_dir).into_iter().take(40) {
            artifacts.push(read_tail(&entry, max));
        }
    }
    Ok(json!({"runId":id,"outputDir":run.output_dir,"artifacts":artifacts}))
}

fn walk_files(root: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let Ok(entries) = std::fs::read_dir(root) else {
        return out;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            out.extend(walk_files(&path));
        } else if path.is_file() {
            out.push(path);
        }
    }
    out
}

async fn cancel(state: &State, args: &Value) -> Result<Value> {
    let id = args["runId"].as_str().context("runId 需要是字符串")?;
    let run = state
        .runs
        .lock()
        .await
        .get(id)
        .cloned()
        .context("找不到运行")?;
    if let Some(handle) = run.handle.lock().await.take() {
        if handle.is_finished() {
            return Ok(json!({"runId":id,"status":"already_finished"}));
        }
        handle.abort();
        *run.error.lock().await = Some("已由 IDE 请求停止".into());
        return Ok(json!({"runId":id,"status":"cancelled"}));
    }
    Ok(json!({"runId":id,"status":"already_finished"}))
}

async fn answer(state: &State, args: &Value) -> Result<Value> {
    let id = args["runId"].as_str().context("runId 需要是字符串")?;
    let value = args["answer"].as_str().context("answer 需要是字符串")?;
    let run = state
        .runs
        .lock()
        .await
        .get(id)
        .cloned()
        .context("找不到运行")?;
    let sender = run
        .control
        .lock()
        .await
        .clone()
        .context("当前运行没有等待人工协助")?;
    sender
        .send(value.to_owned())
        .map_err(|_| anyhow::anyhow!("任务已经结束，回答未送达"))?;
    Ok(json!({"runId":id,"accepted":true}))
}

async fn confirm(state: &State, args: &Value, kind: &str) -> Result<Value> {
    let id = args["runId"].as_str().context("runId 需要是字符串")?;
    let pending = args["pendingActionId"]
        .as_str()
        .context("pendingActionId 需要是字符串")?;
    let run = state
        .runs
        .lock()
        .await
        .get(id)
        .cloned()
        .context("找不到运行")?;
    let sender = run
        .control
        .lock()
        .await
        .clone()
        .context("当前运行没有等待待确认动作")?;
    let mut command = json!({"kind":kind,"pendingActionId":pending});
    if let Some(edited) = args["editedText"].as_str() {
        command["editedText"] = json!(edited);
    }
    sender
        .send(command.to_string())
        .map_err(|_| anyhow::anyhow!("任务已经结束，确认未送达"))?;
    Ok(json!({"runId":id,"pendingActionId":pending,"accepted":true,"action":kind}))
}

async fn call(state: &State, name: &str, mut args: Value) -> Result<Value> {
    ensure!(
        state.tools.iter().any(|tool| tool["name"] == name),
        "未知工具 {name}"
    );
    check_args(name, &mut args)?;
    match name {
        "loop_capabilities" => capabilities_host().await,
        "loop_list_devices" => list_devices().await,
        "loop_observe" => observe(state, &args).await,
        "loop_diagnose" => diagnose(state, &args).await,
        "loop_phone_task" => phone_task_host(&args).await,
        "loop_phone_task_status" => phone_task_status_host(&args).await,
        "loop_sma_search" => sma_search_host(&args).await,
        "loop_sma_describe" => sma_describe_host(&args).await,
        "loop_sma_register" => sma_register_host(&args).await,
        "loop_sma_status" => sma_status_host(&args).await,
        "loop_phone_task_answer" => phone_task_answer_host(&args).await,
        "loop_phone_task_continue" => phone_task_continue_host(&args).await,
        "loop_phone_task_finish" => phone_task_finish_host(&args).await,
        "loop_sma_task" => sma_task_host(&args).await,
        "loop_phone_task_action" => phone_task_action_host(&args).await,
        "loop_phone_task_read" => phone_task_read_host(&args).await,
        "loop_alma_task_status" => alma_task_host(&args, "alma_task_status").await,
        "loop_alma_task_resume" => alma_task_host(&args, "alma_task_resume").await,
        "loop_alma_task_stop" => alma_task_host(&args, "alma_task_stop").await,
        "loop_run" => run_task(state, &args).await,
        "loop_get_run" => get_run(state, &args).await,
        "loop_get_trace" => trace(state, &args).await,
        "loop_cancel" => cancel(state, &args).await,
        "loop_answer" => answer(state, &args).await,
        "loop_confirm" => confirm(state, &args, "confirm").await,
        "loop_reject" => confirm(state, &args, "reject").await,
        "loop_browser_state" => browser_state(),
        "loop_browser_work" => browser_work(&args),
        "loop_browser_control" => computer_host(&json!({"op":"browser_control","workId":args["workId"],"revision":args["revision"],"control":args["control"],"threadId":env::var("LOOP_HOST_THREAD")?})).await,
        "loop_computer_capabilities" => computer_host(&json!({"op":"computer_capabilities"})).await,
        "loop_computer_tasks" => computer_host(&json!({"op":"computer_tasks","threadId":env::var("LOOP_HOST_THREAD")?})).await,
        "loop_computer_stop" => computer_host(&json!({"op":"computer_stop","id":args["id"],"threadId":env::var("LOOP_HOST_THREAD")?})).await,
        "loop_computer_start" => {
            let request = computer_start_request(args, &env::var("LOOP_HOST_THREAD")?)?;
            computer_host(&request).await
        }
        _ => bail!("未知工具 {name}"),
    }
}

async fn reply(state: &State, request: Value) -> Value {
    let id = request.get("id").cloned().unwrap_or(Value::Null);
    let method = request["method"].as_str().unwrap_or_default();
    let result = match method {
        "initialize" => Ok(
            json!({"protocolVersion":PROTOCOL_VERSION,"capabilities":{"tools":{}},"serverInfo":{"name":"loop-mcp","version":env!("CARGO_PKG_VERSION")}}),
        ),
        "ping" => Ok(json!({})),
        "tools/list" => Ok(json!({"tools":state.tools})),
        "tools/call" => {
            let params = &request["params"];
            let name = params["name"].as_str().unwrap_or_default();
            let args = params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));
            call(state, name, args).await.map(text_result)
        }
        "notifications/initialized" => return Value::Null,
        _ => Err(anyhow::anyhow!("Method not found")),
    };
    match result {
        Ok(result) => json!({"jsonrpc":"2.0","id":id,"result":result}),
        Err(error) if method == "tools/call" => json!({
            "jsonrpc":"2.0","id":id,"result":{"isError":true,"content":[{"type":"text","text":error.to_string()}]}
        }),
        Err(error) => {
            json!({"jsonrpc":"2.0","id":id,"error":{"code":-32000,"message":error.to_string()}})
        }
    }
}

pub async fn mcp(mirrors: Arc<SessionManager>) -> Result<()> {
    let scope = env::var_os("LOOP_MCP_SCOPE").unwrap_or_default();
    let state = State {
        config: config(mirrors)?,
        tools: scoped_tools(&scope.to_string_lossy())?,
        runs: Arc::new(Mutex::new(HashMap::new())),
    };
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    while let Some(line) = lines.next_line().await? {
        let Ok(request) = serde_json::from_str::<Value>(&line) else {
            println!(
                "{}",
                json!({"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Parse error"}})
            );
            continue;
        };
        if request.get("id").is_none() {
            continue;
        }
        let response = reply(&state, request).await;
        if !response.is_null() {
            println!("{response}");
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Fixture(PathBuf);

    impl Fixture {
        fn new() -> Result<Self> {
            let dir = env::temp_dir().join(loop_core::runlog::new_id("mcp-model-test"));
            std::fs::create_dir(&dir)?;
            Ok(Self(dir))
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn follows_desktop_phone_model_and_rechecks_consent_on_each_run() -> Result<()> {
        let dir = Fixture::new()?;
        let path = dir.0.join("settings.json");
        let mut saved = json!({
            "experimentalPhoneEngine":true,
            "phoneEngineSource":"settings",
            "providers":{"demo":{"apiKey":"fixture-key","baseUrl":"https://example.invalid/v1"}},
            "models":{
                "phone":{"provider":"demo","model":"phone-1","protocol":"openai","json":"schema"},
                "chat":{"provider":"demo","model":"chat-model","protocol":"openai"}
            },
            "phoneEngineConsent":{
                "providerId":"demo","model":"phone-1","protocol":"openai",
                "confirmedBaseUrl":"https://example.invalid/v1",
                "screenshots":false,"acknowledgedAt":"2026-12-14"
            }
        });
        let reload = |s: &Value| -> Result<Value> {
            std::fs::write(&path, serde_json::to_vec(s)?)?;
            saved_routes(&path)
        };
        let first = reload(&saved)?;
        assert_eq!(first["roles"]["execution_decision"]["model"], "phone-1");
        assert_eq!(first["roles"]["execution_decision"]["vision"], false);
        assert_eq!(first["consent"]["screenshots"], false);
        assert_eq!(first["endpoints"]["main"]["json"], "schema");
        saved["models"]["phone"]["model"] = json!("phone-2");
        assert!(reload(&saved).is_err());
        saved["phoneEngineConsent"]["model"] = json!("phone-2");
        saved["providers"]["demo"]["apiKey"] = json!("rotated");
        let next = reload(&saved)?;
        assert_eq!(next["roles"]["execution_decision"]["model"], "phone-2");
        assert_eq!(next["endpoints"]["main"]["apiKey"], "rotated");
        saved["experimentalPhoneEngine"] = json!(false);
        assert!(reload(&saved).is_err());
        saved["experimentalPhoneEngine"] = json!(true);
        saved["providers"]["demo"]["baseUrl"] = json!("https://other.invalid/v1");
        let error = reload(&saved).unwrap_err().to_string();
        assert!(error.contains("重新确认") && !error.contains("rotated"));
        Ok(())
    }

    #[tokio::test]
    #[ignore = "使用本机 Loop 设置和引擎验证握手，不调用模型或手机"]
    async fn local_settings_pass_engine_handshake() -> Result<()> {
        let dir = Fixture::new()?;
        let cfg = config(SessionManager::new(dir.0.join("unused")))?;
        let routes = read_routes()?;
        engine_host::fetch_revalidation_queue(
            &cfg.engine_root,
            &routes,
            &dir.0,
            "fixture",
            Some(1),
            None,
        )
        .await?;
        Ok(())
    }

    #[test]
    fn safe_components_cannot_escape_run_directories() {
        assert_eq!(safe_component("../../xhs"), ".._.._xhs");
        assert!(!safe_component("a/b").contains('/'));
    }

    #[test]
    fn tools_have_the_closed_loop_surface() {
        let names: Vec<_> = tools()
            .into_iter()
            .filter_map(|x| x["name"].as_str().map(str::to_owned))
            .collect();
        for name in [
            "loop_capabilities",
            "loop_list_devices",
            "loop_observe",
            "loop_diagnose",
            "loop_phone_task",
            "loop_phone_task_status",
            "loop_sma_search",
            "loop_sma_describe",
            "loop_sma_register",
            "loop_sma_status",
            "loop_phone_task_answer",
            "loop_phone_task_continue",
            "loop_phone_task_finish",
            "loop_phone_task_action",
            "loop_phone_task_read",
            "loop_alma_task_status",
            "loop_alma_task_resume",
            "loop_alma_task_stop",
            "loop_run",
            "loop_get_run",
            "loop_get_trace",
            "loop_cancel",
            "loop_confirm",
            "loop_reject",
            "loop_browser_state",
            "loop_browser_work",
            "loop_browser_control",
            "loop_computer_capabilities",
            "loop_computer_tasks",
            "loop_computer_stop",
            "loop_computer_start",
        ] {
            assert!(names.contains(&name.to_owned()), "missing {name}");
        }
    }

    #[test]
    fn alma_runtime_rejects_legacy_loop_run_entry() {
        let mut saved = settings::Settings::default();
        assert!(legacy_run_allowed(&saved, false));
        assert!(!legacy_run_allowed(&saved, true));
        saved
            .extra
            .insert("phoneAgentRuntime".into(), json!("unknown"));
        assert!(!legacy_run_allowed(&saved, true));
        saved
            .extra
            .insert("phoneAgentRuntime".into(), json!("alma-mcp"));
        assert!(!legacy_run_allowed(&saved, true));
        assert!(!legacy_run_allowed(&saved, false));
        saved
            .extra
            .insert("phoneAgentRuntime".into(), json!("legacy-engine"));
        assert!(legacy_run_allowed(&saved, true));
        assert!(legacy_run_allowed(&saved, false));
    }

    #[test]
    fn alma_task_recovery_tools_require_task_ids() -> Result<()> {
        for name in [
            "loop_alma_task_status",
            "loop_alma_task_resume",
            "loop_alma_task_stop",
        ] {
            let mut args = json!({});
            assert!(
                check_args(name, &mut args).is_err(),
                "{name} 允许缺少 taskId"
            );
            let mut valid = json!({"taskId":"task-1"});
            check_args(name, &mut valid)?;
        }
        Ok(())
    }

    #[test]
    fn phone_task_read_is_read_only_and_requires_task_scope() -> Result<()> {
        let tool = tools()
            .into_iter()
            .find(|item| item["name"] == "loop_phone_task_read")
            .expect("read tool missing");
        assert_eq!(tool["annotations"]["readOnlyHint"], true);
        assert_eq!(tool["annotations"]["destructiveHint"], Value::Null);
        assert_eq!(
            tool["inputSchema"]["required"],
            json!(["errandId", "operation", "phoneId", "package"])
        );
        assert_eq!(
            tool["inputSchema"]["properties"]["operation"]["enum"],
            json!(["observe", "locate", "wait", "diagnose"])
        );
        let mut args = json!({"errandId":"e","operation":"scroll","phoneId":"p","package":"a"});
        check_args("loop_phone_task_read", &mut args)
            .is_ok()
            .then_some(())
            .context("read tool argument check failed")?;
        Ok(())
    }

    #[test]
    fn sma_tools_have_distinct_discovery_and_registration_contracts() {
        let find = |name: &str| {
            tools()
                .into_iter()
                .find(|item| item["name"] == name)
                .expect("tool missing")
        };
        let phone_task = find("loop_phone_task");
        assert!(
            phone_task["description"]
                .as_str()
                .expect("phone task description")
                .contains("Generic fallback and exploration entry")
        );
        assert!(phone_task["description"]
            .as_str()
            .expect("phone task description")
            .contains("when the user has not vetoed SMA, prefer loop_sma_search -> loop_sma_describe -> loop_sma_register -> loop_sma_task"));
        assert_eq!(
            phone_task["inputSchema"]["required"],
            json!(["phoneId", "package", "goal"])
        );

        let search = find("loop_sma_search");
        assert_eq!(search["annotations"]["readOnlyHint"], true);
        assert_eq!(search["inputSchema"]["required"], Value::Null);
        assert!(
            search["description"]
                .as_str()
                .expect("search description")
                .contains("only searches installed and approved SMA scripts")
        );
        assert!(
            search["description"]
                .as_str()
                .expect("search description")
                .contains("never registers or starts a task")
        );

        let describe = find("loop_sma_describe");
        assert_eq!(describe["annotations"]["readOnlyHint"], true);
        assert_eq!(describe["inputSchema"]["required"], json!(["script"]));
        assert!(
            describe["description"]
                .as_str()
                .expect("describe description")
                .contains("Read-only")
        );
        assert!(
            describe["description"]
                .as_str()
                .expect("describe description")
                .contains("never registers or starts a task")
        );

        let register = find("loop_sma_register");
        assert_eq!(register["annotations"]["destructiveHint"], true);
        assert_eq!(
            register["inputSchema"]["required"],
            json!(["script", "account", "params"])
        );
        assert!(
            register["description"]
                .as_str()
                .expect("register description")
                .contains("only records the task and returns its errandId")
        );
        assert!(
            register["description"]
                .as_str()
                .expect("register description")
                .contains("does not start execution")
        );

        let task = find("loop_sma_task");
        assert_eq!(task["annotations"]["destructiveHint"], true);
        assert_eq!(task["inputSchema"]["required"], json!(["errandId"]));
        assert!(
            task["description"]
                .as_str()
                .expect("task description")
                .contains("Start execution")
        );
        assert!(
            task["description"]
                .as_str()
                .expect("task description")
                .contains("after loop_sma_search -> loop_sma_describe -> loop_sma_register")
        );

        let status = find("loop_sma_status");
        assert_eq!(status["annotations"]["readOnlyHint"], true);
        assert_eq!(status["inputSchema"]["required"], json!(["errandId"]));
        assert!(
            status["description"]
                .as_str()
                .expect("status description")
                .contains("Read-only status")
        );
        assert!(
            status["description"]
                .as_str()
                .expect("status description")
                .contains("does not start, resume or modify the task")
        );

        let mut missing = json!({"script":"douyin/douyin_nurturing","account":"a"});
        assert!(check_args("loop_sma_register", &mut missing).is_err());
        let mut valid = json!({"script":"douyin/douyin_nurturing","account":"a","params":{}});
        assert!(check_args("loop_sma_register", &mut valid).is_ok());
    }

    #[test]
    fn browser_control_is_destructive_and_revision_bound() {
        let tool = tools()
            .into_iter()
            .find(|item| item["name"] == "loop_browser_control")
            .expect("browser control tool missing");
        assert_eq!(tool["annotations"]["destructiveHint"], true);
        assert_eq!(
            tool["inputSchema"]["required"],
            serde_json::json!(["workId", "revision", "control"])
        );
        assert_eq!(
            tool["inputSchema"]["properties"]["control"]["enum"],
            serde_json::json!(["pause", "stop", "resume", "hold", "view"])
        );
        assert_eq!(tool["inputSchema"]["additionalProperties"], false);
        assert!(tool["inputSchema"]["properties"]["threadId"].is_null());
    }

    #[test]
    fn browser_state_is_hard_scoped_to_owner() -> Result<()> {
        let dir = Fixture::new()?;
        let db = dir.0.join("loop.db");
        let conn = rusqlite::Connection::open(&db)?;
        conn.execute_batch("CREATE TABLE browser_binding(id TEXT PRIMARY KEY, owner TEXT, platform TEXT, account_id TEXT, handle TEXT, identity TEXT, checked_at INTEGER, health TEXT, detail TEXT, interval_min INTEGER, next_check INTEGER, profile INTEGER);")?;
        for (id, owner) in [("b-a", "owner-a"), ("b-b", "owner-b")] {
            conn.execute(
                "INSERT INTO browser_binding(id,owner,platform,account_id,handle,identity,checked_at,health,detail,interval_min,next_check,profile) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
                rusqlite::params![id, owner, "xhs", rusqlite::types::Null, id, id, 1_i64, "online", "ok", 0_i64, 0_i64, 0_i64],
            )?;
        }
        unsafe {
            std::env::set_var("LOOP_DB", &db);
            std::env::set_var("LOOP_BROWSER_OWNER", "owner-a");
        }
        let state = browser_state()?;
        unsafe {
            std::env::remove_var("LOOP_DB");
            std::env::remove_var("LOOP_BROWSER_OWNER");
        }
        let rows = state["bindings"].as_array().context("bindings missing")?;
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["id"], "b-a");
        Ok(())
    }

    #[tokio::test]
    async fn computer_scope_limits_both_discovery_and_direct_calls() -> Result<()> {
        let dir = Fixture::new()?;
        let mut state = State {
            config: config(SessionManager::new(dir.0.join("unused")))?,
            tools: scoped_tools("computer")?,
            runs: Arc::new(Mutex::new(HashMap::new())),
        };
        let list = json!({"jsonrpc":"2.0","id":1,"method":"tools/list"});
        let reply_list = reply(&state, list.clone()).await;
        let computer = reply_list["result"]["tools"].as_array().unwrap();
        let names: Vec<_> = computer
            .iter()
            .map(|tool| tool["name"].as_str().unwrap())
            .collect();
        assert_eq!(
            names,
            [
                "loop_computer_capabilities",
                "loop_computer_tasks",
                "loop_computer_stop",
                "loop_computer_start",
            ]
        );
        let direct_call = |name| {
            json!({
                "jsonrpc":"2.0", "id":2, "method":"tools/call", "params":{"name":name}
            })
        };
        let denied = reply(&state, direct_call("loop_phone_task")).await;
        assert_eq!(denied["result"]["isError"], true);
        assert_eq!(
            denied["result"]["content"][0]["text"],
            "未知工具 loop_phone_task"
        );
        let full = scoped_tools("")?;
        assert_eq!(full, tools());
        for scope in ["domain", "browser"] {
            state.tools = scoped_tools(scope)?;
            let other = reply(&state, list.clone()).await;
            let catalog = other["result"]["tools"].as_array().unwrap();
            assert_eq!(catalog.len() + computer.len(), full.len());
            assert!(catalog.iter().all(|tool| !computer.contains(tool)));
            let denied = reply(&state, direct_call("loop_computer_start")).await;
            assert_eq!(denied["result"]["isError"], true);
            assert_eq!(
                denied["result"]["content"][0]["text"],
                "未知工具 loop_computer_start"
            );
        }
        assert!(scoped_tools("typo").is_err());
        Ok(())
    }

    #[test]
    fn computer_start_binds_host_thread_and_rejects_model_thread() -> Result<()> {
        let request = computer_start_request(
            json!({"goal":"读取文件","readOnly":true,"network":false}),
            "thread-bound",
        )?;
        assert_eq!(request["op"], "computer_start");
        assert_eq!(request["threadId"], "thread-bound");
        assert_eq!(request["readOnly"], true);
        assert!(computer_start_request(json!({"goal":"x","threadId":"forged"}), "real").is_err());
        Ok(())
    }

    #[tokio::test]
    async fn computer_start_jsonrpc_calls_authenticated_host_with_bound_thread() -> Result<()> {
        let dir = Fixture::new()?;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let port = listener.local_addr()?.port();
        let token = "fixture-host-token-012345678901234567890123456789".to_owned();
        unsafe {
            std::env::set_var("LOOP_HOST_PORT", port.to_string());
            std::env::set_var("LOOP_HOST_TOKEN", &token);
            std::env::set_var("LOOP_HOST_THREAD", "local-thread");
        }
        let (seen_tx, seen_rx) = tokio::sync::oneshot::channel();
        tokio::spawn(async move {
            if let Ok((stream, _)) = listener.accept().await {
                let _ = loop_core::host_bridge::serve_one(stream, &token, |args| async move {
                    let _ = seen_tx.send(args);
                    Ok(json!({"ok":true,"computerTaskId":"fixture-task"}))
                })
                .await;
            }
        });
        let state = State {
            config: config(SessionManager::new(dir.0.join("unused")))?,
            tools: scoped_tools("computer")?,
            runs: Arc::new(Mutex::new(HashMap::new())),
        };
        let response = reply(&state, json!({
            "jsonrpc":"2.0","id":1,"method":"tools/call",
            "params":{"name":"loop_computer_start","arguments":{"goal":"读取文件","readOnly":true,"network":false}}
        })).await;
        unsafe {
            std::env::remove_var("LOOP_HOST_PORT");
            std::env::remove_var("LOOP_HOST_TOKEN");
            std::env::remove_var("LOOP_HOST_THREAD");
        }
        let seen = seen_rx.await?;
        assert_eq!(
            response["result"]["structuredContent"]["computerTaskId"],
            "fixture-task"
        );
        assert_eq!(seen["op"], "computer_start");
        assert_eq!(seen["threadId"], "local-thread");
        assert_eq!(seen["readOnly"], true);
        assert_eq!(seen["network"], false);
        Ok(())
    }

    #[test]
    fn current_xhs_comment_tasks_resume_sma() {
        assert!(resume_current_goal(
            "收集当前已经打开的小红书帖子评论，并进行分析"
        ));
        assert!(resume_current_goal("分析当前笔记的评论"));
        assert!(!resume_current_goal("搜索小红书帖子并分析评论"));
        let script = loop_core::sma::goal(
            "收集当前已经打开的小红书帖子中的评论，并进行分析",
            Some("com.xingin.xhs"),
        )
        .expect("current XHS comment analysis should route to SMA");
        assert_eq!(script.spec().flow, "XHSPublicOpinion");
    }
}
