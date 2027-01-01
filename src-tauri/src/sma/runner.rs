use super::catalog::Request;
use crate::engine::AgentSlot;
use anyhow::{Context, Result, ensure};
use loop_core::agent::Agent;
use serde_json::{Value, json};
pub use sma_mcp::Execution;
use std::{sync::Arc, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener as TokioTcpListener,
    time::timeout,
};
use tokio_util::sync::CancellationToken;
#[derive(Debug)]
pub(super) struct Cancelled;
impl std::fmt::Display for Cancelled {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("已停止")
    }
}
impl std::error::Error for Cancelled {}

#[derive(Debug)]
pub(super) struct CleanupFailed;
impl std::fmt::Display for CleanupFailed {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(
            "未能确认 SMA 会话已释放，已暂停此设备的自动读屏，请先检查手机上的 UiAutomator2",
        )
    }
}
impl std::error::Error for CleanupFailed {}

struct ModelGateway {
    url: String,
    token: String,
    stop: CancellationToken,
    task: tokio::task::JoinHandle<()>,
}
impl ModelGateway {
    async fn start(
        agent: Arc<AgentSlot>,
        job: &Request,
        cancel: &CancellationToken,
    ) -> Result<Self> {
        let listener = TokioTcpListener::bind(("127.0.0.1", 0)).await?;
        let port = listener.local_addr()?.port();
        let token = format!("sma-{:032x}", rand::random::<u128>());
        let url = format!("http://127.0.0.1:{port}/v1");
        let stop = CancellationToken::new();
        let own_stop = stop.clone();
        let parent_stop = cancel.clone();
        let app = job.app().to_owned();
        let account = job.account.clone();
        let run_id = format!("sma-heal-{}", job.thread);
        let auth = token.clone();
        let task = tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = own_stop.cancelled() => break,
                    _ = parent_stop.cancelled() => break,
                    accepted = listener.accept() => {
                        let Ok((mut stream, _)) = accepted else { break; };
                        let agent = agent.clone();
                        let auth = auth.clone();
                        let app = app.clone();
                        let account = account.clone();
                        let run_id = run_id.clone();
                        tokio::spawn(async move {
                            let _ = serve_model_request(&mut stream, &auth, agent, &app, &account, &run_id).await;
                        });
                    }
                }
            }
        });
        Ok(Self {
            url,
            token,
            stop,
            task,
        })
    }
    async fn stop(self) {
        self.stop.cancel();
        let _ = self.task.await;
    }
}

