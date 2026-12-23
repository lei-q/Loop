//! 每次执行单独启动一个仅监听回环的 Appium，避免误删用户或另一台手机的会话。
use super::catalog::{Request, Script, safe_serial};
use crate::engine::AgentSlot;
#[cfg(test)]
use crate::sma::catalog::ScriptFile;
use crate::sma_setup::{Runtime, process::terminate};
use anyhow::{Context, Result, bail, ensure};
use loop_core::agent::Agent;
use serde_json::{Value, json};
use std::{
    fs,
    net::TcpListener,
    path::{Path, PathBuf},
    process::Stdio,
    sync::Arc,
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener as TokioTcpListener,
    process::{Child, Command},
    time::{sleep, timeout},
};
use tokio_util::sync::CancellationToken;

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

struct Work(PathBuf);
impl Drop for Work {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
impl Work {
    fn new() -> Result<Self> {
        let path = std::env::temp_dir().join(format!("loop-sma-{:032x}", rand::random::<u128>()));
        let mut builder = fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder.create(&path)?;
        Ok(Self(path))
    }
}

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
            prompt.push_str(&format!("\n只输出符合以下 schema 的 JSON：{schema}"));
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

struct Server {
    child: Child,
    client: reqwest::Client,
    url: String,
}
impl Server {
    async fn start(cmd: &mut Command, cancel: &CancellationToken) -> Result<Self> {
        let _ = rustls::crypto::ring::default_provider().install_default();
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(8))
            .build()?;
        let port = TcpListener::bind(("127.0.0.1", 0))?.local_addr()?.port();
        let base = format!("/loop-{:032x}", rand::random::<u128>());
        let url = format!("http://127.0.0.1:{port}{base}");
        let child = cmd
            .args([
                "--address",
                "127.0.0.1",
                "--port",
                &port.to_string(),
                "--base-path",
                &base,
                "--log-level",
                "error",
            ])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .context("无法启动本机 Appium")?;
        let mut server = Self { child, client, url };
        let wait = async {
            loop {
                ensure!(
                    server.child.try_wait()?.is_none(),
                    "Appium 已退出，请检查 Node 和驱动版本"
                );
                if let Ok(v) = server.get("status").await
                    && v["ready"] == true
                {
                    return Ok(());
                }
                sleep(Duration::from_millis(180)).await;
            }
        };
        let ready = tokio::select! {
            _=cancel.cancelled()=>Err(anyhow::anyhow!("已停止")),
            result=timeout(Duration::from_secs(35),wait)=>result.unwrap_or_else(|_|Err(anyhow::anyhow!("Appium 启动超时"))),
        };
        if let Err(e) = ready {
            terminate(&mut server.child).await;
            return Err(e);
        }
        Ok(server)
    }
    async fn get(&self, path: &str) -> Result<Value> {
        let mut v = self
            .client
            .get(format!("{}/{path}", self.url))
            .send()
            .await?
            .error_for_status()?
            .json::<Value>()
            .await?;
        Ok(v["value"].take())
    }
    async fn sessions(&self) -> Result<Vec<Value>> {
        Ok(serde_json::from_value(self.get("sessions").await?)?)
    }
    async fn cleanup(&self, dir: &Path, serial: &str) -> Result<()> {
        let sessions = self.sessions().await?;
        if sessions.is_empty() {
            return Ok(());
        }
        ensure!(sessions.len() == 1, "存在无法归属的会话");
        let session = &sessions[0];
        let id = session["id"].as_str().context("缺少会话 ID")?;
        let owned = fs::read_to_string(dir.join("session")).ok();
        ensure!(owns(session, owned.as_deref(), serial), "会话归属无法确认");
        self.client
            .delete(format!("{}/session/{id}", self.url))
            .send()
            .await?
            .error_for_status()?;
        ensure!(self.sessions().await?.is_empty(), "会话未释放");
        Ok(())
    }
}
fn owns(session: &Value, owned: Option<&str>, serial: &str) -> bool {
    let Some(id) = session["id"].as_str() else {
        return false;
    };
    if id.is_empty() || !id.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-') {
        return false;
    }
    let caps = &session["capabilities"];
    let target = caps["udid"].as_str().or(caps["appium:udid"].as_str());
    target.is_none_or(|s| s == serial) && owned.map_or(target == Some(serial), |s| s == id)
}

fn result(job: &Request, dir: &Path) -> Result<String> {
    let path = dir.join("result.json");
    let unconfirmed = "SMA 没有返回匹配的业务记录，结果未确认，请先核实，不要重复执行";
    ensure!(
        path.metadata()
            .is_ok_and(|m| m.is_file() && m.len() < 128 * 1024),
        "{unconfirmed}"
    );
    let data: Value = serde_json::from_slice(&fs::read(path)?).context(unconfirmed)?;
    let records = data["records"].as_array().context(unconfirmed)?;
    if !job.script.is_browse() && job.script != Script::Comment {
        return super::business::verify(job, records, unconfirmed);
    }
    ensure!(records.len() == 1, "{unconfirmed}");
    let has = |key: &str| {
        data["fields"]
            .as_array()
            .is_some_and(|fs| fs.iter().any(|f| f["key"] == key))
    };
    let r = &records[0];
    match job.script {
        Script::Comment => {
            ensure!(
                has("source_url")
                    && has("comment_text")
                    && r["source_url"].as_str() == job.params.target_url_list.as_deref()
                    && r["comment_text"].as_str() == job.params.comment_list.as_deref(),
                "{unconfirmed}"
            );
            Ok("SMA 记录了 1 条评论发送操作；平台是否展示、点赞是否生效尚未核实。".into())
        }
        _ => {
            let rounds = r["rounds"].as_u64().context(unconfirmed)?;
            ensure!(has("rounds") && rounds > 0, "{unconfirmed}");
            let swipes = r["swipes"].as_u64().context(unconfirmed)?;
            ensure!(has("swipes") && swipes > 0, "{unconfirmed}");
            Ok(format!(
                "SMA 已完成{}限时浏览，共 {rounds} 轮，向上滑动 {swipes} 次。",
                match job.script {
                    Script::Browse => "小红书",
                    Script::DouyinBrowse => "抖音",
                    Script::KuaishouBrowse => "快手",
                    Script::BilibiliBrowse => "B站",
                    _ => "微博",
                }
            ))
        }
    }
}

