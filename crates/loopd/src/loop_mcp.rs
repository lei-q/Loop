//! High-level MCP bridge for IDE agents.
//!
//! This server deliberately exposes tasks through `loop_core::engine_host` instead of
//! forwarding raw adb or raw tap calls. The engine host and its gateway remain the
//! only path that can operate a phone.

use anyhow::{Context, Result, bail, ensure};
use loop_core::engine_host;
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
    routes: Option<Value>,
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
        .map(|c| if c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.') { c } else { '_' })
        .collect()
}

fn read_routes() -> Result<Option<Value>> {
    if let Some(raw) = env::var_os("LOOP_MODEL_ROUTES_JSON") {
        let raw = raw.to_string_lossy();
        return Ok(Some(serde_json::from_str(&raw).context("LOOP_MODEL_ROUTES_JSON 不是 JSON")?));
    }
    if let Some(path) = env::var_os("LOOP_MODEL_ROUTES") {
        let path = PathBuf::from(path);
        return Ok(Some(serde_json::from_slice(
            &std::fs::read(&path).with_context(|| format!("读不到模型路由文件 {}", path.display()))?,
        )?));
    }
    Ok(None)
}

fn config(mirrors: Arc<SessionManager>) -> Result<Config> {
    let cwd = env::current_dir()?;
    let engine_root = env::var_os("LOOP_ENGINE_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| cwd.join("engine"));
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
    Ok(Config { mirrors, engine_root, routes: read_routes()?, data_root, output_root, max_steps })
}

fn tools() -> Vec<Value> {
    let text = json!({"type":"string","minLength":1});
    let integer = json!({"type":"integer","minimum":1});
    vec![
        json!({"name":"loop_list_devices","description":"List connected Android devices.","annotations":{"readOnlyHint":true},"inputSchema":{"type":"object","additionalProperties":false,"properties":{}}}),
        json!({"name":"loop_observe","description":"Observe a phone through Loop and return the foreground app, UI tree and optional screenshot.","annotations":{"readOnlyHint":true},"inputSchema":{"type":"object","additionalProperties":false,"properties":{"phoneId":text,"mode":{"enum":["both","tree","screen"]},"includeScreenshot":{"type":"boolean"}},"required":["phoneId"]}}),
        json!({"name":"loop_diagnose","description":"Run a bounded health diagnosis for an app on a phone.","annotations":{"readOnlyHint":true},"inputSchema":{"type":"object","additionalProperties":false,"properties":{"phoneId":text,"package":text},"required":["phoneId","package"]}}),
        json!({"name":"loop_run","description":"Start a high-level phone task in the background. All phone actions still pass through Loop's engine host and safety gateway.","annotations":{"destructiveHint":true},"inputSchema":{"type":"object","additionalProperties":false,"properties":{"phoneId":text,"package":text,"task":text,"accountId":text,"maxSteps":integer,"readOnly":{"type":"boolean"}},"required":["phoneId","package","task"]}}),
        json!({"name":"loop_get_run","description":"Get the current status, recent events and result of a Loop task.","annotations":{"readOnlyHint":true},"inputSchema":{"type":"object","additionalProperties":false,"properties":{"runId":text},"required":["runId"]}}),
        json!({"name":"loop_get_trace","description":"Read bounded diagnostic artifacts for a Loop task, including host audit and engine trajectory files.","annotations":{"readOnlyHint":true},"inputSchema":{"type":"object","additionalProperties":false,"properties":{"runId":text,"maxBytes":{"type":"integer","minimum":1024,"maximum":1048576}},"required":["runId"]}}),
        json!({"name":"loop_cancel","description":"Stop a running Loop task. A stopped task is not automatically retried.","annotations":{"destructiveHint":true},"inputSchema":{"type":"object","additionalProperties":false,"properties":{"runId":text},"required":["runId"]}}),
        json!({"name":"loop_answer","description":"Answer a human assistance request raised by a running Loop task.","annotations":{"readOnlyHint":false},"inputSchema":{"type":"object","additionalProperties":false,"properties":{"runId":text,"answer":text},"required":["runId","answer"]}}),
        json!({"name":"loop_confirm","description":"Confirm a pending submission raised by a Loop task. The engine rechecks the original intent and submits once.","annotations":{"destructiveHint":true},"inputSchema":{"type":"object","additionalProperties":false,"properties":{"runId":text,"pendingActionId":text,"editedText":{"type":"string"}},"required":["runId","pendingActionId"]}}),
        json!({"name":"loop_reject","description":"Reject a pending submission. No phone action is sent.","annotations":{"destructiveHint":true},"inputSchema":{"type":"object","additionalProperties":false,"properties":{"runId":text,"pendingActionId":text},"required":["runId","pendingActionId"]}}),
    ]
}

fn check_args(name: &str, args: &mut Value) -> Result<()> {
    let obj = args.as_object_mut().context("工具参数需要是 JSON 对象")?;
    let required: &[&str] = match name {
        "loop_list_devices" => &[],
        "loop_observe" => &["phoneId"],
        "loop_diagnose" => &["phoneId", "package"],
        "loop_run" => &["phoneId", "package", "task"],
        "loop_get_run" | "loop_get_trace" | "loop_cancel" => &["runId"],
        "loop_answer" => &["runId", "answer"],
        "loop_confirm" | "loop_reject" => &["runId", "pendingActionId"],
        _ => bail!("未知工具 {name}"),
    };
    for key in required {
        ensure!(obj.get(*key).is_some(), "缺少参数 {key}");
    }
    Ok(())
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
            result["screenshotB64"] = json!(base64::Engine::encode(&base64::engine::general_purpose::STANDARD, png));
        }
    }
    Ok(result)
}