async fn serve_model_request(
    stream: &mut tokio::net::TcpStream,
    token: &str,
    agent: Arc<AgentSlot>,
    app: &str,
    account: &str,
    run_id: &str,
) -> Result<()> {
    let mut buf = vec![0u8; 4 * 1024 * 1024];
    let mut used = 0usize;
    let header_end;
    loop {
        let n = stream.read(&mut buf[used..]).await?;
        ensure!(n > 0, "模型网关连接提前关闭");
        used += n;
        if let Some(pos) = buf[..used].windows(4).position(|w| w == b"\r\n\r\n") {
            header_end = pos + 4;
            break;
        }
        ensure!(used < buf.len(), "模型网关请求过大");
    }
    let headers = String::from_utf8_lossy(&buf[..header_end]);
    ensure!(
        headers.starts_with("POST /v1/chat/completions "),
        "模型网关路径不允许"
    );
    let auth_ok = headers
        .lines()
        .any(|line| line.to_ascii_lowercase().trim() == format!("authorization: bearer {token}"));
    ensure!(auth_ok, "模型网关授权无效");
    let length = headers
        .lines()
        .find_map(|line| {
            line.strip_prefix("Content-Length:")
                .or_else(|| line.strip_prefix("content-length:"))
        })
        .and_then(|v| v.trim().parse::<usize>().ok())
        .context("模型网关缺少长度")?;
    ensure!(length <= buf.len() - header_end, "模型网关请求体过大");
    while used < header_end + length {
        let n = stream.read(&mut buf[used..header_end + length]).await?;
        ensure!(n > 0, "模型网关请求体不完整");
        used += n;
    }
    let body: Value = serde_json::from_slice(&buf[header_end..header_end + length])
        .context("模型网关 JSON 无效")?;
    if body["model"] == "loop-sma-text" {
        let messages = body["messages"].as_array().context("缺少文本消息")?;
        ensure!(
            messages.iter().all(|m| m["content"].is_string()),
            "仅接受文本"
        );
        let mut prompt = serde_json::to_string(messages)?;
        let function = body["tools"].get(0).map(|tool| &tool["function"]);
        if let Some(schema) = function
            .map(|f| &f["parameters"])
            .or_else(|| body.pointer("/response_format/json_schema/schema"))
        {
            const LIVE_TEMPLATE: &str = r#"只输出符合以下 schema 的 JSON：{{schema}}"#;
            prompt.push('\n');
            prompt.push_str(
                &crate::live_prompts::template("host.sma", LIVE_TEMPLATE)
                    .replace("{{schema}}", &schema.to_string()),
            );
        }
        ensure!(prompt.len() <= 128 * 1024, "SMA 文本请求过长");
        let answer = agent.sma_text(account, run_id, prompt).await?;
        let choice = if let Some(f) = function {
            let _: Value = serde_json::from_str(&answer)?;
            json!({"index":0,"finish_reason":"tool_calls","message":{"role":"assistant","content":null,
                "tool_calls":[{"id":"sma_result","type":"function","function":{"name":f["name"],"arguments":answer}}]}})
        } else {
            json!({"index":0,"finish_reason":"stop","message":{"role":"assistant","content":answer}})
        };
        return send_completion(
            stream,
            json!({"id":"sma-text","object":"chat.completion","model":"loop-sma-text",
            "created":loop_core::runlog::now_ms()/1000,"choices":[choice]}),
        )
        .await;
    }
    let mut text = String::new();
    let mut screenshot = None;
    for message in body["messages"].as_array().into_iter().flatten().rev() {
        if message["role"] != "user" {
            continue;
        }
        match &message["content"] {
            Value::String(value) => text.push_str(value),
            Value::Array(items) => {
                for item in items {
                    if item["type"] == "text" {
                        text.push_str(item["text"].as_str().unwrap_or_default());
                    }
                    if item["type"] == "image_url" {
                        screenshot = item["image_url"]["url"].as_str().map(str::to_owned);
                    }
                }
            }
            _ => {}
        }
        break;
    }
    let request = loop_core::agent::TriageRequest {
        goal: "SMA 业务脚本自愈诊断".into(),
        expect: "只判断是否等待或终止，不执行点击".into(),
        app: app.into(),
        foreground: Some(app.into()),
        tree: text.chars().take(12000).collect(),
        screenshot_b64: screenshot
            .as_deref()
            .and_then(|value| value.split_once("base64,").map(|(_, data)| data.to_owned())),
        screenshot_mime: Some("image/jpeg".into()),
        screen_w: 1080,
        screen_h: 1920,
        account_id: Some(account.into()),
        run_id: run_id.into(),
    };
    let triage = agent.triage(&request).await;
    let content = match triage {
        Ok(value) => gateway_healing_content(&value),
        Err(error) => gateway_healing_error(&error),
    };
    let response = json!({"id":"sma-healing","object":"chat.completion","choices":[{"index":0,"message":{"role":"assistant","content":serde_json::to_string(&content)?},"finish_reason":"stop"}],"usage":{"prompt_tokens":0,"completion_tokens":0}});
    send_completion(stream, response).await
}

async fn send_completion(stream: &mut tokio::net::TcpStream, response: Value) -> Result<()> {
    let bytes = serde_json::to_vec(&response)?;
    stream.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", bytes.len()).as_bytes()).await?;
    stream.write_all(&bytes).await?;
    Ok(())
}

fn gateway_healing_content(value: &loop_core::agent::TriageResult) -> Value {
    json!({
        "healing_desc": value.reason,
        "error_type": if value.state == "loading" { "NETWORK_ERROR" } else if value.state == "human_only" { "RELOGIN_REQUIRED" } else { "UNKNOWN" },
        "recommended_action": if value.action == "wait" { "WAIT" } else { "ABORT" },
        "confidence": value.confidence,
        "page_markers": []
    })
}

fn gateway_healing_error(error: &anyhow::Error) -> Value {
    json!({"healing_desc": format!("Loop triage 失败：{error}"), "error_type":"UNKNOWN", "recommended_action":"ABORT", "confidence":0.0, "page_markers":[]})
}