fn target_package<'a>(job: &'a Request, _serial: &str) -> &'a str {
    #[cfg(test)]
    if _serial == "emulator-5584" && std::env::var_os("SMA_TEST_ENV").is_some() {
        return "com.android.settings";
    }
    job.app()
}

async fn python(
    rt: &Runtime,
    job: &Request,
    server: &Server,
    dir: &Path,
    serial: &str,
    source: &str,
    cancel: &CancellationToken,
    allow_install: bool,
    gateway: Option<&ModelGateway>,
    progress: &mut impl FnMut(&str),
) -> Result<String> {
    ensure!(safe_serial(serial), "设备地址格式不支持");
    let port = TcpListener::bind(("127.0.0.1", 0))?.local_addr()?.port();
    let packages = timeout(
        Duration::from_secs(10),
        loop_device::adb::run_serial(serial, &["shell", "pm", "list", "packages", "-e"]),
    )
    .await
    .context("读取设备应用超时")?
    .map_err(|_| anyhow::anyhow!("手机离线或未授权"))?;
    let installed = |p: &str| {
        packages
            .lines()
            .any(|l| l.trim().strip_prefix("package:") == Some(p))
    };
    ensure!(
        installed(target_package(job, serial)),
        "目标应用未安装或已停用"
    );
    let reuse = installed("io.appium.uiautomator2.server")
        && installed("io.appium.uiautomator2.server.test");
    ensure!(
        allow_install || reuse,
        "手机缺少 UiAutomator2 辅助组件，当前任务没有获得自动安装权限"
    );
    if !reuse {
        progress("手机缺少辅助操作组件，正在自动安装 UiAutomator2");
    }
    let payload = json!({"id":loop_core::runlog::new_id("sma"),"serial":serial,"url":server.url,"systemPort":port,"reuseServer":reuse,"script":job.script,"source":source,"params":job.params,"account":job.account,"spec":job.script.spec(),"expectedHandle":job.expected_handle});
    let config = dir.join("local.json");
    let gateway_url = gateway.map(|g| g.url.as_str()).unwrap_or("");
    let gateway_token = gateway.map(|g| g.token.as_str()).unwrap_or("");
    fs::write(
        &config,
        serde_json::to_vec(&json!({
            "RUNTIME_MODE":"local", "NOTIFY_ENABLED":false, "LIVE_BOARD_ALL":false, "PROXY_ENABLED":false,
            "LLM_TEXT_MODEL_NAME":if gateway.is_some() { "loop-sma-text" } else { "" },
            "LLM_TEXT_BASE_URL":gateway_url,"LLM_TEXT_API_KEY":gateway_token,
            "LLM_VISION_MODEL_NAME":if gateway.is_some() { "loop-sma-triage" } else { "" },
            "LLM_VISION_BASE_URL":gateway_url, "LLM_VISION_API_KEY":gateway_token,
            "LLM_TYPESAFE_MODEL_NAME":"", "LLM_TYPESAFE_BASE_URL":"", "LLM_TYPESAFE_API_KEY":"",
            "IMAGE_GEN_BASE_URL":"", "IMAGE_GEN_API_KEY":"", "IMAGE_GEN_MODEL":"", "LLM_THINKING":"off"
        }))?,
    )?;
    let mut cmd = Command::new(&rt.python);
    let paths = std::env::var_os("PATH").unwrap_or_default();
    let path = std::env::join_paths(
        rt.adb
            .parent()
            .into_iter()
            .map(Path::to_owned)
            .chain(std::env::split_paths(&paths)),
    )?;
    cmd.args(["-I", "-c", include_str!("bridge.py")])
        .current_dir(dir)
        .env_clear();
    for k in [
        "SYSTEMROOT",
        "WINDIR",
        "COMSPEC",
        "PATHEXT",
        "LANG",
        "LC_ALL",
        "TMPDIR",
        "TEMP",
        "TMP",
    ] {
        if let Some(value) = std::env::var_os(k) {
            cmd.env(k, value);
        }
    }
    cmd.env("HOME", dir)
        .env("USERPROFILE", dir)
        .env("PATH", path)
        .env("ANDROID_SERIAL", serial)
        .env("RUNTIME_MODE", "local")
        .env("SMA_CONFIG_OVERRIDE", config)
        .env("ARTIFACT_DIR", dir.join("reports"))
        .env("NO_PROXY", "localhost,127.0.0.1")
        .env("NOTIFY_ENABLED", "0")
        .env("LIVE_BOARD_ALL", "0")
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    // 仅测试：真机验收需要看到 Python 的真实报错，正式运行永远丢弃。
    #[cfg(test)]
    if let Some(path) = std::env::var_os("SMA_TEST_STDERR")
        && let Ok(f) = fs::File::create(path)
    {
        cmd.stderr(f);
    }
    #[cfg(unix)]
    cmd.process_group(0);
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000);
    ensure!(!cancel.is_cancelled(), "已停止");
    let mut child = cmd.spawn().context("SMA Python 无法启动")?;
    let run = async {
        let mut pipe = child.stdin.take().context("无法发送参数")?;
        pipe.write_all(&serde_json::to_vec(&payload)?).await?;
        drop(pipe);
        let mut connected = false;
        loop {
            tokio::select! {
                status=child.wait()=>{
                    match status?.code(){
                        Some(0)=>return result(job,dir),
                        Some(20)=>bail!("SMA 遇到登录或安全验证，请在手机上处理；本次不会自动重试"),
                        _=>bail!("SMA 执行中断，结果未确认。请检查应用登录、驱动和手机状态，不要重复提交"),
                    }
                }
                _=sleep(Duration::from_millis(300)), if !connected=>{
                    if dir.join("session").exists(){connected=true;progress("SMA 已连接，正在运行脚本");}
                }
            }
        }
    };
    let overhead = if job.script.is_browse() { 240 } else { 900 };
    let duration = job
        .params
        .run_seconds
        .map(u64::from)
        .or_else(|| job.params.business.get("duration").and_then(Value::as_u64))
        .unwrap_or_default();
    let limit = Duration::from_secs(overhead + duration);
    let outcome = tokio::select! {
        biased;
        _=cancel.cancelled()=>Err(anyhow::anyhow!("已停止")),
        r=timeout(limit,run)=>r.unwrap_or_else(|_|Err(anyhow::anyhow!("SMA 执行超时，结果未确认，请先核实"))),
    };
    if child.id().is_some() {
        terminate(&mut child).await;
    }
    outcome
}