async fn diagnose(state: &State, args: &Value) -> Result<Value> {
    let phone_id = args["phoneId"].as_str().context("phoneId 需要是字符串")?;
    let package = args["package"].as_str().context("package 需要是字符串")?;
    let cancel = Default::default();
    Ok(serde_json::to_value(loop_device::diagnostics::diagnose(
        &device(&state.config, phone_id), package, &cancel,
    ).await?)?)
}

async fn run_task(state: &State, args: &Value) -> Result<Value> {
    let phone_id = args["phoneId"].as_str().context("phoneId 需要是字符串")?.to_owned();
    let package = args["package"].as_str().context("package 需要是字符串")?.to_owned();
    let goal = args["task"].as_str().context("task 需要是字符串")?.to_owned();
    ensure!(!goal.trim().is_empty(), "task 不能为空");
    let routes = state.config.routes.clone().context(
        "没有模型路由。请在 MCP 进程环境中设置 LOOP_MODEL_ROUTES 或 LOOP_MODEL_ROUTES_JSON",
    )?;
    ensure!(state.config.engine_root.is_dir(), "找不到引擎目录 {}，请设置 LOOP_ENGINE_DIR", state.config.engine_root.display());
    let max_steps = args["maxSteps"].as_u64().unwrap_or(state.config.max_steps as u64)
        .clamp(1, state.config.max_steps as u64) as u32;
    let account = args["accountId"].as_str().unwrap_or("mcp").to_owned();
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
        id: run_id.clone(), device_id: phone_id.clone(), package: package.clone(), goal: goal.clone(),
        started_at: Instant::now(), output_dir: output_dir.clone(), events: Mutex::new(Vec::new()),
        pending_action_id: Mutex::new(None),
        engine_run_id: Mutex::new(None), summary: Mutex::new(None), error: Mutex::new(None),
        control: Mutex::new(None), handle: Mutex::new(None),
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
                if let Ok(mut current) = event_run.engine_run_id.try_lock() { *current = Some(id.to_owned()); }
            }
            if let Ok(mut list) = event_run.events.try_lock() {
                if list.len() >= MAX_EVENTS { list.remove(0); }
                list.push(event.clone());
            }
            if let Some(id) = event["payload"]["pending_action_id"].as_str()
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
        ).await;
        match result {
            Ok(summary) => *run_for_task.summary.lock().await = Some(summary),
            Err(error) => *run_for_task.error.lock().await = Some(format!("{error:#}")),
        }
        *run_for_task.control.lock().await = None;
    });
    *run.handle.lock().await = Some(handle);
    Ok(json!({"runId":run_id,"status":"running","phoneId":response_phone_id,"package":response_package,"maxSteps":max_steps,"readOnly":read_only}))
}

async fn get_run(state: &State, args: &Value) -> Result<Value> {
    let id = args["runId"].as_str().context("runId 需要是字符串")?;
    let run = state.runs.lock().await.get(id).cloned().context("找不到运行")?;
    let summary = run.summary.lock().await.clone();
    let error = run.error.lock().await.clone();
    let pending_action_id = run.pending_action_id.lock().await.clone();
    let events = run.events.lock().await.clone();
    let status = if summary.is_some() { "finished" } else if error.is_some() { "failed" } else { "running" };
    Ok(json!({"runId":run.id,"status":status,"phoneId":run.device_id,"package":run.package,"task":run.goal,
        "elapsedMs":run.started_at.elapsed().as_millis(),"engineRunId":run.engine_run_id.lock().await.clone(),
        "pendingActionId":pending_action_id,
        "events":events,"summary":summary,"error":error,"outputDir":run.output_dir}))
}

fn read_tail(path: &Path, max_bytes: usize) -> Value {
    let Ok(data) = std::fs::read(path) else { return Value::Null };
    let start = data.len().saturating_sub(max_bytes);
    json!({"path":path,"truncated":start>0,"content":String::from_utf8_lossy(&data[start..])})
}

async fn trace(state: &State, args: &Value) -> Result<Value> {
    let id = args["runId"].as_str().context("runId 需要是字符串")?;
    let run = state.runs.lock().await.get(id).cloned().context("找不到运行")?;
    let max = args["maxBytes"].as_u64().unwrap_or(256 * 1024).clamp(1024, 1024 * 1024) as usize;
    let mut artifacts = Vec::new();
    for name in ["host-audit.jsonl", "reset.json"] {
        let path = run.output_dir.join(name);
        if path.is_file() { artifacts.push(read_tail(&path, max)); }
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
    let Ok(entries) = std::fs::read_dir(root) else { return out };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() { out.extend(walk_files(&path)); }
        else if path.is_file() { out.push(path); }
    }
    out
}

