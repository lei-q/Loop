//! Small headless bridge from loopd to the installed SMA MCP process.
//!
//! The desktop and loopd both use the same stdio SMA contract. This module
//! keeps the phone model behind a loopback gateway so SMA uses the model that
//! Loop already selected, without copying provider credentials into Python.

use anyhow::{Context, Result, bail, ensure};
use loop_core::{ext_plugin, settings};
use serde_json::{Value, json};
use std::{
    path::{Path, PathBuf},
    process::Stdio,
    sync::Arc,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
    process::{Child, ChildStdin, ChildStdout, Command},
    sync::Notify,
    time::Duration,
};

fn sma_binary() -> Result<PathBuf> {
    let name = if cfg!(windows) {
        "sma-mcp.exe"
    } else {
        "sma-mcp"
    };
    let workspace_binary = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../target/debug")
        .join(name);
    if cfg!(debug_assertions) && workspace_binary.is_file() {
        return Ok(workspace_binary);
    }
    let root = ext_plugin::plugins_dir(&settings::path())?.join("sma");
    let path = root.join(name);
    ensure!(path.is_file(), "找不到已安装的 SMA：{}", path.display());
    Ok(path)
}

struct SmaClient {
    _child: Child,
    input: ChildStdin,
    output: BufReader<ChildStdout>,
    next: u64,
}

