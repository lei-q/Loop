//! 每次执行单独启动一个仅监听回环的 Appium，避免误删用户或另一台手机的会话。
use crate::sma_setup::{Runtime, process::terminate};
use anyhow::{Context, Result, bail, ensure};
use sma_mcp::Execution;
#[cfg(test)]
use sma_mcp::catalog::ScriptFile;
use sma_mcp::catalog::{Request, Script, safe_serial};

use serde_json::{Value, json};
use std::{
    fs,
    net::TcpListener,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{
    io::AsyncWriteExt,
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

#[derive(Debug)]
struct UnownedSession;
impl std::fmt::Display for UnownedSession {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("无法确认自动化会话归属，结果未确认，请先核对手机，勿重复执行")
    }
}
impl std::error::Error for UnownedSession {}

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

#[derive(serde::Deserialize)]
pub struct ModelGateway {
    pub url: String,
    pub token: String,
    /// Independently selected SMA model ids. The local gateway chooses the
    /// text or vision target from the request payload.
    #[serde(default, alias = "textModel")]
    pub text_model: String,
    #[serde(default, alias = "visionModel")]
    pub vision_model: String,
    #[serde(default, alias = "imageModel")]
    pub image_model: String,
    /// Compatibility with the pre-split gateway payload.
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub vision: bool,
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
        // The Python bridge disconnects in finally. The first query can race
        // Appium's asynchronous deletion. Only repeat read-only requests.
        let sessions = match self.sessions().await {
            Ok(v) => v,
            Err(_) => {
                sleep(Duration::from_millis(300)).await;
                self.sessions().await?
            }
        };
        if sessions.is_empty() {
            return Ok(());
        }
        let [session] = sessions.as_slice() else {
            return Err(UnownedSession.into());
        };
        let id = session["id"].as_str().context(UnownedSession)?;
        let owned = fs::read_to_string(dir.join("session")).ok();
        ensure!(owns(session, owned.as_deref(), serial), UnownedSession);
        // A concurrent quit can return 404. Verify rather than sending DELETE again.
        let _ = self
            .client
            .delete(format!("{}/session/{id}", self.url))
            .send()
            .await;
        timeout(Duration::from_secs(4), async {
            loop {
                if self.sessions().await.is_ok_and(|s| s.is_empty()) {
                    return;
                }
                sleep(Duration::from_millis(300)).await;
            }
        })
        .await
        .context("会话未释放")?;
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

fn interrupted(code: Option<i32>, connected: bool) -> String {
    let stage = if connected {
        "已连接手机"
    } else {
        "尚未确认手机连接"
    };
    let reason = match code {
        Some(22) => "没有收到可核实的业务记录",
        Some(23) => "设备或前台应用与目标不符",
        Some(24) => "等待操作超时",
        Some(25) => "脚本依赖加载失败",
        Some(26) => "未找到页面元素或元素已失效",
        Some(27) => "手机驱动会话异常",
        Some(21) => "脚本内部异常，具体原因未知",
        _ => "脚本异常退出，具体原因未知",
    };
    format!(
        "SMA 执行中断（{stage}，退出码 {}）：{reason}",
        code.map_or_else(|| "未知".into(), |n| n.to_string())
    )
}

fn script_failure_detail(dir: &Path) -> Option<String> {
    let data: Value = serde_json::from_slice(&fs::read(dir.join("failure.json")).ok()?).ok()?;
    let detail = data["detail"].as_str()?.trim();
    (!detail.is_empty() && detail.chars().count() <= 160).then(|| detail.to_owned())
}

fn opinion_result(dir: &Path) -> Result<(String, bool)> {
    let path = dir.join("result.json");
    let error = "只读评论记录缺失或损坏，请核对当前笔记后补读";
    ensure!(
        path.metadata()
            .is_ok_and(|m| m.is_file() && m.len() < 4 * 1024 * 1024),
        "{error}"
    );
    let data: Value = serde_json::from_slice(&fs::read(path)?).context(error)?;
    sma_mcp::business::opinion(data["records"].as_array().context(error)?)
}

fn result(job: &Request, dir: &Path) -> Result<String> {
    let path = dir.join("result.json");
    if job.script.spec().flow == "XHSPublicOpinion" {
        return opinion_result(dir).map(|r| r.0);
    }
    let collection = job.script.is_read_collection();
    let unconfirmed = if collection {
        "只读采集未返回有效记录，核对目标页面后可补读缺失内容"
    } else {
        "SMA 没有返回匹配的业务记录，结果未确认，请先核实，不要重复执行"
    };
    let limit = if collection {
        4 * 1024 * 1024
    } else {
        128 * 1024
    };
    ensure!(
        path.metadata()
            .is_ok_and(|m| m.is_file() && m.len() < limit),
        "{unconfirmed}"
    );
    let data: Value = serde_json::from_slice(&fs::read(path)?).context(unconfirmed)?;
    let records = data["records"].as_array().context(unconfirmed)?;
    if !job.script.is_browse() && job.script != Script::Comment {
        return sma_mcp::business::verify(job, records, unconfirmed);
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
    let payload = json!({"id":loop_core::runlog::new_id("sma"),"serial":serial,"url":server.url,"systemPort":port,"reuseServer":reuse,"script":job.script,"source":source,"params":job.params,"account":job.account,"spec":job.script.spec(),"expectedHandle":job.expected_handle,
        "checkpoint":job.script.is_read_collection() && !job.script.is_metrics()});
    let config = dir.join("local.json");
    let gateway_root = gateway
        .map(|g| {
            g.url
                .trim_end_matches('/')
                .strip_suffix("/v1")
                .unwrap_or(g.url.trim_end_matches('/'))
        })
        .unwrap_or("");
    let gateway_chat_url = if gateway_root.is_empty() {
        "".into()
    } else {
        format!("{gateway_root}/v1")
    };
    let gateway_token = gateway.map(|g| g.token.as_str()).unwrap_or("");
    let text_model = gateway
        .map(|g| {
            if g.text_model.is_empty() {
                g.model.as_str()
            } else {
                g.text_model.as_str()
            }
        })
        .unwrap_or("");
    let vision_model = gateway
        .map(|g| {
            if g.vision_model.is_empty() {
                if g.vision { g.model.as_str() } else { "" }
            } else {
                g.vision_model.as_str()
            }
        })
        .unwrap_or("");
    let image_model = gateway.map(|g| g.image_model.as_str()).unwrap_or("");
    fs::write(
        &config,
        serde_json::to_vec(&json!({
            "RUNTIME_MODE":"local", "NOTIFY_ENABLED":false, "LIVE_BOARD_ALL":false, "PROXY_ENABLED":false,
            "LLM_TEXT_MODEL_NAME":text_model,
            "LLM_TEXT_BASE_URL":gateway_chat_url,"LLM_TEXT_API_KEY":gateway_token,
            "LLM_VISION_MODEL_NAME":vision_model,
            "LLM_VISION_BASE_URL":if vision_model.is_empty() { "" } else { gateway_chat_url.as_str() },
            "LLM_VISION_API_KEY":if vision_model.is_empty() { "" } else { gateway_token },
            "LLM_TYPESAFE_MODEL_NAME":"", "LLM_TYPESAFE_BASE_URL":"", "LLM_TYPESAFE_API_KEY":"",
            "IMAGE_GEN_BASE_URL":if image_model.is_empty() { "" } else { gateway_root },
            "IMAGE_GEN_API_KEY":if image_model.is_empty() { "" } else { gateway_token },
            "IMAGE_GEN_MODEL":image_model, "LLM_THINKING":"off"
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
    // Keep the combined bridge out of Windows' command-line length limit.
    fs::write(
        dir.join("bridge.py"),
        concat!(
            include_str!("xhs_comments.py"),
            "\n",
            include_str!("bridge.py")
        ),
    )?;
    cmd.args(["-I", "bridge.py"]).current_dir(dir).env_clear();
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
                        Some(22) if job.script.is_read_collection() =>
                            bail!("只读采集未识别到有效记录，请核对目标页面后补读缺失内容"),
                        code => {
                            let reason = interrupted(code,connected || dir.join("session").exists());
                            let reason = script_failure_detail(dir)
                                .map_or(reason.clone(), |detail| format!("{reason}（{detail}）"));
                            if job.script.is_read_collection() {
                                bail!("{reason}。核对目标页面后可补读缺失内容")
                            }
                            bail!("{reason}。结果未确认，请先核实，不要重复提交")
                        }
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
        r=timeout(limit,run)=>r.unwrap_or_else(|_|Err(anyhow::anyhow!(if job.script.is_read_collection() {
            "只读采集超时，请核对已采集内容和当前页面"
        } else { "SMA 执行超时，结果未确认，请先核实" }))),
    };
    if child.id().is_some() {
        terminate(&mut child).await;
    }
    outcome
}

#[cfg(test)]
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

pub async fn execute_with_agent(
    mut rt: Runtime,
    job: &Request,
    serial: &str,
    source: &str,
    cancel: CancellationToken,
    allow_install: bool,
    gateway: Option<ModelGateway>,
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

    progress("正在回收 SMA 会话");
    let cleaned = server.cleanup(&work.0, serial).await;
    terminate(&mut server.child).await;
    // The private server is now gone. Its last HTTP response may have
    // been lost. Confirm the actual Android owner separately in all cases.
    if cleaned.is_err() {
        progress("正在核实手机上的自动化连接是否已释放");
    }
    if timeout(
        Duration::from_secs(10),
        loop_device::reader::wait_for_release(serial),
    )
    .await
    .is_err()
    {
        let serial = serial.to_owned();
        tokio::spawn(async move {
            loop_device::reader::wait_for_release(&serial).await;
            drop(lease);
        });
        return Err(CleanupFailed.into());
    }
    if let Err(e) = cleaned {
        if e.is::<UnownedSession>() {
            return Err(e);
        }
    }
    // Release alone is never a business receipt. Preserve the original outcome.
    let (summary, partial) = collection_outcome(job, &work.0, outcome, cancel.is_cancelled())?;
    let snapshot = if job.script.is_metrics() {
        let data: Value = serde_json::from_slice(&fs::read(work.0.join("result.json"))?)?;
        Some(sma_mcp::business::snapshot(job, &data)?)
    } else {
        None
    };
    Ok(Execution {
        summary,
        partial,
        snapshot,
    })
}

fn collection_outcome(
    job: &Request,
    dir: &Path,
    outcome: Result<String>,
    cancelled: bool,
) -> Result<(String, bool)> {
    if !job.script.is_read_collection()
        || !job.allow.is_empty()
        || job.script.is_metrics()
        || cancelled
        || outcome
            .as_ref()
            .is_err_and(|e| e.to_string().contains("请在手机上处理"))
    {
        return outcome.map(|s| (s, false));
    }
    if job.script.spec().flow == "XHSPublicOpinion" && dir.join("result.json").is_file() {
        return opinion_result(dir);
    }
    let path = dir.join("collection.json");
    if let Err(ref error) = outcome
        && path
            .metadata()
            .is_ok_and(|m| m.is_file() && m.len() < 4 * 1024 * 1024)
    {
        let data: Value = serde_json::from_slice(&fs::read(path)?)?;
        let rows = data["records"].as_array().context("采集记录格式错误")?;
        let verified = sma_mcp::business::verify(job, rows, "只读采集记录不匹配")?;
        return Ok((format!("部分采集，{error}\n{verified}"), true));
    }
    outcome.map(|s| (s, false))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn collection_preserves_long_rows_without_relaxing_write_receipts() {
        let dir = Work::new().unwrap();
        let make = |id: &str| -> Request {
            serde_json::from_value(json!({"script":id, "_thread":"t","account":"a","params":{}}))
                .unwrap()
        };
        for id in [
            "fb/collect/fb_commit_user_collect",
            "tiktok/live/tiktok_live_comment_leads",
        ] {
            let job = make(id);
            let rows: Vec<_> = (1..=50)
                .map(|i| {
                    json!({"action":job.script.spec().kind,
                "nickname":"同名","comment_text":format!("{}末尾{i}", "长".repeat(1000))})
                })
                .collect();
            let data = serde_json::to_vec(&json!({"records":rows})).unwrap();
            fs::write(dir.0.join("result.json"), &data).unwrap();
            assert!(result(&job, &dir.0).unwrap().contains("末尾50"));
            fs::write(dir.0.join("collection.json"), &data).unwrap();
            let interrupted = || Err(anyhow::anyhow!("中断"));
            let (saved, partial) = collection_outcome(&job, &dir.0, interrupted(), false).unwrap();
            assert!(partial && saved.contains("末尾50"));
            assert!(collection_outcome(&job, &dir.0, interrupted(), true).is_err());
            for write in [
                "douyin/douyin_comment",
                "fb/msg/fb_lead_mining",
                "tiktok/base/tiktok_video_comment",
            ] {
                let job = make(write);
                assert!(!job.script.is_read_collection());
                assert!(collection_outcome(&job, &dir.0, interrupted(), false).is_err());
                assert!(
                    result(&job, &dir.0)
                        .unwrap_err()
                        .to_string()
                        .contains("不要重复执行")
                );
            }
        }
    }
    #[test]
    fn opinion_checks_original_rows_even_without_analysis() {
        let gateway: ModelGateway = serde_json::from_value(json!({
            "url":"http://localhost/v1","token":"t","textModel":"loop-sma-text"
        }))
        .unwrap();
        assert_eq!(gateway.text_model, "loop-sma-text");
        let dir = Work::new().unwrap();
        let path = dir.0.join("result.json");
        let rows: Vec<_> = (1..=263)
            .map(|n| {
                json!({
                    "author":"作者甲","text":format!("{n}{}", "正文".repeat(90)), "meta":"昨天",
                    "reply": n%2==0,"screen":n,"likes":"","owner":n==2
                })
            })
            .collect();
        let mut data = json!({"records":[{"flow":"XHSPublicOpinion","analysis":"",
            "start":true,"bottom":true,"gaps":false,"stop":"已到底","total":263,"comments":rows}]});
        let check = |data: &Value| {
            fs::write(&path, serde_json::to_vec(data).unwrap()).unwrap();
            opinion_result(&dir.0)
        };
        let (summary, partial) = check(&data).unwrap();
        assert!(!partial && summary.contains("263正文") && summary.contains("回复·作者"));
        data["records"][0]["start"] = json!(false);
        assert!(check(&data).unwrap().1);
        data["records"][0]["comments"] = json!([]);
        data["records"][0]["analysis"] = json!("分析不等于评论");
        assert!(check(&data).is_err());
    }
    #[test]
    fn failures_distinguish_missing_records_from_unexplained_errors() {
        assert!(interrupted(Some(22), true).contains("业务记录"));
        assert!(interrupted(Some(24), false).contains("等待操作超时"));
        let unknown = interrupted(Some(21), true);
        assert!(unknown.contains("具体原因未知") && unknown.contains("已连接手机"));
    }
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

    // No driver or session is created. Tests the installed Appium API and
    // device process list without launching an app or changing the screen.
    #[tokio::test]
    #[ignore = "requires a local Appium install and an idle Android device"]
    async fn idle_appium_release_probe() -> Result<()> {
        let serial = std::env::var("LOOP_RELEASE_SERIAL")?;
        ensure!(safe_serial(&serial), "invalid serial");
        let mut command = Command::new("node");
        command
            .arg(std::env::var("LOOP_APPIUM_MAIN")?)
            .env("APPIUM_HOME", std::env::var("LOOP_APPIUM_HOME")?)
            .kill_on_drop(true);
        #[cfg(windows)]
        command.creation_flags(0x0800_0000);
        let work = Work::new()?;
        let mut server = Server::start(&mut command, &CancellationToken::new()).await?;
        let cleaned = server.cleanup(&work.0, &serial).await;
        terminate(&mut server.child).await;
        cleaned?;
        timeout(
            Duration::from_secs(10),
            loop_device::reader::wait_for_release(&serial),
        )
        .await?;
        Ok(())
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