async fn cancel(state: &State, args: &Value) -> Result<Value> {
    let id = args["runId"].as_str().context("runId 需要是字符串")?;
    let run = state.runs.lock().await.get(id).cloned().context("找不到运行")?;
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
    let run = state.runs.lock().await.get(id).cloned().context("找不到运行")?;
    let sender = run.control.lock().await.clone().context("当前运行没有等待人工协助")?;
    sender.send(value.to_owned()).map_err(|_| anyhow::anyhow!("任务已经结束，回答未送达"))?;
    Ok(json!({"runId":id,"accepted":true}))
}

async fn confirm(state: &State, args: &Value, kind: &str) -> Result<Value> {
    let id = args["runId"].as_str().context("runId 需要是字符串")?;
    let pending = args["pendingActionId"].as_str().context("pendingActionId 需要是字符串")?;
    let run = state.runs.lock().await.get(id).cloned().context("找不到运行")?;
    let sender = run.control.lock().await.clone().context("当前运行没有等待待确认动作")?;
    let mut command = json!({"kind":kind,"pendingActionId":pending});
    if let Some(edited) = args["editedText"].as_str() {
        command["editedText"] = json!(edited);
    }
    sender.send(command.to_string()).map_err(|_| anyhow::anyhow!("任务已经结束，确认未送达"))?;
    Ok(json!({"runId":id,"pendingActionId":pending,"accepted":true,"action":kind}))
}

async fn call(state: &State, name: &str, args: Value) -> Result<Value> {
    match name {
        "loop_list_devices" => list_devices().await,
        "loop_observe" => observe(state, &args).await,
        "loop_diagnose" => diagnose(state, &args).await,
        "loop_run" => run_task(state, &args).await,
        "loop_get_run" => get_run(state, &args).await,
        "loop_get_trace" => trace(state, &args).await,
        "loop_cancel" => cancel(state, &args).await,
        "loop_answer" => answer(state, &args).await,
        "loop_confirm" => confirm(state, &args, "confirm").await,
        "loop_reject" => confirm(state, &args, "reject").await,
        _ => bail!("未知工具 {name}"),
    }
}

async fn reply(state: &State, request: Value) -> Value {
    let id = request.get("id").cloned().unwrap_or(Value::Null);
    let method = request["method"].as_str().unwrap_or_default();
    let result = match method {
        "initialize" => Ok(json!({"protocolVersion":PROTOCOL_VERSION,"capabilities":{"tools":{}},"serverInfo":{"name":"loop-mcp","version":env!("CARGO_PKG_VERSION")}})),
        "ping" => Ok(json!({})),
        "tools/list" => Ok(json!({"tools":tools()})),
        "tools/call" => {
            let params = &request["params"];
            let name = params["name"].as_str().unwrap_or_default();
            let mut args = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
            match check_args(name, &mut args) {
                Ok(()) => call(state, name, args).await.map(text_result),
                Err(error) => Err(error),
            }
        }
        "notifications/initialized" => return Value::Null,
        _ => Err(anyhow::anyhow!("Method not found")),
    };
    match result {
        Ok(result) => json!({"jsonrpc":"2.0","id":id,"result":result}),
            Err(error) if method == "tools/call" => json!({
                "jsonrpc":"2.0","id":id,"result":{"isError":true,"content":[{"type":"text","text":error.to_string()}]}
            }),
            Err(error) => json!({"jsonrpc":"2.0","id":id,"error":{"code":-32000,"message":error.to_string()}}),
    }
}

pub async fn mcp(mirrors: Arc<SessionManager>) -> Result<()> {
    let state = State { config: config(mirrors)?, runs: Arc::new(Mutex::new(HashMap::new())) };
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    while let Some(line) = lines.next_line().await? {
        let Ok(request) = serde_json::from_str::<Value>(&line) else {
            println!("{}", json!({"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Parse error"}}));
            continue;
        };
        if request.get("id").is_none() { continue; }
        let response = reply(&state, request).await;
        if !response.is_null() { println!("{response}"); }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn safe_components_cannot_escape_run_directories() {
        assert_eq!(safe_component("../../xhs"), ".._.._xhs");
        assert!(!safe_component("a/b").contains('/'));
    }

    #[test]
    fn tools_have_the_closed_loop_surface() {
        let names: Vec<_> = tools().into_iter().filter_map(|x| x["name"].as_str().map(str::to_owned)).collect();
        for name in ["loop_list_devices", "loop_observe", "loop_run", "loop_get_run", "loop_get_trace", "loop_cancel", "loop_confirm", "loop_reject"] {
            assert!(names.contains(&name.to_owned()), "missing {name}");
        }
    }
}