pub async fn execute(
    rt: Runtime,
    job: &Request,
    serial: &str,
    source: &str,
    cancel: CancellationToken,
    allow_install: bool,
    progress: impl FnMut(&str),
) -> Result<String> {
    execute_with_agent(
        rt,
        job,
        serial,
        source,
        cancel,
        allow_install,
        None,
        progress,
    )
    .await
    .map(|out| out.summary)
}

pub struct Execution {
    pub summary: String,
    pub snapshot: Option<loop_core::stats::Snapshot>,
}

pub async fn execute_with_agent(
    mut rt: Runtime,
    job: &Request,
    serial: &str,
    source: &str,
    cancel: CancellationToken,
    allow_install: bool,
    agent: Option<Arc<AgentSlot>>,
    mut progress: impl FnMut(&str),
) -> Result<Execution> {
    job.validate()?;
    ensure!(safe_serial(serial), "设备地址格式不支持");
    let work = Work::new()?;
    let lease = tokio::select! {
        _=cancel.cancelled()=>bail!("已停止"),
        guard=timeout(Duration::from_secs(30),loop_device::reader::exclusive(serial))=>guard.context("等待手机释放读屏连接超时")?,
    };
    ensure!(!cancel.is_cancelled(), "已停止");
    progress("已让出读屏连接，正在启动本地 Appium");
    let mut server = Server::start(&mut rt.server, &cancel).await?;
    let gateway = if let Some(agent) = agent {
        Some(ModelGateway::start(agent, job, &cancel).await?)
    } else {
        None
    };
    let outcome = python(
        &rt,
        job,
        &server,
        &work.0,
        serial,
        source,
        &cancel,
        allow_install,
        gateway.as_ref(),
        &mut progress,
    )
    .await;
    if let Some(gateway) = gateway {
        gateway.stop().await;
    }
    progress("正在回收 SMA 会话");
    let cleaned = server.cleanup(&work.0, serial).await;
    terminate(&mut server.child).await;
    if cleaned.is_err() {
        // 不能让 reader 在 UIA2 仍占用连接时误读。仅观察该 serial，不杀用户的服务。
        let serial = serial.to_owned();
        tokio::spawn(async move {
            loop {
                let stopped = timeout(
                    Duration::from_secs(6),
                    loop_device::adb::run_serial(&serial, &["shell", "ps", "-A", "-o", "NAME"]),
                )
                .await;
                if let Ok(Ok(names)) = stopped
                    && names.lines().any(|s| s.trim() == "init")
                    && !names.contains("io.appium.uiautomator2.server")
                {
                    break;
                }
                sleep(Duration::from_secs(5)).await;
            }
            drop(lease);
        });
        return Err(CleanupFailed.into());
    }
    let summary = outcome?;
    let snapshot = if job.script == Script::Metrics {
        let data: Value = serde_json::from_slice(&fs::read(work.0.join("result.json"))?)?;
        Some(super::business::snapshot(job, &data)?)
    } else {
        None
    };
    Ok(Execution { summary, snapshot })
}

#[cfg(test)]
mod tests {
    use super::*;
    fn sample() -> Request {
        serde_json::from_value(json!({"script":"xhs/base/xhs_ces_nurturing","params":{"run_seconds":10},"account":"sample","_thread":"test"})).unwrap()
    }
    #[test]
    fn all_browse_scripts_have_a_script_spec() {
        let scripts = [
            Script::Browse,
            Script::DouyinBrowse,
            Script::KuaishouBrowse,
            Script::BilibiliBrowse,
            Script::WeiboBrowse,
        ];
        assert!(scripts.iter().all(|script| script.is_browse()
            && !script.app().is_empty()
            && !script.platform().is_empty()));
    }

    #[test]
    fn publish_requires_exact_receipt_and_permission() {
        let work = Work::new().unwrap();
        for script in loop_core::sma::scripts().filter(|s| s.is_publish()) {
            let spec = script.spec();
            let params = loop_core::sma::publication(script, "标题", "正文", 1, "LoopPost-err_1");
            let mut job: Request = serde_json::from_value(json!({
                "script":script,"account":"a","_thread":"t","params":params,"allow":["发布"]
            }))
            .unwrap();
            job.validate().unwrap();
            let kind = match spec.media.as_str() {
                "video" => "视频",
                "image" => "图文",
                "text" if spec.platform == "xhs" => "文字",
                _ => "文章",
            };
            let mut row = json!({"action":"publish","result":"发布成功","content_type":kind});
            match spec.platform.as_str() {
                "xhs" | "douyin" | "tiktok" => {
                    row["title"] = json!("标题");
                    row["content"] = json!("正文");
                }
                "app:com.kuaishou.nebula" if spec.media == "image" => {
                    row["title"] = json!("标题");
                    row["content"] = json!("正文");
                }
                "bilibili" => {
                    row["title"] = json!("标题");
                    row["description"] = json!("正文");
                }
                "threads" => row = json!({"published":true,"content":"标题\n正文"}),
                _ => row["content"] = json!("标题\n正文"),
            }
            let write = |rows: Value| {
                fs::write(
                    work.0.join("result.json"),
                    json!({"records":rows}).to_string(),
                )
                .unwrap()
            };
            write(json!([row]));
            assert!(result(&job, &work.0).is_ok(), "{}", script.id());
            job.params.business.insert("body".into(), json!("被改写"));
            assert!(result(&job, &work.0).is_err());
            job.params.business.insert("body".into(), json!("正文"));
            write(json!([row, row]));
            assert!(result(&job, &work.0).is_err());
            job.allow.clear();
            assert!(job.validate().is_err());
        }
    }