impl SmaClient {
    async fn open() -> Result<Self> {
        let mut command = Command::new(sma_binary()?);
        command
            .env_clear()
            .env("LOOP_SETTINGS", settings::path())
            .env("ECHO_HAND_ADB", loop_device::adb::adb_path())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        for key in [
            "PATH",
            "HOME",
            "USER",
            "LANG",
            "LC_ALL",
            "TMPDIR",
            "TEMP",
            "TMP",
            "SYSTEMROOT",
            "WINDIR",
            "USERPROFILE",
            "APPDATA",
            "LOCALAPPDATA",
            "COMSPEC",
            "PATHEXT",
            "PROGRAMFILES",
            "JAVA_HOME",
            "ANDROID_HOME",
            "ANDROID_SDK_ROOT",
        ] {
            if let Some(value) = std::env::var_os(key) {
                command.env(key, value);
            }
        }
        #[cfg(windows)]
        command.creation_flags(0x08000000);
        let mut child = command.spawn().context("无法启动已安装的 SMA")?;
        let mut client = Self {
            input: child.stdin.take().context("SMA 没有 stdin")?,
            output: BufReader::new(child.stdout.take().context("SMA 没有 stdout")?),
            _child: child,
            next: 0,
        };
        client
            .request(
                "initialize",
                json!({"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"Loop loopd","version":env!("CARGO_PKG_VERSION")}}),
            )
            .await?;
        client
            .send(json!({"jsonrpc":"2.0","method":"notifications/initialized"}))
            .await?;
        Ok(client)
    }

    async fn send(&mut self, value: Value) -> Result<()> {
        let mut line = serde_json::to_vec(&value)?;
        line.push(b'\n');
        self.input.write_all(&line).await?;
        self.input.flush().await?;
        Ok(())
    }

    async fn request(&mut self, method: &str, params: Value) -> Result<Value> {
        self.next += 1;
        let id = self.next;
        self.send(json!({"jsonrpc":"2.0","id":id,"method":method,"params":params}))
            .await?;
        loop {
            let mut line = String::new();
            ensure!(
                self.output.read_line(&mut line).await? > 0,
                "SMA 进程已退出"
            );
            let response: Value =
                serde_json::from_str(line.trim()).context("SMA 返回了无效 JSON")?;
            if response["id"] != id {
                continue;
            }
            if let Some(error) = response.get("error") {
                bail!("SMA MCP：{error}");
            }
            return response["result"]
                .clone()
                .into_result("SMA 缺少 MCP 返回值");
        }
    }

    async fn tool(&mut self, name: &str, arguments: Value) -> Result<Value> {
        let result = self
            .request("tools/call", json!({"name":name,"arguments":arguments}))
            .await?;
        let text = result["content"][0]["text"].as_str().unwrap_or_default();
        ensure!(result["isError"] != true, "{text}");
        Ok(result
            .get("structuredContent")
            .cloned()
            .unwrap_or_else(|| serde_json::from_str(text).unwrap_or_else(|_| json!({"text":text}))))
    }

    async fn ensure_ready(&mut self) -> Result<()> {
        self.sync_dev_script()?;
        let mut status = self.tool("sma_setup", json!({})).await?;
        for _ in 0..240 {
            if status["phase"] == "error" {
                bail!(
                    "SMA 环境检查失败：{}",
                    status["error"].as_str().unwrap_or("未知错误")
                );
            }
            if status["ready"] == true {
                return Ok(());
            }
            tokio::time::sleep(Duration::from_millis(500)).await;
            status = self.tool("sma_status", json!({})).await?;
        }
        bail!("SMA 环境检查超时")
    }

    fn sync_dev_script(&self) -> Result<()> {
        if !cfg!(debug_assertions) {
            return Ok(());
        }
        let source = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../sma-mcp/plugin/script/xhs/base/xhs_public_opinion.py");
        let target = settings::path()
            .with_file_name("sma")
            .join("script/xhs/base/xhs_public_opinion.py");
        if std::fs::read(&source).ok() != std::fs::read(&target).ok() {
            if let Some(parent) = target.parent() {
                std::fs::create_dir_all(parent)?;
            }
            std::fs::copy(source, target)?;
        }
        Ok(())
    }
}

trait ValueResultExt {
    fn into_result(self, message: &str) -> Result<Value>;
}
impl ValueResultExt for Value {
    fn into_result(self, message: &str) -> Result<Value> {
        if self.is_null() {
            bail!("{message}")
        } else {
            Ok(self)
        }
    }
}

struct ModelGateway {
    url: String,
    token: String,
    stop: Arc<Notify>,
    task: Option<tokio::task::JoinHandle<()>>,
}

#[derive(Clone)]
struct AiTarget {
    url: String,
    model: String,
    api_key: String,
    auth: String,
}

impl Drop for ModelGateway {
    fn drop(&mut self) {
        self.stop.notify_waiters();
        if let Some(task) = &self.task {
            task.abort();
        }
    }
}

impl ModelGateway {
    async fn start(routes: &Value) -> Result<Self> {
        let _ = rustls::crypto::ring::default_provider().install_default();
        let execution =
            ai_target(routes, "execution_decision", false)?.context("手机模型缺少可用接口")?;
        let text = ai_target(routes, "sma_text", false)?.unwrap_or_else(|| execution.clone());
        let vision = ai_target(routes, "sma_vision", false)?.or_else(|| {
            routes["roles"]["execution_decision"]["vision"]
                .as_bool()
                .unwrap_or(false)
                .then_some(execution.clone())
        });
        let image = ai_target(routes, "sma_image", true)?;
        let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
        let port = listener.local_addr()?.port();
        let url = format!("http://127.0.0.1:{port}");
        let stop = Arc::new(Notify::new());
        let wake = stop.clone();
        let task = tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = wake.notified() => break,
                    accepted = listener.accept() => {
                        let Ok((stream, _)) = accepted else { break };
                        let text = text.clone();
                        let vision = vision.clone();
                        let image = image.clone();
                        tokio::spawn(async move {
                            let _ = forward_model(stream, &text, vision.as_ref(), image.as_ref()).await;
                        });
                    }
                }
            }
        });
        Ok(Self {
            url,
            token: format!("loopd-sma-{}", loop_core::runlog::new_id("gateway")),
            stop,
            task: Some(task),
        })
    }

    async fn stop(mut self) {
        self.stop.notify_waiters();
        if let Some(task) = self.task.take() {
            let _ = task.await;
        }
    }
}

fn ai_target(routes: &Value, role_name: &str, image: bool) -> Result<Option<AiTarget>> {
    let role = &routes["roles"][role_name];
    let Some(model) = role["model"].as_str().filter(|s| !s.trim().is_empty()) else {
        return Ok(None);
    };
    let endpoint_name = role["endpoint"].as_str().unwrap_or(role_name);
    let endpoint = &routes["endpoints"][endpoint_name];
    let base = endpoint["baseUrl"]
        .as_str()
        .context("SMA 模型缺少接口地址")?;
    let api_key = endpoint["apiKey"]
        .as_str()
        .context("SMA 模型缺少 API Key")?;
    let auth = endpoint["auth"].as_str().unwrap_or("bearer");
    let suffix = if image {
        "/images/generations"
    } else {
        "/chat/completions"
    };
    Ok(Some(AiTarget {
        url: format!("{}{suffix}", base.trim_end_matches('/')),
        model: model.trim().to_owned(),
        api_key: api_key.to_owned(),
        auth: auth.to_owned(),
    }))
}

fn role_model(routes: &Value, role: &str, fallback: &str) -> String {
    routes["roles"][role]["model"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| routes["roles"][fallback]["model"].as_str())
        .unwrap_or("")
        .to_owned()
}