/// Retry only a confirmed cancellation of a read-only operation. Publishing,
/// messaging, engagement, uncertain outcomes and failed cleanup are never replayed.
fn remaining_after_takeover(job: &mut Request, elapsed: Duration) -> bool {
    if !job.allow.is_empty() || !job.script.spec().gates.is_empty() {
        return false;
    }
    if job.script.is_metrics() {
        return true;
    }
    if job.script.is_browse()
        && let Some(seconds) = job.params.run_seconds
    {
        let remaining = seconds.saturating_sub(elapsed.as_secs() as u32);
        // The plugin has a 10 second minimum. Never round up past the user's limit.
        if remaining >= 10 {
            job.params.run_seconds = Some(remaining);
            return true;
        }
    }
    false
}

pub(super) enum Progress<'a> {
    Step(&'a str),
    Paused,
    Resumed,
}

pub async fn execute_with_agent(
    id: &str,
    job: &Request,
    serial: &str,
    cancel: CancellationToken,
    held: &loop_core::gateway::Takeover,
    allow_install: bool,
    agent: Option<Arc<AgentSlot>>,
    recheck: impl Fn() -> Result<()>,
    mut progress: impl FnMut(Progress<'_>) -> Result<()>,
) -> Result<Execution> {
    let mut job = job.clone();
    let mut attempt = id.to_owned();
    loop {
        let token = cancel.child_token();
        let mut connected = None;
        let (result, interrupted) = {
            let run = execute_attempt(
                &attempt,
                &job,
                serial,
                token.clone(),
                allow_install,
                agent.clone(),
                &recheck,
                |text| {
                    if text == "SMA 已连接，正在运行脚本" && connected.is_none() {
                        connected = Some(std::time::Instant::now());
                    }
                    if let Err(e) = progress(Progress::Step(text)) {
                        log::warn!("SMA 阶段写入失败：{e}");
                    }
                },
            );
            tokio::pin!(run);
            tokio::select! {
                biased;
                result = &mut run => (result, None),
                _ = held.wait_for(true) => {
                    let interrupted = std::time::Instant::now();
                    token.cancel();
                    (run.await, Some(interrupted))
                }
            }
        };
        let Some(at) = interrupted else { return result };
        let elapsed = connected
            .map(|start| at.saturating_duration_since(start))
            .unwrap_or_default();
        if cancel.is_cancelled()
            || !result.as_ref().is_err_and(|e| e.is::<Cancelled>())
            || !remaining_after_takeover(&mut job, elapsed)
        {
            return result;
        }
        progress(Progress::Paused)?;
        tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err(Cancelled.into()),
            _ = held.wait_for(false) => {}
        }
        recheck()?;
        progress(Progress::Resumed)?;
        // The plugin caches the terminal receipt by attempt ID.
        attempt = loop_core::runlog::new_id("resume");
    }
}

#[test]
fn takeover_browse_keeps_only_remaining_seconds() {
    let mut job: Request = serde_json::from_value(json!({
        "script":"douyin/douyin_nurturing","params":{"run_seconds":60},"account":"a","_thread":"t"
    }))
    .unwrap();
    assert!(remaining_after_takeover(&mut job, Duration::from_secs(21)));
    assert_eq!(job.params.run_seconds, Some(39));
    assert!(!remaining_after_takeover(&mut job, Duration::from_secs(31)));
    job.allow.push("like".into());
    assert!(!remaining_after_takeover(&mut job, Duration::ZERO));
}