    #[test]
    fn session_must_belong_to_this_run() {
        let session = json!({"id":"sid-1","capabilities":{"udid":"phone-a"}});
        assert!(owns(&session, Some("sid-1"), "phone-a"));
        assert!(!owns(&session, Some("sid-2"), "phone-a"));
        assert!(!owns(&session, Some("sid-1"), "phone-b"));
        assert!(!owns(
            &json!({"id":"../sessions"}),
            Some("../sessions"),
            "phone-a"
        ));
        assert!(!owns(&json!({"id":"id"}), None, "phone-a"));
    }
    #[test]
    fn exit_code_cannot_replace_records() {
        let dir = Work::new().unwrap();
        let req = sample();
        assert!(result(&req, &dir.0).is_err());
        let write = |v: Value| fs::write(dir.0.join("result.json"), v.to_string()).unwrap();
        for records in [
            json!([]),
            json!([{"rounds":0}]),
            json!([{"rounds":1},{"rounds":2}]),
        ] {
            write(json!({"fields":[{"key":"rounds"}],"records":records}));
            assert!(result(&req, &dir.0).is_err());
        }
        write(json!({"fields":[{"key":"rounds"}],"records":[{"rounds":3}]}));
        assert!(result(&req, &dir.0).is_err());
        write(
            json!({"fields":[{"key":"rounds"},{"key":"swipes"}],"records":[{"rounds":3,"swipes":0}]}),
        );
        assert!(result(&req, &dir.0).is_err());
        write(
            json!({"fields":[{"key":"rounds"},{"key":"swipes"}],"records":[{"rounds":3,"swipes":4}]}),
        );
        assert!(result(&req, &dir.0).unwrap().contains('3'));
        let req:Request=serde_json::from_value(json!({"script":"douyin/douyin_comment","params":{"target_url_list":"https://v.douyin.com/abcde/","comment_list":"好看"},"account":"a","_thread":"t","allow":["点赞","评论"]})).unwrap();
        for text in ["好看", "错了"] {
            write(
                json!({"fields":[{"key":"source_url"},{"key":"comment_text"}],"records":[{"source_url":"https://v.douyin.com/abcde/","comment_text":text}]}),
            );
            assert_eq!(result(&req, &dir.0).is_ok(), text == "好看");
        }
    }