fn text_model(routes: &Value, role: &str, fallback: &str) -> String {
    role_model(routes, role, fallback)
}

fn vision_model(routes: &Value) -> String {
    role_model(routes, "sma_vision", "")
}

fn image_model(routes: &Value) -> String {
    role_model(routes, "sma_image", "")
}

async fn forward_model(
    mut stream: TcpStream,
    text: &AiTarget,
    vision: Option<&AiTarget>,
    image: Option<&AiTarget>,
) -> Result<()> {
    let mut buf = vec![0u8; 4 * 1024 * 1024];
    let mut used = 0usize;
    let header_end;
    loop {
        let n = stream.read(&mut buf[used..]).await?;
        ensure!(n > 0, "模型网关请求提前结束");
        used += n;
        if let Some(pos) = buf[..used].windows(4).position(|w| w == b"\r\n\r\n") {
            header_end = pos + 4;
            break;
        }
        ensure!(used < buf.len(), "模型网关请求头过大");
    }
    let headers = String::from_utf8_lossy(&buf[..header_end]).into_owned();
    let length = headers
        .lines()
        .find_map(|line| {
            line.to_ascii_lowercase()
                .strip_prefix("content-length:")
                .map(str::trim)
                .and_then(|v| v.parse::<usize>().ok())
        })
        .context("模型网关缺少长度")?;
    ensure!(length <= buf.len() - header_end, "模型网关请求体过大");
    while used < header_end + length {
        let n = stream.read(&mut buf[used..header_end + length]).await?;
        ensure!(n > 0, "模型网关请求体不完整");
        used += n;
    }
    let mut body: Value = serde_json::from_slice(&buf[header_end..header_end + length])?;
    let request_line = headers.lines().next().unwrap_or("");
    let path = request_line.split_whitespace().nth(1).unwrap_or("");
    let has_image =
        body.to_string().contains("\"image_url\"") || body.to_string().contains("\"input_image\"");
    let selected = if path.contains("/images/generations") {
        image.context("SMA 图片生成模型未配置")?
    } else if has_image {
        vision.unwrap_or(text)
    } else {
        text
    };
    body["model"] = json!(selected.model);
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(120))
        .build()?;
    let mut request = client.post(&selected.url).json(&body);
    if selected.auth == "x-api-key" {
        request = request.header("x-api-key", &selected.api_key);
    } else {
        request = request.bearer_auth(&selected.api_key);
    }
    let response = request.send().await?;
    let status = response.status().as_u16();
    let bytes = response.bytes().await?;
    let reason = if status < 400 { "OK" } else { "Bad Gateway" };
    stream.write_all(format!("HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", bytes.len()).as_bytes()).await?;
    stream.write_all(&bytes).await?;
    Ok(())
}

pub async fn run(
    task_id: &str,
    phone_id: &str,
    account: &str,
    script: &str,
    params: Value,
    routes: Value,
    mut progress: impl FnMut(&str) -> Result<()>,
) -> Result<Value> {
    // SMA and Loop's UI reader/Appium path must not observe the same phone at
    // the same time. Keep the lease for the complete SMA run.
    let _reader_lease = loop_device::reader::exclusive(phone_id).await;
    let mut client = SmaClient::open().await?;
    client.ensure_ready().await?;
    let gateway = ModelGateway::start(&routes).await?;
    let result = async {
        let initial = client
            .tool(
                "sma_run",
                json!({"taskId":task_id,"device":phone_id,"script":script,"account":account,
                    "params":params,"allow":[],"allowInstall":false,
                    "gateway":{
                        "url":gateway.url,
                        "token":gateway.token,
                        "textModel":text_model(&routes, "sma_text", "execution_decision"),
                        "visionModel":vision_model(&routes),
                        "imageModel":image_model(&routes)
                    }}),
            )
            .await?;
        let mut state = initial;
        while matches!(state["status"].as_str(), Some("queued" | "running")) {
            if let Some(message) = state["message"].as_str() {
                progress(message)?;
            }
            tokio::time::sleep(Duration::from_millis(400)).await;
            state = client.tool("sma_progress", json!({"taskId":task_id})).await?;
        }
        ensure!(matches!(state["status"].as_str(), Some("succeeded" | "partial")), "{}", state["error"].as_str().unwrap_or("SMA 执行失败"));
        Ok::<_, anyhow::Error>(json!({"source":"sma","script":script,"status":state["status"],"result":state["result"]}))
    }.await;
    gateway.stop().await;
    result
}