async fn execute_attempt(
    id: &str,
    job: &Request,
    serial: &str,
    cancel: CancellationToken,
    allow_install: bool,
    agent: Option<Arc<AgentSlot>>,
    recheck: impl FnOnce() -> Result<()>,
    mut progress: impl FnMut(&str),
) -> Result<Execution> {
    use crate::sma_setup::call;
    let _plugin = crate::sma_setup::lease().await;
    job.validate()?;
    let mut state = call("sma_status", json!({})).await?;
    if state["phase"] == "" {
        state = call("sma_setup", json!({})).await?;
    }
    while matches!(state["phase"].as_str(), Some("checking" | "installing")) {
        if cancel.is_cancelled() {
            return Err(Cancelled.into());
        }
        tokio::time::sleep(Duration::from_millis(400)).await;
        state = call("sma_status", json!({})).await?;
    }
    ensure!(
        state["ready"] == true,
        "{}",
        crate::sma_setup::environment_error(&state)
    );
    let current = call("sma_describe", json!({"script":job.script})).await?;
    let expected = job.script.spec();
    ensure!(
        current["sha256"] == expected.sha256,
        "本机 SMA 脚本与 LOOP 目录版本不一致，尚未操作手机。请同步插件并重启 LOOP"
    );
    ensure!(
        current["app"] == expected.app
            && current["kind"] == expected.kind
            && current["gates"] == json!(expected.gates)
            && current["media"] == expected.media
            && current["platform"] == expected.platform,
        "插件授权范围已变化，请重新核对任务"
    );
    let wait = if crate::sma_setup::phones::preparing(serial) {
        progress("正在等待手机组件安装和验证");
        Duration::from_secs(150)
    } else {
        Duration::from_secs(30)
    };
    let lease = tokio::select! {
        _=cancel.cancelled()=>return Err(Cancelled.into()),
        guard=timeout(wait,loop_device::reader::exclusive(serial))=>guard.context("等待手机释放读屏连接超时")?,
    };
    crate::sma_setup::phones::check_install(serial)?;
    let gateway = match agent {
        Some(agent) => Some(ModelGateway::start(agent, job, &cancel).await?),
        None => None,
    };
    let args = json!({"taskId":id,"device":serial,"account":job.account,"expectedHandle":job.expected_handle,
        "script":job.script,"params":job.params,"allow":job.allow,"allowInstall":allow_install,
        "gateway":gateway.as_ref().map(|g|json!({"url":g.url,"token":g.token,
            "textModel":if job.script.is_read_collection() { "loop-sma-text" } else { "" }}))});
    let result: Result<Execution> = async {
        if cancel.is_cancelled() {
            return Err(Cancelled.into());
        }
        recheck()?;
        let mut state = match call("sma_run", args).await {
            Err(e) if e.is::<crate::mcp_client::TransportLost>() => {
                return Err(e.context(CleanupFailed));
            }
            other => other?,
        };
        let mut last = String::new();
        let mut stopping = false;
        while matches!(state["status"].as_str(), Some("queued" | "running")) {
            if let Some(text) = state["message"].as_str()
                && text != last
            {
                progress(text);
                last = text.into();
            }
            let tool = tokio::select! {
                _=cancel.cancelled(),if !stopping=>{stopping=true;"sma_cancel"},
                _=tokio::time::sleep(Duration::from_millis(300))=>"sma_progress",
            };
            state = call(tool, json!({"taskId":id}))
                .await
                .context(CleanupFailed)?;
        }
        if state["cleanupFailed"] == true {
            return Err(CleanupFailed.into());
        }
        let reason = state["error"].as_str().unwrap_or("未收到业务回执");
        ensure!(
            state["status"] != "outcome_unknown",
            "{}",
            if reason.contains("未确认") {
                reason.to_owned()
            } else {
                format!("结果未确认，请先核实，勿重复执行：{reason}")
            }
        );
        if state["status"] == "cancelled" {
            return Err(Cancelled.into());
        }
        ensure!(
            state["status"] == "succeeded"
                || (state["status"] == "partial"
                    && job.script.is_read_collection()
                    && state["result"]["partial"] == true),
            "{reason}"
        );
        Ok(serde_json::from_value(state["result"].take())?)
    }
    .await;
    if let Some(g) = gateway {
        g.stop().await;
    }
    // Appium can acknowledge session deletion before Android releases UiAutomation.
    // Keep the reader excluded until instrumentation has actually exited.
    let uncertain = result.as_ref().is_err_and(|e| e.is::<CleanupFailed>());
    let cancelled = result.as_ref().is_err_and(|e| e.is::<Cancelled>());
    let result = if uncertain || cancelled {
        progress("正在核对手机读屏服务");
        match timeout(
            Duration::from_secs(10),
            loop_device::reader::wait_for_release(serial),
        )
        .await
        {
            Err(_) => Err(CleanupFailed.into()),
            Ok(()) if uncertain => {
                // A lost receipt remains unknown even after Android releases the device.
                Err(anyhow::anyhow!(
                    "手机读屏连接已释放，但未收到可核实的任务结果。请先核对手机，勿重复执行"
                ))
            }
            Ok(()) => result,
        }
    } else {
        result
    };
    if result.as_ref().is_err_and(|e| e.is::<Cancelled>()) && loop_device::reader::enabled() {
        if let Err(e) = loop_device::reader::restore_after_interrupt(serial, &lease).await {
            log::warn!("中断后读屏尚未恢复：{e}");
        }
    }
    if result.as_ref().is_err_and(|e| e.is::<CleanupFailed>()) {
        let serial = serial.to_owned();
        tokio::spawn(async move {
            loop_device::reader::wait_for_release(&serial).await;
            drop(lease);
        });
    }
    result
}