    /// 只在名为 LoopP1b 的一次性 AVD 运行。复用真实 wheel、脚本类、桥和会话；以系统设置页代替社媒应用。
    #[tokio::test]
    #[ignore = "需要隔离 AVD、Appium、SMA_TEST_ENV 和 SMA_TEST_SCRIPT"]
    async fn sma_avd_handoff() {
        let serial = "emulator-5584";
        assert_eq!(
            loop_device::adb::run_serial(serial, &["emu", "avd", "name"])
                .await
                .unwrap()
                .lines()
                .next(),
            Some("LoopP1b")
        );
        let python = PathBuf::from(std::env::var_os("SMA_TEST_ENV").unwrap());
        let scripts = PathBuf::from(std::env::var_os("SMA_TEST_SCRIPT").unwrap());
        // 刚冷启动的 AVD 可能已经显示窗口焦点，但无障碍树还没有 active window。
        // 只等待首次可读，不给归还后的立即读屏加重试。
        timeout(Duration::from_secs(45), async {
            loop {
                match loop_device::reader::dump(serial).await {
                    Ok(xml) if xml.contains("<node") => break,
                    Err(e) if !e.to_string().contains("no active window") => panic!("{e}"),
                    _ => sleep(Duration::from_millis(500)).await,
                }
            }
        })
        .await
        .expect("AVD 界面树没有就绪");
        for cancel in [false, true, false] {
            let mut source = Script::Browse.source(&scripts).unwrap();
            source.push_str(r#"
from sma_autoui.platform.platforms import _PLATFORM_SPECS
from dataclasses import replace
_PLATFORM_SPECS[Platform.XHS] = replace(_PLATFORM_SPECS[Platform.XHS],package='com.android.settings',activity='.Settings')
def read_fixture(self):
    assert self.only_follow_page is False and not self.search_keywords_list
    assert not self.like_action_prob and not self.collect_action_prob and not self.follow_action_prob
    assert '<hierarchy' in self.driver.driver.page_source
    self.driver.smart_swipe(direction="UP", degree="MIDDLE", duration=200)
    self.view_count = 1
    time.sleep(1)
XHSNurturing.run_flow=read_fixture
"#);
            assert!(
                loop_device::reader::dump(serial)
                    .await
                    .unwrap()
                    .contains("<node")
            );
            let token = CancellationToken::new();
            let mut connected = false;
            let outcome = execute(
                crate::sma_setup::test_runtime(python.clone()),
                &sample(),
                serial,
                &source,
                token.clone(),
                true,
                |label| {
                    eprintln!("{label}");
                    assert!(loop_device::reader::read_permit(serial).is_err());
                    if label.contains("已连接") {
                        connected = true;
                        if cancel {
                            token.cancel();
                        }
                    }
                },
            )
            .await;
            eprintln!("{outcome:?}");
            assert!(connected);
            if cancel {
                assert_eq!(outcome.unwrap_err().to_string(), "已停止");
            } else {
                assert!(outcome.unwrap().contains("向上滑动 1 次"));
            }
            assert!(
                loop_device::reader::dump(serial)
                    .await
                    .unwrap()
                    .contains("<node")
            );
        }
        loop_device::reader::stop(serial).await;
    }
}

/// 仅显式指定测试机并授权后运行：只用已安装的 Appium 服务，原始小红书脚本，不改业务函数。
#[cfg(test)]
#[tokio::test]
#[ignore = "真实手机：需指定 SMA_BROWSE_SERIAL、SMA_BROWSE_ACCOUNT、SMA_TEST_ENV、SMA_TEST_SCRIPT 和明确授权"]
async fn sma_real_browse_once() -> Result<()> {
    use loop_device::{adb, reader, uitree::UiTree};
    let serial = std::env::var("SMA_BROWSE_SERIAL")?;
    ensure!(safe_serial(&serial) && serial != "emulator-5584");
    let account = std::env::var("SMA_BROWSE_ACCOUNT")?;
    let job: Request = serde_json::from_value(
        json!({"script":"xhs/base/xhs_ces_nurturing","account":account,"_thread":"acceptance","params":{"run_seconds":60}}),
    )?;
    let source = job.script.source(Path::new(
        &std::env::var_os("SMA_TEST_SCRIPT").context("script")?,
    ))?;
    let python = PathBuf::from(std::env::var_os("SMA_TEST_ENV").context("python")?);
    let pkgs = adb::run_serial(&serial, &["shell", "pm", "list", "packages", "-e"]).await?;
    for pkg in [
        "com.xingin.xhs",
        "io.appium.uiautomator2.server",
        "io.appium.uiautomator2.server.test",
    ] {
        ensure!(
            pkgs.lines().any(|l| l.trim() == format!("package:{pkg}")),
            "缺少 {pkg}"
        );
    }
    let inspect = |xml: &str| -> Result<_> {
        let tree = UiTree::parse(xml)?;
        let app = tree.nodes.iter().any(|n| n.package == "com.xingin.xhs");
        let profile = tree
            .nodes
            .iter()
            .any(|n| n.package == "com.xingin.xhs" && (n.desc == "我" || n.text == "我"));
        let blocked = loop_core::policy::detect_human_only(&tree, &[]).is_some();
        eprintln!("小红书={app} 我标签={profile} 需人工处理={blocked}");
        ensure!(app && profile && !blocked, "未确认小红书主界面，不执行滑动");
        Ok(())
    };
    let before = reader::dump(&serial).await?;
    let precheck = inspect(&before);
    if precheck.is_err() || std::env::var("SMA_BROWSE_CONFIRM").as_deref() != Ok("browse-once-60s")
    {
        reader::stop(&serial).await;
        precheck?;
        eprintln!("仅检查，不执行");
        return Ok(());
    }
    let t = std::time::Instant::now();
    let run = execute(
        crate::sma_setup::test_runtime(python),
        &job,
        &serial,
        &source,
        CancellationToken::new(),
        false,
        |label| {
            eprintln!(
                "{:.2}s {label}；读屏互斥={}",
                t.elapsed().as_secs_f64(),
                reader::read_permit(&serial).is_err()
            );
        },
    )
    .await;
    eprintln!("{:.2}s 结果：{run:?}", t.elapsed().as_secs_f64());
    if run.as_ref().is_err_and(|e| e.is::<CleanupFailed>()) {
        return run.map(|_| ());
    }
    let returned = std::time::Instant::now();
    let after = reader::dump(&serial).await;
    eprintln!(
        "归还后读屏 {}ms，界面树变化={}",
        returned.elapsed().as_millis(),
        after.as_ref().is_ok_and(|xml| *xml != before)
    );
    reader::stop(&serial).await;
    run?;
    inspect(&after?)?;
    ensure!(t.elapsed() >= Duration::from_secs(60), "未达到预期时长");
    Ok(())
}

/// 抖音推荐流判断函数：用真机采集的节点写法，覆盖选中、未选中和别的应用。
#[cfg(test)]
#[test]
fn douyin_feed_check_accepts_only_selected_feed_tab() {
    let Some(python) = std::env::var_os("SMA_TEST_ENV") else {
        return;
    };
    let script = r#"
import sys, types
src = open(sys.argv[1], encoding='utf-8').read().replace("if __name__ == '__main__':", "if False:")
g = {'__name__': 'b'}
exec(compile(src, 'b', 'exec'), g)
def drv(desc, pkg='com.ss.android.ugc.aweme'):
    xml = f'<hierarchy><node package="{pkg}" content-desc="{desc}"/></hierarchy>'
    return types.SimpleNamespace(driver=types.SimpleNamespace(page_source=xml))
f = g['douyin_feed_selected']
assert f(drv('已选中，推荐，按钮'))
assert not f(drv('推荐，按钮'))
assert not f(drv('已选中，关注，按钮'))
assert not f(drv('已选中，推荐，按钮', 'com.other'))
try:
    g['ensure_douyin_feed'](drv('已选中，关注，按钮'))
    raise SystemExit(1)
except RuntimeError as e:
    assert 'not on douyin feed' in str(e)
"#;
    let bridge = concat!(env!("CARGO_MANIFEST_DIR"), "/src/sma/bridge.py");
    let out = std::process::Command::new(python)
        .args(["-I", "-c", script, bridge])
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
}

/// B 站首页检查函数的结构化单元覆盖。
#[cfg(test)]
#[test]
fn bilibili_feed_check_accepts_only_selected_home_tab() {
    let Some(python) = std::env::var_os("SMA_TEST_ENV") else {
        return;
    };
    let script = r#"
import sys, types
src = open(sys.argv[1], encoding='utf-8').read().replace("if __name__ == '__main__':", "if False:")
g = {'__name__': 'b'}
exec(compile(src, 'b', 'exec'), g)
def drv(selected):
    xml = f'<hierarchy><node package="tv.danmaku.bili" text="首页" selected="{str(selected).lower()}"/></hierarchy>'
    return types.SimpleNamespace(driver=types.SimpleNamespace(page_source=xml))
assert g['bilibili_feed_selected'](drv(True))
assert not g['bilibili_feed_selected'](drv(False))
try:
    g['ensure_bilibili_feed'](drv(False))
    raise SystemExit(1)
except RuntimeError as e:
    assert 'not on bilibili feed' in str(e)
"#;
    let bridge = concat!(env!("CARGO_MANIFEST_DIR"), "/src/sma/bridge.py");
    let out = std::process::Command::new(python)
        .args(["-I", "-c", script, bridge])
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
}

/// 快手起始页检查函数的结构化单元覆盖。
#[cfg(test)]
#[test]
fn kuaishou_feed_check_accepts_only_selected_home_tab() {
    let Some(python) = std::env::var_os("SMA_TEST_ENV") else {
        return;
    };
    let script = r#"
import sys, types
src = open(sys.argv[1], encoding='utf-8').read().replace("if __name__ == '__main__':", "if False:")
g = {'__name__': 'b'}
exec(compile(src, 'b', 'exec'), g)
def drv(selected):
    xml = f'<hierarchy><node package="com.kuaishou.nebula" text="首页" selected="{str(selected).lower()}"/></hierarchy>'
    return types.SimpleNamespace(driver=types.SimpleNamespace(page_source=xml))
assert g['kuaishou_feed_selected'](drv(True))
assert not g['kuaishou_feed_selected'](drv(False))
try:
    g['ensure_kuaishou_feed'](drv(False))
    raise SystemExit(1)
except RuntimeError as e:
    assert 'not on kuaishou feed' in str(e)
"#;
    let bridge = concat!(env!("CARGO_MANIFEST_DIR"), "/src/sma/bridge.py");
    let out = std::process::Command::new(python)
        .args(["-I", "-c", script, bridge])
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
}

/// 快手极速版限时纯浏览真机验收：同样只在显式指定测试机并授权后执行。
#[cfg(test)]
#[tokio::test]
#[ignore = "真实手机：需指定 SMA_BROWSE_SERIAL、SMA_BROWSE_ACCOUNT、SMA_TEST_ENV、SMA_TEST_SCRIPT 和明确授权"]
async fn sma_real_kuaishou_browse_once() -> Result<()> {
    use loop_device::{adb, reader, uitree::UiTree};
    let serial = std::env::var("SMA_BROWSE_SERIAL")?;
    ensure!(safe_serial(&serial) && serial != "emulator-5584");
    let account = std::env::var("SMA_BROWSE_ACCOUNT")?;
    let job: Request = serde_json::from_value(
        json!({"script":"ks/ks_nurturing","account":account,"_thread":"acceptance","params":{"run_seconds":60}}),
    )?;
    let source = job.script.source(Path::new(
        &std::env::var_os("SMA_TEST_SCRIPT").context("script")?,
    ))?;
    let python = PathBuf::from(std::env::var_os("SMA_TEST_ENV").context("python")?);
    let pkgs = adb::run_serial(&serial, &["shell", "pm", "list", "packages", "-e"]).await?;
    for pkg in [
        "com.kuaishou.nebula",
        "io.appium.uiautomator2.server",
        "io.appium.uiautomator2.server.test",
    ] {
        ensure!(
            pkgs.lines().any(|l| l.trim() == format!("package:{pkg}")),
            "缺少 {pkg}"
        );
    }
    let confirmed = std::env::var("SMA_BROWSE_CONFIRM").as_deref() == Ok("browse-once-60s");
    let inspect = |xml: &str| -> Result<()> {
        let tree = UiTree::parse(xml)?;
        let app = tree
            .nodes
            .iter()
            .any(|n| n.package == "com.kuaishou.nebula");
        let profile = tree.nodes.iter().any(|n| {
            n.package == "com.kuaishou.nebula" && (n.desc.contains('我') || n.text == "我")
        });
        let home = tree.nodes.iter().any(|n| {
            n.package == "com.kuaishou.nebula"
                && (n.text == "首页" || n.desc.starts_with("首页"))
                && n.selected
        });
        let blocked = loop_core::policy::detect_human_only(&tree, &[]).is_some();
        eprintln!("快手={app} 我标签={profile} 首页选中={home} 需人工处理={blocked}");
        ensure!(
            app && profile && home && !blocked,
            "未确认快手首页，不执行滑动"
        );
        Ok(())
    };
    let before = reader::dump(&serial).await?;
    let precheck = inspect(&before);
    if precheck.is_err() || !confirmed {
        reader::stop(&serial).await;
        precheck?;
        eprintln!("仅检查，不执行");
        return Ok(());
    }
    let t = std::time::Instant::now();
    let run = execute(
        crate::sma_setup::test_runtime(python),
        &job,
        &serial,
        &source,
        CancellationToken::new(),
        false,
        |label| eprintln!("{:.2}s {label}", t.elapsed().as_secs_f64()),
    )
    .await;
    eprintln!("{:.2}s 结果：{run:?}", t.elapsed().as_secs_f64());
    if run.as_ref().is_err_and(|e| e.is::<CleanupFailed>()) {
        return run.map(|_| ());
    }
    let returned = std::time::Instant::now();
    let after = reader::dump(&serial).await;
    eprintln!(
        "归还后读屏 {}ms，界面树变化={}",
        returned.elapsed().as_millis(),
        after.as_ref().is_ok_and(|xml| *xml != before)
    );
    reader::stop(&serial).await;
    run?;
    let after = UiTree::parse(&after?)?;
    ensure!(
        after
            .nodes
            .iter()
            .any(|n| n.package == "com.kuaishou.nebula"),
        "归还后前台不是快手"
    );
    ensure!(
        loop_core::policy::detect_human_only(&after, &[]).is_none(),
        "归还后出现需人工处理页面"
    );
    Ok(())
}

/// 抖音限时纯浏览真机验收：同样只在显式指定测试机并授权后执行。
#[cfg(test)]
#[tokio::test]
#[ignore = "真实手机：需指定 SMA_BROWSE_SERIAL、SMA_BROWSE_ACCOUNT、SMA_TEST_ENV、SMA_TEST_SCRIPT 和明确授权"]
async fn sma_real_douyin_browse_once() -> Result<()> {
    use loop_device::{adb, reader, uitree::UiTree};
    let serial = std::env::var("SMA_BROWSE_SERIAL")?;
    ensure!(safe_serial(&serial) && serial != "emulator-5584");
    let account = std::env::var("SMA_BROWSE_ACCOUNT")?;
    let job: Request = serde_json::from_value(
        json!({"script":"douyin/douyin_nurturing","account":account,"_thread":"acceptance","params":{"run_seconds":60}}),
    )?;
    let source = job.script.source(Path::new(
        &std::env::var_os("SMA_TEST_SCRIPT").context("script")?,
    ))?;
    let python = PathBuf::from(std::env::var_os("SMA_TEST_ENV").context("python")?);
    let pkgs = adb::run_serial(&serial, &["shell", "pm", "list", "packages", "-e"]).await?;
    for pkg in [
        "com.ss.android.ugc.aweme",
        "io.appium.uiautomator2.server",
        "io.appium.uiautomator2.server.test",
    ] {
        ensure!(
            pkgs.lines().any(|l| l.trim() == format!("package:{pkg}")),
            "缺少 {pkg}"
        );
    }
    let confirmed = std::env::var("SMA_BROWSE_CONFIRM").as_deref() == Ok("browse-once-60s");
    let inspect = |xml: &str| -> Result<()> {
        let tree = UiTree::parse(xml)?;
        let app = tree
            .nodes
            .iter()
            .any(|n| n.package == "com.ss.android.ugc.aweme");
        let profile = tree.nodes.iter().any(|n| {
            n.package == "com.ss.android.ugc.aweme" && (n.desc.contains('我') || n.text == "我")
        });
        let blocked = loop_core::policy::detect_human_only(&tree, &[]).is_some();
        eprintln!("抖音={app} 我标签={profile} 需人工处理={blocked}");
        ensure!(app && profile && !blocked, "未确认抖音主界面，不执行滑动");
        Ok(())
    };
    let before = reader::dump(&serial).await?;
    let precheck = inspect(&before);
    if precheck.is_err() || !confirmed {
        reader::stop(&serial).await;
        precheck?;
        eprintln!("仅检查，不执行");
        return Ok(());
    }
    let t = std::time::Instant::now();
    let run = execute(
        crate::sma_setup::test_runtime(python),
        &job,
        &serial,
        &source,
        CancellationToken::new(),
        false,
        |label| eprintln!("{:.2}s {label}", t.elapsed().as_secs_f64()),
    )
    .await;
    eprintln!("{:.2}s 结果：{run:?}", t.elapsed().as_secs_f64());
    if run.as_ref().is_err_and(|e| e.is::<CleanupFailed>()) {
        return run.map(|_| ());
    }
    let returned = std::time::Instant::now();
    let after = reader::dump(&serial).await;
    eprintln!(
        "归还后读屏 {}ms，界面树变化={}",
        returned.elapsed().as_millis(),
        after.as_ref().is_ok_and(|xml| *xml != before)
    );
    reader::stop(&serial).await;
    run?;
    inspect(&after?)?;
    Ok(())
}

#[cfg(test)]
#[tokio::test]
#[ignore = "真实手机：需指定 SMA_BROWSE_SERIAL、SMA_BROWSE_ACCOUNT、SMA_TEST_ENV、SMA_TEST_SCRIPT 和明确授权"]
async fn sma_real_bilibili_browse_once() -> Result<()> {
    use loop_device::{adb, reader, uitree::UiTree};
    let serial = std::env::var("SMA_BROWSE_SERIAL")?;
    ensure!(safe_serial(&serial) && serial != "emulator-5584");
    let account = std::env::var("SMA_BROWSE_ACCOUNT")?;
    let job: Request = serde_json::from_value(
        json!({"script":"bilibili/bili_nurturing","account":account,"_thread":"acceptance","params":{"run_seconds":60}}),
    )?;
    let source = job.script.source(Path::new(
        &std::env::var_os("SMA_TEST_SCRIPT").context("script")?,
    ))?;
    let python = PathBuf::from(std::env::var_os("SMA_TEST_ENV").context("python")?);
    let pkgs = adb::run_serial(&serial, &["shell", "pm", "list", "packages", "-e"]).await?;
    for pkg in [
        "tv.danmaku.bili",
        "io.appium.uiautomator2.server",
        "io.appium.uiautomator2.server.test",
    ] {
        ensure!(
            pkgs.lines().any(|l| l.trim() == format!("package:{pkg}")),
            "缺少 {pkg}"
        );
    }
    let confirmed = std::env::var("SMA_BROWSE_CONFIRM").as_deref() == Ok("browse-once-60s");
    let inspect = |xml: &str| -> Result<()> {
        let tree = UiTree::parse(xml)?;
        let app = tree.nodes.iter().any(|n| n.package == "tv.danmaku.bili");
        let login_hint = tree.nodes.iter().any(|n| {
            n.package == "tv.danmaku.bili" && (n.text.contains("登录") || n.desc.contains("登录"))
        });
        let profile = tree
            .nodes
            .iter()
            .any(|n| n.package == "tv.danmaku.bili" && (n.desc.contains('我') || n.text == "我的"));
        let home = tree.nodes.iter().any(|n| {
            n.package == "tv.danmaku.bili"
                && (n.text == "首页" || n.desc.starts_with("首页") || n.text == "主页")
                && n.selected
        });
        let blocked = loop_core::policy::detect_human_only(&tree, &[]).is_some();
        eprintln!(
            "B站={app} 我的标签={profile} 首页选中={home} 登录引导={login_hint} 需人工处理={blocked}"
        );
        ensure!(
            app && profile && home && !login_hint && !blocked,
            "未确认 B 站已登录首页，不执行滑动"
        );
        Ok(())
    };
    let before = reader::dump(&serial).await?;
    let precheck = inspect(&before);
    if precheck.is_err() || !confirmed {
        reader::stop(&serial).await;
        precheck?;
        eprintln!("仅检查，不执行");
        return Ok(());
    }
    let t = std::time::Instant::now();
    let run = execute(
        crate::sma_setup::test_runtime(python),
        &job,
        &serial,
        &source,
        CancellationToken::new(),
        false,
        |label| eprintln!("{:.2}s {label}", t.elapsed().as_secs_f64()),
    )
    .await;
    eprintln!("{:.2}s 结果：{run:?}", t.elapsed().as_secs_f64());
    if run.as_ref().is_err_and(|e| e.is::<CleanupFailed>()) {
        return run.map(|_| ());
    }
    let returned = std::time::Instant::now();
    let after = reader::dump(&serial).await;
    eprintln!(
        "归还后读屏 {}ms，界面树变化={}",
        returned.elapsed().as_millis(),
        after.as_ref().is_ok_and(|xml| *xml != before)
    );
    reader::stop(&serial).await;
    run?;
    let after = UiTree::parse(&after?)?;
    ensure!(
        after.nodes.iter().any(|n| n.package == "tv.danmaku.bili"),
        "归还后前台不是 B 站"
    );
    ensure!(
        loop_core::policy::detect_human_only(&after, &[]).is_none(),
        "归还后出现需人工处理页面"
    );
    Ok(())
}

/// 微博限时纯浏览真机验收：只在显式指定测试机并授权后执行。
#[cfg(test)]
#[tokio::test]
#[ignore = "真实手机：需指定 SMA_BROWSE_SERIAL、SMA_BROWSE_ACCOUNT、SMA_TEST_ENV、SMA_TEST_SCRIPT 和明确授权"]
async fn sma_real_weibo_browse_once() -> Result<()> {
    use loop_device::{adb, reader, uitree::UiTree};
    let serial = std::env::var("SMA_BROWSE_SERIAL")?;
    ensure!(safe_serial(&serial) && serial != "emulator-5584");
    let account = std::env::var("SMA_BROWSE_ACCOUNT")?;
    let job: Request = serde_json::from_value(
        json!({"script":"weibo/weibo_nurturing","account":account,"_thread":"acceptance","params":{"run_seconds":60}}),
    )?;
    let source = job.script.source(Path::new(
        &std::env::var_os("SMA_TEST_SCRIPT").context("script")?,
    ))?;
    let python = PathBuf::from(std::env::var_os("SMA_TEST_ENV").context("python")?);
    let pkgs = adb::run_serial(&serial, &["shell", "pm", "list", "packages", "-e"]).await?;
    for pkg in [
        "com.sina.weibo",
        "io.appium.uiautomator2.server",
        "io.appium.uiautomator2.server.test",
    ] {
        ensure!(
            pkgs.lines().any(|l| l.trim() == format!("package:{pkg}")),
            "缺少 {pkg}"
        );
    }
    let confirmed = std::env::var("SMA_BROWSE_CONFIRM").as_deref() == Ok("browse-once-60s");
    let inspect = |xml: &str| -> Result<()> {
        let tree = UiTree::parse(xml)?;
        let app = tree.nodes.iter().any(|n| n.package == "com.sina.weibo");
        let profile = tree
            .nodes
            .iter()
            .any(|n| n.package == "com.sina.weibo" && (n.desc.contains('我') || n.text == "我"));
        let home = tree.nodes.iter().any(|n| {
            n.package == "com.sina.weibo"
                && (n.text == "首页" || n.desc.starts_with("首页"))
                && (n.selected || n.clickable)
        });
        let blocked = loop_core::policy::detect_human_only(&tree, &[]).is_some();
        eprintln!("微博={app} 我标签={profile} 首页选中={home} 需人工处理={blocked}");
        ensure!(
            app && profile && home && !blocked,
            "未确认微博首页，不执行滑动"
        );
        Ok(())
    };
    let before = reader::dump(&serial).await?;
    let precheck = inspect(&before);
    if precheck.is_err() || !confirmed {
        reader::stop(&serial).await;
        precheck?;
        eprintln!("仅检查，不执行");
        return Ok(());
    }
    let t = std::time::Instant::now();
    let run = execute(
        crate::sma_setup::test_runtime(python),
        &job,
        &serial,
        &source,
        CancellationToken::new(),
        false,
        |label| eprintln!("{:.2}s {label}", t.elapsed().as_secs_f64()),
    )
    .await;
    eprintln!("{:.2}s 结果：{run:?}", t.elapsed().as_secs_f64());
    if run.as_ref().is_err_and(|e| e.is::<CleanupFailed>()) {
        return run.map(|_| ());
    }
    let returned = std::time::Instant::now();
    let after = reader::dump(&serial).await;
    eprintln!(
        "归还后读屏 {}ms，界面树变化={}",
        returned.elapsed().as_millis(),
        after.as_ref().is_ok_and(|xml| *xml != before)
    );
    reader::stop(&serial).await;
    run?;
    let after = UiTree::parse(&after?)?;
    ensure!(
        after.nodes.iter().any(|n| n.package == "com.sina.weibo"),
        "归还后前台不是微博"
    );
    ensure!(
        loop_core::policy::detect_human_only(&after, &[]).is_none(),
        "归还后出现需人工处理页面"
    );
    Ok(())
}
